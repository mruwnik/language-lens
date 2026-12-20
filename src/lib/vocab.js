// The one place pages read vocabulary, learn which words are due and record learning events.
// Pages match English keys and record events per item (items.js); one key can have several
// items. Items and their schedules live in the background's store, which also syncs them.
import { debounce } from './utils.js';
import { isKanji } from './textProcessing.js';
import { isoLocal, localDay } from './fsrs.js';
import { blockKey, hash53, asBlockKey, migrate, itemsView, keyItems, rewriteOption } from './items.js';
import { readLanguage, displayKey } from './languageData.js';

export { eligibleKeys } from './items.js';

const FLUSH_DELAY_MS = 1000;

let currentLang = 'ja';
let currentItems = {};
let blocked = new Set();
const blocksKey = lang => `rewriteBlocks:${lang}`;
// Per page and per local day: a tab can stay open across the 4am rollover.
const shownThisPage = new Set();
const askedThisPage = new Set();
let pageDay = null;
const startDay = () => {
    const today = localDay(isoLocal());
    if (today === pageDay) return;
    pageDay = today;
    shownThisPage.clear();
    askedThisPage.clear();
};
const readingsLearned = new Set();
const kanjiSeenThisPage = new Set();
const unsavedShown = new Map(); // lang -> Map(item -> {item, kanji})
const unsavedEvents = new Map(); // lang -> [{item, event, ts}]

/**
 * words: key -> the item it shows when only one can (ranking, local fallback); items: id -> item;
 * options: key -> what the rewrite prompt offers, most wanted first.
 * @returns {Promise<{lang: string, words: object, items: object, options: object, settings: object}>}
 */
export async function loadVocab() {
    const { lastLanguage } = await browser.storage.local.get(['lastLanguage']);
    const previousLang = currentLang;
    currentLang = lastLanguage ?? 'ja';
    const { [blocksKey(currentLang)]: blocks = [] } = await browser.storage.local.get([blocksKey(currentLang)]);
    const stored = await readLanguage(currentLang);
    // Blocks marked here may not have reached storage yet.
    blocked = new Set([...blocks.map(asBlockKey), ...(currentLang === previousLang ? blocked : [])]);
    const data = migrate(stored);
    currentItems = itemsView(data);
    const byKey = Object.entries(keyItems(currentItems));
    return {
        lang: currentLang,
        words: Object.fromEntries(byKey.map(([key, ids]) => [key, currentItems[ids[0]]])),
        items: currentItems,
        options: Object.fromEntries(byKey.map(([key, ids]) => [key, ids.map(id => rewriteOption(currentItems[id]))])),
        settings: data?.settings ?? {},
    };
}


/** Calls `cb(vocab)` when what is displayed would change; schedule and count updates are ignored. */
export function onVocabChanged(cb) {
    browser.storage.onChanged.addListener(async (changes, area) => {
        if (area !== 'local') return;
        // Only future rewrites use them, so nothing is re-rendered.
        const blocks = changes[blocksKey(currentLang)];
        if (blocks) blocked = new Set(blocks.newValue ?? []);
        const langChanged = changes.lastLanguage
            && (changes.lastLanguage.newValue ?? 'ja') !== currentLang;
        // The store rewrites the stamp only when what is displayed changed.
        if (langChanged || changes[displayKey(currentLang)]) cb(await loadVocab());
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

const queueShown = (lang, item) => {
    const native = currentItems[item].native;
    const kanji = [...new Set(native)].filter(k => isKanji(k) && !kanjiSeenThisPage.has(k));
    kanji.forEach(k => kanjiSeenThisPage.add(k));
    if (!unsavedShown.has(lang)) unsavedShown.set(lang, new Map());
    unsavedShown.get(lang).set(item, { item, kanji });
};

const queueEvent = (lang, item, event, source) => {
    if (!unsavedEvents.has(lang)) unsavedEvents.set(lang, []);
    unsavedEvents.get(lang).push({ item, event, ts: isoLocal(), ...(source ? { source } : {}) });
};

/**
 * @param {string} lang
 * @param {{item: string, event: 'shown' | 'asked' | 'hard'}[]} events
 *   shown: seen for a second; counts views and, unless the word was asked about on this page,
 *     is a weak pass (`recognized`). A later `asked` the same day overrides it in the fold.
 *   asked: hovered long enough to read the tooltip. hard: "got it", said with the English showing.
 */
export function recordEvents(lang, events) {
    let queued = false;
    let urgent = false;
    startDay();
    events.forEach(({ item, event }) => {
        if (lang !== currentLang || !Object.hasOwn(currentItems, item)) return;
        const id = `${lang}:${item}`;
        if (event === 'shown') {
            if (shownThisPage.has(id)) return;
            shownThisPage.add(id);
            queueShown(lang, item);
            if (!askedThisPage.has(id)) queueEvent(lang, item, 'recognized');
        } else if (event === 'asked') {
            if (askedThisPage.has(id)) return;
            askedThisPage.add(id);
            queueEvent(lang, item, 'asked');
        } else if (event === 'hard') {
            queueEvent(lang, item, 'hard');
            urgent = true;
        } else {
            return;
        }
        queued = true;
    });
    if (urgent) flushEvents();
    else if (queued) scheduleFlush();
}

/** Whether the item was marked wrong in this sentence. */
export const isBlocked = (sentence, item) => blocked.has(blockKey(item, sentence));

/** "Wrong here": never use this word in this sentence again. Not a learning event. */
export function markWrongHere(lang, item, sentence, fromLlm) {
    if (lang !== currentLang || !Object.hasOwn(currentItems, item)) return Promise.resolve();
    const { native } = currentItems[item];
    blocked.add(blockKey(item, sentence));
    return browser.runtime.sendMessage({ type: 'MARK_BAD_REWRITE', lang, sentence, item, native, fromLlm })
        .catch(err => console.error('Failed to save a bad rewrite:', err));
}

/**
 * A reading for an item that has none, from a rewrite of its dictionary form. The store takes it
 * once two different sentences agree, so each item+sentence is sent once, as a hash.
 */
export function learnReading(lang, item, reading, sentence) {
    if (lang !== currentLang || !Object.hasOwn(currentItems, item) || currentItems[item].ruby) return;
    const from = String(hash53(sentence));
    const key = blockKey(item, sentence);
    if (readingsLearned.has(key)) return;
    readingsLearned.add(key);
    return browser.runtime.sendMessage({ type: 'LEARN_READING', lang, item, reading, sentence: from })
        .catch(err => console.error('Failed to save a reading:', err));
}

/** An answer on the review card: 'again' or 'good'. */
export function recordReview(lang, item, grade) {
    if (lang !== currentLang || !Object.hasOwn(currentItems, item) || !['again', 'good'].includes(grade)) return;
    queueEvent(lang, item, grade, 'lens-review');
    flushEvents();
}

/** Whether this tab may show a review card now (one per half hour across tabs). */
export const takeReviewSlot = async (now = Date.now()) =>
    Boolean((await browser.runtime.sendMessage({ type: 'REVIEW_SLOT', now }).catch(() => null))?.ok);
