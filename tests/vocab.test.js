import { jest } from '@jest/globals';

let vocab;
let storage;
let onChanged;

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
                get: jest.fn(async keys => {
                    const list = Array.isArray(keys) ? keys : [keys];
                    return Object.fromEntries(list.filter(k => k in storage).map(k => [k, JSON.parse(JSON.stringify(storage[k]))]));
                }),
                set: jest.fn(async update => Object.assign(storage, JSON.parse(JSON.stringify(update)))),
            },
            onChanged: { addListener: jest.fn(fn => { onChanged = fn; }) },
        },
    };
    vocab = require('../src/lib/vocab.js');
});

test('loadVocab returns the current language, words and settings', async () => {
    const v = await vocab.loadVocab();
    expect(v.lang).toBe('ja');
    expect(Object.keys(v.words)).toEqual(['I', 'cat', 'eat']);
    expect(v.settings).toEqual({ showKanji: true });
});

test('shown events update counts once per page, keep key casing and untouched words', async () => {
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
