// server-pr.js — self-hosted PR backend for the phource server.
//
// POST /api/pr {url}                  -> clone the GitHub repo to a temp dir,
//                                        generate base + PR-diff logs with the
//                                        real generator, serve them back.
// POST /api/pr {localPath, base, branch} -> same, using an existing local repo.
// GET  /api/pr/:id/base.log | branch.log -> the generated logs.
//
// This runs entirely on the user's own machine (the server binds to
// 127.0.0.1): no hosted service, no cost, no third-party data flow beyond
// cloning the public repo the user asked for. Heavy work is serialized
// through a single-flight queue; results are cached by PR head SHA.

const { execFileSync } = require('child_process');
const crypto = require('crypto');
const fs = require('fs');
const os = require('os');
const path = require('path');

const { generateLogLines } = require('./bin/generate-log.js');

const PR_URL_RE = /^https?:\/\/(?:www\.)?github\.com\/([^/\s]+)\/([^/\s]+?)(?:\.git)?\/(?:pull|pulls)\/(\d+)\/?$/;
const SHORTHAND_RE = /^([^/\s]+)\/([^/\s]+)#(\d+)$/;
const CLONE_TIMEOUT_MS = 300000;
const MAX_CACHED_PRS = 4;

function parsePrInput(input) {
    if (!input || typeof input !== 'string') return null;
    const s = input.trim();
    const m = s.match(PR_URL_RE) || s.match(SHORTHAND_RE);
    if (!m) return null;
    return { owner: m[1], repo: m[2].replace(/\.git$/, ''), pr: parseInt(m[3], 10) };
}

function httpError(status, message) {
    const e = new Error(message);
    e.status = status;
    return e;
}

async function fetchPrMeta(owner, repo, pr) {
    const url = `https://api.github.com/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}/pulls/${pr}`;
    let resp;
    try {
        resp = await fetch(url, {
            headers: { Accept: 'application/vnd.github+json', 'User-Agent': 'phource' },
        });
    } catch (e) {
        throw httpError(502, `Could not reach the GitHub API: ${e.message}`);
    }
    if (resp.status === 404) throw httpError(404, `PR ${owner}/${repo}#${pr} not found (private repos need the local-path mode)`);
    if (!resp.ok) throw httpError(502, `GitHub API returned ${resp.status} for PR metadata`);
    const j = await resp.json();
    return {
        title: j.title || null,
        baseRef: j.base.ref,
        baseSha: j.base.sha,
        headRef: j.head.ref,
        headSha: j.head.sha,
    };
}

function removeDirRobust(dir) {
    if (!dir || !fs.existsSync(dir)) return;
    try {
        // Git object files are often read-only on Windows; make writable first.
        const walk = (d) => {
            for (const name of fs.readdirSync(d)) {
                const p = path.join(d, name);
                try {
                    if (fs.statSync(p).isDirectory()) walk(p);
                    else fs.chmodSync(p, 0o666);
                } catch (e) { /* best effort */ }
            }
            try { fs.chmodSync(d, 0o777); } catch (e) { /* best effort */ }
        };
        walk(dir);
        fs.rmSync(dir, { recursive: true, force: true });
    } catch (e) { /* temp litter is acceptable; OS reclaims tmpdir */ }
}

const prStore = new Map();  // id -> { dir, basePath, branchPath, meta, createdAt }

function storeResult(id, dir, baseLines, branchLines, meta) {
    const basePath = path.join(dir, 'base.log');
    const branchPath = path.join(dir, 'branch.log');
    fs.writeFileSync(basePath, baseLines.join('\n') + (baseLines.length ? '\n' : ''));
    fs.writeFileSync(branchPath, branchLines.join('\n') + (branchLines.length ? '\n' : ''));
    const entry = {
        id, dir, basePath, branchPath, meta,
        createdAt: Date.now(),
        baseEntries: baseLines.length,
        branchEntries: branchLines.length,
    };
    prStore.set(id, entry);
    // Prune oldest beyond the cache cap.
    while (prStore.size > MAX_CACHED_PRS) {
        const oldestKey = prStore.keys().next().value;
        const oldest = prStore.get(oldestKey);
        prStore.delete(oldestKey);
        removeDirRobust(oldest.dir);
    }
    return entry;
}

// Generate base+branch logs for a GitHub PR by cloning into a temp dir.
// opts.cloneUrl / opts.fetchMeta exist for offline tests (file:// bare repo).
async function generateForPr(parsed, opts = {}) {
    const meta = opts.fetchMeta
        ? await opts.fetchMeta(parsed.owner, parsed.repo, parsed.pr)
        : await fetchPrMeta(parsed.owner, parsed.repo, parsed.pr);
    const id = `${parsed.owner}-${parsed.repo}-${parsed.pr}-${String(meta.headSha).slice(0, 8)}`.toLowerCase();
    const cached = prStore.get(id);
    if (cached) return cached;

    const cloneUrl = opts.cloneUrl || `https://github.com/${parsed.owner}/${parsed.repo}.git`;
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'phource-pr-'));
    const work = path.join(dir, 'repo');
    try {
        try {
            execFileSync('git', ['clone', '--filter=blob:none', '--no-checkout', cloneUrl, work],
                { timeout: CLONE_TIMEOUT_MS, stdio: ['ignore', 'pipe', 'pipe'] });
        } catch (e) {
            // Servers without partial-clone support: plain clone fallback.
            execFileSync('git', ['clone', '--no-checkout', cloneUrl, work],
                { timeout: CLONE_TIMEOUT_MS, stdio: ['ignore', 'pipe', 'pipe'] });
        }
        execFileSync('git', ['fetch', '-q', 'origin', `pull/${parsed.pr}/head:pr-${parsed.pr}`],
            { cwd: work, timeout: 120000, stdio: ['ignore', 'pipe', 'pipe'] });

        const baseLines = generateLogLines(work, {
            branch: `origin/${meta.baseRef}`, branchLabel: meta.baseRef,
        });
        const branchLines = generateLogLines(work, {
            branch: `pr-${parsed.pr}`, base: `origin/${meta.baseRef}`, branchLabel: meta.headRef,
        });
        return storeResult(id, dir, baseLines, branchLines, meta);
    } catch (e) {
        removeDirRobust(dir);
        throw e;
    }
}

// Generate base+branch logs from an already-cloned local repo.
async function generateForLocalPath(body) {
    const localPath = path.resolve(String(body.localPath || ''));
    if (!fs.existsSync(path.join(localPath, '.git'))) {
        throw httpError(400, `Not a git repository: ${localPath}`);
    }
    let base = body.base || null;
    if (!base) {
        try {
            base = execFileSync('git', ['rev-parse', '--abbrev-ref', 'HEAD'], { cwd: localPath, encoding: 'utf-8' }).trim() || 'main';
        } catch (e) { base = 'main'; }
    }
    const branch = body.branch || base;
    let headSha = '';
    try {
        headSha = execFileSync('git', ['rev-parse', branch], { cwd: localPath, encoding: 'utf-8' }).trim();
    } catch (e) { /* label-only id below */ }
    const id = `local-${crypto.createHash('sha1').update(localPath + '|' + base + '|' + branch + '|' + headSha).digest('hex').slice(0, 12)}`;
    const cached = prStore.get(id);
    if (cached) return cached;

    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'phource-pr-'));
    try {
        const baseLines = generateLogLines(localPath, { branch: base });
        const branchLines = branch === base && !body.base
            ? []
            : generateLogLines(localPath, { branch, base, branchLabel: branch });
        return storeResult(id, dir, baseLines, branchLines, {
            title: null, baseRef: base, headRef: branch,
        });
    } catch (e) {
        removeDirRobust(dir);
        throw e;
    }
}

function registerPrRoutes(app) {
    app.use(require('express').json({ limit: '16kb' }));

    // Serialize heavy clone/generate work (one PR at a time).
    let queue = Promise.resolve();
    app.post('/api/pr', (req, res) => {
        const body = req.body || {};
        const task = queue.then(async () => {
            if (body.localPath) return generateForLocalPath(body);
            const parsed = typeof body.url === 'string' ? parsePrInput(body.url) : null;
            if (!parsed) {
                throw httpError(400, 'Expected {url: "https://github.com/owner/repo/pull/N"} or {localPath, base, branch}');
            }
            return generateForPr(parsed);
        });
        queue = task.catch(() => {});
        task.then((entry) => {
            res.json({
                id: entry.id,
                title: entry.meta ? entry.meta.title : null,
                baseBranch: entry.meta ? entry.meta.baseRef : null,
                headBranch: entry.meta ? entry.meta.headRef : null,
                baseEntries: entry.baseEntries,
                branchEntries: entry.branchEntries,
            });
        }).catch((e) => {
            res.status(e.status || 502).json({ error: e.message || 'PR generation failed' });
        });
    });

    app.get('/api/pr/:id/base.log', (req, res) => {
        const entry = prStore.get(req.params.id);
        if (!entry) return res.status(404).json({ error: 'Unknown or expired PR id' });
        res.sendFile(entry.basePath);
    });
    app.get('/api/pr/:id/branch.log', (req, res) => {
        const entry = prStore.get(req.params.id);
        if (!entry) return res.status(404).json({ error: 'Unknown or expired PR id' });
        res.sendFile(entry.branchPath);
    });
}

module.exports = { registerPrRoutes, parsePrInput, generateForPr, generateForLocalPath, fetchPrMeta, _prStore: prStore };
