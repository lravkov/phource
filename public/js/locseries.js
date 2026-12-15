// locseries.js — total-LOC-over-history computation + formatting.
// Pure functions over a parsed entry array; no DOM, no shared state.
//
// "Total LOC" = sum of loc over files live at that point in the replay:
// A/M set a file's loc (M of an unknown file adds it, mirroring
// processCommit), D removes it. Paths use the same branch-prefix rule as
// processCommit so same-named files on different branches count separately.

// Branch-prefix rule shared with processCommit: non-primary branches get
// their files namespaced under a top-level directory named after the branch.
export function prefixedPath(entry, primaryBranch) {
    const branch = entry.branch || primaryBranch || 'main';
    return branch !== (primaryBranch || 'main') ? branch + '/' + entry.filepath : entry.filepath;
}

// Replays entries (assumed sorted by timestamp) and returns:
//   series:  one point per distinct timestamp, after that batch is applied
//   byEntry: live total LOC after each individual entry (index-aligned, so a
//            cursor for any commitIndex is exact even mid-batch)
//   max:     peak total LOC over the whole history
export function buildLocSeriesData(logEntries, primaryBranch) {
    const series = [];
    const byEntry = new Array(logEntries.length).fill(0);
    let max = 0;
    const liveLoc = new Map();  // branch-prefixed path -> loc
    let total = 0;
    for (let i = 0; i < logEntries.length; i++) {
        const entry = logEntries[i];
        const filePath = prefixedPath(entry, primaryBranch);
        const loc = Number.isFinite(entry.loc) ? entry.loc : 0;
        if (entry.action === 'A' || entry.action === 'M') {
            total += loc - (liveLoc.get(filePath) || 0);
            liveLoc.set(filePath, loc);
        } else if (entry.action === 'D') {
            total -= (liveLoc.get(filePath) || 0);
            liveLoc.delete(filePath);
        }
        if (total < 0) total = 0;
        byEntry[i] = total;
        if (total > max) max = total;
        // One series point per distinct timestamp: overwrite the point being
        // built until the timestamp changes, then start a new one.
        const last = series[series.length - 1];
        if (last && last.ts === entry.timestamp) {
            last.total = total;
            last.index = i;
        } else {
            series.push({ ts: entry.timestamp, total, index: i });
        }
    }
    return { series, byEntry, max };
}

export function formatLoc(n) {
    return Math.round(n).toLocaleString('en-US');
}

export function formatLocAxis(n) {
    if (n >= 1000000) return (n / 1000000).toFixed(1).replace(/\.0$/, '') + 'M';
    if (n >= 10000) return Math.round(n / 1000) + 'k';
    if (n >= 1000) return (n / 1000).toFixed(1).replace(/\.0$/, '') + 'k';
    return String(Math.round(n));
}
