// prlog.js — builds phource log lines from GitHub REST API PR data.
// Pure functions (no fetch, no DOM): the caller fetches PR metadata,
// per-commit file lists, base-content seeds and the base tree snapshot,
// then these builders translate them into log lines with the same
// semantics as bin/generate-log.js (running LOC per file, seeded first
// touches, renames carry state, actions A/M/D).
//
// Fidelity notes vs the local generator:
// - LOC is reconstructed from per-commit additions/deletions on top of a
//   seed (base-tree line count). Without a seed it degrades to delta-only,
//   exactly like unseeded branch mode in the generator.
// - The base snapshot uses size-estimated LOC (the trees API has byte
//   sizes, not line counts).

const PR_URL_RE = /^https?:\/\/(?:www\.)?github\.com\/([^/\s]+)\/([^/\s]+?)(?:\.git)?\/(?:pull|pulls)\/(\d+)\/?$/;
const SHORTHAND_RE = /^([^/\s]+)\/([^/\s]+)#(\d+)$/;

export function parsePrUrl(input) {
    if (!input || typeof input !== 'string') return null;
    const s = input.trim();
    const m = s.match(PR_URL_RE) || s.match(SHORTHAND_RE);
    if (!m) return null;
    return { owner: m[1], repo: m[2].replace(/\.git$/, ''), pr: parseInt(m[3], 10) };
}

// prCommits: [{timestamp, author, files: [{filename, status, previous_filename, additions, deletions}]}]
//   in chronological order.
// seedLocs: Map path -> line count at base (missing = 0 / unknown).
// binaryPaths: Set of paths to skip entirely.
export function buildPrLogLines(prCommits, seedLocs, binaryPaths, branchRef) {
    const fileLocs = new Map();
    const fileCounts = new Map();
    const seen = new Set();
    const lines = [];

    for (const commit of prCommits) {
        for (const file of commit.files || []) {
            const filepath = file.filename;
            const prevPath = file.previous_filename || null;
            const isRename = file.status === 'renamed' && prevPath && prevPath !== filepath;
            if (binaryPaths && binaryPaths.has(filepath)) continue;

            let isNew = !seen.has(filepath);
            if (isRename && seen.has(prevPath)) {
                fileLocs.set(filepath, fileLocs.get(prevPath) ?? seedLocs.get(prevPath) ?? 0);
                fileCounts.set(filepath, fileCounts.get(prevPath) || 0);
                fileLocs.delete(prevPath);
                fileCounts.delete(prevPath);
                seen.delete(prevPath);
                isNew = false;
            } else if (isRename && !seen.has(filepath)) {
                const seed = seedLocs.get(prevPath) ?? 0;
                if (seed > 0) {
                    fileLocs.set(filepath, seed);
                    isNew = false;
                }
            }
            if (isNew && !fileLocs.has(filepath)) {
                const seed = seedLocs.get(filepath) ?? 0;
                if (seed > 0) fileLocs.set(filepath, seed);
            }

            const prevLoc = fileLocs.get(filepath) || 0;
            let newLoc = prevLoc + (file.additions || 0) - (file.deletions || 0);

            let action;
            if (file.status === 'added') action = 'A';
            else if (file.status === 'removed') action = 'D';
            else action = (isNew && prevLoc === 0 && newLoc > 0) ? 'A' : 'M';

            if (action === 'D') {
                newLoc = 0;
                if (isNew && prevLoc === 0) {
                    seen.add(filepath);
                    fileLocs.set(filepath, 0);
                    continue;
                }
            } else if (isNew && newLoc <= 0) {
                seen.add(filepath);
                fileLocs.set(filepath, 0);
                continue;
            }

            seen.add(filepath);
            fileLocs.set(filepath, newLoc);
            fileCounts.set(filepath, (fileCounts.get(filepath) || 0) + 1);
            lines.push(`${commit.timestamp}|${commit.author}|${action}|${filepath}|${newLoc}|${fileCounts.get(filepath)}||${branchRef}`);
        }
    }
    return lines;
}

// Base snapshot: every blob in the base tree as an 'A' entry at the base
// commit's timestamp. estimateLoc(entry) -> line-count estimate.
export function buildSnapshotLines(treeEntries, timestamp, author, branchRef, estimateLoc) {
    const lines = [];
    for (const entry of treeEntries) {
        if (entry.type !== 'blob') continue;
        const loc = estimateLoc(entry);
        if (!loc || loc <= 0) continue;
        lines.push(`${timestamp}|${author}|A|${entry.path}|${loc}|1||${branchRef}`);
    }
    return lines;
}
