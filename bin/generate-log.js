#!/usr/bin/env node
/**
 * phource log generator (Node port of scripts/generate-log.py).
 *
 * Generates a phource log from a git repository. The phource log extends
 * gource's custom log format with lines-of-code (loc) and cumulative commit
 * count (count) per file, enabling both time-based animation (like gource)
 * and loc-proportional file volumes (like city-blocks).
 *
 * Log format (pipe-delimited):
 *   timestamp|username|action|filepath|loc|count|colour_hex|branch
 *
 * Usage:
 *   node bin/generate-log.js <repo-path> [--output <file>] [--exclude <pattern>]
 *        [--branch <name>] [--base <ref>] [--author-time] [--no-default-excludes]
 *
 * Exclusions (first match wins): CLI --exclude patterns; else the repo's
 * .stat_exclude file (replaces defaults); else DEFAULT_EXCLUDE_PATTERNS
 * (lockfiles, minified bundles, sourcemaps, node_modules/dist/build/vendor)
 * unless --no-default-excludes is given.
 *
 * If --output is omitted, prints to stdout.
 */

const { execFileSync } = require('child_process');
const crypto = require('crypto');
const fs = require('fs');
const path = require('path');

function colourHash(filepath) {
    // Matches scripts/generate-log.py exactly: low three bytes of the MD5
    // integer (i.e. the digest's last three bytes, in reverse order).
    const hex = crypto.createHash('md5').update(extString(filepath)).digest('hex');
    return (hex.slice(-2) + hex.slice(-4, -2) + hex.slice(-6, -4)).toUpperCase();
}

function extString(filepath) {
    const idx = filepath.lastIndexOf('.');
    return idx >= 0 ? filepath.slice(idx + 1) : '';
}

// Default noise presets: generated/vendored churn that drowns the signal
// (lockfiles rewritten wholesale, minified bundles, sourcemaps, dependency
// and build-output trees). Applied unless .stat_exclude exists in the repo
// (which replaces them) or --no-default-excludes is passed.
const DEFAULT_EXCLUDE_PATTERNS = [
    '*.lock',               // yarn.lock, Cargo.lock, Gemfile.lock, poetry.lock, Pipfile.lock, ...
    '*-lock.json',          // package-lock.json, ...
    '*-lock.yaml',          // pnpm-lock.yaml, ...
    '*.min.js',
    '*.min.css',
    '*.map',                // sourcemaps
    'node_modules/**', '**/node_modules/**',
    'dist/**', '**/dist/**',
    'build/**', '**/build/**',
    'vendor/**', '**/vendor/**',
];

function resolveExclusions(repoPath, opts = {}) {
    if (opts.exclude && opts.exclude.length) {
        return { patterns: [...opts.exclude], source: 'cli' };
    }
    const excludeFile = path.join(repoPath, '.stat_exclude');
    if (fs.existsSync(excludeFile) && fs.statSync(excludeFile).isFile()) {
        const patterns = [];
        for (const line of fs.readFileSync(excludeFile, 'utf-8').split('\n')) {
            const t = line.trim();
            if (t && !t.startsWith('#')) patterns.push(t);
        }
        return { patterns, source: 'stat_exclude' };
    }
    if (opts.noDefaultExcludes) return { patterns: [], source: 'none' };
    return { patterns: [...DEFAULT_EXCLUDE_PATTERNS], source: 'default' };
}

function describeExclusions(resolved) {
    switch (resolved.source) {
        case 'cli': return `CLI --exclude (${resolved.patterns.length} patterns)`;
        case 'stat_exclude': return `.stat_exclude (${resolved.patterns.length} patterns; replaces defaults)`;
        case 'none': return 'none (--no-default-excludes)';
        default: return 'default presets (lockfiles, minified, sourcemaps, node_modules/dist/build/vendor; --no-default-excludes to disable)';
    }
}

function parseArgs() {
    const argv = process.argv.slice(2);
    const args = {
        repo: null, output: null, exclude: [], authorTime: false, branch: null, base: null,
        noDefaultExcludes: false,
    };
    for (let i = 0; i < argv.length; i++) {
        const a = argv[i];
        if (a === '-o' || a === '--output') args.output = argv[++i];
        else if (a === '-e' || a === '--exclude') args.exclude.push(argv[++i]);
        else if (a === '--author-time') args.authorTime = true;
        else if (a === '--no-default-excludes') args.noDefaultExcludes = true;
        else if (a === '-b' || a === '--branch') args.branch = argv[++i];
        else if (a === '--base') args.base = argv[++i];
        else if (!a.startsWith('-') && !args.repo) args.repo = a;
        else { console.error(`Unknown argument: ${a}`); process.exit(2); }
    }
    if (!args.repo) {
        console.error('Usage: node bin/generate-log.js <repo-path> [--output <file>] [--exclude <pattern>] [--branch <name>] [--base <ref>] [--no-default-excludes]');
        process.exit(2);
    }
    return args;
}

// Translate a fnmatch-style glob (*, ?, [seq], [!seq]) to a RegExp.
function globToRegExp(glob) {
    let out = '';
    for (let i = 0; i < glob.length; i++) {
        const c = glob[i];
        if (c === '*') out += '.*';
        else if (c === '?') out += '.';
        else if (c === '[') {
            let j = i + 1;
            if (glob[j] === '!') j++;
            if (glob[j] === ']') j++;
            while (j < glob.length && glob[j] !== ']') j++;
            if (j >= glob.length) out += '\\[';
            else {
                let stuff = glob.slice(i + 1, j);
                if (stuff.startsWith('!')) stuff = '^' + stuff.slice(1);
                out += '[' + stuff.replace(/\\/g, '\\\\') + ']';
                i = j;
            }
        } else {
            out += c.replace(/[.+^${}()|[\]\\]/g, '\\$&');
        }
    }
    return new RegExp('^' + out + '$');
}

function matchesExclusions(filepath, patterns) {
    for (const pat of patterns) {
        const re = globToRegExp(pat);
        if (re.test(filepath) || re.test(path.basename(filepath))) return true;
    }
    return false;
}

function expandNumstatRename(pathspec) {
    if (!pathspec.includes(' => ')) return [pathspec, pathspec];
    const braceIdx = pathspec.indexOf('{');
    const closeIdx = pathspec.indexOf('}');
    if (braceIdx >= 0 && closeIdx > braceIdx) {
        const pre = pathspec.slice(0, braceIdx);
        const mid = pathspec.slice(braceIdx + 1, closeIdx);
        const post = pathspec.slice(closeIdx + 1);
        const [oldMid, newMid] = mid.split(' => ');
        return [pre + oldMid + post, pre + newMid + post];
    }
    const [oldPath, newPath] = pathspec.split(' => ');
    return [oldPath, newPath];
}

function runGitLog(repoPath, branch, authorTime, base) {
    const timeFormat = authorTime ? '%at' : '%ct';
    const cmd = [
        'git', 'log', '--reverse', '--numstat', '-M',
        '--pretty=format:user:%aN%n' + timeFormat + '%n%H',
    ];
    if (base) {
        cmd.push(branch ? `${base}..${branch}` : `${base}..HEAD`);
    } else if (branch) {
        // Merge policy (branch/first-parent mode only): show the merged
        // diff on the merge commit itself (--diff-merges=first-parent), so
        // work "lands" on the branch at merge time. Side-branch commits
        // are excluded by --first-parent, so nothing is double-counted.
        // Full-history and PR-range modes keep the default: side commits
        // are shown individually and merge commits emit no entries.
        cmd.push('--diff-merges=first-parent', '--first-parent', branch);
    }
    return execFileSync(cmd[0], cmd.slice(1), { cwd: repoPath, encoding: 'utf-8', maxBuffer: 256 * 1024 * 1024 });
}

function parseNumstatLog(output, excludePatterns, seedLoc) {
    const lines = output.split('\n');
    const entries = [];
    const fileLocs = new Map();
    const fileCounts = new Map();
    const seenFiles = new Set();
    let i = 0;

    while (i < lines.length) {
        const line = lines[i++];
        if (!line.startsWith('user:')) continue;
        const username = line.slice(5);
        if (i >= lines.length) break;
        const timestamp = lines[i++].trim();
        if (!timestamp) break;
        const timestampInt = parseInt(timestamp, 10);
        if (Number.isNaN(timestampInt)) continue;

        let commitHash = '';
        if (i < lines.length && !lines[i].startsWith('user:')) {
            commitHash = lines[i].trim();
            i++;
        }

        const commitFiles = [];
        while (i < lines.length) {
            const numstatLine = lines[i++];
            if (numstatLine.startsWith('user:')) { i--; break; }
            if (!numstatLine.trim()) continue;
            const parts = numstatLine.split('\t');
            if (parts.length < 3) continue;
            const [addedStr, removedStr, pathspec] = parts;
            const [oldPath, filepath] = expandNumstatRename(pathspec);
            const isRename = oldPath !== filepath;

            if (matchesExclusions(filepath, excludePatterns)) continue;

            if (addedStr === '-' || removedStr === '-') {
                if (isRename && fileLocs.has(oldPath)) {
                    fileLocs.set(filepath, fileLocs.get(oldPath));
                    fileLocs.delete(oldPath);
                    fileCounts.set(filepath, fileCounts.get(oldPath) || 0);
                    fileCounts.delete(oldPath);
                } else if (!fileLocs.has(filepath)) {
                    fileLocs.set(filepath, 0);
                }
                seenFiles.add(filepath);
                continue;
            }

            const added = parseInt(addedStr, 10);
            const removed = parseInt(removedStr, 10);
            if (Number.isNaN(added) || Number.isNaN(removed)) continue;

            let isNew = !seenFiles.has(filepath);
            if (isRename && seenFiles.has(oldPath)) {
                fileLocs.set(filepath, fileLocs.get(oldPath) || 0);
                fileLocs.delete(oldPath);
                fileCounts.set(filepath, fileCounts.get(oldPath) || 0);
                fileCounts.delete(oldPath);
                isNew = false;
            }

            if (isNew && seedLoc && commitHash) {
                const seed = seedLoc(commitHash, filepath);
                if (seed > 0) fileLocs.set(filepath, seed);
            }

            const prevLoc = fileLocs.get(filepath) || 0;
            let newLoc = prevLoc + added - removed;

            let action;
            if (isNew && prevLoc === 0 && newLoc > 0) {
                action = 'A';
            } else if (newLoc <= 0) {
                if (isNew) {
                    seenFiles.add(filepath);
                    fileLocs.set(filepath, 0);
                    continue;
                }
                action = 'D';
                newLoc = 0;
            } else {
                action = 'M';
            }

            seenFiles.add(filepath);
            fileLocs.set(filepath, newLoc);
            fileCounts.set(filepath, (fileCounts.get(filepath) || 0) + 1);
            commitFiles.push([timestampInt, username, action, filepath, newLoc, fileCounts.get(filepath)]);
        }
        entries.push(...commitFiles);
    }
    return entries;
}

// Core generation, shared by the CLI (main) and the PR backend
// (server-pr.js). Returns formatted log lines for one repo/branch view.
// opts: { branch, base, authorTime, exclude, branchLabel }
// branch/base select the git ref/range exactly as the CLI flags do;
// branchLabel overrides the branch name written into entries (used when
// the git ref is synthetic, e.g. a fetched PR head ref).
function generateLogLines(repoPath, opts = {}) {
    const branch = opts.branch || null;
    const base = opts.base || null;
    const authorTime = !!opts.authorTime;
    const exclude = resolveExclusions(repoPath, opts).patterns;

    let branchName = opts.branchLabel || branch;
    if (!branchName) {
        try {
            branchName = execFileSync('git', ['rev-parse', '--abbrev-ref', 'HEAD'], { cwd: repoPath, encoding: 'utf-8' }).trim() || 'main';
        } catch (e) {
            branchName = 'main';
        }
    }

    let seedLoc = null;
    if (branch || base) {
        seedLoc = (commitHash, filepath) => {
            try {
                const out = execFileSync('git', ['show', `${commitHash}^:${filepath}`], { cwd: repoPath, maxBuffer: 256 * 1024 * 1024, stdio: ['ignore', 'pipe', 'ignore'] });
                let count = 0;
                for (const byte of out) if (byte === 10) count++;
                return count;
            } catch (e) {
                return 0;
            }
        };
    }

    const raw = runGitLog(repoPath, branch, authorTime, base);
    const entries = parseNumstatLog(raw, exclude, seedLoc);
    return entries.map(([ts, user, action, filepath, loc, count]) =>
        `${ts}|${user}|${action}|${filepath}|${loc}|${count}|${colourHash(filepath)}|${branchName}`);
}

function main() {
    const args = parseArgs();
    const repoPath = path.resolve(args.repo);

    if (!fs.existsSync(path.join(repoPath, '.git'))) {
        console.error(`Error: ${repoPath} is not a git repository`);
        process.exit(1);
    }

    let outLines;
    try {
        outLines = generateLogLines(repoPath, {
            branch: args.branch, base: args.base,
            authorTime: args.authorTime, exclude: args.exclude,
            noDefaultExcludes: args.noDefaultExcludes,
        });
    } catch (e) {
        console.error(`Error: git log failed: ${e.message}`);
        process.exit(1);
    }

    if (args.output) {
        fs.writeFileSync(args.output, outLines.join('\n') + (outLines.length ? '\n' : ''));
    } else {
        for (const l of outLines) process.stdout.write(l + '\n');
    }
    console.error(`\nGenerated ${outLines.length} log entries`);
    console.error(`Exclusions: ${describeExclusions(resolveExclusions(repoPath, args))}`);
}

if (require.main === module) {
    main();
}

module.exports = { generateLogLines, parseNumstatLog, expandNumstatRename, colourHash, DEFAULT_EXCLUDE_PATTERNS, resolveExclusions };
