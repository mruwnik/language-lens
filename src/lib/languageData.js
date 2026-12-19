import { defaultDictionaries } from './defaultDictionaries.js';
import { migrate, put, VERSION } from './items.js';

/** What a language's stored data is taken to be: until something is saved, its default dictionary. */
export const withDefaults = (lang, stored) => {
    if (stored) return migrate(stored);
    const defaults = defaultDictionaries[lang];
    if (defaults) return migrate({ words: defaults.words, settings: { ...defaults.settings } });
    return { version: VERSION, items: {}, settings: { voice: `${lang}-${lang.toUpperCase()}` } };
};

// What changes with every view and review is kept under each item's own key, so a flush
// writes (and storage.onChanged clones into every tab) a few small values, not the deck.
export const STATE_FIELDS = ['viewCount', 'kanjiViewCounts', 'queued', 'stability', 'difficulty', 'last_review',
    'due', 'reps', 'lapses', 'confirmed', 'retired', 'capped'];
const STATE = new Set(STATE_FIELDS);
export const stateKey = (lang, id) => `state:${lang}:${id}`;
// A stamp of what the language displays, written only when that changes; tabs listen for it.
export const displayKey = lang => `display:${lang}`;

/**
 * The stored entry with each item's state merged in. `states`: id -> the state as stored,
 * serialised, to tell later what changed.
 */
export const mergeStates = async (lang, entry) => {
    if (!entry?.items) return { entry, states: new Map() };
    const ids = Object.keys(entry.items);
    const got = ids.length ? await browser.storage.local.get(ids.map(id => stateKey(lang, id))) : {};
    const items = {};
    const states = new Map();
    ids.forEach(id => {
        const own = got[stateKey(lang, id)];
        if (own) states.set(id, JSON.stringify(own));
        put(items, id, { ...entry.items[id], ...own });
    });
    return { entry: { ...entry, items }, states };
};

/** The entry to store, without states, and each item's state. */
export const splitStates = data => {
    const items = {};
    const states = new Map();
    Object.entries(data.items).forEach(([id, item]) => {
        const rest = {};
        const own = {};
        Object.entries(item).forEach(([k, v]) => {
            if (v !== undefined) (STATE.has(k) ? own : rest)[k] = v;
        });
        put(items, id, rest);
        states.set(id, own);
    });
    const entry = { ...data, items };
    // Kept in the entry by an earlier layout; the stamp has its own key now.
    delete entry.display;
    return { entry, states };
};

/** A language's stored entry, items whole; undefined when nothing is stored. */
export const readLanguage = async lang => {
    const { [lang]: stored } = await browser.storage.local.get(lang);
    return (await mergeStates(lang, stored)).entry;
};

