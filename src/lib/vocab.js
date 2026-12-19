// The one place that reads vocabulary, decides which words are due and records learning
// events. A remote spaced-repetition backend would plug in here, behind the same functions.
import { debounce } from './utils.js';
import { isKanji } from './textProcessing.js';

const FLUSH_DELAY_MS = 1000;
const DISPLAY_FIELDS = ['native', 'ruby', 'useKanji'];

let currentLang = 'ja';
let currentWords = {};
const shownThisPage = new Set();
const kanjiSeenThisPage = new Set();
const unsavedShown = new Map(); // lang -> Map(key -> {key, kanji})

/** @returns {Promise<{lang: string, words: Object<string, object>, settings: object}>} */
export async function loadVocab() {
    const { lastLanguage } = await browser.storage.local.get(['lastLanguage']);
    currentLang = lastLanguage ?? 'ja';
    const { [currentLang]: data } = await browser.storage.local.get([currentLang]);
    const words = Object.fromEntries(
        Object.entries(data?.words ?? {}).filter(([, w]) => w && typeof w === 'object' && w.native)
    );
    currentWords = words;
    return { lang: currentLang, words, settings: data?.settings ?? {} };
}

/** Keys that may be shown now, most wanted first. Spaced repetition will decide this. */
export const eligibleKeys = ({ words }) => Object.keys(words)
    .sort((a, b) => (words[a].viewCount ?? 0) - (words[b].viewCount ?? 0) || (a < b ? -1 : a > b ? 1 : 0));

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

export async function flushEvents() {
    const batches = [...unsavedShown.entries()];
    unsavedShown.clear();
    await Promise.all(batches.map(([lang, shown]) =>
        browser.runtime.sendMessage({ type: 'RECORD_SHOWN', lang, shown: [...shown.values()] })
            .catch(err => console.error('Failed to save learning events:', err))));
}

const scheduleFlush = debounce(flushEvents, FLUSH_DELAY_MS);
// The debounce would otherwise drop the last second of views on navigation.
window.addEventListener('pagehide', () => flushEvents());
document.addEventListener('visibilitychange', () => {
    if (document.visibilityState === 'hidden') flushEvents();
});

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
        const native = lang === currentLang && Object.hasOwn(currentWords, key) ? currentWords[key].native : '';
        const kanji = [...new Set(native)].filter(k => isKanji(k) && !kanjiSeenThisPage.has(k));
        kanji.forEach(k => kanjiSeenThisPage.add(k));
        if (!unsavedShown.has(lang)) unsavedShown.set(lang, new Map());
        unsavedShown.get(lang).set(key, { key, kanji });
        queued = true;
    });
    if (queued) scheduleFlush();
}
