#!/usr/bin/env node
/**
 * Generates a large synthetic phource log for scale profiling (P3.3).
 * Deterministic (fixed seed): 10,000 commits over ~4.5 fictional years,
 * 5,200+ files, 60 authors, ~60k entries. Written directly in log format
 * (the viewer's input), so generation is instant — it exercises the
 * viewer exactly as a real generated log would.
 *
 * Usage: node scripts/make-scale-log.js [output-path]
 * Default output: ./scale.log (gitignored via *.log)
 */

const fs = require('fs');
const path = require('path');

const OUT = process.argv[2] || path.join(process.cwd(), 'scale.log');
const COMMITS = 10000;
const FILE_POOL = 5200;
const AUTHORS_N = 60;

// Deterministic PRNG (mulberry32) so runs are byte-identical.
let state = 42;
function rnd() {
    state |= 0; state = (state + 0x6D2B79F5) | 0;
    let t = Math.imul(state ^ (state >>> 15), 1 | state);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
}
const ri = (n) => Math.floor(rnd() * n);
const pick = (arr) => arr[ri(arr.length)];

// Fictional authors (weighted: earlier names commit more often).
const FIRST = ['Maya', 'Jordan', 'Sam', 'Priya', 'Alex', 'Nina', 'Omar', 'Lena', 'Chris', 'Tara',
    'Dev', 'Ivy', 'Jonas', 'Kim', 'Leo', 'Mira', 'Noah', 'Opal', 'Paul', 'Ruth'];
const LAST = ['Chen', 'Rivera', 'Okafor', 'Nair', 'Novak', 'Garcia', 'Kim', 'Berg', 'Singh', 'Moreau',
    'Ali', 'Tanaka', 'Frost', 'Reyes', 'Larsen', 'Vidal', 'Osei', 'Marsh', 'Iversen', 'Kaur'];
const authors = [];
for (let i = 0; i < AUTHORS_N; i++) authors.push(`${FIRST[i % 20]} ${LAST[(i * 7 + 3) % 20]} ${i === 0 ? '' : ''}`.trim());
function pickAuthor() {
    // Zipf-ish: square-root bias toward low indices.
    const idx = Math.min(AUTHORS_N - 1, Math.floor(Math.pow(rnd(), 1.6) * AUTHORS_N));
    return authors[idx];
}

// File pool: realistic directory tree, unique paths.
const ROOTS = ['src', 'lib', 'app', 'packages', 'services', 'tools', 'docs', 'test', 'web', 'core'];
const SEGS = ['components', 'utils', 'api', 'ui', 'data', 'core', 'common', 'features', 'modules', 'pages', 'hooks', 'state', 'analytics', 'billing', 'auth'];
const EXTS = ['.js', '.ts', '.py', '.tsx', '.jsx', '.css', '.md', '.json'];
const pool = [];
const usedPaths = new Set();
while (pool.length < FILE_POOL) {
    const depth = 1 + ri(4); // 1-4 segments under root
    const parts = [pick(ROOTS)];
    for (let d = 0; d < depth; d++) parts.push(pick(SEGS));
    const fname = `module${pool.length}${pick(EXTS)}`;
    const p = [...parts, fname].join('/');
    if (usedPaths.has(p)) continue;
    usedPaths.add(p);
    pool.push(p);
}

const alive = new Map(); // path -> {loc, count}
const lines = [];
let ts = 1577836800; // 2020-01-01T00:00:00Z
let createdCount = 0;

function newFileLoc() { return 10 + Math.floor(Math.pow(rnd(), 2) * 2000); }
function colourFor(p) {
    let h = 0;
    for (let i = 0; i < p.length; i++) h = ((h << 5) - h + p.charCodeAt(i)) | 0;
    return (h >>> 0).toString(16).padStart(8, '0').slice(0, 6).toUpperCase();
}
function emit(author, action, p, loc, count) {
    lines.push(`${ts}|${author}|${action}|${p}|${loc}|${count}|${colourFor(p)}|main`);
}

for (let c = 0; c < COMMITS; c++) {
    ts += ri(8 * 3600); // 0-8h after previous commit
    const author = pickAuthor();
    const actions = 1 + ri(19); // 1-19 files per commit (avg 10 -> ~100k entries)
    // Creation front-loaded: pool exhausts over roughly the first 60% of history.
    const createProb = createdCount < FILE_POOL ? Math.max(0, 1.2 - (c / COMMITS) * 2) : 0;
    for (let a = 0; a < actions; a++) {
        const wantCreate = rnd() < createProb && createdCount < FILE_POOL;
        if (wantCreate || alive.size === 0) {
            const p = pool[createdCount++];
            const loc = newFileLoc();
            alive.set(p, { loc, count: 1 });
            emit(author, 'A', p, loc, 1);
            continue;
        }
        const keys = [...alive.keys()];
        const p = keys[ri(keys.length)];
        const rec = alive.get(p);
        const roll = rnd();
        if (roll < 0.03) {
            // delete (may be re-created later via the pool pointer passing it again? no: create only from pool front)
            alive.delete(p);
            emit(author, 'D', p, 0, rec.count + 1);
        } else if (roll < 0.04 && createdCount < FILE_POOL) {
            // rename-ish: delete old + add new at same loc
            const np = pool[createdCount++];
            alive.delete(p);
            alive.set(np, { loc: rec.loc, count: rec.count + 1 });
            emit(author, 'D', p, 0, rec.count + 1);
            emit(author, 'A', np, rec.loc, rec.count + 1);
        } else {
            const delta = Math.round((rnd() - 0.45) * rec.loc * 0.15) || (rnd() < 0.5 ? 1 : -1);
            rec.loc = Math.max(1, rec.loc + delta);
            rec.count++;
            emit(author, 'M', p, rec.loc, rec.count);
        }
    }
}

fs.writeFileSync(OUT, lines.join('\n') + '\n');
const stamps = new Set(lines.map(l => l.split('|')[0]));
console.log(`Wrote ${OUT}`);
console.log(`  entries: ${lines.length}, commits(timestamps): ${stamps.size}, authors: ${AUTHORS_N}, files created: ${createdCount}, alive at end: ${alive.size}`);
