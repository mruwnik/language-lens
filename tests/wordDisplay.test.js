import { getDisplayParts, formatTooltip, rubySegments } from '../src/lib/wordDisplay.js';

describe('formatTooltip', () => {
    test.each([
        [
            { 
                native: '漢字',
                useKanji: true,
                kanjiViewCounts: { '漢': 5, '字': 3 }
            },
            'ja',
            '漢: seen 5 times\n字: seen 3 times'
        ],
        [
            { native: 'hola' },
            'es',
            'hola'
        ],
        [
            { 
                native: '漢字',
                useKanji: true,
                kanjiViewCounts: {}
            },
            'ja',
            '漢字'
        ]
    ])('formatTooltip(%p, %p) => %p', (wordData, lang, expected) =>
        expect(formatTooltip(wordData, lang)).toBe(expected));
});

describe('getDisplayParts', () => {
    test.each([
        [{ native: '漢字', ruby: 'かんじ', useKanji: true }, {}, { text: '漢字' }],
        [{ native: '漢字', ruby: 'かんじ' }, {}, { base: '漢字', reading: 'かんじ' }],
        [{ native: '漢字', ruby: 'かんじ' }, { showKanji: false }, { text: 'かんじ' }],
        [{ native: '漢字', ruby: 'かんじ', kanjiViewCounts: { 漢: 5, 字: 5 } }, { minKanjiViews: 5 }, { text: '漢字' }],
        [{ native: 'gato' }, {}, { text: 'gato' }],
    ])('getDisplayParts(%p, %p) => %p', (word, settings, expected) =>
        expect(getDisplayParts(word, settings)).toEqual(expected));
});

describe('rubySegments puts readings over the kanji only', () => {
    test.each([
        ['良い', 'よい', [['良', 'よ'], ['い']]],
        ['食べなかった', 'たべなかった', [['食', 'た'], ['べなかった']]],
        ['人々', 'ひとびと', [['人々', 'ひとびと']]],
        ['引き出し', 'ひきだし', [['引', 'ひ'], ['き'], ['出', 'だ'], ['し']]],
        ['お茶', 'おちゃ', [['お'], ['茶', 'ちゃ']]],
        ['取り消す', 'トリケス', [['取', 'ト'], ['り'], ['消', 'ケ'], ['す']]],
        ['ケーキ屋', 'けーきや', [['ケーキ'], ['屋', 'や']]],
    ])('%s / %s', (base, reading, expected) => {
        expect(rubySegments(base, reading).map(s => (s.reading ? [s.text, s.reading] : [s.text]))).toEqual(expected);
    });

    test.each([
        ['良い', 'よし'],
        ['食べる', 'たべた'],
    ])('a reading that does not align covers the whole word: %s / %s', (base, reading) => {
        expect(rubySegments(base, reading)).toEqual([{ text: base, reading }]);
    });
});
