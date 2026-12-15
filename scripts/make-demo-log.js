#!/usr/bin/env node
/**
 * Generates the hosted-demo log (public/demo.log) from a completely
 * fictional git repository ("NovaStore", a made-up shop front-end).
 *
 * The history is scripted end-to-end: invented authors, files and dates,
 * ~3.5 years of commits including a rename, a deletion and a merged
 * feature branch. Nothing from any real project is used.
 *
 * Usage: node scripts/make-demo-log.mjs [--keep-temp]
 * Output: public/demo.log (next to this script's repo root /public)
 */

const { execFileSync } = require('child_process');
const fs = require('fs');
const os = require('os');
const path = require('path');

const REPO_ROOT = path.resolve(__dirname, '..');
const OUT_PATH = path.join(REPO_ROOT, 'public', 'demo.log');

const AUTHORS = {
    'Maya Chen': 'maya@example.com',
    'Jordan Rivera': 'jordan@example.com',
    'Sam Okafor': 'sam@example.com',
    'Priya Nair': 'priya@example.com',
    'Alex Novak': 'alex@example.com',
};
const AUTHOR_NAMES = Object.keys(AUTHORS);

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'phource-demo-repo-'));
let step = 0;

function git(args, envExtra = {}) {
    return execFileSync('git', args, {
        cwd: tmp, encoding: 'utf-8',
        env: { ...process.env, ...envExtra },
    });
}

function padFile(n, tag) {
    const lines = [`// ${tag}`];
    for (let i = 1; i < n; i++) lines.push(`// ${tag} line ${i}`);
    return lines.join('\n') + '\n';
}

function write(rel, content) {
    const full = path.join(tmp, rel);
    fs.mkdirSync(path.dirname(full), { recursive: true });
    fs.writeFileSync(full, content);
}
function append(rel, text) {
    fs.appendFileSync(path.join(tmp, rel), text);
}
function commit(date, author, message) {
    const env = {
        GIT_AUTHOR_NAME: author,
        GIT_AUTHOR_EMAIL: AUTHORS[author],
        GIT_COMMITTER_NAME: author,
        GIT_COMMITTER_EMAIL: AUTHORS[author],
        GIT_AUTHOR_DATE: `${date}T10:00:00`,
        GIT_COMMITTER_DATE: `${date}T10:00:00`,
    };
    git(['add', '-A'], env);
    git(['commit', '-qm', message], env);
    step++;
}
function pickAuthor() {
    return AUTHOR_NAMES[step % AUTHOR_NAMES.length];
}

// --- Scripted history -------------------------------------------------------

git(['init', '-q', '-b', 'main']);
git(['config', 'user.email', 'demo@example.com']);
git(['config', 'user.name', 'Demo Script']);
git(['config', 'core.autocrlf', 'false']);

// 2022-03: project starts (Maya)
write('README.md', padFile(18, 'NovaStore (fictional demo project)'));
write('src/index.js', padFile(40, 'entry point'));
write('src/cart.js', padFile(60, 'shopping cart'));
write('src/auth.js', padFile(45, 'authentication'));
write('src/util.js', padFile(30, 'shared utilities'));
write('test/cart.test.js', padFile(25, 'cart tests'));
commit('2022-03-04', 'Maya Chen', 'Initial commit: cart, auth, entry point');

// 2022-04..2023-12: steady growth, roughly monthly
const growth = [
    ['2022-04-08', 'Jordan Rivera', () => {
        write('src/api/client.js', padFile(70, 'api client'));
        append('src/cart.js', padFile(15, 'cart v2: promo codes'));
    }, 'Add API client; cart promo codes'],
    ['2022-05-13', 'Sam Okafor', () => {
        write('src/search.js', padFile(55, 'product search'));
        write('test/search.test.js', padFile(20, 'search tests'));
    }, 'Product search + tests'],
    ['2022-06-17', 'Maya Chen', () => {
        write('src/ui/header.js', padFile(35, 'site header'));
        append('src/auth.js', padFile(12, 'remember-me sessions'));
    }, 'Header component; remember-me sessions'],
    ['2022-07-15', 'Priya Nair', () => {
        write('src/checkout.js', padFile(80, 'checkout flow'));
        append('README.md', padFile(6, 'checkout docs'));
    }, 'Checkout flow'],
    ['2022-08-19', 'Alex Novak', () => {
        write('src/legacy-report.js', padFile(90, 'legacy reporting (deprecated)'));
    }, 'Legacy reporting module'],
    ['2022-09-16', 'Jordan Rivera', () => {
        append('src/search.js', padFile(25, 'search filters'));
        append('test/cart.test.js', padFile(10, 'cart edge cases'));
    }, 'Search filters'],
    ['2022-10-21', 'Sam Okafor', () => {
        write('src/api/orders.js', padFile(65, 'orders api'));
        append('src/checkout.js', padFile(20, 'order confirmation'));
    }, 'Orders API'],
    ['2022-11-18', 'Maya Chen', () => {
        write('config/store.json', padFile(12, 'store config'));
        append('src/index.js', padFile(10, 'store config loading'));
    }, 'Store configuration'],
    ['2022-12-16', 'Priya Nair', () => {
        write('src/ui/cartView.js', padFile(50, 'cart view'));
        append('src/cart.js', padFile(18, 'cart persistence'));
    }, 'Cart view + persistence'],
    ['2023-01-20', 'Alex Novak', () => {
        append('src/api/client.js', padFile(22, 'retry logic'));
        write('docs/guide.md', padFile(30, 'user guide'));
    }, 'API retries; user guide'],
    ['2023-02-17', 'Jordan Rivera', () => {
        append('src/search.js', padFile(30, 'search ranking v2'));
    }, 'Search ranking v2'],
    ['2023-03-17', 'Sam Okafor', () => {
        write('test/checkout.test.js', padFile(35, 'checkout tests'));
        append('src/checkout.js', padFile(15, 'address validation'));
    }, 'Checkout tests + validation'],
    ['2023-04-21', 'Maya Chen', () => {
        git(['mv', 'src/util.js', 'src/helpers.js']);
        append('src/helpers.js', padFile(8, 'renamed from util'));
    }, 'Rename util.js to helpers.js'],
    ['2023-05-19', 'Priya Nair', () => {
        append('src/auth.js', padFile(28, 'password reset'));
        append('test/cart.test.js', padFile(12, 'cart persistence tests'));
    }, 'Password reset flow'],
    ['2023-06-16', 'Alex Novak', () => {
        write('src/recommendations.js', padFile(75, 'recommendations'));
    }, 'Recommendations engine'],
    ['2023-07-21', 'Jordan Rivera', () => {
        append('src/recommendations.js', padFile(20, 'recs ranking'));
        append('docs/guide.md', padFile(10, 'guide: recommendations'));
    }, 'Recommendation ranking'],
    ['2023-08-18', 'Sam Okafor', () => {
        write('src/userProfile.js', padFile(48, 'user profile'));
    }, 'User profile page'],
    ['2023-09-15', 'Maya Chen', () => {
        append('src/api/orders.js', padFile(26, 'order history endpoint'));
        append('src/userProfile.js', padFile(14, 'order history tab'));
    }, 'Order history'],
    ['2023-10-20', 'Priya Nair', () => {
        write('src/payments.js', padFile(85, 'payments'));
        append('src/checkout.js', padFile(18, 'pay with payments module'));
    }, 'Payments module'],
    ['2023-11-17', 'Alex Novak', () => {
        append('src/payments.js', padFile(24, 'refunds'));
        write('test/payments.test.js', padFile(28, 'payments tests'));
    }, 'Refunds + tests'],
    ['2023-12-15', 'Jordan Rivera', () => {
        append('src/ui/header.js', padFile(16, 'holiday banner'));
        append('src/index.js', padFile(9, 'seasonal homepage'));
    }, 'Holiday homepage refresh'],
];
for (const [date, author, fn, msg] of growth) {
    fn();
    commit(date, author, msg);
}

// 2024-01: feature branch with sparkline widget, merged in February
git(['checkout', '-qb', 'feature/sparkline']);
write('src/ui/sparkline.js', padFile(58, 'sparkline widget'));
append('src/userProfile.js', padFile(12, 'profile sparkline'));
commit('2024-01-19', 'Sam Okafor', 'Sparkline widget (feature branch)');
append('src/ui/sparkline.js', padFile(14, 'sparkline tooltips'));
commit('2024-02-02', 'Sam Okafor', 'Sparkline tooltips');
git(['checkout', '-q', 'main']);
{
    const env = {
        GIT_AUTHOR_NAME: 'Maya Chen', GIT_AUTHOR_EMAIL: AUTHORS['Maya Chen'],
        GIT_COMMITTER_NAME: 'Maya Chen', GIT_COMMITTER_EMAIL: AUTHORS['Maya Chen'],
        GIT_AUTHOR_DATE: '2024-02-09T10:00:00', GIT_COMMITTER_DATE: '2024-02-09T10:00:00',
    };
    git(['merge', '-q', '--no-ff', 'feature/sparkline', '-m', 'Merge feature/sparkline'], env);
    step++;
}

// 2024-03..2025-11: maturation, legacy deletion, steady maintenance
const later = [
    ['2024-03-15', 'Priya Nair', () => {
        fs.rmSync(path.join(tmp, 'src/legacy-report.js'));
        append('docs/guide.md', padFile(8, 'legacy reports removed'));
    }, 'Remove legacy reporting module'],
    ['2024-04-19', 'Alex Novak', () => {
        append('src/payments.js', padFile(20, 'apple pay token'));
        append('src/checkout.js', padFile(12, 'express checkout'));
    }, 'Express checkout'],
    ['2024-05-17', 'Jordan Rivera', () => {
        append('src/search.js', padFile(35, 'search synonyms'));
        append('test/search.test.js', padFile(15, 'synonym tests'));
    }, 'Search synonyms'],
    ['2024-06-21', 'Maya Chen', () => {
        append('src/auth.js', padFile(18, 'passkey support'));
    }, 'Passkey sign-in'],
    ['2024-07-19', 'Sam Okafor', () => {
        append('src/recommendations.js', padFile(26, 'recs explanations'));
        append('src/ui/cartView.js', padFile(10, 'recs slot in cart'));
    }, 'Explainable recommendations'],
    ['2024-08-16', 'Priya Nair', () => {
        write('docs/api.md', padFile(40, 'api reference'));
    }, 'API reference docs'],
    ['2024-09-20', 'Alex Novak', () => {
        append('src/api/client.js', padFile(19, 'request signing'));
    }, 'Signed API requests'],
    ['2024-10-18', 'Jordan Rivera', () => {
        append('src/userProfile.js', padFile(22, 'avatar upload'));
        append('src/ui/header.js', padFile(11, 'avatar menu'));
    }, 'Avatar upload'],
    ['2024-11-15', 'Maya Chen', () => {
        append('src/cart.js', padFile(14, 'gift wrapping'));
        append('src/checkout.js', padFile(9, 'gift options'));
    }, 'Gift wrapping'],
    ['2024-12-13', 'Sam Okafor', () => {
        append('src/index.js', padFile(12, 'winter sale page'));
    }, 'Winter sale page'],
    ['2025-02-14', 'Priya Nair', () => {
        append('src/search.js', padFile(18, 'search analytics'));
    }, 'Search analytics'],
    ['2025-04-11', 'Alex Novak', () => {
        append('src/payments.js', padFile(16, 'partial refunds'));
        append('test/payments.test.js', padFile(12, 'partial refund tests'));
    }, 'Partial refunds'],
    ['2025-06-13', 'Jordan Rivera', () => {
        append('src/helpers.js', padFile(20, 'helpers: formatting'));
        append('src/cart.js', padFile(7, 'use helpers'));
    }, 'Shared formatting helpers'],
    ['2025-08-15', 'Maya Chen', () => {
        append('README.md', padFile(14, '2025 roadmap'));
    }, 'README roadmap update'],
    ['2025-10-17', 'Sam Okafor', () => {
        append('src/recommendations.js', padFile(15, 'recs v3'));
    }, 'Recommendations v3'],
    ['2025-11-14', 'Priya Nair', () => {
        append('docs/guide.md', padFile(10, 'guide refresh'));
        append('src/index.js', padFile(6, 'footer links'));
    }, 'Guide refresh'],
];
for (const [date, author, fn, msg] of later) {
    fn();
    commit(date, author, msg);
}

// --- Generate the log with the real generator ------------------------------

const genScript = path.join(REPO_ROOT, 'bin', 'generate-log.js');
execFileSync('node', [genScript, tmp, '--branch', 'main', '-o', OUT_PATH], {
    cwd: REPO_ROOT, stdio: 'inherit',
});

const lines = fs.readFileSync(OUT_PATH, 'utf-8').trim().split('\n');
const timestamps = new Set(lines.map(l => l.split('|')[0]));
console.log(`Demo log written to ${OUT_PATH}`);
console.log(`  entries: ${lines.length}, distinct timestamps: ${timestamps.size}, scripted commits: ${step}`);
console.log(`  temp repo: ${tmp}`);
