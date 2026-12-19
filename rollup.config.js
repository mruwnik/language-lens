const fs = require('fs');
const path = require('path');

const BUILD_DIR = 'dist/build';
// Packaging zips the whole directory, so leftovers from older layouts would ship.
fs.rmSync(BUILD_DIR, { recursive: true, force: true });

const copyPublic = {
  name: 'copy-public',
  writeBundle() {
    fs.cpSync('public', BUILD_DIR, { recursive: true, filter: src => path.basename(src) !== '.DS_Store' });
  }
};

const createConfig = (input, output, plugins = []) => ({
  input,
  output: {
    file: path.join(BUILD_DIR, output),
    format: 'iife',
    compact: true
  },
  plugins
});

module.exports = [
  createConfig('src/popup/popup.js', 'popup.js', [copyPublic]),
  createConfig('src/content/contentScript.js', 'content.js'),
  createConfig('src/background/background.js', 'background.js')
];
