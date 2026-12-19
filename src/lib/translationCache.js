import { debounce } from './utils.js';

export const CACHE_MAX_SIZE = 1000;
export const CACHE_EXPIRY_MS = 5 * 24 * 60 * 60 * 1000;

const makeHash = str => {
    let hash = 0;
    for (let i = 0; i < str.length; i++) {
        hash = ((hash << 5) - hash) + str.charCodeAt(i);
        hash |= 0;
    }
    return hash.toString(36);
};

/**
 * Key for the LLM's rewrite of one sentence. Display variants are not part of it (rendering
 * is local), but each entry's translation is, so editing a word doesn't serve stale rewrites.
 */
export const rewriteKey = (text, candidates, grammarLevel, vocab = {}) => {
    const sig = candidates
        .map(c => `${c.key.toLowerCase()}@${c.start}=${vocab[c.key]?.native ?? ''}/${vocab[c.key]?.ruby ?? ''}`)
        .sort()
        .join(',');
    return `${makeHash(text)}:${makeHash(sig)}:${grammarLevel}`;
};

let cache = {};
const pending = new Map();

export async function loadCache() {
    try {
        const { translationCache } = await browser.storage.local.get('translationCache');
        cache = translationCache ?? {};
        cleanupCache();
    } catch (err) {
        console.error('Failed to load rewrite cache:', err);
        cache = {};
    }
}

export const saveCache = debounce(async () => {
    try {
        await browser.storage.local.set({ translationCache: cache });
    } catch (err) {
        console.error('Failed to save rewrite cache:', err);
    }
}, 1000);

const isValid = (entry, now) =>
    Array.isArray(entry?.segments) && now - entry.timestamp < CACHE_EXPIRY_MS;

export const cleanupCache = () => {
    const now = Date.now();
    const entries = Object.entries(cache)
        .filter(([, entry]) => isValid(entry, now))
        .sort((a, b) => b[1].timestamp - a[1].timestamp)
        .slice(0, CACHE_MAX_SIZE);
    if (entries.length < Object.keys(cache).length) {
        cache = Object.fromEntries(entries);
        saveCache();
    }
};

export const getRewrite = key => (isValid(cache[key], Date.now()) ? cache[key].segments : null);

export const setRewrite = (key, segments) => {
    cache[key] = { segments, timestamp: Date.now() };
    if (Object.keys(cache).length > CACHE_MAX_SIZE) cleanupCache();
    saveCache();
    settlePending(key, segments);
};

/** Returns true if the caller now owns the request for `key` and must settle it. */
export const claimPending = key => {
    if (pending.has(key)) return false;
    let resolve;
    const promise = new Promise(res => { resolve = res; });
    pending.set(key, { promise, resolve });
    return true;
};

export const getPending = key => pending.get(key)?.promise;

/** `segments` of null means "no LLM rewrite, replace locally". */
export const settlePending = (key, segments) => {
    const entry = pending.get(key);
    if (!entry) return;
    pending.delete(key);
    entry.resolve(segments);
};
