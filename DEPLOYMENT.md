# Deployment

## Package

1. Bump `version` in `public/manifest.json`.
2. Run `npm run build:package`. It builds `dist/build/` and zips it twice (same contents):
   - `dist/language-lens-firefox.zip`
   - `dist/language-lens-chrome.zip`
3. Check it: `npx web-ext lint --source-dir dist/build`.

## Firefox

Copy `.env.example` to `.env` and fill in the AMO API credentials from
https://addons.mozilla.org/developers/addon/api/key/.

- **Self-hosted (auto-updating):** bump the version, then `npm run release:firefox`. It signs the
  build as an unlisted version and pushes the xpi plus `updates.json` to the `updates` branch.
  Installed copies find it through the manifest's `update_url` (Firefox checks daily).
- **AMO listing:** `npm run submit:firefox` signs a listed version with `docs/amo-listing.md` as
  the description. It strips `update_url`, which AMO refuses on listed versions.

## Chrome

Upload `dist/language-lens-chrome.zip` in the
[Chrome Web Store Developer Dashboard](https://chrome.google.com/webstore/devconsole/)
("Upload new package" for an existing item). Link the privacy policy (`PRIVACY.md`).

## Review notes

- Justify every permission in the submission notes, especially `<all_urls>` and `optional_host_permissions`.
- Firefox: [Add-on Policies](https://extensionworkshop.com/documentation/publish/add-on-policies/).
  The manifest declares what data the extension sends in `data_collection_permissions`.
- Chrome: [Program Policies](https://developer.chrome.com/docs/webstore/program_policies/).
