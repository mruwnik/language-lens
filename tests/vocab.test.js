import { jest } from '@jest/globals';

let vocab;
let vocabStore;
let storage;
let onChanged;
const tick = () => new Promise(resolve => setTimeout(resolve, 0));
const outbox = () => storage['outbox:ja'] ?? [];

beforeEach(() => {
    jest.resetModules();
    storage = {
        lastLanguage: 'ja',
        // Version 1, as stored before items.
        ja: {
            settings: { showKanji: true },
            words: {
                I: { native: '私', ruby: 'わたし', viewCount: 2, kanjiViewCounts: { 私: 2 } },
                cat: { native: '猫', ruby: 'ねこ', viewCount: 35 },
                eat: { native: '食べる', ruby: 'たべる', viewCount: 0 },
            },
        },
    };
    onChanged = undefined;
    global.browser = {
        storage: {
            local: {
                // Yields between read and write, like real storage, so lost updates show up.
                get: jest.fn(async keys => {
                    await tick();
                    const list = Array.isArray(keys) ? keys : [keys];
                    return Object.fromEntries(list.filter(k => k in storage).map(k => [k, JSON.parse(JSON.stringify(storage[k]))]));
                }),
                set: jest.fn(async update => {
                    await tick();
                    Object.assign(storage, JSON.parse(JSON.stringify(update)));
                }),
            },
            onChanged: { addListener: jest.fn(fn => { onChanged = fn; }) },
        },
        runtime: { sendMessage: jest.fn(message => vocabStore.handleVocabMessage(message)) },
    };
    vocabStore = require('../src/background/vocabStore.js');
    vocab = require('../src/lib/vocab.js');
});

test('loadVocab reads old storage as items, shown by English key', async () => {
    const v = await vocab.loadVocab();
    expect(v.lang).toBe('ja');
    expect(Object.keys(v.words)).toEqual(['I', 'cat', 'eat']);
    expect(v.words.cat).toMatchObject({ native: '猫', ruby: 'ねこ', item: '猫', viewCount: 35 });
    expect(v.settings).toEqual({ showKanji: true });
});

test('unscheduled words are all eligible', async () => {
    expect(vocab.eligibleKeys(await vocab.loadVocab())).toEqual(['I', 'cat', 'eat']);
});

test('a word seen is counted and recognized once per page; the first write migrates storage', async () => {
    await vocab.loadVocab();
    vocab.recordEvents('ja', [{ key: 'I', event: 'shown' }, { key: 'cat', event: 'shown' }, { key: 'I', event: 'shown' }]);
    vocab.recordEvents('ja', [{ key: 'eat', event: 'spoken' }]);
    await vocab.flushEvents();

    expect(storage.ja.version).toBe(2);
    expect(storage.ja.items['私']).toMatchObject({ viewCount: 3, kanjiViewCounts: { 私: 3 }, reps: 1, stability: 0.526175 });
    expect(storage.ja.items['猫']).toMatchObject({ viewCount: 36, kanjiViewCounts: { 猫: 1 } });
    expect(storage.ja.items['食べる']).toMatchObject({ viewCount: 0, stability: null });
    expect(outbox().map(e => [e.item, e.event, e.source, e.reading])).toEqual([
        ['私', 'recognized', 'lens', 'わたし'], ['猫', 'recognized', 'lens', 'ねこ'],
    ]);
    expect(outbox()[0].ts).toMatch(/[+-]\d\d:\d\d$/);
    expect(storage.ja.settings).toEqual({ showKanji: true });
});

test('asking first means no weak pass; asking after one makes the day a lookup', async () => {
    await vocab.loadVocab();
    vocab.recordEvents('ja', [{ key: 'cat', event: 'asked' }, { key: 'cat', event: 'shown' }]);
    vocab.recordEvents('ja', [{ key: 'I', event: 'shown' }, { key: 'I', event: 'asked' }, { key: 'I', event: 'asked' }]);
    await vocab.flushEvents();
    expect(outbox().map(e => [e.item, e.event])).toEqual([['猫', 'asked'], ['私', 'recognized'], ['私', 'asked']]);
    expect(storage.ja.items['私']).toMatchObject({ stability: 0.212, lapses: 0 });
});

test('the store queues one of each event per item per day, across tabs', async () => {
    await vocab.loadVocab();
    const ts = '2026-12-19T12:00:00+09:00';
    await vocabStore.recordEvents('ja', [{ item: '猫', event: 'recognized', ts }]);
    await vocabStore.recordEvents('ja', [{ item: '猫', event: 'recognized', ts: '2026-12-20T03:00:00+09:00' }]);
    await vocabStore.recordEvents('ja', [{ item: '猫', event: 'recognized', ts: '2026-12-20T05:00:00+09:00' }, { item: 'nope', event: 'good', ts }]);
    expect(outbox().map(e => e.ts)).toEqual([ts, '2026-12-20T05:00:00+09:00']);
});

test('one weak pass a day per item, also after the outbox was drained by a sync', async () => {
    await vocab.loadVocab();
    const ts = '2026-12-19T12:00:00+09:00';
    await vocabStore.recordEvents('ja', [{ item: '猫', event: 'recognized', ts }]);
    await vocabStore.applySync('ja', { sent: outbox().map(e => e.id), response: { items: [], rejected: [] }, sync: {} });
    expect(outbox()).toEqual([]);
    await vocabStore.recordEvents('ja', [{ item: '猫', event: 'recognized', ts: '2026-12-19T20:00:00+09:00' }]);
    expect(outbox()).toEqual([]);
});

test('the kanji toggle is stored only while it differs from what stability gives', async () => {
    await vocabStore.updateVocab('ja', { words: { cat: { native: '猫', ruby: 'ねこ', useKanji: false } } });
    expect(storage.ja.items['猫']).not.toHaveProperty('useKanji');
    await vocabStore.updateVocab('ja', { words: { cat: { native: '猫', ruby: 'ねこ', useKanji: true } } });
    expect(storage.ja.items['猫'].useKanji).toBe(true);
    // An import round trip sends back what was displayed, which must not pin it.
    storage.ja.items['猫'] = { ...storage.ja.items['猫'], useKanji: undefined, stability: 25 };
    await vocabStore.updateVocab('ja', { words: { cat: { native: '猫', ruby: 'ねこ', useKanji: true } } });
    expect(storage.ja.items['猫'].useKanji).toBeUndefined();
});

test('a key also on a retired item edits the active one', async () => {
    await vocab.loadVocab();
    vocab.recordEvents('ja', [{ key: 'cat', event: 'wrong', note: 'x' }]);
    await vocab.flushEvents();
    await vocabStore.updateVocab('ja', { words: { cat: { native: 'ネコ' } } });
    await vocabStore.recordShown('ja', [{ key: 'cat', kanji: [] }]);
    expect(storage.ja.items['ネコ']).toMatchObject({ keys: ['cat'], viewCount: 1 });
    expect(storage.ja.items['猫'].viewCount).toBe(35);
});

test('knew it is sent at once; wrong word retires the item with a note', async () => {
    await vocab.loadVocab();
    vocab.recordEvents('ja', [{ key: 'cat', event: 'good' }]);
    vocab.recordEvents('ja', [{ key: 'eat', event: 'wrong', note: 'wrong word: "eats"' }]);
    await tick(); await tick(); await tick(); await tick(); await tick();
    await vocab.flushEvents();
    expect(storage.ja.items['猫']).toMatchObject({ confirmed: true, stability: 2.3065 });
    expect(storage.ja.items['食べる']).toMatchObject({ retired: true, note: 'wrong word: "eats"' });
    expect(outbox().find(e => e.event === 'retire')).toMatchObject({ item: '食べる', note: 'wrong word: "eats"' });
    expect(Object.keys((await vocab.loadVocab()).words)).toEqual(['I', 'cat']);
});

test('concurrent writers from tabs and the popup never lose each other\'s updates', async () => {
    await vocab.loadVocab();
    vocab.recordEvents('ja', [{ key: 'cat', event: 'shown' }]);
    await Promise.all([
        vocab.flushEvents(),
        vocabStore.updateVocab('ja', { words: { dog: { native: '犬' } } }),
        vocabStore.recordShown('ja', [{ key: 'eat', kanji: [] }]),
        vocabStore.updateVocab('ja', { words: { cat: { native: '猫', ruby: 'ねこ', useKanji: true } } }),
    ]);
    expect(storage.ja.items['犬']).toMatchObject({ keys: ['dog'] });
    expect(storage.ja.items['猫']).toMatchObject({ viewCount: 36, useKanji: true, reps: 1 });
    expect(storage.ja.items['食べる'].viewCount).toBe(1);
});

describe('popup updates', () => {
    test('add only if new, patch the reading, settings, no prototype pollution', async () => {
        let data = await vocabStore.updateVocab('ja', { words: { cat: { native: 'ネコ' } }, onlyNew: true });
        expect(data.words.cat.native).toBe('猫');
        data = await vocabStore.updateVocab('ja', { words: { cat: { native: '猫', ruby: 'ネコ' } }, settings: { voice: 'x' } });
        expect(data.words.cat).toMatchObject({ native: '猫', ruby: 'ネコ', viewCount: 35 });
        expect(storage.ja.settings).toEqual({ showKanji: true, voice: 'x' });
        data = await vocabStore.updateVocab('ja', { words: JSON.parse('{"__proto__": {"native": "x"}}') });
        expect(Object.getPrototypeOf(storage.ja.items)).toBe(Object.prototype);
        expect(Object.hasOwn(data.words, '__proto__')).toBe(true);
    });

    test('a second key joins the item; removing every key retires it, adding one back restores it', async () => {
        await vocabStore.updateVocab('ja', { words: { kitty: { native: '猫', ruby: 'ねこ' } } });
        expect(storage.ja.items['猫'].keys).toEqual(['cat', 'kitty']);
        await vocabStore.updateVocab('ja', { words: { cat: null } });
        let data = await vocabStore.updateVocab('ja', { words: { kitty: null } });
        expect(storage.ja.items['猫']).toMatchObject({ keys: [], retired: true });
        expect(data.words).not.toHaveProperty('kitty');
        data = await vocabStore.updateVocab('ja', { words: { cat: { native: '猫', ruby: 'ねこ' } }, onlyNew: true });
        expect(data.words.cat).toMatchObject({ item: '猫' });
        expect(storage.ja.items['猫']).toMatchObject({ keys: ['cat'], retired: false });
        expect(outbox().map(e => [e.event, e.source])).toEqual([['retire', 'lens-edit'], ['restore', 'lens-edit']]);
    });

    test('the same front with another reading becomes a tagged item', async () => {
        await vocabStore.updateVocab('ja', { words: { neko: { native: '猫', ruby: 'ビョウ' } } });
        expect(storage.ja.items['猫#ビョウ']).toMatchObject({ keys: ['neko'], reading: 'ビョウ' });
    });

    test('edits to synced items are queued as explicit edits', async () => {
        await vocabStore.updateVocab('ja', {});
        storage.ja.items['猫'].synced = true;
        await vocabStore.updateVocab('ja', { words: { cat: { native: '猫', ruby: 'ネコ' }, kitty: { native: '猫', ruby: 'ネコ' } } });
        expect(outbox().map(({ item, reading, keys, source }) => ({ item, reading, keys, source }))).toEqual([
            { item: '猫', reading: 'ネコ', keys: undefined, source: 'lens-edit' },
            { item: '猫', reading: undefined, keys: ['cat', 'kitty'], source: 'lens-edit' },
        ]);
    });
});

test('queued events are sent when the page is hidden or left', async () => {
    await vocab.loadVocab();
    vocab.recordEvents('ja', [{ key: 'cat', event: 'shown' }]);
    window.dispatchEvent(new window.Event('pagehide'));
    expect(browser.runtime.sendMessage).toHaveBeenCalledWith({ type: 'RECORD_SHOWN', lang: 'ja', shown: [{ key: 'cat', kanji: ['猫'] }] });
    expect(browser.runtime.sendMessage).toHaveBeenCalledWith({
        type: 'RECORD_EVENTS', lang: 'ja', events: [expect.objectContaining({ item: '猫', event: 'recognized' })],
    });
    await Promise.all(browser.runtime.sendMessage.mock.results.map(r => r.value));
});

test('speaking alone writes nothing', async () => {
    await vocab.loadVocab();
    vocab.recordEvents('ja', [{ key: 'I', event: 'spoken' }]);
    await vocab.flushEvents();
    expect(browser.storage.local.set).not.toHaveBeenCalled();
});

describe('onVocabChanged', () => {
    const item = (extra = {}) => ({ keys: ['cat'], reading: 'ねこ', viewCount: 1, stability: 2, ...extra });
    const change = (oldItems, newItems, extra = {}) => ({
        ja: {
            oldValue: { version: 2, settings: { showKanji: true }, items: oldItems },
            newValue: { version: 2, settings: { showKanji: true }, items: newItems, ...extra },
        },
    });

    test('ignores schedule and count updates, fires on display changes', async () => {
        await vocab.loadVocab();
        const cb = jest.fn();
        vocab.onVocabChanged(cb);
        const base = { 猫: item() };

        await onChanged(change(base, { 猫: item({ viewCount: 2, stability: 5, reps: 3 }) }), 'local');
        await onChanged({ tokenCounts: { newValue: {} } }, 'local');
        await onChanged({ 'outbox:ja': { newValue: [] } }, 'local');
        expect(cb).not.toHaveBeenCalled();

        await onChanged(change(base, { 猫: item({ stability: 30 }) }), 'local');
        await onChanged(change(base, { 猫: item({ retired: true }) }), 'local');
        await onChanged(change(base, { ...base, 犬: { keys: ['dog'] } }), 'local');
        await onChanged(change(base, base, { settings: { showKanji: false } }), 'local');
        expect(cb).toHaveBeenCalledTimes(4);
        expect(cb.mock.calls[0][0].lang).toBe('ja');
    });

    test('migrating storage alone changes nothing displayed', async () => {
        await vocab.loadVocab();
        const cb = jest.fn();
        vocab.onVocabChanged(cb);
        const v1 = storage.ja;
        await vocabStore.updateVocab('ja', {});
        await onChanged({ ja: { oldValue: v1, newValue: storage.ja } }, 'local');
        expect(cb).not.toHaveBeenCalled();
    });

    test('fires on language switch', async () => {
        await vocab.loadVocab();
        const cb = jest.fn();
        vocab.onVocabChanged(cb);
        storage.lastLanguage = 'es';
        storage.es = { words: { cat: { native: 'gato' } }, settings: {} };
        await onChanged({ lastLanguage: { oldValue: 'ja', newValue: 'es' } }, 'local');
        expect(cb).toHaveBeenCalledWith(expect.objectContaining({ lang: 'es' }));
    });
});
