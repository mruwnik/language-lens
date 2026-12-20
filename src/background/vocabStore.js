// The only writer of vocabulary data. Tabs, the popup and sync each read-modify-write a whole
// language entry, so without one serialised writer their updates overwrite each other.
//
// Storage per language: `[lang]` holds {version, items, settings} (see items.js) and
// `outbox:<lang>` the learning events and explicit edits not yet accepted by the server.
// An item's schedule is fold(its outbox events, item.base): base is the server's state once
// synced, otherwise empty, so standalone the outbox is the item's whole history.
import { withDefaults, mergeStates, splitStates, stateKey, displayKey } from '../lib/languageData.js';
import { fold, localDay, isoLocal } from '../lib/fsrs.js';
import { blockKey, asBlockKey, hash53, front, newItem, put, setKanjiOverride, wordsView, displayStamp } from '../lib/items.js';

// The outbox is stored a day per key, listed in `outboxDays:<lang>`: storage.onChanged clones
// every written value into every tab, so a flush should write only the day it adds to.
const legacyOutboxKey = lang => `outbox:${lang}`;
const daysKey = lang => `outboxDays:${lang}`;
const shardKey = (lang, day) => `outbox:${lang}:${day}`;
// Standalone, the outbox only grows; past this, its oldest whole days are folded into bases.
export const MAX_OUTBOX = 20000;
const FLAG_EVENTS = new Set(['retire', 'restore']);

export const uuid = () => {
    if (globalThis.crypto?.randomUUID) return crypto.randomUUID();
    const b = crypto.getRandomValues(new Uint8Array(16));
    b[6] = (b[6] & 0x0f) | 0x40;
    b[8] = (b[8] & 0x3f) | 0x80;
    const h = [...b].map(x => x.toString(16).padStart(2, '0')).join('');
    return `${h.slice(0, 8)}-${h.slice(8, 12)}-${h.slice(12, 16)}-${h.slice(16, 20)}-${h.slice(20)}`;
};

let queue = Promise.resolve();
const serially = fn => {
    const run = queue.then(fn);
    queue = run.catch(() => {});
    return run;
};

/**
 * `change({data, outbox})` mutates them and returns true to save, false to leave storage
 * untouched. `data` is null when nothing is stored, unless `defaults`.
 */
const byDay = outbox => {
    const days = new Map();
    outbox.forEach(e => {
        const day = localDay(e.ts);
        if (!days.has(day)) days.set(day, []);
        days.get(day).push(e);
    });
    return days;
};

/** The outbox in day order, with what each stored day held, to write back only changed days. */
const loadOutbox = async (lang, stored) => {
    const days = stored[daysKey(lang)] ?? [];
    const shards = days.length ? await browser.storage.local.get(days.map(d => shardKey(lang, d))) : {};
    const outbox = days.flatMap(d => shards[shardKey(lang, d)] ?? []);
    const legacy = stored[legacyOutboxKey(lang)];
    if (Array.isArray(legacy)) {
        const ids = new Set(outbox.map(e => e.id));
        outbox.push(...legacy.filter(e => !ids.has(e.id)));
    }
    const before = new Map(days.map(d => [d, JSON.stringify(shards[shardKey(lang, d)] ?? [])]));
    return { outbox, before, legacy: Array.isArray(legacy) };
};

/** The outbox's changed days, and the days it no longer has. */
const outboxChanges = (lang, { outbox, before, legacy }, update) => {
    const now = byDay(outbox);
    const days = [...now.keys()].sort();
    now.forEach((entries, day) => {
        if (before.get(day) !== JSON.stringify(entries)) update[shardKey(lang, day)] = entries;
    });
    if (days.join() !== [...before.keys()].join()) update[daysKey(lang)] = days;
    const gone = [...before.keys()].filter(d => !now.has(d)).map(d => shardKey(lang, d));
    if (legacy) gone.push(legacyOutboxKey(lang));
    return gone;
};

/** The entry when it changed, each changed item state, and the display stamp when it changed. */
const dataChanges = (lang, data, { stored, entryBefore, states }, update) => {
    const { entry, states: now } = splitStates(data);
    if (JSON.stringify(entry) !== entryBefore) update[lang] = entry;
    now.forEach((own, id) => {
        if (states.get(id) !== JSON.stringify(own)) update[stateKey(lang, id)] = own;
    });
    const stamp = displayStamp(data);
    if (stamp !== stored[displayKey(lang)]) update[displayKey(lang)] = stamp;
    return [...states.keys()].filter(id => !now.has(id)).map(id => stateKey(lang, id));
};

const readStored = async lang => {
    const stored = await browser.storage.local.get([lang, daysKey(lang), legacyOutboxKey(lang), displayKey(lang), 'syncSettings']);
    // Serialised now: changes mutate the items, which share arrays with what was read.
    const entryBefore = JSON.stringify(stored[lang] ?? null);
    const { entry, states } = await mergeStates(lang, stored[lang]);
    return { stored, entry, entryBefore, states };
};

const write = (lang, change, { defaults = false } = {}) => serially(async () => {
    const read = await readStored(lang);
    const loaded = await loadOutbox(lang, read.stored);
    const state = { data: read.entry || defaults ? withDefaults(lang, read.entry) : null, outbox: loaded.outbox };
    if (await change(state)) {
        // Syncing drains the outbox; compacting would drop events the server hasn't had.
        if (!read.stored.syncSettings?.enabled) compact(state);
        const update = {};
        const gone = outboxChanges(lang, { ...loaded, outbox: state.outbox }, update);
        if (state.data) gone.push(...dataChanges(lang, state.data, read, update));
        if (Object.keys(update).length) await browser.storage.local.set(update);
        // Removed only once what replaces them is written.
        if (gone.length) await browser.storage.local.remove(gone);
    }
    return state;
});

/** Reads without the writer, for callers that only look. */
export const readLang = async lang => {
    const read = await readStored(lang);
    const { outbox } = await loadOutbox(lang, read.stored);
    return { data: read.entry ? withDefaults(lang, read.entry) : null, outbox };
};

/** Events by item, in outbox order; grouped once, since a sync touches most items. */
const eventsByItem = outbox => {
    const byItem = new Map();
    outbox.forEach(e => {
        if (!e.event) return;
        if (!byItem.has(e.item)) byItem.set(e.item, []);
        byItem.get(e.item).push(e);
    });
    return byItem;
};

export const refold = (data, outbox, ids) => {
    const byItem = eventsByItem(outbox);
    ids.forEach(id => {
        const item = Object.hasOwn(data.items, id) && data.items[id];
        if (item) Object.assign(item, fold(byItem.get(id) ?? [], item.base));
    });
};

const compact = ({ data, outbox }) => {
    if (!data || outbox.length <= MAX_OUTBOX) return;
    const sorted = [...outbox].sort((a, b) => Date.parse(a.ts) - Date.parse(b.ts));
    const cutDay = localDay(sorted[sorted.length - MAX_OUTBOX].ts);
    const old = sorted.filter(e => localDay(e.ts) < cutDay);
    const oldIds = new Set(old.map(e => e.id));
    eventsByItem(old).forEach((events, id) => {
        const item = Object.hasOwn(data.items, id) && data.items[id];
        if (item) item.base = fold(events, item.base);
    });
    const kept = outbox.filter(e => !oldIds.has(e.id));
    outbox.splice(0, outbox.length, ...kept);
};

// Active items first: a retired one can still hold the key.
const itemWithKey = (items, key) => {
    const lower = String(key).toLowerCase();
    const ids = Object.keys(items).sort((a, b) => Number(items[a].retired) - Number(items[b].retired));
    return ids.find(id => items[id].keys.includes(key))
        ?? ids.find(id => items[id].keys.some(k => k.toLowerCase() === lower));
};

const edit = (outbox, entry, source = 'lens-edit') => {
    outbox.push({ id: uuid(), ts: isoLocal(), source, ...entry });
};

/** The id `native` read as `reading` has, or would get: the bare front unless taken by another reading. */
export const idFor = (items, native, reading, tag) => {
    const same = id => (items[id].reading ?? '') === (reading ?? '');
    if (!Object.hasOwn(items, native) || same(native)) return native;
    return `${native}#${reading || tag}`;
};

const removeKey = (data, outbox, id, key) => {
    const item = data.items[id];
    item.keys = item.keys.filter(k => k !== key);
    if (item.synced) edit(outbox, { item: id, keys: item.keys });
    if (!item.keys.length) edit(outbox, { item: id, event: 'retire' });
};

const addKey = (data, outbox, key, word) => {
    const reading = word.ruby || undefined;
    const id = idFor(data.items, word.native, reading, key);
    let item = Object.hasOwn(data.items, id) && data.items[id];
    if (!item) {
        item = put(data.items, id, newItem({ keys: [key], reading }))[id];
        if (Number.isFinite(word.viewCount)) item.viewCount = word.viewCount;
        if (word.kanjiViewCounts) item.kanjiViewCounts = word.kanjiViewCounts;
    } else if (!item.keys.includes(key)) {
        item.keys.push(key);
        if (item.synced) edit(outbox, { item: id, keys: item.keys });
    }
    if (item.retired) edit(outbox, { item: id, event: 'restore' });
    setKanjiOverride(item, word.useKanji);
    return id;
};

const withView = ({ data }) => data && { ...data, words: wordsView(data, { withRetired: true }) };

/**
 * Popup edits, in English keys. `retire`: {itemId: true | false} retires or restores.
 * `words`: {key: null (remove) | {native, ruby, useKanji}}. A
 * removed key's item is retired once it has no keys left, keeping its history; adding it back
 * restores it. Existing keys are patched unless `onlyNew`. `settings` are merged in.
 */
export const updateVocab = (lang, { words = {}, settings = {}, onlyNew = false, retire = {} } = {}) => write(lang, ({ data, outbox }) => {
    const touched = new Set();
    Object.entries(retire).forEach(([id, retired]) => {
        if (!Object.hasOwn(data.items, id) || Boolean(data.items[id].retired) === Boolean(retired)) return;
        edit(outbox, { item: id, event: retired ? 'retire' : 'restore' });
        touched.add(id);
    });
    Object.entries(words).forEach(([key, word]) => {
        const id = itemWithKey(data.items, key);
        const current = id && data.items[id];
        if (word === null) {
            if (current) {
                removeKey(data, outbox, id, key);
                touched.add(id);
            }
            return;
        }
        if (!word || typeof word.native !== 'string' || !word.native) return;
        if (current && !current.retired) {
            if (onlyNew) return;
            if (word.native !== front(id)) {
                removeKey(data, outbox, id, key);
                touched.add(id);
                touched.add(addKey(data, outbox, key, word));
                return;
            }
            const reading = word.ruby || undefined;
            if (reading !== current.reading) {
                if (reading) current.reading = reading;
                else delete current.reading;
                if (current.synced) edit(outbox, { item: id, reading: reading ?? '' });
            }
            setKanjiOverride(current, word.useKanji);
            return;
        }
        touched.add(addKey(data, outbox, key, word));
    });
    refold(data, outbox, touched);
    data.settings = { ...data.settings, ...settings };
    return true;
}, { defaults: true }).then(withView);

/** `shown`: [{item, kanji}] where `kanji` are the ones the page had not counted yet. */
export const recordShown = (lang, shown = []) => write(lang, ({ data }) => {
    if (!data) return false;
    let changed = false;
    shown.forEach(({ item: id, kanji = [] }) => {
        if (typeof id !== 'string' || !Object.hasOwn(data.items, id)) return;
        const item = data.items[id];
        item.viewCount = (item.viewCount ?? 0) + 1;
        kanji.filter(k => typeof k === 'string' && front(id).includes(k)).forEach(k => {
            item.kanjiViewCounts = item.kanjiViewCounts ?? {};
            item.kanjiViewCounts[k] = (item.kanjiViewCounts[k] ?? 0) + 1;
        });
        changed = true;
    });
    return changed;
});

/**
 * Learning events from pages: [{item, event, ts, note?}]. A repeat of an event already queued
 * for the item that day changes nothing (the day has one verdict), so it isn't queued.
 */
// Sources pages may set; the server budgets only "lens".
const PAGE_SOURCES = new Set(['lens', 'lens-review']);

export const recordEvents = (lang, events = []) => write(lang, ({ data, outbox }) => {
    if (!data) return false;
    const touched = new Set();
    events.forEach(({ item: id, event, ts, note, source: asked }) => {
        const source = PAGE_SOURCES.has(asked) ? asked : 'lens';
        const item = Object.hasOwn(data.items, id) && data.items[id];
        if (!item || typeof event !== 'string' || typeof ts !== 'string' || Number.isNaN(Date.parse(ts))) return;
        const day = localDay(ts);
        if (!FLAG_EVENTS.has(event)) {
            // Kept on the item, since the outbox empties on every sync.
            if (item.queued?.[event] === day) return;
            item.queued = { ...item.queued, [event]: day };
        }
        if (note) item.note = note;
        outbox.push({
            id: uuid(), ts, item: id, event, source,
            ...(item.reading ? { reading: item.reading } : {}),
            ...(note ? { note } : {}),
        });
        touched.add(id);
    });
    refold(data, outbox, touched);
    return touched.size > 0;
}).then(({ outbox }) => ({ queued: outbox.length }));

const STATE_FIELDS = ['stability', 'difficulty', 'last_review', 'due', 'reps', 'lapses', 'confirmed', 'retired', 'capped'];
const SERVER_FIELDS = ['gloss', 'note', 'kind', 'level'];

/** Moves a local item, and its queued entries, to an id the server doesn't use for another word. */
const rename = (data, outbox, from, to) => {
    outbox.forEach(e => {
        if (e.item === from) e.item = to;
    });
    if (!Object.hasOwn(data.items, from)) return;
    const moving = data.items[from];
    delete data.items[from];
    if (Object.hasOwn(data.items, to)) {
        const into = data.items[to];
        const added = moving.keys.filter(k => !into.keys.includes(k));
        into.keys = [...into.keys, ...added];
        if (into.synced && added.length) outbox.push({ id: uuid(), ts: isoLocal(), item: to, keys: into.keys, source: 'lens' });
    } else {
        put(data.items, to, { ...moving, synced: false });
    }
};

const tagFor = (item, id) => item?.reading || item?.keys?.[0] || 'word';

// What creating an item sends; a creation refused for good waits until this changes.
const creationSignature = item => JSON.stringify([item.reading ?? null, item.gloss ?? null, item.keys, item.kind ?? 'word']);

/** An unsynced item whose creation the server refused as it stands; its events wait with it. */
export const isRefused = item => !item.synced && item.refused !== undefined && item.refused === creationSignature(item);

/**
 * Queued field entries the server hasn't had yet, applied over an adopted item the way the
 * server will: explicit edits replace, automatic ones fill empty fields and add keys.
 */
const reapplyEdits = (item, outbox, id) => outbox
    .filter(e => e.item === id && !e.event)
    .forEach(e => {
        const explicit = e.source !== 'lens';
        if (Array.isArray(e.keys)) item.keys = explicit ? [...e.keys] : [...new Set([...item.keys, ...e.keys])];
        ['reading', 'gloss'].forEach(f => {
            if (e[f] != null && (explicit || !item[f])) item[f] = e[f];
        });
    });

/** What to do with a rejected entry; returns true to keep it queued. */
const handleRejection = (data, outbox, rejection) => {
    const { item: id, error } = rejection;
    const local = Object.hasOwn(data.items, id ?? '') ? data.items[id] : null;
    if (error === 'budget') {
        // Budget limits automatic introductions; words the user chose go in as explicit edits.
        if (local && !local.synced && local.origin !== 'auto') local.createAsEdit = true;
        return true;
    }
    if (error === 'conflict' && local?.synced && rejection.server) {
        // The server's reading of the same word was corrected since these were queued.
        outbox.forEach(e => {
            if (e.item === id && e.reading) e.reading = rejection.server;
        });
        return true;
    }
    if (error === 'conflict' || error === 'ambiguous') {
        const reading = local?.reading ?? '';
        const match = (rejection.candidates ?? []).find(c =>
            Object.hasOwn(data.items, c) && c !== id && (data.items[c].reading ?? '') === reading);
        const to = match ?? `${front(id)}#${tagFor(local, id)}`;
        if (to !== id) {
            rename(data, outbox, id, to);
            return true;
        }
    }
    console.error('Sync rejected an entry; dropping it:', rejection);
    return false;
};

/**
 * Adopts server items: their fields and state replace the local ones and queued events are
 * refolded on top. A local item not yet synced that turns out to mean another word than the
 * server's item of the same id moves to a tagged id; one that is the same word joins it.
 */
const adopt = (data, outbox, serverItem) => {
    const id = serverItem.item;
    let local = Object.hasOwn(data.items, id) ? data.items[id] : null;
    if (local && !local.synced && local.reading && serverItem.reading && local.reading !== serverItem.reading) {
        rename(data, outbox, id, `${front(id)}#${local.reading}`);
        local = null;
    }
    const item = local ?? put(data.items, id, newItem({ origin: 'server' }))[id];
    const extraKeys = (item.keys ?? []).filter(k => !(serverItem.keys ?? []).includes(k));
    if (!item.synced && extraKeys.length) {
        // Automatic, so the server adds them to its keys rather than replacing those.
        outbox.push({ id: uuid(), ts: isoLocal(), item: id, keys: [...serverItem.keys, ...extraKeys], source: 'lens' });
    }
    item.keys = [...(serverItem.keys ?? []), ...(item.synced ? [] : extraKeys)];
    if (serverItem.reading) item.reading = serverItem.reading;
    else delete item.reading;
    SERVER_FIELDS.forEach(f => {
        if (serverItem[f] != null) item[f] = serverItem[f];
    });
    item.base = Object.fromEntries(STATE_FIELDS.map(f => [f, serverItem[f] ?? null]));
    reapplyEdits(item, outbox, id);
    item.synced = true;
    delete item.createAsEdit;
    delete item.refused;
    item.seq = serverItem.seq;
    return id;
};

/**
 * Applies a /learn/sync response. `sent`: outbox ids in the request, which leave the outbox
 * unless kept by a rejection; `created`: ids of the creation entries sent. `sync`: {server,
 * deck, cursor, config} to remember.
 */
export const applySync = (lang, { sent = [], created = [], response, sync, reset = false }) => write(lang, ({ data, outbox }) => {
    if (reset) Object.values(data.items).forEach(item => { item.synced = false; });
    const kept = new Set();
    const touched = new Set();
    const creations = new Set(created);
    const refused = new Set();
    (response.rejected ?? []).forEach(rejection => {
        if (handleRejection(data, outbox, rejection)) {
            if (rejection.id) kept.add(rejection.id);
        } else if (creations.has(rejection.id) && Object.hasOwn(data.items, rejection.item ?? '')) {
            const item = data.items[rejection.item];
            item.refused = creationSignature(item);
            refused.add(rejection.item);
        }
        touched.add(rejection.item);
    });
    // Events sent alongside a refused creation wait with it.
    outbox.forEach(e => {
        if (refused.has(e.item)) kept.add(e.id);
    });
    const acked = new Set(sent.filter(id => !kept.has(id)));
    const remaining = outbox.filter(e => !acked.has(e.id));
    outbox.splice(0, outbox.length, ...remaining);
    (response.items ?? []).forEach(serverItem => touched.add(adopt(data, outbox, serverItem)));
    outbox.forEach(e => touched.add(e.item));
    refold(data, outbox, [...touched].filter(id => typeof id === 'string'));
    data.sync = { ...sync, at: new Date().toISOString() };
    return true;
}, { defaults: true }).then(({ data, outbox }) => ({
    // Renamed or escalated entries can go again at once.
    retry: (response.rejected ?? []).some(r => ['conflict', 'ambiguous'].includes(r.error)
        || (r.error === 'budget' && data.items[r.item]?.createAsEdit && !data.items[r.item].synced)),
    data,
    outbox,
}));

let onRecorded = () => {};
/** Lets sync start early once enough events queue up. */
export const onEventsRecorded = cb => {
    onRecorded = cb;
};

export const pendingReadingsKey = lang => `pendingReadings:${lang}`;
const MAX_PENDING_READINGS = 500;
const MAX_SENTENCE_ID = 64;

/**
 * Fills a missing reading once two different sentences (`sentence` is the page's hash of one)
 * gave the same one, so one page's prompt injection can't set it. Sent as automatic ("lens"),
 * which the server only uses to fill an empty field; an item not on the server yet takes it
 * with its creation.
 */
export const learnReading = async (lang, id, reading, sentence) => {
    if (typeof reading !== 'string' || !reading || typeof sentence !== 'string' || !sentence || sentence.length > MAX_SENTENCE_ID) return;
    const agreed = await serially(async () => {
        const key = pendingReadingsKey(lang);
        const { [key]: pending = [] } = await browser.storage.local.get([key]);
        const mine = pending.find(p => p.item === id);
        const sentences = [...new Set([...(mine?.reading === reading ? mine.sentences : []), sentence])];
        const others = pending.filter(p => p !== mine);
        const kept = sentences.length >= 2 ? others : [...others, { item: id, reading, sentences }];
        await browser.storage.local.set({ [key]: kept.slice(-MAX_PENDING_READINGS) });
        return sentences.length >= 2;
    });
    if (!agreed) return;
    await write(lang, ({ data, outbox }) => {
        if (!data || !Object.hasOwn(data.items, id) || data.items[id].reading) return false;
        data.items[id].reading = reading;
        if (data.items[id].synced) outbox.push({ id: uuid(), ts: isoLocal(), item: id, reading, source: 'lens' });
        return true;
    });
};

export const blocksKey = lang => `rewriteBlocks:${lang}`;
export const BAD_REWRITES_KEY = 'badRewrites';
export const MAX_BAD_REWRITES = 200;
export const MAX_BLOCKS = 1000;
const LOGGED_CHARS = 200;

/**
 * "Wrong here": the item's word was wrong in this sentence, not wrong as such. The pair is
 * blocked (a fresh rewrite would likely repeat it) and logged for prompt tuning; the newest
 * MAX_BLOCKS blocks are kept, by sentence hash, and the log keeps only the start of a sentence.
 */
// Only items of the deck, so a page can't grow these with made-up ones.
export const markBadRewrite = (lang, { sentence, item, fromLlm }) => serially(async () => {
    const { data } = await readLang(lang);
    if (typeof sentence !== 'string' || !data || !Object.hasOwn(data.items, item)) return;
    const native = front(item);
    const key = blocksKey(lang);
    const stored = await browser.storage.local.get([key, BAD_REWRITES_KEY, 'llmProvider', 'llmModel']);
    const blocks = new Set((stored[key] ?? []).map(asBlockKey));
    const block = blockKey(item, sentence);
    blocks.delete(block);
    blocks.add(block);
    const entry = {
        lang, sentence: sentence.slice(0, LOGGED_CHARS), hash: hash53(sentence), item, native,
        model: fromLlm ? `${stored.llmProvider}/${stored.llmModel}` : 'local',
        ts: isoLocal(),
    };
    await browser.storage.local.set({
        [key]: [...blocks].slice(-MAX_BLOCKS),
        [BAD_REWRITES_KEY]: [...(stored[BAD_REWRITES_KEY] ?? []), entry].slice(-MAX_BAD_REWRITES),
    });
});

export const REVIEW_GAP_MS = 30 * 60000;

/** At most one review card per REVIEW_GAP_MS across tabs; true takes the slot. */
export const takeReviewSlot = (now = Date.now()) => serially(async () => {
    const { lastReviewCard = 0 } = await browser.storage.local.get(['lastReviewCard']);
    if (now - lastReviewCard < REVIEW_GAP_MS) return false;
    await browser.storage.local.set({ lastReviewCard: now });
    return true;
});

/** Returns undefined for messages that are not about vocabulary. */
export const handleVocabMessage = message => {
    switch (message?.type) {
        case 'RECORD_SHOWN':
            return recordShown(message.lang, message.shown).then(() => ({}));
        case 'RECORD_EVENTS':
            return recordEvents(message.lang, message.events).then(({ queued }) => {
                onRecorded(message.lang, queued);
                return {};
            });
        case 'LEARN_READING':
            return learnReading(message.lang, message.item, message.reading, message.sentence).then(() => ({}));
        case 'REVIEW_SLOT':
            return takeReviewSlot(message.now).then(ok => ({ ok }));
        case 'MARK_BAD_REWRITE':
            return markBadRewrite(message.lang, message).then(() => ({}));
        case 'UPDATE_VOCAB':
            return updateVocab(message.lang, message.update).then(data => ({ data }));
        default:
            return undefined;
    }
};
