// Test runner: `npm test`
// Runs the Node test suites: pure-module tests (public/js) and the log
// generator tests (bin/generate-log.js against a fixture git repo).
import { spawnSync } from 'node:child_process';

const r2 = spawnSync(
    process.execPath,
    ['--experimental-default-type=module', '--test', 'tests/test_modules.mjs', 'tests/test_generator.mjs'],
    { stdio: 'inherit' },
);
process.exit(r2.status === 0 ? 0 : 1);
