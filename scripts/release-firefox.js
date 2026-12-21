// Self-hosted Firefox release: sign the build as an unlisted version, then publish the xpi and
// updates.json on the `updates` branch, which the manifest's update_url reads via raw.githubusercontent.
const { execFileSync } = require('child_process');
const crypto = require('crypto');
const fs = require('fs');
const os = require('os');
const path = require('path');

const root = path.join(__dirname, '..');
const envPath = path.join(root, '.env');
if (fs.existsSync(envPath)) process.loadEnvFile(envPath);
if (!process.env.AMO_JWT_ISSUER || !process.env.AMO_JWT_SECRET) {
    console.error('Set AMO_JWT_ISSUER and AMO_JWT_SECRET in .env (see .env.example).');
    process.exit(1);
}

const BRANCH = 'updates';
const REPO_RAW = 'https://raw.githubusercontent.com/mruwnik/language-lens';
const run = (cmd, args, opts = {}) => execFileSync(cmd, args, { cwd: root, stdio: 'inherit', ...opts });
const out = (cmd, args, opts = {}) => execFileSync(cmd, args, { cwd: root, encoding: 'utf-8', ...opts }).trim();

const manifest = JSON.parse(fs.readFileSync(path.join(root, 'public', 'manifest.json'), 'utf-8'));
const { version } = manifest;
const id = manifest.browser_specific_settings.gecko.id;

run('git', ['fetch', '-q', 'origin']);
const worktree = fs.mkdtempSync(path.join(os.tmpdir(), 'lens-updates-'));
const remoteHasBranch = out('git', ['ls-remote', '--heads', 'origin', BRANCH]) !== '';
if (remoteHasBranch) {
    run('git', ['worktree', 'add', '--detach', worktree, `origin/${BRANCH}`]);
} else {
    run('git', ['worktree', 'add', '--detach', worktree]);
    run('git', ['checkout', '-q', '--orphan', BRANCH], { cwd: worktree });
    run('git', ['rm', '-rfq', '.'], { cwd: worktree });
}

try {
    const xpiName = `language_lens-${version}.xpi`;
    if (fs.existsSync(path.join(worktree, xpiName))) {
        console.error(`${version} is already released; bump the version in public/manifest.json.`);
        process.exit(1);
    }

    run('npm', ['run', 'build']);
    const signedDir = path.join(root, 'dist', 'signed');
    run('npx', ['web-ext', 'sign', '--source-dir', 'dist/build', '--artifacts-dir', signedDir,
        '--channel', 'unlisted', '--approval-timeout', '900000'], {
        // web-ext reads WEB_EXT_<OPTION>; on the command line the secret would show in `ps`.
        env: { ...process.env, WEB_EXT_API_KEY: process.env.AMO_JWT_ISSUER, WEB_EXT_API_SECRET: process.env.AMO_JWT_SECRET },
    });

    const xpi = fs.readFileSync(path.join(signedDir, xpiName));
    fs.writeFileSync(path.join(worktree, xpiName), xpi);
    const updatesPath = path.join(worktree, 'updates.json');
    const updates = fs.existsSync(updatesPath) ? JSON.parse(fs.readFileSync(updatesPath, 'utf-8')) : { addons: { [id]: { updates: [] } } };
    updates.addons[id].updates.push({
        version,
        update_link: `${REPO_RAW}/${BRANCH}/${xpiName}`,
        update_hash: `sha256:${crypto.createHash('sha256').update(xpi).digest('hex')}`,
        applications: { gecko: { strict_min_version: manifest.browser_specific_settings.gecko.strict_min_version } },
    });
    fs.writeFileSync(updatesPath, JSON.stringify(updates, null, 2) + '\n');

    run('git', ['add', xpiName, 'updates.json'], { cwd: worktree });
    run('git', ['commit', '-qm', `Release ${version}`], { cwd: worktree });
    run('git', ['push', '-q', 'origin', `HEAD:${BRANCH}`], { cwd: worktree });
    console.log(`\nReleased ${version}. Installed copies update within a day, or now via about:addons → Check for Updates.`);
} finally {
    run('git', ['worktree', 'remove', '--force', worktree]);
}
