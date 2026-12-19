// The one place pages read vocabulary, learn which words are due and record learning events.
// Pages work in English keys; the items behind them (items.js) and their schedules live in
// the background's store, which also syncs them.
import { debounce } from './utils.js';
import { isKanji } from './textProcessing.js';
import { isoLocal } from './fsrs.js';
import { blockKey, migrate, wordsView } from './items.js';

export { eligibleKeys } from './items.js';

const FLUSH_DELAY_MS = 1000;
const DISPLAY_FIELDS = ['native', 'ruby', 'useKanji'];

let currentLang = 'ja';
let currentWords = {};
let blocked = new Set();
const blocksKey = lang => `rewriteBlocks:${lang}`;
const shownThisPage = new Set();
const askedThisPage = new Set();
const readingsLearned = new Set();
const kanjiSeenThisPage = new Set();
const unsavedShown = new Map(); // lang -> Map(key -> {key, kanji})
const unsavedEvents = new Map(); // lang -> [{item, event, ts}]

/** @returns {Promise<{lang: string, words: Object<string, object>, settings: object}>} */
export async function loadVocab() {
    const { lastLanguage } = await browser.storage.local.get(['lastLanguage']);
    const previousLang = currentLang;
    currentLang = lastLanguage ?? 'ja';
    const { [currentLang]: stored, [blocksKey(currentLang)]: blocks = [] } =
        await browser.storage.local.get([currentLang, blocksKey(currentLang)]);
    // Blocks marked here may not have reached storage yet.
    blocked = new Set([...blocks, ...(currentLang === previousLang ? blocked : [])]);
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
        // Only future rewrites use them, so nothing is re-rendered.
        const blocks = changes[blocksKey(currentLang)];
        if (blocks) blocked = new Set(blocks.newValue ?? []);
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

const queueEvent = (lang, key, event, source) => {
    if (!unsavedEvents.has(lang)) unsavedEvents.set(lang, []);
    unsavedEvents.get(lang).push({ item: currentWords[key].item, event, ts: isoLocal(), ...(source ? { source } : {}) });
};

/**
 * @param {string} lang
 * @param {{key: string, event: 'shown' | 'asked' | 'good'}[]} events
 *   shown: seen for a second; counts views and, unless the word was asked about on this page,
 *     is a weak pass (`recognized`). A later `asked` the same day overrides it in the fold.
 *   asked: hovered long enough to read the tooltip. good: "knew it".
 */
export function recordEvents(lang, events) {
    let queued = false;
    let urgent = false;
    events.forEach(({ key, event }) => {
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
        } else {
            return;
        }
        queued = true;
    });
    if (urgent) flushEvents();
    else if (queued) scheduleFlush();
}

/** Whether the item behind `key` was marked wrong in this sentence. */
export const isBlocked = (sentence, key) =>
    Object.hasOwn(currentWords, key) && blocked.has(blockKey(currentWords[key].item, sentence));

/** "Wrong here": never use this word in this sentence again. Not a learning event. */
export function markWrongHere(lang, key, sentence, fromLlm) {
    if (lang !== currentLang || !Object.hasOwn(currentWords, key)) return Promise.resolve();
    const { item, native } = currentWords[key];
    blocked.add(blockKey(item, sentence));
    return browser.runtime.sendMessage({ type: 'MARK_BAD_REWRITE', lang, sentence, item, native, fromLlm })
        .catch(err => console.error('Failed to save a bad rewrite:', err));
}

/** A reading for an item that has none, from a rewrite of its dictionary form. Once per item. */
export function learnReading(lang, key, reading) {
    if (lang !== currentLang || !Object.hasOwn(currentWords, key) || currentWords[key].ruby) return;
    const { item } = currentWords[key];
    if (readingsLearned.has(item)) return;
    readingsLearned.add(item);
    browser.runtime.sendMessage({ type: 'LEARN_READING', lang, item, reading })
        .catch(err => console.error('Failed to save a reading:', err));
}

/** An answer on the review card: 'again' or 'good'. */
export function recordReview(lang, key, grade) {
    if (lang !== currentLang || !Object.hasOwn(currentWords, key) || !['again', 'good'].includes(grade)) return;
    queueEvent(lang, key, grade, 'lens-review');
    flushEvents();
}

/** Whether this tab may show a review card now (one per half hour across tabs). */
export const takeReviewSlot = async (now = Date.now()) =>
    Boolean((await browser.runtime.sendMessage({ type: 'REVIEW_SLOT', now }).catch(() => null))?.ok);
