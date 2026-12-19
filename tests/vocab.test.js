import { jest } from '@jest/globals';

let vocab;
let vocabStore;
let storage;
let onChanged;
const tick = () => new Promise(resolve => setTimeout(resolve, 0));
const settle = async () => { for (let i = 0; i < 20; i++) await tick(); };
const outbox = () => Object.keys(storage).filter(k => k.startsWith('outbox:ja:')).sort().flatMap(k => storage[k]);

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
                remove: jest.fn(async keys => {
                    await tick();
                    [].concat(keys).forEach(k => delete storage[k]);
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

test('a key shared by several items offers them all to rewrites, the one needed most first', async () => {
    storage.ja = {
        version: 2,
        settings: {},
        items: {
            時間: { keys: ['time'], reading: 'じかん', gloss: 'time', stability: 5, last_review: '2026-12-18T12:00:00Z', due: '2099-01-01T00:00:00Z' },
            回: { keys: ['time'], reading: 'かい', gloss: 'an occurrence' },
        },
    };
    const v = await vocab.loadVocab();
    expect(v.words.time.item).toBe('回');
    expect(Object.keys(v.items)).toEqual(['時間', '回']);
    expect(v.options.time).toEqual([
        { item: '回', native: '回', ruby: 'かい', gloss: 'an occurrence' },
        { item: '時間', native: '時間', ruby: 'じかん' },
    ]);
});

test('unscheduled words are all eligible', async () => {
    expect(vocab.eligibleKeys(await vocab.loadVocab())).toEqual(['I', 'cat', 'eat']);
});

test('a word seen is counted and recognized once per page; the first write migrates storage', async () => {
    await vocab.loadVocab();
    vocab.recordEvents('ja', [{ item: '私', event: 'shown' }, { item: '猫', event: 'shown' }, { item: '私', event: 'shown' }]);
    vocab.recordEvents('ja', [{ item: '食べる', event: 'spoken' }]);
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

test('a tab left open past the 4am rollover records the next day too', async () => {
    jest.useFakeTimers({ doNotFake: ['setTimeout', 'setImmediate', 'nextTick', 'queueMicrotask'] });
    try {
        jest.setSystemTime(new Date(2026, 11, 19, 23));
        await vocab.loadVocab();
        vocab.recordEvents('ja', [{ item: '猫', event: 'asked' }, { item: '猫', event: 'shown' }]);
        await vocab.flushEvents();
        jest.setSystemTime(new Date(2026, 11, 20, 3, 59)); // still the 19th
        vocab.recordEvents('ja', [{ item: '猫', event: 'asked' }, { item: '私', event: 'shown' }]);
        await vocab.flushEvents();
        jest.setSystemTime(new Date(2026, 11, 20, 9));
        vocab.recordEvents('ja', [{ item: '猫', event: 'shown' }, { item: '猫', event: 'asked' }]);
        await vocab.flushEvents();
        expect(outbox().map(e => [e.item, e.event])).toEqual([['猫', 'asked'], ['私', 'recognized'], ['猫', 'recognized'], ['猫', 'asked']]);
    } finally {
        jest.useRealTimers();
    }
});

test('asking first means no weak pass; asking after one makes the day a lookup', async () => {
    await vocab.loadVocab();
    vocab.recordEvents('ja', [{ item: '猫', event: 'asked' }, { item: '猫', event: 'shown' }]);
    vocab.recordEvents('ja', [{ item: '私', event: 'shown' }, { item: '私', event: 'asked' }, { item: '私', event: 'asked' }]);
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
    storage.ja.items['猫'] = { ...storage.ja.items['猫'], useKanji: undefined, stability: 25, confirmed: true };
    await vocabStore.updateVocab('ja', { words: { cat: { native: '猫', ruby: 'ねこ', useKanji: true } } });
    expect(storage.ja.items['猫'].useKanji).toBeUndefined();
});

test('a key also on a retired item edits the active one', async () => {
    await vocabStore.updateVocab('ja', { retire: { 猫: true } });
    await vocabStore.updateVocab('ja', { words: { cat: { native: 'ネコ' } } });
    await vocabStore.recordShown('ja', [{ item: 'ネコ', kanji: [] }]);
    expect(storage.ja.items['ネコ']).toMatchObject({ keys: ['cat'], viewCount: 1 });
    expect(storage.ja.items['猫'].viewCount).toBe(35);
});

test('"got it" is a hard, sent at once: the English was already showing', async () => {
    await vocab.loadVocab();
    vocab.recordEvents('ja', [{ item: '猫', event: 'hard' }]);
    await settle();
    expect(outbox().map(e => e.event)).toEqual(['hard']);
    expect(storage.ja.items['猫']).toMatchObject({ confirmed: true });
});

describe('readings learned from rewrites', () => {
    beforeEach(() => {
        storage.ja.words.choose = { native: '選ぶ' };
    });

    test('fill an item without one, once, queued as an automatic fill-only edit when synced', async () => {
        await vocabStore.updateVocab('ja', {});
        storage.ja.items['選ぶ'].synced = true;
        await vocab.loadVocab();
        vocab.learnReading('ja', '選ぶ', 'えらぶ');
        vocab.learnReading('ja', '選ぶ', 'えらぶ');
        await vocab.flushEvents();
        await tick(); await tick(); await tick(); await tick();
        expect(storage.ja.items['選ぶ'].reading).toBe('えらぶ');
        expect(outbox().map(({ item, reading, source, event }) => ({ item, reading, source, event }))).toEqual([
            { item: '選ぶ', reading: 'えらぶ', source: 'lens', event: undefined },
        ]);
        expect(browser.runtime.sendMessage.mock.calls.filter(([m]) => m.type === 'LEARN_READING')).toHaveLength(1);
    });

    test('never overwrite a reading, and queue nothing for an item the server will get whole', async () => {
        await vocabStore.learnReading('ja', '猫', 'びょう');
        await vocabStore.learnReading('ja', '選ぶ', 'えらぶ');
        expect(storage.ja.items['猫'].reading).toBe('ねこ');
        expect(storage.ja.items['選ぶ'].reading).toBe('えらぶ');
        expect(outbox()).toEqual([]);
    });
});

describe('review card', () => {
    test('answers are recorded with source lens-review and sent at once', async () => {
        await vocab.loadVocab();
        vocab.recordReview('ja', '猫', 'good');
        vocab.recordReview('ja', '食べる', 'again');
        vocab.recordReview('ja', '私', 'hover');
        await settle();
        expect(outbox().map(e => [e.item, e.event, e.source])).toEqual([['猫', 'good', 'lens-review'], ['食べる', 'again', 'lens-review']]);
        expect(storage.ja.items['猫']).toMatchObject({ confirmed: true });
    });

    test('the store only takes known sources from pages', async () => {
        await vocabStore.recordEvents('ja', [{ item: '猫', event: 'good', ts: '2026-12-19T12:00:00+09:00', source: 'chat' }]);
        expect(outbox()[0].source).toBe('lens');
    });

    test('one card per half hour across tabs', async () => {
        const now = Date.now();
        expect(await vocab.takeReviewSlot(now)).toBe(true);
        expect(await vocab.takeReviewSlot(now + 29 * 60000)).toBe(false);
        expect(await vocab.takeReviewSlot(now + 31 * 60000)).toBe(true);
    });

    test('the view carries what picking words needs', async () => {
        await vocabStore.updateVocab('ja', {});
        const { words } = await vocab.loadVocab();
        expect(words.cat).toMatchObject({ keys: ['cat'], gloss: 'cat', confirmed: false, capped: false, reps: 0 });
    });
});

describe('wrong here', () => {
    const sentence = 'It was the last time I ate there.';

    test('blocks that word in that sentence at once and for good, with no learning event', async () => {
        storage.llmProvider = 'anthropic';
        storage.llmModel = 'claude-haiku-5-5';
        const v = await vocab.loadVocab();
        await vocab.markWrongHere('ja', '食べる', sentence, true);
        expect(vocab.isBlocked(sentence, '食べる')).toBe(true);
        expect(vocab.isBlocked(sentence, '猫')).toBe(false);
        expect(vocab.isBlocked('Cats eat.', '食べる')).toBe(false);
        expect(outbox()).toEqual([]);
        expect(storage.ja.words.eat).toBeDefined(); // vocabulary untouched
        expect(storage.badRewrites).toEqual([{
            lang: 'ja', sentence, item: '食べる', native: '食べる', model: 'anthropic/claude-haiku-5-5', ts: expect.any(String),
        }]);

        jest.resetModules();
        vocab = require('../src/lib/vocab.js');
        await vocab.loadVocab();
        expect(vocab.isBlocked(sentence, '食べる')).toBe(true);
        expect(v.words.eat).toBeDefined();
    });

    test('a local replacement is logged as such; the log keeps the newest entries', async () => {
        storage.badRewrites = Array.from({ length: vocabStore.MAX_BAD_REWRITES }, (_, i) => ({ sentence: `s${i}` }));
        await vocab.loadVocab();
        await vocab.markWrongHere('ja', '猫', 'A cat.', false);
        expect(storage.badRewrites).toHaveLength(vocabStore.MAX_BAD_REWRITES);
        expect(storage.badRewrites[0].sentence).toBe('s1');
        expect(storage.badRewrites.at(-1)).toMatchObject({ sentence: 'A cat.', item: '猫', model: 'local' });
    });
});

test('concurrent writers from tabs and the popup never lose each other\'s updates', async () => {
    await vocab.loadVocab();
    vocab.recordEvents('ja', [{ item: '猫', event: 'shown' }]);
    await Promise.all([
        vocab.flushEvents(),
        vocabStore.updateVocab('ja', { words: { dog: { native: '犬' } } }),
        vocabStore.recordShown('ja', [{ item: '食べる', kanji: [] }]),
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

    test('retire and restore are explicit events; retired words stay listed for the popup', async () => {
        let data = await vocabStore.updateVocab('ja', { retire: { 猫: true } });
        expect(storage.ja.items['猫'].retired).toBe(true);
        expect(data.words.cat).toMatchObject({ item: '猫', retired: true });
        expect(Object.keys((await vocab.loadVocab()).words)).not.toContain('cat');
        data = await vocabStore.updateVocab('ja', { retire: { 猫: false, nope: true } });
        expect(data.words.cat.retired).toBe(false);
        expect(outbox().map(e => [e.item, e.event, e.source])).toEqual([['猫', 'retire', 'lens-edit'], ['猫', 'restore', 'lens-edit']]);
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
    vocab.recordEvents('ja', [{ item: '猫', event: 'shown' }]);
    window.dispatchEvent(new window.Event('pagehide'));
    expect(browser.runtime.sendMessage).toHaveBeenCalledWith({ type: 'RECORD_SHOWN', lang: 'ja', shown: [{ item: '猫', kanji: ['猫'] }] });
    expect(browser.runtime.sendMessage).toHaveBeenCalledWith({
        type: 'RECORD_EVENTS', lang: 'ja', events: [expect.objectContaining({ item: '猫', event: 'recognized' })],
    });
    await Promise.all(browser.runtime.sendMessage.mock.results.map(r => r.value));
});

test('speaking alone writes nothing', async () => {
    await vocab.loadVocab();
    vocab.recordEvents('ja', [{ item: '私', event: 'spoken' }]);
    await vocab.flushEvents();
    expect(browser.storage.local.set).not.toHaveBeenCalled();
});

describe('outbox storage', () => {
    const at = day => `2026-12-${day}T12:00:00+09:00`;

    test('is kept in day shards, and a flush rewrites only its own day', async () => {
        await vocabStore.recordEvents('ja', [{ item: '猫', event: 'recognized', ts: at(18) }]);
        await vocabStore.recordEvents('ja', [{ item: '猫', event: 'good', ts: at(19) }]);
        expect(storage['outboxDays:ja']).toEqual(['2026-12-18', '2026-12-19']);
        expect(storage['outbox:ja:2026-12-18'].map(e => e.event)).toEqual(['recognized']);
        browser.storage.local.set.mockClear();
        await vocabStore.recordEvents('ja', [{ item: '私', event: 'good', ts: at(19) }]);
        expect(browser.storage.local.set.mock.calls.map(([u]) => Object.keys(u).sort())).toEqual([['ja', 'outbox:ja:2026-12-19']]);
        expect(outbox().map(e => [e.item, e.event])).toEqual([['猫', 'recognized'], ['猫', 'good'], ['私', 'good']]);
    });

    test('drained days are removed', async () => {
        await vocabStore.recordEvents('ja', [{ item: '猫', event: 'recognized', ts: at(18) }]);
        const sent = outbox().map(e => e.id);
        await vocabStore.applySync('ja', { sent, response: { items: [], cursor: 1 }, sync: { server: 's', deck: 'ja', cursor: 1 } });
        expect(storage).not.toHaveProperty(['outbox:ja:2026-12-18']);
        expect(storage['outboxDays:ja']).toEqual([]);
    });

    test('an outbox stored under the old single key moves into shards', async () => {
        storage['outbox:ja'] = [{ id: 'old', ts: at(17), item: '猫', event: 'good', source: 'lens' }];
        await vocabStore.recordEvents('ja', [{ item: '猫', event: 'recognized', ts: at(18) }]);
        expect(storage).not.toHaveProperty(['outbox:ja']);
        expect(outbox().map(e => e.id)[0]).toBe('old');
        expect(outbox()).toHaveLength(2);
    });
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
        await onChanged({ 'outbox:ja:2026-12-19': { newValue: [] } }, 'local');
        expect(cb).not.toHaveBeenCalled();

        await onChanged(change(base, { 猫: item({ stability: 30, confirmed: true }) }), 'local');
        await onChanged(change(base, { 猫: item({ retired: true }) }), 'local');
        await onChanged(change(base, { ...base, 犬: { keys: ['dog'] } }), 'local');
        await onChanged(change(base, base, { settings: { showKanji: false } }), 'local');
        expect(cb).toHaveBeenCalledTimes(4);
        expect(cb.mock.calls[0][0].lang).toBe('ja');
    });

    test('the store stamps what is displayed, so tabs compare one hash', async () => {
        await vocabStore.updateVocab('ja', {});
        const first = storage.ja.display;
        expect(typeof first).toBe('string');
        await vocabStore.recordEvents('ja', [{ item: '猫', event: 'recognized', ts: '2026-12-18T12:00:00+09:00' }]);
        expect(storage.ja.display).toBe(first);
        await vocabStore.updateVocab('ja', { words: { cat: { native: '猫', ruby: 'ねこ', useKanji: true } } });
        expect(storage.ja.display).not.toBe(first);

        await vocab.loadVocab();
        const cb = jest.fn();
        vocab.onVocabChanged(cb);
        const same = { ja: { oldValue: { ...storage.ja, items: {} }, newValue: storage.ja } };
        await onChanged(same, 'local');
        expect(cb).not.toHaveBeenCalled(); // equal stamps: the items aren't compared
        await onChanged({ ja: { oldValue: { ...storage.ja, display: 'x' }, newValue: storage.ja } }, 'local');
        expect(cb).toHaveBeenCalledTimes(1);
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
