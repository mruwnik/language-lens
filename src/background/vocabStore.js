// The only writer of vocabulary data. Tabs and the popup each read-modify-write a whole
// language entry, so without one serialised writer their updates overwrite each other.
import { withDefaults } from '../lib/languageData.js';

export const MIN_KANJI_VIEW_COUNT = 35;

let queue = Promise.resolve();
const serially = fn => {
    const run = queue.then(fn);
    queue = run.catch(() => {});
    return run;
};

/** `change(data)` returns the new data, or null to leave storage untouched. */
const write = (lang, change) => serially(async () => {
    const { [lang]: stored } = await browser.storage.local.get([lang]);
    const data = change(stored);
    if (data) await browser.storage.local.set({ [lang]: data });
    return data ?? stored;
});

/**
 * Popup edits. `words`: {key: null (delete) | word}; a word that exists keeps its counts and
 * gets the other fields merged in, unless `onlyNew`. `settings` are merged in.
 */
export const updateVocab = (lang, { words = {}, settings = {}, onlyNew = false } = {}) => write(lang, stored => {
    const data = withDefaults(lang, stored);
    const merged = new Map(Object.entries(data.words ?? {}));
    Object.entries(words).forEach(([key, word]) => {
        const existing = merged.get(key);
        if (word === null) merged.delete(key);
        else if (!existing) merged.set(key, word);
        else if (!onlyNew) {
            const { viewCount, kanjiViewCounts, ...fields } = word;
            merged.set(key, { ...existing, ...fields });
        }
    });
    return { ...data, words: Object.fromEntries(merged), settings: { ...data.settings, ...settings } };
});

const applyShown = (word, kanji) => {
    word.viewCount = (word.viewCount ?? 0) + 1;
    if (word.ruby && word.viewCount > MIN_KANJI_VIEW_COUNT && word.useKanji === undefined) {
        word.useKanji = true;
    }
    kanji.filter(k => typeof k === 'string' && (word.native ?? '').includes(k)).forEach(k => {
        word.kanjiViewCounts = word.kanjiViewCounts ?? {};
        word.kanjiViewCounts[k] = (word.kanjiViewCounts[k] ?? 0) + 1;
    });
};

/** `shown`: [{key, kanji}] where `kanji` are the ones the page had not counted yet. */
export const recordShown = (lang, shown = []) => write(lang, data => {
    if (!data?.words) return null;
    const byLower = new Map(Object.keys(data.words).map(k => [k.toLowerCase(), k]));
    let changed = false;
    shown.forEach(({ key, kanji = [] }) => {
        const stored = Object.hasOwn(data.words, key) ? key : byLower.get(String(key).toLowerCase());
        if (!stored) return;
        applyShown(data.words[stored], kanji);
        changed = true;
    });
    return changed ? data : null;
});

/** Returns undefined for messages that are not about vocabulary. */
export const handleVocabMessage = message => {
    switch (message?.type) {
        case 'RECORD_SHOWN':
            return recordShown(message.lang, message.shown).then(() => ({}));
        case 'UPDATE_VOCAB':
            return updateVocab(message.lang, message.update).then(data => ({ data }));
        default:
            return undefined;
    }
};
