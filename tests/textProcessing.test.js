import { splitSentences, buildMatcher } from '../src/lib/textProcessing.js';
import { japaneseDictionary, defaultDictionaries } from '../src/lib/defaultDictionaries.js';

describe('splitSentences', () => {
    test('returns trimmed sentences with offsets into the original text', () => {
        const text = '  Hello there. How are you?  Fine!';
        const sentences = splitSentences(text);
        expect(sentences.map(s => s.text)).toEqual(['Hello there.', 'How are you?', 'Fine!']);
        sentences.forEach(s => expect(text.slice(s.start, s.end)).toBe(s.text));
    });

    test('splits on Japanese punctuation and keeps trailing text', () => {
        expect(splitSentences('猫です。 dogs are here').map(s => s.text))
            .toEqual(['猫です。', 'dogs are here']);
    });

    test('handles empty and non-string input', () => {
        expect(splitSentences('   ')).toEqual([]);
        expect(splitSentences(undefined)).toEqual([]);
    });
});

describe('buildMatcher', () => {
    const keysIn = (matcher, text) => matcher(text).map(m => [m.key, m.surface]);

    test.each([
        ['cat', 'The cats sat.', [['cat', 'cats']]],
        ['box', 'Two boxes.', [['box', 'boxes']]],
        ['city', 'Big cities.', [['city', 'cities']]],
        ['walk', 'She walked and was walking.', [['walk', 'walked'], ['walk', 'walking']]],
        ['stop', 'It stopped stopping.', [['stop', 'stopped'], ['stop', 'stopping']]],
        ['make', 'Making things.', [['make', 'Making']]],
        ['big', 'A bigger, the biggest.', [['big', 'bigger'], ['big', 'biggest']]],
        ['happy', 'Happier now.', [['happy', 'Happier']]],
        ['eat', 'He ate; they have eaten; eating.', [['eat', 'ate'], ['eat', 'eaten'], ['eat', 'eating']]],
        ['go', 'She goes, went, is going.', [['go', 'goes'], ['go', 'went'], ['go', 'going']]],
        ['write', 'He wrote what was written.', [['write', 'wrote'], ['write', 'written']]],
        ['person', 'Many people.', [['person', 'people']]],
    ])('%s matches inflections in %p', (key, text, expected) => {
        expect(keysIn(buildMatcher([key]), text)).toEqual(expected);
    });

    test('respects word boundaries', () => {
        expect(buildMatcher(['cat'])('category concatenate scat')).toEqual([]);
        expect(keysIn(buildMatcher(['cat']), "the cat's toy")).toEqual([['cat', 'cat']]);
        expect(keysIn(buildMatcher(['I', 'you', 'cat']), "I'm sure you’re right about the cat's toy"))
            .toEqual([['cat', 'cat']]);
    });

    test('default dictionaries leave out words whose usual English sense isn\'t the translation', () => {
        // "no one", "one of", "the day when", "the man who", "what you need"
        const misleading = ['no', 'one', 'when', 'where', 'who', 'what'];
        Object.values(defaultDictionaries).forEach(({ words }) =>
            misleading.forEach(word => expect(Object.keys(words)).not.toContain(word)));
    });

    test('closed-class and short words are not inflected', () => {
        const matcher = buildMatcher(Object.keys(japaneseDictionary.words));
        const text = 'This is her shed by the seed and a wed west. News heeded.';
        expect(matcher(text)).toEqual([]);
    });

    test('returns original key casing and offsets', () => {
        const text = 'Yes, I see.';
        const matches = buildMatcher(['I', 'see', 'yes'])(text);
        expect(matches).toEqual([
            { key: 'yes', start: 0, end: 3, surface: 'Yes' },
            { key: 'I', start: 5, end: 6, surface: 'I' },
            { key: 'see', start: 7, end: 10, surface: 'see' },
        ]);
    });

    test('prefers the longest multi-word entry and tolerates whitespace', () => {
        const matcher = buildMatcher(['ice', 'ice cream', 'cream']);
        expect(keysIn(matcher, 'Two ice\n creams and ice.')).toEqual([
            ['ice cream', 'ice\n creams'],
            ['ice', 'ice'],
        ]);
    });

    test.each([
        ['look for', 'She is looking for it; he looked for it; it looks for us.', [['look for', 'looking for'], ['look for', 'looked for'], ['look for', 'looks for']]],
        ['turn off', 'I turned off the light.', [['turn off', 'turned off']]],
        ['stand out', 'It stood out, and it stands out.', [['stand out', 'stood out'], ['stand out', 'stands out']]],
        ['get used to', 'I got used to it; I am getting used to it.', [['get used to', 'got used to'], ['get used to', 'getting used to']]],
        ['wake up', 'She woke up early.', [['wake up', 'woke up']]],
        ['was born', 'They were born in May; I was born later.', [['was born', 'were born'], ['was born', 'was born']]],
        ['make sense', 'It made sense.', [['make sense', 'made sense']]],
    ])('multi-word %p inflects its verb: %p', (key, text, expected) => {
        expect(keysIn(buildMatcher([key]), text)).toEqual(expected);
    });

    test.each([
        ['turn off', 'Turn the light off.', 'Turn the light off', 'the light'],
        ['pick up', 'She picked it up.', 'picked it up', 'it'],
        ['throw away', 'We threw everything away.', 'threw everything away', 'everything'],
        ['turn off', 'He turned the old kitchen radio off.', null, null],
        ['give up', 'Give up to three.', 'Give up', undefined],
        ['look up', 'Look at it and up.', null, null],
        ['turn off', 'Turn, then off.', null, null],
    ])('separable %p in %p', (key, text, surface, inner) => {
        const found = buildMatcher([key])(text);
        if (surface === null) return expect(found).toEqual([]);
        expect(found.map(c => c.surface)).toEqual([surface]);
        const [c] = found;
        expect(c.inner && text.slice(c.inner.start, c.inner.end)).toBe(inner);
    });

    test('a separable phrasal verb wins over words inside it', () => {
        const found = buildMatcher(['pick up', 'pick', 'book'])('Pick the book up.');
        expect(found.map(c => [c.key, c.surface])).toEqual([['pick up', 'Pick the book up']]);
    });

    test('an exact key wins over another key\'s inflection', () => {
        const matcher = buildMatcher(['see', 'saw']);
        expect(keysIn(matcher, 'I saw a saw.')).toEqual([['saw', 'saw'], ['saw', 'saw']]);
    });

    test('empty vocabulary matches nothing', () => {
        expect(buildMatcher([])('anything')).toEqual([]);
    });

    test('Object.prototype names are ordinary words', () => {
        expect(keysIn(buildMatcher(['constructor', 'toString']), 'A constructor.')).toEqual([['constructor', 'constructor']]);
    });

    test('case-folding look-alikes never produce a match without a key', () => {
        expect(buildMatcher(['sleep'])('ſleep sleep')).toEqual([{ key: 'sleep', start: 6, end: 11, surface: 'sleep' }]);
    });
});
