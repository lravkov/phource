// logparse.js — parsing for the extended gource/phource log format:
//   timestamp|username|action(A/M/D)|filepath|loc|count|colour_hex|branch
// Pure functions: no DOM, no Three.js, no shared state.

export function parseLogEntry(line) {
    const parts = line.trim().split('|');
    if (parts.length < 5) return null;
    return {
        timestamp: parseInt(parts[0], 10),
        username: parts[1],
        action: parts[2],
        filepath: parts[3],
        loc: parseInt(parts[4], 10),
        count: parts[5] ? parseInt(parts[5], 10) : 1,
        colour: parts[6] || '',
        branch: parts[7] || 'main',
    };
}

export function parseLogText(text) {
    return text.trim().split('\n')
        .map(parseLogEntry).filter(e => e !== null);
}
