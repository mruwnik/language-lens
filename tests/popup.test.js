import { jest } from '@jest/globals';

// jsdom lacks it; browsers have it.
AbortSignal.timeout ??= () => new AbortController().signal;

global.browser = {
    storage: {
        local: {
            get: jest.fn(),
            set: jest.fn().mockResolvedValue(),
            remove: jest.fn()
        }
    },
    runtime: {
        sendMessage: jest.fn()
    }
};

const mockWordDisplay = {
    getDisplayParts: jest.fn(data => ({ text: data.native })),
    formatTooltip: jest.fn(data => data.native),
    speakWord: jest.fn(),
    rubySegments: (...args) => jest.requireActual('../src/lib/wordDisplay.js').rubySegments(...args),
};

jest.mock('../lib/wordDisplay.js', () => mockWordDisplay);

const japaneseDictionary = {
    words: {
        hello: {
            native: 'こんにちは',
            ruby: 'こんにちは',
            useKanji: false,
            viewCount: 0,
            kanjiViewCounts: {}
        }
    },
    settings: {
        voice: 'ja-JP',
        minKanjiViews: 100
    }
};

jest.mock('../lib/defaultDictionaries.js', () => ({ defaultDictionaries: { ja: japaneseDictionary } }));

const {
    createWord,
    validateNewWord,
    addWord,
    clearInputs,
    loadLanguageData,
    MESSAGES,
    wordMatchesSearch,
    updateFormPlaceholders,
    handleAddWord,
    renderWords,
    suggestRelatedWords,
    mergeImportedWords,
    populateModels,
    renderLlmStatus,
    normalizeBaseUrl,
} = require('../src/popup/popup.js');
const { handleVocabMessage } = require('../src/background/vocabStore.js');

const XSS = '<img src=x onerror="window.pwned=1">';

let store;
// An item whole: the store keeps views and schedules under the item's own key.
const stored = id => ({ ...store.ja.items[id], ...store[`state:ja:${id}`] });
const useStore = (initial) => {
    store = initial;
    browser.storage.local.get.mockImplementation(async keys => Object.fromEntries(
        [keys].flat().filter(key => key in store).map(key => [key, store[key]])));
    browser.storage.local.set.mockImplementation(async updates => { Object.assign(store, updates); });
    browser.storage.local.remove.mockImplementation(async keys => { [keys].flat().forEach(key => delete store[key]); });
    browser.runtime.sendMessage.mockImplementation(async message => handleVocabMessage(message));
};

describe('Pure Functions', () => {
    describe('createWord', () => {
        test.each([
            ['こんにちは', 'こんにちは', { native: 'こんにちは', ruby: 'こんにちは', viewCount: 0 }],
            ['こんにちは', '', { native: 'こんにちは', viewCount: 0 }],
            ['hello', undefined, { native: 'hello', viewCount: 0 }]
        ])('createWord(%p, %p) => %p', (native, ruby, expected) =>
            expect(createWord(native, ruby)).toEqual(expected));
    });

    describe('validateNewWord', () => {
        const words = { existing: {} };

        test.each([
            ['', 'test', MESSAGES.REQUIRED_FIELDS],
            ['test', '', MESSAGES.REQUIRED_FIELDS],
            ['', '', MESSAGES.REQUIRED_FIELDS],
            ['existing', 'test', MESSAGES.WORD_EXISTS],
            ['constructor', 'test', null],
            ['new', 'test', null]
        ])('validateNewWord(%p, %p) => %p', (en, translation, expected) => {
            expect(validateNewWord(en, translation, words)).toBe(expected);
        });
    });

    describe('clearInputs', () => {
        test.each([
            [[]],
            [[{ value: 'test1' }]],
            [[{ value: 'test1' }, { value: 'test2' }]],
        ])('clearInputs(...%p) clears all values', (inputs) => {
            clearInputs(...inputs);
            inputs.forEach(input => expect(input.value).toBe(''));
        });
    });

    describe('mergeImportedWords', () => {
        const existing = {
            cat: { native: '猫', ruby: 'ねこ', viewCount: 42, kanjiViewCounts: { '猫': 7 } }
        };

        test('adds valid entries, keeping valid counts and dropping unknown fields', () => {
            const { words, added } = mergeImportedWords(existing, {
                dog: { native: '犬', ruby: 'いぬ', viewCount: 3, kanjiViewCounts: { '犬': 2, bad: 'x' }, evil: XSS }
            });
            expect(added).toBe(1);
            expect(words.dog).toEqual({ native: '犬', ruby: 'いぬ', viewCount: 3, kanjiViewCounts: { '犬': 2 } });
        });

        test('keeps the existing counts on a collision', () => {
            const { words, updated } = mergeImportedWords(existing, {
                cat: { native: '猫猫', ruby: 'ねこねこ', viewCount: 0, kanjiViewCounts: {} }
            });
            expect(updated).toBe(1);
            expect(words.cat).toEqual({ native: '猫猫', ruby: 'ねこねこ', viewCount: 42, kanjiViewCounts: { '猫': 7 } });
        });

        test.each([
            [null],
            ['string'],
            [{}],
            [{ native: 5 }],
            [{ native: '' }],
            [{ native: '犬', ruby: 5 }],
        ])('skips invalid entry %p', (entry) => {
            const { words, skipped } = mergeImportedWords(existing, { dog: entry });
            expect(skipped).toBe(1);
            expect(words).toEqual(existing);
        });

        test('does not touch the prototype', () => {
            const imported = JSON.parse('{"__proto__": {"native": "x"}}');
            const { words } = mergeImportedWords({}, imported);
            expect(Object.getPrototypeOf(words)).toBe(Object.prototype);
            expect(Object.hasOwn(words, '__proto__')).toBe(true);
        });
    });
});

describe('Storage Functions', () => {
    describe('loadLanguageData', () => {
        test.each([
            ['ja', { ja: { words: { test: { native: 't' } }, settings: { voice: 'ja-JP' } } }, { test: 't' }, { voice: 'ja-JP' }],
            ['ja', {}, { hello: 'こんにちは' }, japaneseDictionary.settings],
            ['xx', {}, {}, { voice: 'xx-XX' }],
        ])('loadLanguageData(%p) with storage %p shows %p', async (lang, storage, words, settings) => {
            useStore(storage);
            const data = await loadLanguageData(lang);
            expect(Object.fromEntries(Object.entries(data.words).map(([k, w]) => [k, w.native]))).toEqual(words);
            expect(data.settings).toEqual(settings);
            expect(data.version).toBe(2);
        });
    });

    describe('addWord', () => {
        test('adds to what is in storage, not a stale copy', async () => {
            useStore({ ja: { words: { existing: { native: 'x', viewCount: 9 } }, settings: { voice: 'ja-JP' } } });
            expect(await addWord('ja', 'test', 'テスト', 'てすと')).toEqual({ error: null });
            expect(Object.keys(store.ja.items)).toEqual(['x', 'テスト']);
            expect(stored('x')).toMatchObject({ keys: ['existing'], viewCount: 9 });
            expect(stored('テスト')).toMatchObject({ keys: ['test'], reading: 'てすと', viewCount: 0 });
            expect(store.ja.settings).toEqual({ voice: 'ja-JP' });
        });

        test('writes through the background, which serialises vocabulary writes', async () => {
            useStore({ ja: { words: {}, settings: {} } });
            await addWord('ja', 'test', 'テスト', '');
            expect(browser.runtime.sendMessage).toHaveBeenCalledWith({
                type: 'UPDATE_VOCAB', lang: 'ja', update: { words: { test: { native: 'テスト', viewCount: 0 } }, onlyNew: true },
            });
        });

        test('never overwrites an existing word', async () => {
            const existing = { native: 'テスト', ruby: 'てすと', viewCount: 50, kanjiViewCounts: { '漢': 3 } };
            useStore({ ja: { words: { test: existing }, settings: {} } });
            expect(await addWord('ja', 'test', 'テスト2', 'てすと2')).toEqual({ error: MESSAGES.WORD_EXISTS });
            expect(store.ja).toEqual({ words: { test: existing }, settings: {} });
            expect(browser.storage.local.set).not.toHaveBeenCalled();
        });
    });

    describe('suggestRelatedWords', () => {
        const words = { cat: { native: '猫', ruby: 'ねこ', viewCount: 1 } };

        test('sends the current words', async () => {
            browser.runtime.sendMessage.mockResolvedValue({ newWords: { dog: { native: '犬', ruby: 'いぬ' } } });
            expect(await suggestRelatedWords('ja', words)).toEqual([{ en: 'dog', native: '犬', ruby: 'いぬ' }]);
            expect(browser.runtime.sendMessage).toHaveBeenCalledWith({
                type: 'REQUEST_NEW_WORDS',
                payload: { currentWords: [{ en: 'cat', native: '猫', ruby: 'ねこ', viewCount: 1 }], language: 'ja' }
            });
        });

        test.each([
            [undefined, MESSAGES.SUGGESTION_ERROR],
            [{ newWords: {}, error: 'Daily token limit exceeded' }, 'Daily token limit exceeded'],
            [{ newWords: { cat: { native: '猫' }, bad: { native: 1 } } }, MESSAGES.NO_NEW_SUGGESTIONS],
        ])('response %p rejects with %p', async (response, message) => {
            browser.runtime.sendMessage.mockResolvedValue(response);
            await expect(suggestRelatedWords('ja', words)).rejects.toThrow(message);
        });

        test('needs some words first', async () => {
            await expect(suggestRelatedWords('ja', {})).rejects.toThrow(MESSAGES.NO_WORDS_FOR_SUGGESTIONS);
        });
    });
});

test.each([
    ['https://box.example/', 'https://box.example'],
    ['http://localhost:5000', 'http://localhost:5000'],
    ['http://127.0.0.1:8080/', 'http://127.0.0.1:8080'],
    ['http://[::1]:3000', 'http://[::1]:3000'],
    ['http://box.example', null],
    ['ftp://box.example', null],
    ['box', null],
])('an OpenWebUI URL is https unless on this machine: %s', (value, expected) => {
    expect(normalizeBaseUrl(value)).toBe(expected);
});

describe('renderLlmStatus', () => {
    test('shows the last LLM failure as text, and nothing once it has cleared', () => {
        document.body.innerHTML = '<div id="llmStatus" hidden></div>';
        const box = document.getElementById('llmStatus');
        renderLlmStatus({ error: `anthropic API error 404: ${XSS}`, at: Date.now() });
        expect(box.hidden).toBe(false);
        expect(box.textContent).toContain(`LLM unavailable: anthropic API error 404: ${XSS} — using simple replacement`);
        expect(document.querySelector('img')).toBeNull();
        renderLlmStatus(undefined);
        expect(box.hidden).toBe(true);
    });
});

describe('populateModels', () => {
    beforeEach(() => {
        document.body.innerHTML = `
            <select id="llmProvider"><option value="anthropic"></option><option value="openai"></option></select>
            <select id="llmModel"></select>
            <select id="suggestionModel"></select>
            <div id="status"></div>
        `;
        global.fetch = jest.fn();
        browser.runtime.sendMessage.mockResolvedValue({});
    });

    const listModels = (...ids) => ({ ok: true, json: async () => ({ data: ids.map(id => ({ id })), has_more: false }) });

    test('replaces a model the provider no longer serves and keeps a served suggestion model', async () => {
        useStore({ llmProvider: 'anthropic', anthropicApiKey: 'k', llmModel: 'claude-3-haiku-20240307', suggestionModel: 'claude-opus-5-5' });
        fetch.mockResolvedValue(listModels('claude-opus-5-5', 'claude-haiku-5-5'));

        expect(await populateModels('anthropic')).toBe('claude-haiku-5-5');
        expect(store.llmModel).toBe('claude-haiku-5-5');
        expect(store.suggestionModel).toBe('claude-opus-5-5');
        expect(document.getElementById('llmModel').value).toBe('claude-haiku-5-5');
        expect(document.getElementById('suggestionModel').value).toBe('claude-opus-5-5');
    });

    test('keeps saved models when the list could not be fetched', async () => {
        useStore({ llmProvider: 'openai', openaiApiKey: 'k', llmModel: 'some-model', suggestionModel: 'big-model' });
        fetch.mockResolvedValue({ ok: false, status: 500 });
        document.getElementById('llmProvider').value = 'openai';

        expect(await populateModels('openai')).toBe('some-model');
        expect(store).toMatchObject({ llmModel: 'some-model', suggestionModel: 'big-model' });
        expect(document.getElementById('suggestionModel').value).toBe('big-model');
    });

    test('ignores the result if the provider changed meanwhile', async () => {
        useStore({ llmProvider: 'openai', openaiApiKey: 'k', llmModel: 'gpt-x' });
        fetch.mockImplementation(async () => {
            document.getElementById('llmProvider').value = 'anthropic';
            return { ok: true, json: async () => ({ data: [{ id: 'gpt-y-mini', created: 1 }] }) };
        });
        document.getElementById('llmProvider').value = 'openai';

        await populateModels('openai');
        expect(store.llmModel).toBe('gpt-x');
        expect(document.getElementById('llmModel').children.length).toBe(0);
    });
});

describe('Search Functions', () => {
    describe('wordMatchesSearch', () => {
        const wordData = {
            native: '漢字',
            ruby: 'かんじ',
        };

        test.each([
            ['', true],
            ['kan', true],
            ['かん', true],
            ['漢', true],
            ['xyz', false],
            ['かな', false]
        ])('wordMatchesSearch with search term %p returns %p', (searchTerm, expected) => {
            expect(wordMatchesSearch('kanji', wordData, searchTerm)).toBe(expected);
        });

        test('handles missing word data fields', () => {
            expect(wordMatchesSearch('test', {}, 'test')).toBe(true);
        });
    });
});

describe('DOM Functions', () => {
    describe('updateFormPlaceholders', () => {
        test.each([
            ['ja', false],
            ['es', true],
        ])('configures form for %p', (lang, hidden) => {
            document.body.innerHTML = `
                <div class="add-word-form">
                    <input id="newTranslation" />
                    <input id="newFurigana" />
                </div>
            `;
            const newTranslation = document.querySelector('#newTranslation');
            const newFurigana = document.querySelector('#newFurigana');

            updateFormPlaceholders(lang, newTranslation, newFurigana);

            expect(newFurigana.hidden).toBe(hidden);
        });
    });

    describe('handleAddWord', () => {
        beforeEach(() => {
            document.body.innerHTML = '<div id="status"></div><div id="wordList"></div>';
        });

        test('successfully adds word and clears inputs', async () => {
            useStore({ ja: { words: {}, settings: {} } });
            const inputs = {
                newEnglish: { value: 'test' },
                newTranslation: { value: 'テスト' },
                newFurigana: { value: 'てすと' }
            };

            await handleAddWord('ja', inputs);

            expect(inputs.newEnglish.value).toBe('');
            expect(inputs.newTranslation.value).toBe('');
            expect(inputs.newFurigana.value).toBe('');
            expect(stored('テスト')).toMatchObject({ keys: ['test'], reading: 'てすと', viewCount: 0 });
        });

        test('shows an inline error when the word is invalid', async () => {
            useStore({ ja: { words: {}, settings: {} } });
            const inputs = {
                newEnglish: { value: '' },
                newTranslation: { value: 'テスト' },
                newFurigana: { value: 'てすと' }
            };

            await handleAddWord('ja', inputs);

            expect(browser.storage.local.set).not.toHaveBeenCalled();
            expect(document.getElementById('status').textContent).toBe(MESSAGES.REQUIRED_FIELDS);
            expect(window.alert).not.toHaveBeenCalled();
        });
    });

    describe('renderWords', () => {
        let wordList;

        beforeEach(() => {
            document.body.innerHTML = `
                <div class="word-list">
                    <div class="word-item word-header"></div>
                    <div id="wordList"></div>
                </div>
            `;
            wordList = document.getElementById('wordList');
            mockWordDisplay.getDisplayParts.mockImplementation(data => ({ text: data.native }));
            mockWordDisplay.formatTooltip.mockImplementation(data => data.native);
        });

        const kanjiData = {
            words: { test: { native: '漢字', ruby: 'かんじ', useKanji: true } },
            settings: { showKanji: true, voice: 'ja-JP' }
        };

        test('renders words correctly', () => {
            renderWords('ja', kanjiData);

            const wordItems = Array.from(wordList.children);
            expect(wordItems.length).toBe(1);
            const wordItem = wordItems[0];
            expect(wordItem.children[0].textContent).toBe('test');
            expect(wordItem.children[1].textContent).toBe('漢字');
            expect(wordItem.querySelector('.kanji-toggle')).toBeTruthy();
            expect(wordItem.querySelector('.delete-btn')).toBeTruthy();
            expect(wordItem.querySelector('.speak-btn')).toBeTruthy();
        });

        test('retired words stay listed, greyed, and the row control retires or restores the item', async () => {
            useStore({ ja: { words: { cat: { native: '猫' }, dog: { native: '犬' } }, settings: {} } });
            renderWords('ja', await loadLanguageData('ja'));
            const row = key => [...wordList.children].find(r => r.firstChild.textContent === key);
            expect(row('cat').querySelector('.retire-btn').textContent).toBe('retire');

            row('cat').querySelector('.retire-btn').click();
            await new Promise(resolve => setTimeout(resolve, 0));
            expect(browser.runtime.sendMessage).toHaveBeenCalledWith({ type: 'UPDATE_VOCAB', lang: 'ja', update: { retire: { 猫: true } } });
            expect(stored('猫').retired).toBe(true);
            expect(row('cat').classList.contains('retired')).toBe(true);
            expect(row('cat').querySelector('.retire-btn').textContent).toBe('restore');
            expect(row('dog').classList.contains('retired')).toBe(false);

            row('cat').querySelector('.retire-btn').click();
            await new Promise(resolve => setTimeout(resolve, 0));
            expect(stored('猫').retired).toBe(false);
            expect(Object.keys(store).filter(k => k.startsWith('outbox:ja:')).sort().flatMap(k => store[k]).map(e => [e.event, e.source])).toEqual([['retire', 'lens-edit'], ['restore', 'lens-edit']]);
        });

        test('renders furigana as ruby over the kanji only', () => {
            mockWordDisplay.getDisplayParts.mockImplementation(d => ({ base: d.native, reading: d.ruby }));
            renderWords('ja', { words: { good: { native: '良い', ruby: 'よい' } }, settings: {} });
            const cell = wordList.querySelector('.word-native');
            expect([...cell.querySelectorAll('ruby')].map(r => [r.firstChild.textContent, r.querySelector('rt').textContent]))
                .toEqual([['良', 'よ']]);
            expect(cell.textContent).toBe('良よい');
        });

        test('treats word data as text, not HTML', () => {
            mockWordDisplay.getDisplayParts.mockImplementation(d => ({ base: d.native, reading: d.ruby }));
            renderWords('ja', { words: { [XSS]: { native: XSS, ruby: XSS } }, settings: {} });

            expect(document.querySelector('img')).toBeNull();
            const row = wordList.children[0];
            expect(row.children[0].textContent).toBe(XSS);
            expect(row.querySelector('rt').textContent).toBe(XSS);
        });

        test('builds the header', () => {
            renderWords('ja', kanjiData);
            const header = document.querySelector('.word-header');
            expect(header.children[1].textContent).toContain('Reading');
            expect(header.querySelector('.kanji-toggle')).toBeTruthy();
        });

        test('handles empty word list', () => {
            renderWords('ja', { words: {}, settings: {} });
            expect(wordList.children.length).toBe(0);
        });

        test('filters words by search term', () => {
            renderWords('ja', {
                words: {
                    test: { native: '漢字', ruby: 'かんじ' },
                    hello: { native: 'こんにちは', ruby: 'こんにちは' }
                },
                settings: {}
            }, 'test');

            const wordItems = Array.from(wordList.children);
            expect(wordItems.length).toBe(1);
            expect(wordItems[0].children[0].textContent).toBe('test');
        });

        test('speak button speaks the word', () => {
            renderWords('ja', kanjiData);
            wordList.querySelector('.speak-btn').click();
            expect(mockWordDisplay.speakWord).toHaveBeenCalledWith('漢字', 'ja-JP');
        });

        test('deleting shows an undo message that is text, not HTML', async () => {
            useStore({ ja: { words: { [XSS]: { native: 'x' } }, settings: {} } });
            renderWords('ja', await loadLanguageData('ja'));

            wordList.querySelector('.delete-btn').click();
            await new Promise(resolve => setTimeout(resolve, 0));

            expect(stored('x')).toMatchObject({ keys: [], retired: true });
            expect(browser.runtime.sendMessage).toHaveBeenCalledWith({ type: 'UPDATE_VOCAB', lang: 'ja', update: { words: { [XSS]: null } } });
            expect(document.querySelector('img')).toBeNull();
            expect(document.querySelector('.undo-message span').textContent).toBe(`"${XSS}" deleted`);
        });
    });
});
