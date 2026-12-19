const fs = require('fs');
const path = require('path');
const { execFileSync } = require('child_process');

const distDir = path.join(__dirname, '..', 'dist');
const buildDir = path.join(distDir, 'build');

console.log('Building extension...');
execFileSync('npm', ['run', 'build'], { stdio: 'inherit' });

if (!fs.existsSync(path.join(buildDir, 'manifest.json'))) {
    console.error('Error: manifest.json not found in build directory!');
    process.exit(1);
}

// Both stores take the same zip; the two names keep the upload steps obvious.
for (const name of ['language-lens-firefox.zip', 'language-lens-chrome.zip']) {
    execFileSync('npx', [
        'web-ext', 'build', '--source-dir', buildDir, '--artifacts-dir', distDir,
        '--filename', name, '--overwrite-dest'
    ], { stdio: 'inherit' });
}
