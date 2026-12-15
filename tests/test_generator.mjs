// Tests for bin/generate-log.js (the Node generator) against a real fixture
// git repository. Mirrors tests/test_generate_log.py (the Python original's
// expectations) - the two implementations must stay behaviour-identical.
//
// Fixture history (fixed dates):
//   c1 (main):    add a.py (5 lines), del.py (1 line), bin.dat (binary)
//   c2 (main):    a.py +2 lines                      -> loc 7
//   c3 (feature): a.py +1 line (loc 8), add feat.py (1 line)
//   c4 (main):    rename a.py -> b.py (+1 line, loc 8), delete del.py

import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const REPO_ROOT = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const GENERATOR = path.join(REPO_ROOT, 'bin', 'generate-log.js');

let repo;

function git(...args) {
    return execFileSync('git', args, { cwd: repo, encoding: 'utf-8' });
}
function gitEnv(...args) {
    return execFileSync('git', args, { cwd: repo, encoding: 'utf-8', env: { ...process.env, ...envExtra } });
}
let envExtra = {};
function commit(msg, date) {
    envExtra = { GIT_AUTHOR_DATE: date, GIT_COMMITTER_DATE: date };
    gitEnv('add', '-A');
    gitEnv('commit', '-qm', msg);
    envExtra = {};
}

before(() => {
    repo = fs.mkdtempSync(path.join(os.tmpdir(), 'phource-node-fixture-'));
    git('init', '-q', '-b', 'main');
    git('config', 'user.email', 't@t.t');
    git('config', 'user.name', 'Tester');

    fs.writeFileSync(path.join(repo, 'a.py'), 'l1\nl2\nl3\nl4\nl5\n');
    fs.writeFileSync(path.join(repo, 'del.py'), 'x\n');
    fs.writeFileSync(path.join(repo, 'bin.dat'), Buffer.from([0, 1, 2, 3]));
    // Noise files for the default-exclusion presets (P3.3):
    fs.writeFileSync(path.join(repo, 'package-lock.json'), '{}\n{}\n{}\n');
    fs.writeFileSync(path.join(repo, 'app.min.js'), 'm1\nm2\n');
    fs.mkdirSync(path.join(repo, 'vendor'), { recursive: true });
    fs.writeFileSync(path.join(repo, 'vendor', 'lib.js'), 'v1\nv2\n');
    fs.mkdirSync(path.join(repo, 'node_modules', 'x'), { recursive: true });
    fs.writeFileSync(path.join(repo, 'node_modules', 'x', 'index.js'), 'n1\n');
    commit('c1', '2024-01-01T10:00:00Z');

    fs.appendFileSync(path.join(repo, 'a.py'), 'l6\nl7\n');
    commit('c2', '2024-01-02T10:00:00Z');

    git('checkout', '-qb', 'feature');
    fs.appendFileSync(path.join(repo, 'a.py'), 'l8\n');
    fs.writeFileSync(path.join(repo, 'feat.py'), 'new\n');
    commit('c3-feature', '2024-01-03T10:00:00Z');

    git('checkout', '-q', 'main');
    git('mv', 'a.py', 'b.py');
    fs.appendFileSync(path.join(repo, 'b.py'), 'l9\n');
    git('rm', '-q', 'del.py');
    commit('c4-rename-delete', '2024-01-04T10:00:00Z');

    // c5/c6: feature branch merged back into main (merge commit on 01-06)
    git('checkout', '-qb', 'feat2');
    fs.writeFileSync(path.join(repo, 'feat2.py'), 'f1\nf2\n');
    commit('c5-feature2', '2024-01-05T10:00:00Z');
    git('checkout', '-q', 'main');
    envExtra = { GIT_AUTHOR_DATE: '2024-01-06T10:00:00Z', GIT_COMMITTER_DATE: '2024-01-06T10:00:00Z' };
    gitEnv('merge', '--no-ff', 'feat2', '-m', 'merge feat2');
    envExtra = {};
});

after(() => {
    fs.rmSync(repo, { recursive: true, force: true });
});

function generate(...extra) {
    const out = execFileSync('node', [GENERATOR, repo, ...extra], { encoding: 'utf-8' });
    return out.split('\n').filter(l => l.trim()).map(line => {
        const p = line.split('|');
        return {
            timestamp: parseInt(p[0], 10), username: p[1], action: p[2],
            filepath: p[3], loc: parseInt(p[4], 10), count: parseInt(p[5], 10),
            colour: p[6], branch: p[7],
        };
    });
}

test('add/modify/delete and loc progression', () => {
    const rows = generate('--branch', 'main');
    const byPath = {};
    for (const r of rows) (byPath[r.filepath] ||= []).push(r);
    assert.deepEqual((byPath['a.py'] || []).map(r => [r.action, r.loc, r.count]),
        [['A', 5, 1], ['M', 7, 2]]);
    assert.deepEqual((byPath['del.py'] || []).map(r => [r.action, r.loc]),
        [['A', 1], ['D', 0]]);
});

test('rename carries loc and count (single M, no delete/add pair)', () => {
    const rows = generate('--branch', 'main');
    const bRows = rows.filter(r => r.filepath === 'b.py');
    assert.deepEqual(bRows.map(r => [r.action, r.loc, r.count]), [['M', 8, 3]]);
    assert.equal(rows.some(r => r.filepath === 'a.py' && r.action === 'D'), false);
});

test('binary files emit nothing', () => {
    const rows = generate('--branch', 'main');
    assert.equal(rows.some(r => r.filepath === 'bin.dat'), false);
});

test('PR diff: only feature commits, pre-existing files seeded', () => {
    const rows = generate('--branch', 'feature', '--base', 'main');
    assert.ok(rows.length > 0);
    assert.ok(rows.every(r => r.timestamp === 1704276000));  // 2024-01-03T10:00:00Z
    assert.ok(rows.every(r => r.branch === 'feature'));
    assert.deepEqual(rows.filter(r => r.filepath === 'a.py').map(r => [r.action, r.loc]),
        [['M', 8]]);
    assert.deepEqual(rows.filter(r => r.filepath === 'feat.py').map(r => [r.action, r.loc]),
        [['A', 1]]);
});

test('exclude pattern drops matching files', () => {
    const rows = generate('--branch', 'main', '--exclude', 'del.py');
    assert.equal(rows.some(r => r.filepath === 'del.py'), false);
});

test('merge policy (branch mode): merged diff lands on the merge commit', () => {
    const rows = generate('--branch', 'main');
    const feat2 = rows.filter(r => r.filepath === 'feat2.py');
    // Single A entry at the MERGE timestamp (2024-01-06T10:00:00Z), none at
    // the side-branch commit timestamp (2024-01-05) — no double-counting.
    assert.deepEqual(feat2.map(r => [r.action, r.loc, r.timestamp]),
        [['A', 2, 1704535200]]);
});

test('merge policy (default mode): side commits shown, merge emits nothing', () => {
    const rows = generate();
    const feat2 = rows.filter(r => r.filepath === 'feat2.py');
    assert.deepEqual(feat2.map(r => [r.action, r.loc, r.timestamp]),
        [['A', 2, 1704448800]]);  // 2024-01-05T10:00:00Z (feature commit)
});

test('default excludes drop lockfiles/minified/vendor/node_modules', () => {
    const rows = generate('--branch', 'main');
    const paths = new Set(rows.map(r => r.filepath));
    for (const p of ['package-lock.json', 'app.min.js', 'vendor/lib.js', 'node_modules/x/index.js']) {
        assert.equal(paths.has(p), false, `${p} should be excluded by default presets`);
    }
});

test('--no-default-excludes keeps noise files', () => {
    const rows = generate('--branch', 'main', '--no-default-excludes');
    const byPath = {};
    for (const r of rows) (byPath[r.filepath] ||= []).push(r);
    assert.equal(byPath['package-lock.json'][0].loc, 3);
    assert.equal(byPath['vendor/lib.js'][0].loc, 2);
    assert.equal(byPath['app.min.js'][0].loc, 2);
});

test('.stat_exclude replaces (not supplements) the defaults', () => {
    const mini = fs.mkdtempSync(path.join(os.tmpdir(), 'phource-exclude-fixture-'));
    try {
        const mgit = (...a) => execFileSync('git', a, { cwd: mini, encoding: 'utf-8' });
        mgit('init', '-q', '-b', 'main');
        mgit('config', 'user.email', 't@t.t');
        mgit('config', 'user.name', 'Tester');
        fs.writeFileSync(path.join(mini, 'a.py'), '1\n');
        fs.writeFileSync(path.join(mini, 'package-lock.json'), '{}\n');
        fs.writeFileSync(path.join(mini, 'custom.py'), 'c\n');
        fs.writeFileSync(path.join(mini, '.stat_exclude'), 'custom.py\n');
        mgit('add', '-A');
        mgit('commit', '-qm', 'c1');
        const out = execFileSync('node', [GENERATOR, mini], { encoding: 'utf-8' });
        const paths = out.split('\n').filter(Boolean).map(l => l.split('|')[3]);
        assert.ok(paths.includes('a.py'));
        assert.ok(paths.includes('package-lock.json'), 'defaults replaced: lockfile kept');
        assert.equal(paths.includes('custom.py'), false, '.stat_exclude pattern applied');
    } finally {
        fs.rmSync(mini, { recursive: true, force: true });
    }
});
