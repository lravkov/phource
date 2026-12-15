// Cross-platform test runner: `npm test`
// Runs the Python generator tests (with whichever python is found) and the
// Node module tests (pure ES modules in public/js/).
import { spawnSync } from 'node:child_process';

function findPython() {
    for (const name of ['python3', 'python', 'py']) {
        const r = spawnSync(name, ['-c', 'import sys'], { stdio: 'ignore' });
        if (r.status === 0) return name;
    }
    return null;
}

let failed = false;

const python = findPython();
if (!python) {
    console.error('[tests] Python not found - skipping generator tests');
    failed = true;
} else {
    console.log(`[tests] generator tests via ${python}`);
    const r = spawnSync(python, ['-m', 'unittest', 'discover', 'tests', '-v'], { stdio: 'inherit' });
    if (r.status !== 0) failed = true;
}

console.log('[tests] module tests via node --test');
const r2 = spawnSync(
    process.execPath,
    ['--experimental-default-type=module', '--test', 'tests/test_modules.mjs', 'tests/test_generator.mjs'],
    { stdio: 'inherit' },
);
if (r2.status !== 0) failed = true;

process.exit(failed ? 1 : 0);
