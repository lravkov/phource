// Tests for the pure ES modules in public/js/ (logparse, locseries,
// statsmodel, locchartdraw). Run via: npm test
// Node treats .js as CommonJS by default in this repo (bin/index are CJS),
// so these are run with --experimental-default-type=module (Node 22+).

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { parseLogEntry, parseLogText } from '../public/js/logparse.js';
import {
    buildLocSeriesData, formatLoc, formatLocAxis, prefixedPath,
} from '../public/js/locseries.js';
import { buildStatsData } from '../public/js/statsmodel.js';
import { drawLocChartTo } from '../public/js/locchartdraw.js';
import { parsePrUrl, buildPrLogLines, buildSnapshotLines } from '../public/js/prlog.js';
import { encodeGif } from '../public/js/gifenc.js';

const SAMPLE = [
    '1700000000|Ann|A|src/a.py|100|1|ABCDEF|main',
    '1700000000|Ann|A|src/b.py|50|1|ABCDEF|main',
    '1700001000|Bob|M|src/a.py|150|2|ABCDEF|main',
    '1700002000|Ann|D|src/b.py|0|2|ABCDEF|main',
    '1700003000|Bob|A|src/a.py|150|3|ABCDEF|feature',
].join('\n');
const entries = parseLogText(SAMPLE);

test('parseLogEntry parses fields and defaults', () => {
    const e = parseLogEntry('1700000000|Ann|M|src/a.py|150');
    assert.deepEqual(e, {
        timestamp: 1700000000, username: 'Ann', action: 'M',
        filepath: 'src/a.py', loc: 150, count: 1, colour: '', branch: 'main',
    });
    assert.equal(parseLogEntry('too|short'), null);
    assert.equal(parseLogText('garbage\n\n' + SAMPLE).length, 5);
});

test('buildLocSeriesData replays live totals (batch point + per-entry)', () => {
    const { series, byEntry, max } = buildLocSeriesData(entries, 'main');
    // Per-entry: 100, +50=150, M a.py 100->150 =200, D b.py =150, feature a.py +150 =300
    assert.deepEqual(byEntry, [100, 150, 200, 150, 300]);
    assert.equal(max, 300);
    // One point per distinct timestamp; first two entries share a timestamp.
    assert.deepEqual(series.map(p => p.total), [150, 200, 150, 300]);
    assert.deepEqual(series.map(p => p.index), [1, 2, 3, 4]);
});

test('buildLocSeriesData: M of unknown file adds; branches counted separately', () => {
    const custom = [
        { timestamp: 1, username: 'A', action: 'M', filepath: 'x.py', loc: 40, branch: 'main' },
        { timestamp: 2, username: 'A', action: 'A', filepath: 'x.py', loc: 40, branch: 'dev' },
    ];
    const { byEntry } = buildLocSeriesData(custom, 'main');
    assert.deepEqual(byEntry, [40, 80]);
    assert.equal(prefixedPath(custom[1], 'main'), 'dev/x.py');
    assert.equal(prefixedPath(custom[0], 'main'), 'x.py');
});

test('formatLoc / formatLocAxis', () => {
    assert.equal(formatLoc(1234567), '1,234,567');
    assert.equal(formatLoc(0), '0');
    assert.equal(formatLocAxis(216312), '216k');
    assert.equal(formatLocAxis(1500000), '1.5M');
    assert.equal(formatLocAxis(950), '950');
});

test('buildStatsData aggregates files and authors', () => {
    const { perFileStats, perAuthorStats, topChurnedFiles, topAuthors } =
        buildStatsData(entries, 'main');
    const a = perFileStats.get('src/a.py');
    assert.equal(a.commits, 2);
    assert.equal(a.adds, 1);
    assert.equal(a.mods, 1);
    assert.equal(a.lastLoc, 150);
    assert.equal(a.authors.get('Bob'), 1);
    assert.ok(perFileStats.has('feature/src/a.py'));

    const ann = perAuthorStats.get('Ann');
    assert.equal(ann.commits, 3);
    assert.equal(ann.files.size, 2);
    assert.equal(topAuthors[0].name, 'Ann');
    assert.equal(topChurnedFiles[0].commits, 2);
});

function fakeCtx() {
    const calls = { fillText: [], strokes: 0 };
    const ctx = {
        font: '', fillStyle: '', strokeStyle: '', lineWidth: 1,
        textAlign: '', textBaseline: '',
        fillText: (t, x, y) => calls.fillText.push([t, x, y]),
        beginPath: () => {}, moveTo: () => {}, lineTo: () => {},
        stroke: () => { calls.strokes++; },
        fill: () => {}, closePath: () => {}, arc: () => {},
        clearRect: () => {},
    };
    return { ctx, calls };
}

test('drawLocChartTo draws title, current total, and handles empty series', () => {
    const { ctx, calls } = fakeCtx();
    const { series, max } = buildLocSeriesData(entries, 'main');
    drawLocChartTo(ctx, {
        cssW: 264, cssH: 104, series, maxLoc: max,
        minTs: entries[0].timestamp, maxTs: entries[entries.length - 1].timestamp,
        currentTotal: 300, cursorTs: entries[2].timestamp, hasCursor: true, hover: null,
    });
    const texts = calls.fillText.map(c => c[0]);
    assert.ok(texts.includes('TOTAL LOC'));
    assert.ok(texts.includes('300'));
    assert.ok(calls.strokes >= 3);  // future, elapsed, cursor lines

    const empty = fakeCtx();
    drawLocChartTo(empty.ctx, {
        cssW: 264, cssH: 104, series: [], maxLoc: 0,
        minTs: 1700000000, maxTs: 1700000000,
        currentTotal: 0, cursorTs: 1700000000, hasCursor: false, hover: null,
    });
    assert.ok(empty.calls.fillText.map(c => c[0]).includes('no data'));
});

test('parsePrUrl accepts PR URLs and shorthand, rejects junk', () => {
    assert.deepEqual(parsePrUrl('https://github.com/o/r/pull/3'), { owner: 'o', repo: 'r', pr: 3 });
    assert.deepEqual(parsePrUrl('o/r#9'), { owner: 'o', repo: 'r', pr: 9 });
    assert.equal(parsePrUrl('https://gitlab.com/o/r/pull/3'), null);
    assert.equal(parsePrUrl(''), null);
});

test('buildPrLogLines: seeded LOC, rename carry, binary skip, delete', () => {
    const commits = [
        { timestamp: 100, author: 'Ann', files: [
            { filename: 'src/a.py', status: 'modified', additions: 10, deletions: 2 },
            { filename: 'src/b.py', status: 'added', additions: 40, deletions: 0 },
            { filename: 'img/logo.png', status: 'modified', additions: 0, deletions: 0 },
        ]},
        { timestamp: 200, author: 'Bob', files: [
            { filename: 'src/c.py', status: 'renamed', previous_filename: 'src/b.py', additions: 5, deletions: 0 },
            { filename: 'src/a.py', status: 'removed', additions: 0, deletions: 108 },
        ]},
    ];
    const seeds = new Map([['src/a.py', 100], ['img/logo.png', 999]]);
    const lines = buildPrLogLines(commits, seeds, new Set(['img/logo.png']), 'feature');
    // a.py seeded 100 -> M 108; b.py added 40; logo skipped (binary);
    // rename b->c carries 40 -> M 45; a.py removed -> D 0.
    assert.deepEqual(lines, [
        '100|Ann|M|src/a.py|108|1||feature',
        '100|Ann|A|src/b.py|40|1||feature',
        '200|Bob|M|src/c.py|45|2||feature',
        '200|Bob|D|src/a.py|0|2||feature',
    ]);
});

test('buildSnapshotLines emits A entries with estimated LOC, skips non-blobs', () => {
    const lines = buildSnapshotLines(
        [
            { path: 'src/a.py', type: 'blob', size: 450 },
            { path: 'src', type: 'tree' },
            { path: 'README.md', type: 'blob', size: 90 },
        ],
        1000, 'Ann', 'main',
        (e) => Math.max(1, Math.round(e.size / 45)),
    );
    assert.deepEqual(lines, [
        '1000|Ann|A|src/a.py|10|1||main',
        '1000|Ann|A|README.md|2|1||main',
    ]);
});

// --- gifenc: structural checks + LZW round-trip via a spec decoder ---

function gifLzwDecode(bytes, minCode) {
    const clear = 1 << minCode, eoi = clear + 1;
    let table, codeSize, next;
    const reset = () => { table = []; for (let i = 0; i < clear; i++) table.push([i]); table.push(null, null); codeSize = minCode + 1; next = eoi + 1; };
    reset();
    const out = [];
    let bitPos = 0;
    const readCode = () => {
        let val = 0;
        for (let i = 0; i < codeSize; i++) {
            const byteIdx = bitPos >> 3;
            if (byteIdx >= bytes.length) return -1;
            val |= ((bytes[byteIdx] >> (bitPos & 7)) & 1) << i;
            bitPos++;
        }
        return val;
    };
    let prev = null;
    while (true) {
        const code = readCode();
        if (code === -1 || code === eoi) break;
        if (code === clear) { reset(); prev = null; continue; }
        let entry;
        if (table[code]) entry = table[code];
        else if (code === next && prev) entry = [...prev, prev[0]];
        else throw new Error('bad code ' + code);
        out.push(...entry);
        if (prev) {
            table[next++] = [...prev, entry[0]];
            if (next === (1 << codeSize) && codeSize < 12) codeSize++;
        }
        prev = entry;
    }
    return out;
}

function gifFrameIndices(buf) {
    // Returns {palette, frames:[[indices...], ...]} for our encoder's layout.
    let p = 6;
    const packed = buf[p + 4];
    const gctSize = packed & 0x80 ? 2 ** ((packed & 7) + 1) : 0;
    p += 7;
    const palette = [];
    for (let i = 0; i < gctSize; i++) { palette.push([buf[p], buf[p + 1], buf[p + 2]]); p += 3; }
    const frames = [];
    while (p < buf.length && buf[p] !== 0x3B) {
        if (buf[p] === 0x21) { // extension: skip sub-blocks
            p += 2;
            while (true) { const sz = buf[p++]; if (!sz) break; p += sz; }
            continue;
        }
        if (buf[p] === 0x2C) {
            p += 9;
            const ip = buf[p++];
            if (ip & 0x80) p += 3 * (2 ** ((ip & 7) + 1));
            const minCode = buf[p++];
            const comp = [];
            while (true) { const sz = buf[p++]; if (!sz) break; for (let i = 0; i < sz; i++) comp.push(buf[p++]); }
            frames.push(gifLzwDecode(comp, minCode));
            continue;
        }
        throw new Error('unexpected byte at ' + p);
    }
    return { palette, frames };
}

test('encodeGif: header, trailer, palette, LZW round-trip', () => {
    const mk = (fn) => {
        const data = new Uint8ClampedArray(32 * 16 * 4);
        for (let y = 0; y < 16; y++) for (let x = 0; x < 32; x++) {
            const i = (y * 32 + x) * 4;
            const [r, g, b] = fn(x, y);
            data[i] = r; data[i + 1] = g; data[i + 2] = b; data[i + 3] = 255;
        }
        return { data };
    };
    let seed = 99;
    const rnd = () => (seed = (seed * 1103515245 + 12345) & 0x7fffffff) >> 16 & 255;
    const gif = encodeGif([
        mk(() => [255, 0, 0]),
        mk((x, y) => [x * 8, y * 16, (x + y) * 4]),
        mk(() => [rnd(), rnd(), rnd()]),
    ], 32, 16, 10);
    assert.equal(new TextDecoder().decode(gif.slice(0, 6)), 'GIF89a');
    assert.equal(gif[gif.length - 1], 0x3B);
    const { palette, frames } = gifFrameIndices(gif);
    assert.ok(palette.length >= 2 && palette.length <= 256);
    assert.equal(frames.length, 3);
    assert.ok(frames.every((f) => f.length === 512));
    const redIdx = frames[0][0];
    assert.ok(frames[0].every((v) => v === redIdx));
    assert.deepEqual(palette[redIdx], [255, 0, 0]);
});
