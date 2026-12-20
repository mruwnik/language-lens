import { jest } from '@jest/globals';

let vocab;
let vocabStore;
let storage;
let onChanged;
const tick = () => new Promise(resolve => setTimeout(resolve, 0));
const settle = async () => { for (let i = 0; i < 20; i++) await tick(); };
// An item as the store keeps it: stable fields in the language entry, the rest under its own key.
const item = id => ({ ...storage.ja.items[id], ...storage[`state:ja:${id}`] });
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
    expect(item('私')).toMatchObject({ viewCount: 3, kanjiViewCounts: { 私: 3 }, reps: 1, stability: 0.526175 });
    expect(item('猫')).toMatchObject({ viewCount: 36, kanjiViewCounts: { 猫: 1 } });
    expect(item('食べる')).toMatchObject({ viewCount: 0, stability: null });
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
    expect(item('私')).toMatchObject({ stability: 0.212, lapses: 0 });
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
    expect(item('猫')).not.toHaveProperty('useKanji');
    await vocabStore.updateVocab('ja', { words: { cat: { native: '猫', ruby: 'ねこ', useKanji: true } } });
    expect(item('猫').useKanji).toBe(true);
    // An import round trip sends back what was displayed, which must not pin it.
    delete storage.ja.items['猫'].useKanji;
    storage['state:ja:猫'] = { ...storage['state:ja:猫'], stability: 25, confirmed: true };
    await vocabStore.updateVocab('ja', { words: { cat: { native: '猫', ruby: 'ねこ', useKanji: true } } });
    expect(item('猫').useKanji).toBeUndefined();
});

test('a key also on a retired item edits the active one', async () => {
    await vocabStore.updateVocab('ja', { retire: { 猫: true } });
    await vocabStore.updateVocab('ja', { words: { cat: { native: 'ネコ' } } });
    await vocabStore.recordShown('ja', [{ item: 'ネコ', kanji: [] }]);
    expect(item('ネコ')).toMatchObject({ keys: ['cat'], viewCount: 1 });
    expect(item('猫').viewCount).toBe(35);
});

test('"got it" is a hard, sent at once: the English was already showing', async () => {
    await vocab.loadVocab();
    vocab.recordEvents('ja', [{ item: '猫', event: 'hard' }]);
    await settle();
    expect(outbox().map(e => e.event)).toEqual(['hard']);
    expect(item('猫')).toMatchObject({ confirmed: true });
});

describe('readings learned from rewrites', () => {
    beforeEach(() => {
        storage.ja.words.choose = { native: '選ぶ' };
    });

    test('fill an item without one once two different sentences agree, queued as an automatic fill-only edit', async () => {
        await vocabStore.updateVocab('ja', {});
        storage.ja.items['選ぶ'].synced = true;
        await vocabStore.learnReading('ja', '選ぶ', 'えらぶ', 's1');
        await vocabStore.learnReading('ja', '選ぶ', 'えらぶ', 's1');
        expect(item('選ぶ').reading).toBeUndefined();
        await vocabStore.learnReading('ja', '選ぶ', 'えらぶ', 's2');
        expect(item('選ぶ').reading).toBe('えらぶ');
        expect(outbox().map(({ item, reading, source, event }) => ({ item, reading, source, event }))).toEqual([
            { item: '選ぶ', reading: 'えらぶ', source: 'lens', event: undefined },
        ]);
        expect(storage['pendingReadings:ja']).toEqual([]);
    });

    test('a different reading starts the count again; no sentence, no reading', async () => {
        await vocabStore.updateVocab('ja', {});
        await vocabStore.learnReading('ja', '選ぶ', 'えらぶ', 's1');
        await vocabStore.learnReading('ja', '選ぶ', 'せんぶ', 's2');
        await vocabStore.learnReading('ja', '選ぶ', 'えらぶ', 's3');
        expect(item('選ぶ').reading).toBeUndefined();
        await vocabStore.learnReading('ja', '選ぶ', 'えらぶ');
        await vocabStore.learnReading('ja', '選ぶ', 'えらぶ', 'x'.repeat(1000));
        expect(item('選ぶ').reading).toBeUndefined();
        await vocabStore.learnReading('ja', '選ぶ', 'えらぶ', 's4');
        expect(item('選ぶ').reading).toBe('えらぶ');
    });

    test('a page sends each item+sentence once, as a hash; two sentences on the page fill the reading', async () => {
        await vocab.loadVocab();
        await vocabStore.updateVocab('ja', {});
        const sent = () => browser.runtime.sendMessage.mock.calls.map(([m]) => m).filter(m => m.type === 'LEARN_READING');
        await vocab.learnReading('ja', '選ぶ', 'えらぶ', 'I choose this.');
        await vocab.learnReading('ja', '選ぶ', 'えらぶ', 'I choose this.');
        expect(sent()).toHaveLength(1);
        expect(sent()[0].sentence).toMatch(/^.{1,64}$/);
        expect(sent()[0].sentence).not.toContain('choose');
        expect(item('選ぶ').reading).toBeUndefined();
        await vocab.learnReading('ja', '選ぶ', 'えらぶ', 'You choose that.');
        expect(item('選ぶ').reading).toBe('えらぶ');
    });

    test('never overwrite a reading, and queue nothing for an item the server will get whole', async () => {
        for (const sentence of ['s1', 's2']) {
            await vocabStore.learnReading('ja', '猫', 'びょう', sentence);
            await vocabStore.learnReading('ja', '選ぶ', 'えらぶ', sentence);
        }
        expect(item('猫').reading).toBe('ねこ');
        expect(item('選ぶ').reading).toBe('えらぶ');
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
        expect(item('猫')).toMatchObject({ confirmed: true });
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
            lang: 'ja', sentence, item: '食べる', native: '食べる', model: 'anthropic/claude-haiku-5-5', ts: expect.any(String), hash: expect.any(String),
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

    test('only items in the deck can be blocked, logged with the deck\'s own word', async () => {
        await vocab.loadVocab();
        await vocabStore.markBadRewrite('ja', { sentence: 'x', item: 'nope'.repeat(1e4), native: 'n' });
        await vocabStore.markBadRewrite('ja', { sentence: 'x', item: '猫', native: 'forged'.repeat(1e4) });
        expect(storage['rewriteBlocks:ja']).toHaveLength(1);
        expect(storage.badRewrites).toEqual([expect.objectContaining({ item: '猫', native: '猫' })]);
    });

    test('stores a hash and the start of the sentence, not the page text', async () => {
        const long = `I ate ${'very '.repeat(2000)}much.`;
        await vocab.loadVocab();
        await vocab.markWrongHere('ja', '食べる', long, true);
        expect(JSON.stringify(storage['rewriteBlocks:ja']).length).toBeLessThan(100);
        expect(storage.badRewrites[0].sentence).toBe(long.slice(0, 200));
        expect(storage.badRewrites[0].hash).toEqual(expect.any(String));
        jest.resetModules();
        vocab = require('../src/lib/vocab.js');
        await vocab.loadVocab();
        expect(vocab.isBlocked(long, '食べる')).toBe(true);
    });

    test('keeps the most recently marked blocks; old whole-sentence entries still count', async () => {
        storage['rewriteBlocks:ja'] = ['猫\u0000Old one.', ...Array.from({ length: vocabStore.MAX_BLOCKS }, (_, i) => `猫\u0000#${i}`)];
        await vocab.loadVocab();
        expect(vocab.isBlocked('Old one.', '猫')).toBe(true);
        await vocab.markWrongHere('ja', '食べる', sentence, true);
        expect(storage['rewriteBlocks:ja']).toHaveLength(vocabStore.MAX_BLOCKS);
        expect(storage['rewriteBlocks:ja']).not.toContain('猫\u0000#0');
        jest.resetModules();
        vocab = require('../src/lib/vocab.js');
        await vocab.loadVocab();
        expect(vocab.isBlocked(sentence, '食べる')).toBe(true);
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
    expect(item('犬')).toMatchObject({ keys: ['dog'] });
    expect(item('猫')).toMatchObject({ viewCount: 36, useKanji: true, reps: 1 });
    expect(item('食べる').viewCount).toBe(1);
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
        expect(item('猫').keys).toEqual(['cat', 'kitty']);
        await vocabStore.updateVocab('ja', { words: { cat: null } });
        let data = await vocabStore.updateVocab('ja', { words: { kitty: null } });
        expect(item('猫')).toMatchObject({ keys: [], retired: true });
        expect(data.words).not.toHaveProperty('kitty');
        data = await vocabStore.updateVocab('ja', { words: { cat: { native: '猫', ruby: 'ねこ' } }, onlyNew: true });
        expect(data.words.cat).toMatchObject({ item: '猫' });
        expect(item('猫')).toMatchObject({ keys: ['cat'], retired: false });
        expect(outbox().map(e => [e.event, e.source])).toEqual([['retire', 'lens-edit'], ['restore', 'lens-edit']]);
    });

    test('retire and restore are explicit events; retired words stay listed for the popup', async () => {
        let data = await vocabStore.updateVocab('ja', { retire: { 猫: true } });
        expect(item('猫').retired).toBe(true);
        expect(data.words.cat).toMatchObject({ item: '猫', retired: true });
        expect(Object.keys((await vocab.loadVocab()).words)).not.toContain('cat');
        data = await vocabStore.updateVocab('ja', { retire: { 猫: false, nope: true } });
        expect(data.words.cat.retired).toBe(false);
        expect(outbox().map(e => [e.item, e.event, e.source])).toEqual([['猫', 'retire', 'lens-edit'], ['猫', 'restore', 'lens-edit']]);
    });

    test('the same front with another reading becomes a tagged item', async () => {
        await vocabStore.updateVocab('ja', { words: { neko: { native: '猫', ruby: 'ビョウ' } } });
        expect(item('猫#ビョウ')).toMatchObject({ keys: ['neko'], reading: 'ビョウ' });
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
        expect(browser.storage.local.set.mock.calls.map(([u]) => Object.keys(u).sort())).toEqual([['outbox:ja:2026-12-19', 'state:ja:私']]);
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

describe('per-item state', () => {
    const at = '2026-12-19T12:00:00+09:00';

    test('views and schedules live under each item\'s own key; a flush writes only those it changed', async () => {
        await vocabStore.updateVocab('ja', {});
        expect(storage.ja.items['猫']).not.toHaveProperty('viewCount');
        expect(storage['state:ja:猫']).toMatchObject({ viewCount: 35 });
        browser.storage.local.set.mockClear();
        await vocabStore.recordEvents('ja', [{ item: '猫', event: 'good', ts: at }]);
        await vocabStore.recordShown('ja', [{ item: '私', kanji: ['私'] }]);
        expect(browser.storage.local.set.mock.calls.map(([u]) => Object.keys(u).sort()))
            .toEqual([['outbox:ja:2026-12-19', 'outboxDays:ja', 'state:ja:猫'], ['state:ja:私']]);
        expect(item('猫')).toMatchObject({ confirmed: true, reps: 1 });
        expect(item('私')).toMatchObject({ viewCount: 3 });
    });

    test('pages, the popup and sync read items whole', async () => {
        await vocabStore.recordEvents('ja', [{ item: '猫', event: 'good', ts: at }]);
        const { items } = await vocab.loadVocab();
        expect(items['猫']).toMatchObject({ viewCount: 35, confirmed: true });
        expect((await vocabStore.readLang('ja')).data.items['猫']).toMatchObject({ viewCount: 35, confirmed: true });
    });

    test('a renamed item takes its state along', async () => {
        await vocabStore.updateVocab('ja', {});
        await vocabStore.applySync('ja', { response: { rejected: [{ id: 'x', item: '猫', error: 'ambiguous', candidates: [] }] }, sync: { server: 's', deck: 'ja', cursor: 0 } });
        expect(storage).not.toHaveProperty(['state:ja:猫']);
        expect(storage['state:ja:猫#ねこ']).toMatchObject({ viewCount: 35 });
    });
});

describe('onVocabChanged', () => {
    test('the store rewrites the display stamp only when what pages show changes', async () => {
        const stampWritten = () => browser.storage.local.set.mock.calls.some(([u]) => 'display:ja' in u);
        await vocabStore.updateVocab('ja', {});
        expect(typeof storage['display:ja']).toBe('string');
        const changes = {
            'views and schedules': () => vocabStore.recordShown('ja', [{ item: '猫', kanji: ['猫'] }])
                .then(() => vocabStore.recordEvents('ja', [{ item: '猫', event: 'good', ts: '2026-12-18T12:00:00+09:00' }])),
            'a kanji toggle': () => vocabStore.updateVocab('ja', { words: { eat: { native: '食べる', ruby: 'たべる', useKanji: true } } }),
            'a new word': () => vocabStore.updateVocab('ja', { words: { dog: { native: '犬' } } }),
            'retiring': () => vocabStore.updateVocab('ja', { retire: { 犬: true } }),
            'settings': () => vocabStore.updateVocab('ja', { settings: { showKanji: false } }),
        };
        const written = {};
        for (const [name, run] of Object.entries(changes)) {
            browser.storage.local.set.mockClear();
            await run();
            written[name] = stampWritten();
        }
        expect(written).toEqual({ 'views and schedules': false, 'a kanji toggle': true, 'a new word': true, retiring: true, settings: true });
    });

    test('tabs reload when the stamp or the language changes, and only then', async () => {
        await vocab.loadVocab();
        const cb = jest.fn();
        vocab.onVocabChanged(cb);
        await onChanged({ ja: { newValue: {} }, 'state:ja:猫': { newValue: {} }, 'outbox:ja:2026-12-19': { newValue: [] } }, 'local');
        await onChanged({ tokenCounts: { newValue: {} } }, 'local');
        expect(cb).not.toHaveBeenCalled();
        await onChanged({ 'display:ja': { oldValue: 'a', newValue: 'b' } }, 'local');
        expect(cb).toHaveBeenCalledTimes(1);
        expect(cb.mock.calls[0][0].lang).toBe('ja');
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
