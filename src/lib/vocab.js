// The one place pages read vocabulary, learn which words are due and record learning events.
// Pages work in English keys; the items behind them (items.js) and their schedules live in
// the background's store, which also syncs them.
import { debounce } from './utils.js';
import { isKanji } from './textProcessing.js';
import { isoLocal } from './fsrs.js';
import { migrate, wordsView } from './items.js';

export { eligibleKeys } from './items.js';

const FLUSH_DELAY_MS = 1000;
const DISPLAY_FIELDS = ['native', 'ruby', 'useKanji'];

let currentLang = 'ja';
let currentWords = {};
const shownThisPage = new Set();
const askedThisPage = new Set();
const kanjiSeenThisPage = new Set();
const unsavedShown = new Map(); // lang -> Map(key -> {key, kanji})
const unsavedEvents = new Map(); // lang -> [{item, event, ts, note?}]

/** @returns {Promise<{lang: string, words: Object<string, object>, settings: object}>} */
export async function loadVocab() {
    const { lastLanguage } = await browser.storage.local.get(['lastLanguage']);
    currentLang = lastLanguage ?? 'ja';
    const { [currentLang]: stored } = await browser.storage.local.get([currentLang]);
    const data = migrate(stored);
    currentWords = wordsView(data);
    return { lang: currentLang, words: currentWords, settings: data?.settings ?? {} };
}

const displaySignature = stored => {
    const data = migrate(stored);
    return JSON.stringify([
        data?.settings ?? {},
        Object.entries(wordsView(data))
            .map(([key, w]) => [key, ...DISPLAY_FIELDS.map(f => w[f] ?? null)])
            .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)),
    ]);
};

/** Calls `cb(vocab)` when what is displayed would change; schedule and count updates are ignored. */
export function onVocabChanged(cb) {
    browser.storage.onChanged.addListener(async (changes, area) => {
        if (area !== 'local') return;
        const langChanged = changes.lastLanguage
            && (changes.lastLanguage.newValue ?? 'ja') !== currentLang;
        const vocabChange = changes[currentLang];
        const displayChanged = vocabChange
            && displaySignature(vocabChange.oldValue) !== displaySignature(vocabChange.newValue);
        if (langChanged || displayChanged) cb(await loadVocab());
    });
}

export async function flushEvents() {
    const shown = [...unsavedShown.entries()];
    const events = [...unsavedEvents.entries()];
    unsavedShown.clear();
    unsavedEvents.clear();
    const send = message => browser.runtime.sendMessage(message)
        .catch(err => console.error('Failed to save learning events:', err));
    await Promise.all([
        ...shown.map(([lang, s]) => send({ type: 'RECORD_SHOWN', lang, shown: [...s.values()] })),
        ...events.map(([lang, e]) => send({ type: 'RECORD_EVENTS', lang, events: e })),
    ]);
}

const scheduleFlush = debounce(flushEvents, FLUSH_DELAY_MS);
// The debounce would otherwise drop the last second of views on navigation.
window.addEventListener('pagehide', () => flushEvents());
document.addEventListener('visibilitychange', () => {
    if (document.visibilityState === 'hidden') flushEvents();
});

const queueShown = (lang, key) => {
    const native = currentWords[key].native;
    const kanji = [...new Set(native)].filter(k => isKanji(k) && !kanjiSeenThisPage.has(k));
    kanji.forEach(k => kanjiSeenThisPage.add(k));
    if (!unsavedShown.has(lang)) unsavedShown.set(lang, new Map());
    unsavedShown.get(lang).set(key, { key, kanji });
};

const queueEvent = (lang, key, event, note) => {
    if (!unsavedEvents.has(lang)) unsavedEvents.set(lang, []);
    unsavedEvents.get(lang).push({ item: currentWords[key].item, event, ts: isoLocal(), ...(note ? { note } : {}) });
};

/**
 * @param {string} lang
 * @param {{key: string, event: 'shown' | 'asked' | 'good' | 'wrong', note?: string}[]} events
 *   shown: seen for a second; counts views and, unless the word was asked about on this page,
 *     is a weak pass (`recognized`). A later `asked` the same day overrides it in the fold.
 *   asked: hovered long enough to read the tooltip. good: "knew it". wrong: "wrong word".
 */
export function recordEvents(lang, events) {
    let queued = false;
    let urgent = false;
    events.forEach(({ key, event, note }) => {
        if (lang !== currentLang || !Object.hasOwn(currentWords, key)) return;
        const id = `${lang}:${key}`;
        if (event === 'shown') {
            if (shownThisPage.has(id)) return;
            shownThisPage.add(id);
            queueShown(lang, key);
            if (!askedThisPage.has(id)) queueEvent(lang, key, 'recognized');
        } else if (event === 'asked') {
            if (askedThisPage.has(id)) return;
            askedThisPage.add(id);
            queueEvent(lang, key, 'asked');
        } else if (event === 'good') {
            queueEvent(lang, key, 'good');
            urgent = true;
        } else if (event === 'wrong') {
            queueEvent(lang, key, 'retire', note);
            urgent = true;
        } else {
            return;
        }
        queued = true;
    });
    if (urgent) flushEvents();
    else if (queued) scheduleFlush();
}
