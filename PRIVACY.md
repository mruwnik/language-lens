# Language Lens privacy policy

Last updated: 2026-12-20

Language Lens replaces some English words on pages you read with words in the language you are learning. To do that well it sends some page text to the language model (LLM) provider you choose. This page says what goes where, and when.

## Where Language Lens runs

- **Only on sites you allow.** A new install is on for lesswrong.com only. On other sites that look like reading material, a small prompt asks "Language Lens on this site?" once. Until you answer Yes, nothing from that site is sent anywhere. You can switch any site on or off from the popup. If you prefer, you can switch to a blocklist, which runs everywhere except the sites you list.
- **Never on sensitive pages.** It skips mail, chat, banking and payments, password managers, cloud consoles and API-key pages, government tax and health sites, sign-in and checkout pages, and local and private-network addresses, unless you list that exact site yourself. It also skips any page with a password field, and pages that aren't http(s), such as local files.
- **Never these parts of a page:** form fields, password fields, editable text, code blocks, inline code (a placeholder takes its place), and text hidden for screen readers. It runs in the top frame only, never in embedded frames.

## What leaves your browser

1. **To your chosen LLM provider** (OpenAI, Anthropic or Google with your own API key, or your own OpenWebUI server):
   - On a site where Language Lens is on, it sends sentences that contain a word from your vocabulary, as they come near the screen. It sends at most a few sentences per paragraph, none longer than 500 characters, and no more than 100 sentences a minute from one page.
   - With them go the target language and the vocabulary entries those sentences use: the word, its reading and a short meaning.
   - It sends no URLs, page titles or other tabs' text.
   - "Suggest related words" sends your word list to the provider.
   - Your API key goes only to its own provider's address. The OpenWebUI key goes only to the server you entered, and only over https (plain http only on this computer) and after you grant access to it.
   - What the provider does with the text is set by its own terms.
2. **To your own sync server, only if you set one up and log in.** It receives your vocabulary (the words, readings, meanings and English keys) and your learning events: which words were shown, hovered or graded, and when, with a random id for this browser. It never receives page text or URLs. The login token goes only to the server that issued it, over https (plain http only on this computer).
3. **Pronunciation.** The speaker button uses your browser's speech voices. Some browsers' online voices send the word to their speech service.

Nothing else is sent. There are no analytics, no tracking and no advertising, and no data goes to the extension's authors.

## What is stored on your computer

- Your vocabulary, its review schedules and your settings.
- Rewritten sentences, cached for 5 days so the same sentence isn't paid for twice.
- Your token use, for the spending caps.
- The first 200 characters of the last 200 sentences you marked "wrong here". These help tune the prompts, and they are included when you export.
- Your API keys and sync login. These are kept in the extension's own database, where scripts running in web pages can't reach them. (Firefox set to never remember history gives extensions no such database; there they stay in the extension's ordinary storage.)

Removing the extension deletes all of this. The Export button saves your words and schedules, plus those "wrong here" sentence starts, to a file you choose.

## Permissions

- **Access to all sites:** to read and rewrite text on the sites you allow.
- **Storage:** your vocabulary, settings and cache.
- **Active tab:** the popup's "On this site" switch reads the current tab's address.
- **Identity:** to log in to your own sync server.
- **Alarms:** periodic sync.
- **Access to a server you name (asked when needed):** your OpenWebUI or sync server.
- **Firefox data collection:** "website content" (sentences sent to your LLM provider) is required. "Website activity" (learning events sent to your own sync server) is asked for only when you turn sync on.

## Open source

The code is on GitHub, where you can check all of this. Questions go in an issue there.
