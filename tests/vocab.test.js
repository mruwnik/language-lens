import { jest } from '@jest/globals';

let vocab;
let vocabStore;
let storage;
let onChanged;
const tick = () => new Promise(resolve => setTimeout(resolve, 0));

beforeEach(() => {
    jest.resetModules();
    storage = {
        lastLanguage: 'ja',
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

test('loadVocab returns the current language, words and settings', async () => {
    const v = await vocab.loadVocab();
    expect(v.lang).toBe('ja');
    expect(Object.keys(v.words)).toEqual(['I', 'cat', 'eat']);
    expect(v.settings).toEqual({ showKanji: true });
});

test('eligible keys are every word, least seen first', async () => {
    expect(vocab.eligibleKeys(await vocab.loadVocab())).toEqual(['eat', 'I', 'cat']);
});

test('shown events update counts once per page, keep key casing and untouched words', async () => {
    await vocab.loadVocab();
    vocab.recordEvents('ja', [{ key: 'I', event: 'shown' }, { key: 'cat', event: 'shown' }, { key: 'I', event: 'shown' }]);
    vocab.recordEvents('ja', [{ key: 'I', event: 'hovered' }, { key: 'eat', event: 'spoken' }]);
    // Popup deleted a word in the meantime; recording must not resurrect it.
    delete storage.ja.words.eat;
    await vocab.flushEvents();

    const words = storage.ja.words;
    expect(Object.keys(words)).toEqual(['I', 'cat']);
    expect(words.I).toMatchObject({ viewCount: 3, kanjiViewCounts: { 私: 3 } });
    expect(words.cat).toMatchObject({ viewCount: 36, useKanji: true, kanjiViewCounts: { 猫: 1 } });
    expect(storage.ja.settings).toEqual({ showKanji: true });

    vocab.recordEvents('ja', [{ key: 'I', event: 'shown' }]);
    await vocab.flushEvents();
    expect(storage.ja.words.I.viewCount).toBe(3);
});

test('concurrent writers from tabs and the popup never lose each other\'s updates', async () => {
    await vocab.loadVocab();
    vocab.recordEvents('ja', [{ key: 'cat', event: 'shown' }]);
    await Promise.all([
        vocab.flushEvents(),
        vocabStore.updateVocab('ja', { words: { dog: { native: '犬', viewCount: 0 } } }),
        vocabStore.recordShown('ja', [{ key: 'eat', kanji: [] }]),
        vocabStore.updateVocab('ja', { words: { cat: { useKanji: false } } }),
    ]);
    expect(storage.ja.words.dog).toEqual({ native: '犬', viewCount: 0 });
    expect(storage.ja.words.cat).toMatchObject({ viewCount: 36, useKanji: false });
    expect(storage.ja.words.eat.viewCount).toBe(1);
});

test('popup updates: add only if new, patch without touching counts, delete, settings', async () => {
    await vocabStore.updateVocab('ja', { words: { cat: { native: 'ネコ', viewCount: 0 } }, onlyNew: true });
    expect(storage.ja.words.cat.native).toBe('猫');
    await vocabStore.updateVocab('ja', { words: { cat: { native: 'ネコ', viewCount: 0 }, eat: null }, settings: { voice: 'x' } });
    expect(storage.ja.words.cat).toMatchObject({ native: 'ネコ', viewCount: 35 });
    expect(storage.ja.words).not.toHaveProperty('eat');
    expect(storage.ja.settings).toEqual({ showKanji: true, voice: 'x' });
    const data = await vocabStore.updateVocab('ja', { words: JSON.parse('{"__proto__": {"native": "x"}}') });
    expect(Object.getPrototypeOf(storage.ja.words)).toBe(Object.prototype);
    expect(Object.hasOwn(data.words, '__proto__')).toBe(true);
});

test('queued shown events are sent when the page is hidden or left', async () => {
    await vocab.loadVocab();
    vocab.recordEvents('ja', [{ key: 'cat', event: 'shown' }]);
    window.dispatchEvent(new window.Event('pagehide'));
    expect(browser.runtime.sendMessage).toHaveBeenCalledWith({ type: 'RECORD_SHOWN', lang: 'ja', shown: [{ key: 'cat', kanji: ['猫'] }] });
});

test('hover and speak alone write nothing', async () => {
    vocab.recordEvents('ja', [{ key: 'I', event: 'hovered' }]);
    await vocab.flushEvents();
    expect(browser.storage.local.set).not.toHaveBeenCalled();
});

describe('onVocabChanged', () => {
    const change = (oldWords, newWords, extra = {}) => ({
        ja: {
            oldValue: { settings: { showKanji: true }, words: oldWords },
            newValue: { settings: { showKanji: true }, words: newWords, ...extra },
        },
    });

    test('ignores count-only updates, fires on display changes', async () => {
        await vocab.loadVocab();
        const cb = jest.fn();
        vocab.onVocabChanged(cb);
        const base = { cat: { native: '猫', ruby: 'ねこ', viewCount: 1 } };

        await onChanged(change(base, { cat: { ...base.cat, viewCount: 2, kanjiViewCounts: { 猫: 1 } } }), 'local');
        await onChanged({ tokenCounts: { newValue: {} } }, 'local');
        expect(cb).not.toHaveBeenCalled();

        await onChanged(change(base, { cat: { ...base.cat, useKanji: true } }), 'local');
        await onChanged(change(base, { ...base, dog: { native: '犬' } }), 'local');
        await onChanged(change(base, base, { settings: { showKanji: false } }), 'local');
        expect(cb).toHaveBeenCalledTimes(3);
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
