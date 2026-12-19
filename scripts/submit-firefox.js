const { execSync } = require('child_process');
const path = require('path');
const fs = require('fs');

const envPath = path.join(__dirname, '..', '.env');
if (fs.existsSync(envPath)) process.loadEnvFile(envPath);

// Check for dry run flag
const isDryRun = process.argv.includes('--dry-run');

// Ensure required environment variables are set
const requiredEnvVars = ['AMO_JWT_ISSUER', 'AMO_JWT_SECRET'];
const missingVars = requiredEnvVars.filter(v => !process.env[v]);

if (missingVars.length > 0) {
    console.error('Error: Missing required environment variables:');
    console.error(missingVars.join(', '));
    console.error('\nPlease set these variables in your .env file.');
    console.error('You can get these credentials from https://addons.mozilla.org/developers/addon/api/key/');
    console.error('\nSee .env.example for the required format.');
    process.exit(1);
}

// Read the AMO listing content
const amoListingPath = path.join(__dirname, '..', 'docs', 'amo-listing.md');
if (!fs.existsSync(amoListingPath)) {
    console.error('Error: AMO listing file not found at:', amoListingPath);
    process.exit(1);
}

// Create a temporary metadata file for web-ext
const metadataPath = path.join(__dirname, '..', 'dist', 'metadata.json');
const metadata = {
    // AMO renders descriptions as Markdown; HTML would show up as literal text.
    description: fs.readFileSync(amoListingPath, 'utf-8')
};

if (!fs.existsSync(path.dirname(metadataPath))) {
    fs.mkdirSync(path.dirname(metadataPath), { recursive: true });
}
fs.writeFileSync(metadataPath, JSON.stringify(metadata, null, 2));

// First build the extension
console.log('Building extension...');
execSync('node scripts/build.js', { stdio: 'inherit' });

const distDir = path.join(__dirname, '../dist');

// Submit to Firefox Add-ons
console.log(`\n${isDryRun ? 'Dry run: ' : ''}Submitting to Firefox Add-ons...`);
try {
    execSync(
        'npx web-ext sign ' +
        '--source-dir ./dist/build ' +
        `--artifacts-dir ${distDir} ` +
        `--channel ${isDryRun ? 'unlisted' : 'listed'} ` +
        `--amo-metadata ${metadataPath}`,
        // web-ext reads WEB_EXT_<OPTION>; on the command line the secret would show in `ps`.
        {
            stdio: 'inherit',
            env: { ...process.env, WEB_EXT_API_KEY: process.env.AMO_JWT_ISSUER, WEB_EXT_API_SECRET: process.env.AMO_JWT_SECRET },
        }
    );
    console.log(`\n✅ Extension successfully ${isDryRun ? 'validated' : 'submitted'} to Firefox Add-ons!`);
    if (isDryRun) {
        console.log('\nThis was a dry run. The extension was not actually published.');
        console.log('Run without --dry-run to publish for real.');
    }
} catch (error) {
    console.error('\n❌ Failed to submit extension:', error.message);
    process.exit(1);
} finally {
    // Clean up the temporary metadata file
    if (fs.existsSync(metadataPath)) {
        fs.unlinkSync(metadataPath);
    }
} 