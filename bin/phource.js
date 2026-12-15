#!/usr/bin/env node
/**
 * phource — CLI tool for phource.git visualization
 *
 * Generates a log from the current git repo (or a specified path),
 * starts the Express server, and opens a browser tab.
 *
 * Usage:  phource [repo_path] [--port 3000] [--no-browser]
 */

const { spawn, execSync } = require('child_process');
const path = require('path');
const fs = require('fs');
const os = require('os');
const http = require('http');

const PROJECT_DIR = path.resolve(__dirname, '..');

// --- Parse args ---
const args = process.argv.slice(2);
let repoPath = process.cwd();
let port = 3000;
let shouldOpenBrowser = true;
let generateOnly = false;
let outputPath = null;  // -o/--output: where --generate-only writes the log
let noDefaultExcludes = false;  // --no-default-excludes: keep lockfiles/minified/vendor noise
let prBase = null;    // --pr <base>: also generate a PR-diff branch log
let prBranch = null;  // --branch <name>: the PR branch (default: HEAD)

for (let i = 0; i < args.length; i++) {
    if (args[i] === '--port' || args[i] === '-p') {
        port = parseInt(args[++i], 10);
    } else if (args[i] === '--no-browser' || args[i] === '-b') {
        shouldOpenBrowser = false;
    } else if (args[i] === '--generate-only') {
        generateOnly = true;
    } else if (args[i] === '--no-default-excludes') {
        noDefaultExcludes = true;
    } else if (args[i] === '-o' || args[i] === '--output') {
        outputPath = args[++i];
    } else if (args[i] === '--pr') {
        prBase = args[++i];
    } else if (args[i] === '--branch') {
        prBranch = args[++i];
    } else if (!args[i].startsWith('-')) {
        repoPath = path.resolve(args[i]);
    }
}

function log(msg) {
    console.log('[phource] ' + msg);
}

function isGitRepo(dir) {
    return fs.existsSync(path.join(dir, '.git'));
}

function generateLog(repoDir, outputPath, extraArgs = []) {
    const script = path.join(PROJECT_DIR, 'bin', 'generate-log.js');
    log(`Generating log from ${repoDir}...`);
    try {
        execSync(`node "${script}" "${repoDir}" ${extraArgs.join(' ')} -o "${outputPath}"`, {
            stdio: 'inherit',
            cwd: PROJECT_DIR,
        });
        log(`Log saved to ${outputPath}`);
        return true;
    } catch (e) {
        log(`WARNING: Log generation failed. Using existing test log.`);
        return false;
    }
}

function openBrowser(url) {
    const startCmd = {
        darwin: 'open',
        win32: 'start',
        linux: 'xdg-open',
    }[process.platform];

    if (!startCmd) {
        log(`Could not open browser. Please visit ${url} manually.`);
        return;
    }

    try {
        if (process.platform === 'win32') {
            execSync(`start "" "${url}"`, { stdio: 'ignore' });
        } else {
            execSync(`"${startCmd}" "${url}"`, { stdio: 'ignore' });
        }
        log(`Browser opened at ${url}`);
    } catch (e) {
        log(`Could not open browser automatically. Please visit ${url}`);
    }
}

function waitForServer(url, maxRetries = 30) {
    return new Promise((resolve) => {
        let attempts = 0;
        const check = () => {
            const req = http.get(url, (res) => {
                if (res.statusCode === 200) {
                    resolve(true);
                } else {
                    attempts++;
                    if (attempts < maxRetries) {
                        setTimeout(check, 500);
                    } else {
                        resolve(false);
                    }
                }
            });
            req.on('error', () => {
                attempts++;
                if (attempts < maxRetries) {
                    setTimeout(check, 500);
                } else {
                    resolve(false);
                }
            });
        };
        check();
    });
}

async function main() {
    log(`phource visualization engine`);
    log(`Project directory: ${PROJECT_DIR}`);

    // 1. Check for git repo
    // Generated logs go to a per-session temp dir (server mode) so phource
    // works from a read-only/global install; --generate-only writes to
    // --output or ./phource.log in the cwd instead.
    const sessionLogDir = fs.mkdtempSync(path.join(os.tmpdir(), 'phource-logs-'));
    let generatedOk = false;
    let generatedMainPath = null;
    let generatedBranchPath = null;
    if (isGitRepo(repoPath)) {
        const logPath = generateOnly
            ? (outputPath ? path.resolve(outputPath) : path.join(process.cwd(), 'phource.log'))
            : path.join(sessionLogDir, 'phource.log');
        if (prBase) {
            // PR mode: full base history + the PR's own commits only
            // (base..branch), shown side-by-side in the viewer.
            const baseArgs = ['--branch', `"${prBase}"`];
            if (noDefaultExcludes) baseArgs.push('--no-default-excludes');
            generatedMainPath = generateLog(repoPath, logPath, baseArgs) ? logPath : null;
            generatedOk = generatedMainPath !== null;
            const branchLogPath = generateOnly
                ? path.join(path.dirname(logPath), 'phource-branch.log')
                : path.join(sessionLogDir, 'phource-branch.log');
            const prArgs = ['--base', `"${prBase}"`];
            if (noDefaultExcludes) prArgs.push('--no-default-excludes');
            if (prBranch) prArgs.push('--branch', `"${prBranch}"`);
            if (generateLog(repoPath, branchLogPath, prArgs)) {
                generatedBranchPath = branchLogPath;
                log(`PR log saved to ${branchLogPath}`);
            } else {
                generatedOk = false;
            }
        } else {
            generatedMainPath = generateLog(repoPath, logPath, noDefaultExcludes ? ['--no-default-excludes'] : []) ? logPath : null;
            generatedOk = generatedMainPath !== null;
        }
    } else {
        log(`"${repoPath}" is not a git repository. Using existing test log.`);
    }

    if (generateOnly) {
        if (generatedOk) {
            log('Log generation complete.');
            process.exit(0);
        }
        log('ERROR: Log generation did not complete.');
        process.exit(1);
    }

    // 2. Start server
    log(`Starting server on port ${port}...`);
    const serverEnv = { ...process.env, PORT: String(port) };
    if (generatedMainPath) serverEnv.PHOURCE_LOG_PATH = generatedMainPath;
    if (generatedBranchPath) serverEnv.PHOURCE_BRANCH_LOG_PATH = generatedBranchPath;
    const server = spawn('node', [path.join(PROJECT_DIR, 'index.js')], {
        cwd: PROJECT_DIR,
        stdio: 'pipe',
        env: serverEnv,
    });

    server.stdout.on('data', (data) => {
        const text = data.toString().trim();
        if (text) log(text);
    });
    server.stderr.on('data', (data) => {
        const text = data.toString().trim();
        if (text) console.error('[phource] ' + text);
    });

    // 3. Wait for server to be ready
    const url = `http://localhost:${port}`;
    log('Waiting for server to start...');
    const ready = await waitForServer(url);

    if (ready) {
        log('Server is ready!');
        // 4. Open browser
        if (shouldOpenBrowser) {
            openBrowser(url);
        }
        log('Press Ctrl+C to stop the server.');
    } else {
        log('ERROR: Server did not start within the expected time.');
    }

    // Keep the process alive
    process.on('SIGINT', () => {
        log('Shutting down...');
        server.kill();
        process.exit(0);
    });
    process.on('SIGTERM', () => {
        server.kill();
        process.exit(0);
    });
}

main().catch((err) => {
    console.error('[phource] Fatal error:', err.message);
    process.exit(1);
});
