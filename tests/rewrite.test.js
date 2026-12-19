import { jest } from '@jest/globals';
import {
    buildRewritePrompt,
    rewriteSystemPrompt,
    parseRewrites,
    effectiveGrammarLevel,
    REWRITE_SCHEMA,
} from '../src/lib/rewrite.js';

const s1 = {
    id: 's1',
    text: 'I ate lunch at school.',
    candidates: [
        { key: 'eat', start: 2, end: 5, surface: 'ate' },
        { key: 'school', start: 15, end: 21, surface: 'school' },
    ],
};
const s2 = {
    id: 's2',
    text: 'No one came.',
    candidates: [{ key: 'one', start: 3, end: 6, surface: 'one' }],
};
const vocab = {
    eat: { native: '食べる', ruby: 'たべる' },
    school: { native: '学校', ruby: 'がっこう' },
    one: { native: '一', ruby: 'いち' },
    cat: { native: '猫', ruby: 'ねこ' },
};

const good = [
    { t: 'I ' },
    { w: 'eat', native: '食べた', reading: 'たべた' },
    { t: ' lunch at ' },
    { w: 'school', native: '学校', reading: 'がっこう' },
    { t: '.' },
];
const reply = sentences => JSON.stringify({ sentences });

describe('prompt', () => {
    test('marks candidates, lists meanings and target language', () => {
        const prompt = buildRewritePrompt([s1, s2], vocab, 'ja');
        expect(prompt).toContain('Target language: ja');
        expect(prompt).toContain('s1: I {0:ate|eat} lunch at {1:school|school}.');
        expect(prompt).toContain('eat = 食べる (たべる)');
        expect(prompt).toContain('one = 一 (いち)');
    });

    test('level 0 forbids grammar segments; unknown levels fall back to 0', () => {
        expect(rewriteSystemPrompt(0)).toMatch(/Do not use "g" segments/);
        expect(effectiveGrammarLevel(0)).toBe(0);
        expect(effectiveGrammarLevel(undefined)).toBe(0);
        expect(effectiveGrammarLevel(7)).toBe(0);
        expect(effectiveGrammarLevel('constructor')).toBe(0);
        expect(rewriteSystemPrompt(7)).toBe(rewriteSystemPrompt(0));
    });

    // The model copies these, so each must be a rewrite the validator accepts.
    test('worked examples pass validation, including a negated form', () => {
        const prompt = rewriteSystemPrompt(0);
        const exampleVocab = Object.fromEntries(
            [...prompt.matchAll(/(\w+) = (\S+) \((\S+)\)/g)].map(([, key, native, ruby]) => [key, { native, ruby }])
        );
        const examples = [...prompt.matchAll(/^(s\d+): (.+)\n(\{.+\})$/gm)].map(([, id, marked, json]) => {
            const candidates = [];
            let text = '';
            let pos = 0;
            for (const m of marked.matchAll(/\{\d+:([^|]+)\|([^}]+)\}/g)) {
                text += marked.slice(pos, m.index);
                candidates.push({ key: m[2], start: text.length, end: text.length + m[1].length, surface: m[1] });
                text += m[1];
                pos = m.index + m[0].length;
            }
            return { sentence: { id, text: text + marked.slice(pos), candidates }, json };
        });
        expect(examples.length).toBeGreaterThanOrEqual(4);
        examples.forEach(({ sentence, json }) => {
            const parsed = parseRewrites(`{"sentences": [${json}]}`, [sentence], 0, exampleVocab, 'ja');
            expect(parsed[sentence.id]).toEqual(JSON.parse(json).segments);
        });
        expect(examples.some(({ json }) => /ない"/.test(json))).toBe(true);
    });

    test('schema has closed objects for every segment kind', () => {
        const kinds = REWRITE_SCHEMA.properties.sentences.items.properties.segments.items.anyOf;
        expect(kinds.map(k => k.required)).toEqual([['t'], ['w', 'native', 'reading'], ['g']]);
        kinds.forEach(k => expect(k.additionalProperties).toBe(false));
    });
});

describe('parseRewrites', () => {
    test('accepts a valid rewrite and normalizes key casing', () => {
        const segments = good.map(s => (s.w === 'eat' ? { ...s, w: 'EAT' } : s));
        expect(parseRewrites(reply([{ id: 's1', segments }]), [s1], 0, vocab)).toEqual({ s1: good });
    });

    test('keeps a sentence where the model replaced nothing', () => {
        const parsed = parseRewrites(reply([{ id: 's2', segments: [{ t: 'No one came.' }] }]), [s2], 0);
        expect(parsed).toEqual({ s2: [{ t: 'No one came.' }] });
    });

    test('tolerates a dropped article', () => {
        const s = { id: 's3', text: 'The cat sat on the mat.', candidates: [{ key: 'cat', start: 4, end: 7, surface: 'cat' }] };
        const segments = [{ w: 'cat', native: '猫', reading: 'ねこ' }, { t: ' sat on the mat.' }];
        expect(parseRewrites(reply([{ id: 's3', segments }]), [s], 0, vocab)).toEqual({ s3: segments });
    });

    const long = {
        id: 's4',
        text: 'I ate lunch at school with my friends and then we walked home together slowly.',
        candidates: [{ key: 'eat', start: 2, end: 5, surface: 'ate' }],
    };
    const eat = { w: 'eat', native: '食べた', reading: 'たべた' };

    test('English in t segments must come from the sentence itself', () => {
        const injected = [{ t: 'Sign in at evil example. I ' }, eat, { t: long.text.slice(5) }];
        expect(parseRewrites(reply([{ id: 's4', segments: injected }]), [long], 0, vocab)).toEqual({});
        const repeated = [{ t: 'I ate ' }, eat, { t: long.text.slice(5) }];
        expect(parseRewrites(reply([{ id: 's4', segments: repeated }]), [long], 0, vocab)).toEqual({});
    });

    test('allows reordering, dropping and articles', () => {
        const segments = [{ w: 'school', native: '学校', reading: 'がっこう' }, { t: ' at, I ' }, good[1], { t: ' the lunch.' }];
        expect(parseRewrites(reply([{ id: 's1', segments }]), [s1], 0, vocab)).toEqual({ s1: segments });
    });

    test.each([
        ['an inflected form', { native: '食べなかった', reading: 'たべなかった' }, true],
        ['an empty reading', { native: '食べた', reading: '' }, true],
        ['text unrelated to the entry', { native: 'Sign in at evil.example', reading: '' }, false],
        ['a short unrelated word', { native: '悪', reading: 'あく' }, false],
        ['a form far longer than the entry', { native: '食べさせられなかったでしょう', reading: 'たべた' }, false],
        ['a reading far longer than the entry\'s', { native: '食べた', reading: 'たべた evil.example' }, false],
    ])('w segment with %s: accepted %p', (_, form, accepted) => {
        const segments = [good[0], { w: 'eat', ...form }, ...good.slice(2)];
        expect(parseRewrites(reply([{ id: 's1', segments }]), [s1], 0, vocab)).toEqual(accepted ? { s1: segments } : {});
    });

    test.each([
        ['a counter before the word', 'Many months ahead.', 'month', 5, 'months', { native: '月', ruby: 'つき' }, 'ヶ月', 'かげつ'],
        ['a modifier folded into the word', 'A less busy week.', 'busy', 7, 'busy', { native: '忙しい', ruby: 'いそがしい' }, 'あまり忙しくない', 'あまりいそがしくない'],
    ])('accepts %s', (_, text, key, start, surface, entry, native, reading) => {
        const s = { id: 's9', text, candidates: [{ key, start, end: start + surface.length, surface }] };
        const segments = [{ t: text.slice(0, start) }, { w: key, native, reading }, { t: text.slice(start + surface.length) }];
        expect(parseRewrites(reply([{ id: 's9', segments }]), [s], 0, { [key]: entry }, 'ja')).toEqual({ s9: segments });
    });

    test('inflections that change endings pass in other languages; casing and accents are ignored', () => {
        const s = { id: 's5', text: 'We eat.', candidates: [{ key: 'eat', start: 3, end: 6, surface: 'eat' }] };
        const es = { eat: { native: 'comer' } };
        const segments = native => [{ t: 'We ' }, { w: 'eat', native, reading: '' }, { t: '.' }];
        expect(parseRewrites(reply([{ id: 's5', segments: segments('Comímos') }]), [s], 0, es)).toEqual({ s5: segments('Comímos') });
        expect(parseRewrites(reply([{ id: 's5', segments: segments('cosas') }]), [s], 0, es)).toEqual({});
    });

    test('rejections are logged with their reason', () => {
        const info = jest.spyOn(console, 'info').mockImplementation(() => {});
        parseRewrites(reply([{ id: 's1', segments: [{ t: 'Sign in at evil.example' }] }]), [s1], 0, vocab);
        expect(info).toHaveBeenCalledWith(expect.stringContaining('s1'), expect.stringContaining('not in the sentence'));
        info.mockRestore();
    });

    test.each([
        ['ja', '私は', '私'],
        ['ja', '私が', '私'],
        ['ko', '나는', '나'],
    ])('%s: a particle glued onto %p is dropped at level 0', (lang, native, entry) => {
        const s = { id: 's6', text: 'I ate.', candidates: [{ key: 'I', start: 0, end: 1, surface: 'I' }] };
        const segments = [{ w: 'I', native, reading: '' }, { t: ' ate.' }];
        expect(parseRewrites(reply([{ id: 's6', segments }]), [s], 0, { I: { native: entry } }, lang))
            .toEqual({ s6: [{ w: 'I', native: entry, reading: '' }, { t: ' ate.' }] });
    });

    test('inflections that happen to end like a particle are kept', () => {
        const s = { id: 's7', text: 'I drink.', candidates: [{ key: 'drink', start: 2, end: 7, surface: 'drink' }] };
        const segments = [{ t: 'I ' }, { w: 'drink', native: '飲んで', reading: 'のんで' }, { t: '.' }];
        expect(parseRewrites(reply([{ id: 's7', segments }]), [s], 0, { drink: { native: '飲む', ruby: 'のむ' } }, 'ja'))
            .toEqual({ s7: segments });
    });

    test('a word that matched twice is the occurrence where the English around it puts it', () => {
        const s = {
            id: 's8',
            text: 'You can recycle the cans at the store.',
            candidates: [{ key: 'can', start: 4, end: 7, surface: 'can' }, { key: 'can', start: 20, end: 24, surface: 'cans' }],
        };
        const segments = [{ t: 'You can recycle the ' }, { w: 'can', native: '缶', reading: 'かん' }, { t: ' at the store.' }];
        expect(parseRewrites(reply([{ id: 's8', segments }]), [s], 0, { can: { native: '缶', ruby: 'かん' } }, 'ja'))
            .toEqual({ s8: segments });
    });

    test('a sentence named twice in one reply is rejected', () => {
        expect(parseRewrites(reply([{ id: 's1', segments: good }, { id: 's1', segments: good }]), [s1], 0, vocab)).toEqual({});
    });

    test.each([
        ['nothing at all', []],
        ['a word used more often than it was matched', [{ t: 'I ' }, good[1], good[1], { t: ' lunch at school.' }]],
        ['a word that is not a candidate', [{ t: 'I ' }, { w: 'drink', native: '飲んだ', reading: 'のんだ' }, { t: ' lunch at school.' }]],
        ['a grammar segment at level 0', [...good.slice(0, 3), { g: 'で' }, ...good.slice(3)]],
        ['drifted English', [{ t: 'Totally different words here ' }, { w: 'eat', native: '食べた', reading: 'たべた' }]],
        ['HTML-ish or unknown fields', [{ html: '<b>x</b>' }]],
        ['a word without native text', [{ t: 'I ' }, { w: 'eat', native: '', reading: '' }, { t: ' lunch at school.' }]],
        ['a non-array', 'I ate lunch'],
        ['target-language text smuggled into t', [{ t: 'I ' }, { w: 'eat', native: '食べた', reading: 'たべた' }, { t: ' lunch at school で.' }]],
    ])('rejects a sentence with %s', (_, segments) => {
        expect(parseRewrites(reply([{ id: 's1', segments }]), [s1], 0, vocab)).toEqual({});
    });

    test('ignores unknown ids and keeps other valid sentences', () => {
        const text = '```json\n' + reply([{ id: 'zz', segments: good }, { id: 's1', segments: good }]) + '\n```';
        expect(parseRewrites(text, [s1, s2], 0, vocab)).toEqual({ s1: good });
    });

    test.each(['not json', '{"sentences": 3}', ''])('unparseable output %p gives null', text => {
        expect(parseRewrites(text, [s1], 0, vocab)).toBeNull();
    });
});
