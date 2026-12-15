// Tests for server-pr.js (self-hosted PR backend): URL parsing, the
// local-path generation mode, and the clone mode against a local bare
// remote with a synthetic refs/pull/N/head (no network needed).

import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { createRequire } from 'node:module';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const require = createRequire(import.meta.url);
const REPO_ROOT = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const { parsePrInput, generateForPr, generateForLocalPath } = require(path.join(REPO_ROOT, 'server-pr.js'));

let originDir;   // working repo with main + feature
let bareDir;     // bare clone with refs/pull/7/head -> feature tip
let featureSha;

function gitIn(dir, args, envExtra = {}) {
    return execFileSync('git', args, {
        cwd: dir, encoding: 'utf-8',
        env: { ...process.env, ...envExtra },
    });
}
function commitIn(dir, msg, date) {
    const env = { GIT_AUTHOR_DATE: date, GIT_COMMITTER_DATE: date };
    gitIn(dir, ['add', '-A'], env);
    gitIn(dir, ['commit', '-qm', msg], env);
}
function rmRobust(p) {
    try { fs.rmSync(p, { recursive: true, force: true }); } catch (e) { /* temp */ }
}

before(() => {
    const base = fs.mkdtempSync(path.join(os.tmpdir(), 'phource-pr-test-'));
    originDir = path.join(base, 'origin');
    fs.mkdirSync(originDir);
    gitIn(originDir, ['init', '-q', '-b', 'main']);
    gitIn(originDir, ['config', 'user.email', 't@t.t']);
    gitIn(originDir, ['config', 'user.name', 'Tester']);
    fs.writeFileSync(path.join(originDir, 'a.py'), '1\n2\n3\n');
    commitIn(originDir, 'base1', '2024-01-01T10:00:00Z');
    fs.appendFileSync(path.join(originDir, 'a.py'), '4\n5\n');
    commitIn(originDir, 'base2', '2024-01-02T10:00:00Z');
    gitIn(originDir, ['checkout', '-qb', 'feature']);
    fs.appendFileSync(path.join(originDir, 'a.py'), '6\n');
    fs.writeFileSync(path.join(originDir, 'feat.py'), 'x\n');
    commitIn(originDir, 'feat1', '2024-01-03T10:00:00Z');
    featureSha = gitIn(originDir, ['rev-parse', 'HEAD']).trim();
    gitIn(originDir, ['checkout', '-q', 'main']);

    bareDir = path.join(base, 'bare.git');
    execFileSync('git', ['clone', '-q', '--bare', originDir, bareDir], { encoding: 'utf-8' });
    gitIn(bareDir, ['update-ref', 'refs/pull/7/head', featureSha]);
});

after(() => {
    rmRobust(path.dirname(originDir));
});

test('parsePrInput accepts PR URLs and shorthand, rejects junk', () => {
    assert.deepEqual(parsePrInput('https://github.com/octocat/Hello-World/pull/42'),
        { owner: 'octocat', repo: 'Hello-World', pr: 42 });
    assert.deepEqual(parsePrInput('https://github.com/octocat/Hello-World/pull/42/'),
        { owner: 'octocat', repo: 'Hello-World', pr: 42 });
    assert.deepEqual(parsePrInput('octocat/Hello-World#7'),
        { owner: 'octocat', repo: 'Hello-World', pr: 7 });
    assert.equal(parsePrInput('https://example.com/foo/bar/pull/1'), null);
    assert.equal(parsePrInput('not a url'), null);
    assert.equal(parsePrInput(''), null);
    assert.equal(parsePrInput(undefined), null);
});

test('generateForLocalPath produces base + PR-diff logs', async () => {
    const entry = await generateForLocalPath({ localPath: originDir, base: 'main', branch: 'feature' });
    assert.ok(entry.baseEntries >= 2, `baseEntries=${entry.baseEntries}`);
    assert.ok(entry.branchEntries >= 1, `branchEntries=${entry.branchEntries}`);
    const branchText = fs.readFileSync(entry.branchPath, 'utf-8');
    // PR diff only: every entry is from the feature commit onwards.
    const stamps = branchText.trim().split('\n').map(l => parseInt(l.split('|')[0], 10));
    assert.ok(stamps.every(t => t >= 1704276000), `branch stamps: ${stamps}`);
    assert.equal(entry.meta.baseRef, 'main');
    assert.equal(entry.meta.headRef, 'feature');
});

test('generateForPr clones a remote and generates via pull ref', async () => {
    const entry = await generateForPr(
        { owner: 'o', repo: 'r', pr: 7 },
        {
            cloneUrl: `file://${bareDir}`,
            fetchMeta: async () => ({
                title: 'Test PR', baseRef: 'main', baseSha: '',
                headRef: 'feature', headSha: featureSha,
            }),
        },
    );
    assert.ok(entry.baseEntries >= 2);
    assert.ok(entry.branchEntries >= 1);
    const branchText = fs.readFileSync(entry.branchPath, 'utf-8');
    assert.ok(branchText.includes('feat.py'));
});

test('HTTP endpoint: POST /api/pr with localPath, then fetch logs', async (t) => {
    const port = 3217;
    const server = spawn('node', [path.join(REPO_ROOT, 'index.js')], {
        cwd: REPO_ROOT,
        env: { ...process.env, PORT: String(port) },
        stdio: 'ignore',
    });
    t.after(() => { server.kill(); });
    const base = `http://127.0.0.1:${port}`;
    let up = false;
    for (let i = 0; i < 40 && !up; i++) {
        try { up = (await fetch(`${base}/`)).status === 200; } catch (e) { /* wait */ }
        if (!up) await new Promise(r => setTimeout(r, 250));
    }
    assert.ok(up, 'server did not come up');

    const resp = await fetch(`${base}/api/pr`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ localPath: originDir, base: 'main', branch: 'feature' }),
    });
    assert.equal(resp.status, 200);
    const info = await resp.json();
    assert.ok(info.id);
    assert.ok(info.baseEntries >= 2);
    assert.ok(info.branchEntries >= 1);

    const baseLog = await (await fetch(`${base}/api/pr/${info.id}/base.log`)).text();
    const branchLog = await (await fetch(`${base}/api/pr/${info.id}/branch.log`)).text();
    assert.ok(baseLog.includes('a.py'));
    assert.ok(branchLog.includes('feat.py'));

    const bad = await fetch(`${base}/api/pr`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ url: 'https://example.com/nope' }),
    });
    assert.equal(bad.status, 400);
});
