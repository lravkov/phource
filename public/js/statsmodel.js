// statsmodel.js — lifetime per-file / per-author statistics over the whole
// log. Pure functions over a parsed entry array; no DOM, no shared state.
// (Rendering lives in phource.js; this feeds the stats panel + focus mode.)

import { prefixedPath } from './locseries.js';

export function buildStatsData(logEntries, primaryBranch) {
    const perFileStats = new Map();
    const perAuthorStats = new Map();
    for (const entry of logEntries) {
        const path = prefixedPath(entry, primaryBranch);
        let fs = perFileStats.get(path);
        if (!fs) {
            fs = { path, commits: 0, adds: 0, mods: 0, dels: 0, authors: new Map(), firstTs: Infinity, lastTs: -Infinity, lastLoc: 0 };
            perFileStats.set(path, fs);
        }
        fs.commits++;
        if (entry.action === 'A') fs.adds++; else if (entry.action === 'M') fs.mods++; else if (entry.action === 'D') fs.dels++;
        fs.authors.set(entry.username, (fs.authors.get(entry.username) || 0) + 1);
        if (entry.timestamp < fs.firstTs) fs.firstTs = entry.timestamp;
        if (entry.timestamp > fs.lastTs) { fs.lastTs = entry.timestamp; fs.lastLoc = entry.loc || 0; }

        let au = perAuthorStats.get(entry.username);
        if (!au) {
            au = { name: entry.username, commits: 0, files: new Set(), firstTs: Infinity, lastTs: -Infinity };
            perAuthorStats.set(entry.username, au);
        }
        au.commits++;
        au.files.add(path);
        if (entry.timestamp < au.firstTs) au.firstTs = entry.timestamp;
        if (entry.timestamp > au.lastTs) au.lastTs = entry.timestamp;
    }
    const topChurnedFiles = [...perFileStats.values()].sort((a, b) => b.commits - a.commits).slice(0, 10);
    const topAuthors = [...perAuthorStats.values()].sort((a, b) => b.commits - a.commits).slice(0, 10);
    return { perFileStats, perAuthorStats, topChurnedFiles, topAuthors };
}
