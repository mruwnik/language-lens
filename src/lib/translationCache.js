import { PROMPT_VERSION } from './rewrite.js';

export const CACHE_MAX_SIZE = 1000;
export const CACHE_EXPIRY_MS = 5 * 24 * 60 * 60 * 1000;
// One storage key per entry: every tab's storage.onChanged listener receives the changed
// values, so writing the whole cache under one key would clone it into every tab each save.
const PREFIX = 'rw:';
// The keys in use: listing storage means reading all of it, deck and outbox included.
const INDEX_KEY = 'rwIndex';
const SAVE_DELAY_MS = 1000;

const makeHash = str => {
    let hash = 0;
    for (let i = 0; i < str.length; i++) {
        hash = ((hash << 5) - hash) + str.charCodeAt(i);
        hash |= 0;
    }
    return hash.toString(36);
};

/**
 * Identity of the LLM's rewrite of one sentence. Display variants are not part of it (rendering
 * is local), but the words offered for each candidate are, so editing a word doesn't serve stale
 * rewrites; so are the language, since ja and zh share strings like 学校, and the prompt version
 * and model, so changing either doesn't serve rewrites made under the old ones.
 * `vocab`: key -> [{item, native, ruby?, gloss?}]; `model`: "provider/model".
 */
export const rewriteKey = (text, candidates, grammarLevel, vocab = {}, lang, model) => {
    const sig = candidates
        .map(c => {
            const options = (Object.hasOwn(vocab, c.key) ? vocab[c.key] : [])
                .filter(o => !c.items || c.items.includes(o.item))
                .map(o => [o.item, o.native, o.ruby ?? '', o.gloss ?? ''].join('/'))
                // Ranks change with every review; what the model is offered doesn't.
                .sort();
            return `${c.key.toLowerCase()}@${c.start}=${options.join('|')}`;
        })
        .sort()
        .join(',');
    return JSON.stringify([text, sig, grammarLevel, lang, PROMPT_VERSION, model]);
};

// Stored under a short hash; the full key is kept in the entry because pages choose the
// text, and the hash is easy to collide on purpose.
const storageKey = key => PREFIX + makeHash(key);

const cache = new Map(); // storage key -> {key, segments, timestamp}
const pending = new Map();
const dirty = new Set();
const evicted = new Set();
let loading = null;
let indexChanged = false;

const isValid = (entry, now) =>
    typeof entry?.key === 'string' && Array.isArray(entry.segments) && now - entry.timestamp < CACHE_EXPIRY_MS;

/** Loads once per background lifetime; callers await it before reading. */
export const loadCache = () => (loading ??= (async () => {
    try {
        const { [INDEX_KEY]: index } = await browser.storage.local.get(INDEX_KEY);
        const all = Array.isArray(index)
            ? (index.length ? await browser.storage.local.get(index) : {})
            : await browser.storage.local.get(null);
        Object.entries(all).forEach(([k, entry]) => {
            // Entries set before loading finished are newer.
            if (k.startsWith(PREFIX) && !cache.has(k)) cache.set(k, entry);
        });
        if ('translationCache' in all) await browser.storage.local.remove('translationCache');
        if (!Array.isArray(index)) indexChanged = true;
        cleanupCache();
        if (indexChanged) scheduleSave();
    } catch (err) {
        console.error('Failed to load rewrite cache:', err);
    }
})());

let saveTimer = null;
const scheduleSave = () => {
    saveTimer ??= setTimeout(async () => {
        saveTimer = null;
        const writes = Object.fromEntries([...dirty].filter(k => cache.has(k)).map(k => [k, cache.get(k)]));
        if (indexChanged) writes[INDEX_KEY] = [...cache.keys()];
        const removals = [...evicted];
        dirty.clear();
        evicted.clear();
        indexChanged = false;
        try {
            if (removals.length) await browser.storage.local.remove(removals);
            if (Object.keys(writes).length) await browser.storage.local.set(writes);
        } catch (err) {
            console.error('Failed to save rewrite cache:', err);
        }
    }, SAVE_DELAY_MS);
};

const evict = k => {
    indexChanged ||= cache.has(k);
    cache.delete(k);
    dirty.delete(k);
    evicted.add(k);
};

const cleanupCache = () => {
    const now = Date.now();
    [...cache].filter(([, entry]) => !isValid(entry, now)).forEach(([k]) => evict(k));
    [...cache]
        .sort((a, b) => b[1].timestamp - a[1].timestamp)
        .slice(CACHE_MAX_SIZE)
        .forEach(([k]) => evict(k));
    if (evicted.size) scheduleSave();
};

export const getRewrite = key => {
    const entry = cache.get(storageKey(key));
    return isValid(entry, Date.now()) && entry.key === key ? entry.segments : null;
};

export const setRewrite = (key, segments) => {
    const k = storageKey(key);
    indexChanged ||= !cache.has(k);
    cache.set(k, { key, segments, timestamp: Date.now() });
    evicted.delete(k);
    dirty.add(k);
    if (cache.size > CACHE_MAX_SIZE) cleanupCache();
    scheduleSave();
    settlePending(key, segments);
};

/**
 * Returns true if `who` now owns the request for `key` and must settle it. Either way `who`
 * wants the result until `unwant`; nobody wanting it means its call may be dropped.
 */
export const claimPending = (key, who) => {
    const entry = pending.get(key);
    if (entry) {
        entry.wanters.add(who);
        return false;
    }
    let resolve;
    const promise = new Promise(res => { resolve = res; });
    pending.set(key, { promise, resolve, wanters: new Set([who]) });
    return true;
};

export const getPending = key => pending.get(key)?.promise;

export const unwant = (key, who) => pending.get(key)?.wanters.delete(who);

export const isWanted = key => Boolean(pending.get(key)?.wanters.size);

/** `segments` of null means "no LLM rewrite, replace locally". */
export const settlePending = (key, segments) => {
    const entry = pending.get(key);
    if (!entry) return;
    pending.delete(key);
    entry.resolve(segments);
};
