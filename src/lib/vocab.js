// The one place that reads vocabulary and records learning events. A remote
// spaced-repetition backend would plug in here, behind the same three functions.
import { debounce } from './utils.js';
import { isKanji } from './textProcessing.js';

export const MIN_KANJI_VIEW_COUNT = 35;
const FLUSH_DELAY_MS = 1000;
const DISPLAY_FIELDS = ['native', 'ruby', 'useKanji'];

let currentLang = 'ja';
const shownThisPage = new Set();
const kanjiSeenThisPage = new Set();
const unsavedShown = new Map(); // lang -> Set(key)

/** @returns {Promise<{lang: string, words: Object<string, object>, settings: object}>} */
export async function loadVocab() {
    const { lastLanguage } = await browser.storage.local.get(['lastLanguage']);
    currentLang = lastLanguage ?? 'ja';
    const { [currentLang]: data } = await browser.storage.local.get([currentLang]);
    const words = Object.fromEntries(
        Object.entries(data?.words ?? {}).filter(([, w]) => w && typeof w === 'object' && w.native)
    );
    return { lang: currentLang, words, settings: data?.settings ?? {} };
}

const displaySignature = data => JSON.stringify([
    data?.settings ?? {},
    Object.entries(data?.words ?? {})
        .map(([key, w]) => [key, ...DISPLAY_FIELDS.map(f => w?.[f] ?? null)])
        .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)),
]);

/** Calls `cb(vocab)` when what is displayed would change; learning-count updates are ignored. */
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

const applyShown = word => {
    word.viewCount = (word.viewCount ?? 0) + 1;
    if (word.ruby && word.viewCount > MIN_KANJI_VIEW_COUNT && word.useKanji === undefined) {
        word.useKanji = true;
    }
    [...(word.native ?? '')].filter(isKanji).forEach(kanji => {
        if (kanjiSeenThisPage.has(kanji)) return;
        kanjiSeenThisPage.add(kanji);
        word.kanjiViewCounts = word.kanjiViewCounts ?? {};
        word.kanjiViewCounts[kanji] = (word.kanjiViewCounts[kanji] ?? 0) + 1;
    });
};

export async function flushEvents() {
    const batches = [...unsavedShown.entries()];
    unsavedShown.clear();
    for (const [lang, keys] of batches) {
        try {
            // Re-read so edits made elsewhere (popup, other tabs) since load are kept.
            const { [lang]: data } = await browser.storage.local.get([lang]);
            if (!data?.words) continue;
            const byLower = new Map(Object.keys(data.words).map(k => [k.toLowerCase(), k]));
            let changed = false;
            keys.forEach(key => {
                const stored = key in data.words ? key : byLower.get(key.toLowerCase());
                if (!stored) return;
                applyShown(data.words[stored]);
                changed = true;
            });
            if (changed) await browser.storage.local.set({ [lang]: data });
        } catch (err) {
            console.error('Failed to save learning events:', err);
        }
    }
}

const scheduleFlush = debounce(flushEvents, FLUSH_DELAY_MS);

/**
 * @param {string} lang
 * @param {{key: string, event: 'shown' | 'hovered' | 'spoken'}[]} events
 * Local storage only counts 'shown', at most once per word per page.
 */
export function recordEvents(lang, events) {
    let queued = false;
    events.forEach(({ key, event }) => {
        const id = `${lang}:${key}`;
        if (event !== 'shown' || shownThisPage.has(id)) return;
        shownThisPage.add(id);
        if (!unsavedShown.has(lang)) unsavedShown.set(lang, new Set());
        unsavedShown.get(lang).add(key);
        queued = true;
    });
    if (queued) scheduleFlush();
}
