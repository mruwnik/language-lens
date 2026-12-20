import { jest } from '@jest/globals';
import {
    buildRewritePrompt,
    rewriteSystemPrompt,
    parseRewrites,
    effectiveGrammarLevel,
    REWRITE_SCHEMA,
    EXAMPLES,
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
const word = (native, ruby, extra = {}) => ({ item: native, native, ...(ruby ? { ruby } : {}), ...extra });
const vocab = {
    eat: [word('食べる', 'たべる')],
    school: [word('学校', 'がっこう')],
    one: [word('一', 'いち')],
    cat: [word('猫', 'ねこ')],
};

const good = [
    { t: 'I ' },
    { w: 'eat', item: '食べる', native: '食べた', reading: 'たべた' },
    { t: ' lunch at ' },
    { w: 'school', item: '学校', native: '学校', reading: 'がっこう' },
    { t: '.' },
];
const reply = sentences => JSON.stringify({ sentences });
const sentence = (text, ...marks) => {
    let from = 0;
    const candidates = marks.map(([surface, key]) => {
        const start = text.indexOf(surface, from);
        from = start + surface.length;
        return { key, start, end: from, surface };
    });
    return { id: 'x', text, candidates };
};
const accepts = (s, segments, v, lang = 'ja', level = 0) =>
    Array.isArray(parseRewrites(reply([{ id: s.id, segments }]), [s], level, v, lang)[s.id]);

describe('prompt', () => {
    test('marks candidates, lists meanings and target language', () => {
        const prompt = buildRewritePrompt([s1, s2], vocab, 'ja');
        expect(prompt).toContain('Target language: ja');
        expect(prompt).toContain('s1: I {0:ate|eat} lunch at {1:school|school}.');
        expect(prompt).toContain('eat = 食べる (たべる)');
        expect(prompt).toContain('one = 一 (いち)');
    });

    test('lists every word for a key, with a note only where it adds a meaning, and only the ones still allowed', () => {
        const time = [word('時間', 'じかん'), word('回', 'かい', { gloss: 'an occurrence' }), word('時', 'とき')];
        const s = sentence('Last time it took a long time.', ['time', 'time'], ['time', 'time']);
        expect(buildRewritePrompt([s], { time }, 'ja')).toContain('time = 時間 (じかん) | 回 (かい) (an occurrence) | 時 (とき)');
        const blocked = { ...s, candidates: s.candidates.map(c => ({ ...c, items: ['時間', '時'] })) };
        expect(buildRewritePrompt([blocked], { time }, 'ja')).toContain('time = 時間 (じかん) | 時 (とき)\n');
        expect(rewriteSystemPrompt(0)).toMatch(/pick the word that fits, or keep the English/);
    });

    test('says "key" for the English and "word" for the Japanese, and no longer asks for near-synonyms', () => {
        const prompt = rewriteSystemPrompt(0);
        expect(prompt).not.toMatch(/entry/);
        expect(prompt).not.toMatch(/near-synonym/);
        expect(prompt).not.toMatch(/not 食べて/);
        expect(prompt).toMatch(/te-form where the clause needs it/);
        expect(prompt).toMatch(/履く/);
        expect(prompt).toMatch(/文字s/);
        expect(prompt).toMatch(/Examples \(Japanese; their words are for the examples only\)/);
    });

    test('level 0 forbids grammar segments; unknown levels fall back to 0', () => {
        expect(rewriteSystemPrompt(0)).toMatch(/Do not use "g" segments/);
        expect(effectiveGrammarLevel(0)).toBe(0);
        expect(effectiveGrammarLevel(undefined)).toBe(0);
        expect(effectiveGrammarLevel(7)).toBe(0);
        expect(effectiveGrammarLevel('constructor')).toBe(0);
        expect(rewriteSystemPrompt(7)).toBe(rewriteSystemPrompt(0));
    });

    // The model copies these, so each must be a rewrite the validator accepts, with real surfaces.
    test('worked examples pass validation, including several senses and a negated form', () => {
        const prompt = rewriteSystemPrompt(0);
        expect(EXAMPLES.length).toBeGreaterThanOrEqual(5);
        EXAMPLES.forEach((ex, i) => {
            const s = { id: `s${i + 1}`, text: ex.text, candidates: ex.candidates };
            ex.candidates.forEach(c => expect(ex.text.slice(c.start, c.end)).toBe(c.surface));
            expect(prompt).toContain(`${s.id}: `);
            const parsed = parseRewrites(reply([{ id: s.id, segments: ex.segments }]), [s], 0, ex.vocab, 'ja');
            const ids = ex.segments.map(seg => (seg.w ? { ...seg, item: pickedId(seg, ex.vocab) } : seg));
            expect(parsed[s.id]).toMatchObject(ids);
        });
        expect(EXAMPLES.some(ex => ex.segments.some(seg => /ない$/.test(seg.native ?? '')))).toBe(true);
        // A form that adds grammar explains it; a dictionary form doesn't.
        EXAMPLES.forEach(ex => ex.segments.filter(seg => seg.w).forEach(seg => {
            const word = ex.vocab[seg.w].find(o => seg.item.startsWith(o.native));
            expect(Boolean(seg.note)).toBe(seg.native !== word.native);
        }));
        expect(EXAMPLES.some(ex => new Set(ex.segments.filter(seg => seg.w).map(seg => seg.item)).size > 1)).toBe(true);
    });

    test('schema has closed objects for every segment kind', () => {
        const kinds = REWRITE_SCHEMA.properties.sentences.items.properties.segments.items.anyOf;
        // "g" stays offered at level 0: taking it out cost about 4 points of correct picks live.
        expect(kinds.map(k => k.required)).toEqual([['t'], ['w', 'item', 'native', 'reading'], ['g']]);
        expect(Object.keys(kinds[1].properties)).toContain('note');
        kinds.forEach(k => expect(k.additionalProperties).toBe(false));
    });
});

const pickedId = (seg, v) => v[seg.w].find(o => seg.item.startsWith(o.native)).item;

describe('parseRewrites', () => {
    test('accepts a valid rewrite and normalizes key casing', () => {
        const segments = good.map(s => (s.w === 'eat' ? { ...s, w: 'EAT' } : s));
        expect(parseRewrites(reply([{ id: 's1', segments }]), [s1], 0, vocab)).toMatchObject({ s1: good });
    });

    test('keeps a sentence where the model replaced nothing', () => {
        const parsed = parseRewrites(reply([{ id: 's2', segments: [{ t: 'No one came.' }] }]), [s2], 0);
        expect(parsed).toEqual({ s2: [{ t: 'No one came.' }] });
    });

    test('tolerates a dropped article', () => {
        const s = { id: 's3', text: 'The cat sat on the mat.', candidates: [{ key: 'cat', start: 4, end: 7, surface: 'cat' }] };
        const segments = [{ w: 'cat', item: '猫 (ねこ)', native: '猫', reading: 'ねこ' }, { t: ' sat on the mat.' }];
        expect(parseRewrites(reply([{ id: 's3', segments }]), [s], 0, vocab)).toMatchObject({ s3: [{ ...segments[0], item: '猫' }, segments[1]] });
    });

    const long = {
        id: 's4',
        text: 'I ate lunch at school with my friends and then we walked home together slowly.',
        candidates: [{ key: 'eat', start: 2, end: 5, surface: 'ate' }],
    };
    const eat = { w: 'eat', item: '食べる', native: '食べた', reading: 'たべた' };

    test('English in t segments must come from the sentence itself', () => {
        const injected = [{ t: 'Sign in at evil example. I ' }, eat, { t: long.text.slice(5) }];
        expect(parseRewrites(reply([{ id: 's4', segments: injected }]), [long], 0, vocab)).toEqual({});
        const repeated = [{ t: 'I ate ' }, eat, { t: long.text.slice(5) }];
        expect(parseRewrites(reply([{ id: 's4', segments: repeated }]), [long], 0, vocab)).toEqual({});
    });

    test('level 0 keeps the English order; articles may come and go', () => {
        const reordered = [{ w: 'school', item: '学校', native: '学校', reading: 'がっこう' }, { t: ' at, I ' }, good[1], { t: ' the lunch.' }];
        expect(accepts(s1, reordered, vocab)).toBe(false);
        expect(accepts(s1, [...good.slice(0, 2), { t: ' the lunch at ' }, ...good.slice(3)], vocab)).toBe(true);
    });

    test.each([
        ['an inflected form', { native: '食べなかった', reading: 'たべなかった' }, true],
        ['an empty reading', { native: '食べた', reading: '' }, true],
        ['text unrelated to the entry', { native: 'Sign in at evil.example', reading: '' }, false],
        ['a short unrelated word', { native: '悪', reading: 'あく' }, false],
        ['a form far longer than the entry', { native: '食べさせられなかったでしょう', reading: 'たべた' }, false],
        ['a reading far longer than the entry\'s', { native: '食べた', reading: 'たべた evil.example' }, false],
    ])('w segment with %s: accepted %p', (_, form, accepted) => {
        const segments = [good[0], { w: 'eat', item: '食べる', ...form }, ...good.slice(2)];
        const parsed = parseRewrites(reply([{ id: 's1', segments }]), [s1], 0, vocab);
        if (accepted) expect(parsed).toMatchObject({ s1: segments });
        else expect(parsed).toEqual({});
    });

    describe('Japanese forms', () => {
        const one = (text, surface, key, entry, native, reading) => {
            const s = sentence(text, [surface, key]);
            const c = s.candidates[0];
            const segments = [{ t: text.slice(0, c.start) }, { w: key, item: entry.native, native, reading }, { t: text.slice(c.end) }];
            return accepts(s, segments, { [key]: [entry] });
        };

        test.each([
            ['a counter before the word', 'Many months ahead.', 'months', 'month', word('月', 'つき'), 'ヶ月', 'かげつ', true],
            ['a te-form', 'I eat and run.', 'eat', 'eat', word('食べる', 'たべる'), '食べて', 'たべて', true],
            ['an irregular stem', 'He came.', 'came', 'come', word('来る', 'くる'), '来た', 'きた', true],
            ['a kana word written in kana', 'Play some music.', 'Play', 'play', word('かける', 'かける'), 'かけて', 'かけて', true],
            // Probes from the design critique, all accepted before.
            ['a different word sharing the last kanji (日本 for 本)', 'I read a book.', 'book', 'book', word('本', 'ほん'), '日本', 'にほん', false],
            ['a different word sharing the first kanji (時計 for 時間)', 'It took a long time.', 'time', 'time', word('時間', 'じかん'), '時計', 'とけい', false],
            ['a made-up reading', 'I go to school.', 'school', 'school', word('学校', 'がっこう'), '学校', 'ぜんぜんちがうよみ', false],
            ['a reading with kanji', 'I go to school.', 'school', 'school', word('学校', 'がっこう'), '学校', '学こう', false],
            // An entry without a reading learns one from here: at most about three kana per kanji.
            ['a reading for a word that has none', 'The cat sat.', 'cat', 'cat', word('猫'), '猫', 'ねこ', true],
            ['a long reading for one kanji', 'I accept it.', 'accept', 'accept', word('承る'), '承る', 'うけたまわる', true],
            ['a reading far longer than its kanji', 'The cat sat.', 'cat', 'cat', word('猫'), '猫', 'ねこねこねこね', false],
            ['a reading in Latin letters', 'I go to school.', 'school', 'school', word('学校', 'がっこう'), '学校', 'gakkou', false],
            ['a kanji the word does not have', 'I eat.', 'eat', 'eat', word('食べる', 'たべる'), '食事', 'しょくじ', false],
        ])('%s', (_, text, surface, key, entry, native, reading, accepted) => {
            expect(one(text, surface, key, entry, native, reading)).toBe(accepted);
        });

        test('a number and counter, with the English number dropped; a counter reading changes after it', () => {
            const times = sentence('I went three times.', ['times', 'time']);
            expect(accepts(times, [{ t: 'I went ' }, { w: 'time', item: '回', native: '三回', reading: 'さんかい' }, { t: '.' }], { time: [word('回', 'かい')] })).toBe(true);
            const people = sentence('Two people came.', ['people', 'person']);
            expect(accepts(people, [{ w: 'person', item: '人', native: '二人', reading: 'ふたり' }, { t: ' came.' }], { person: [word('人', 'ひと')] })).toBe(true);
        });

        test('来る and する may change their stem in the reading', () => {
            expect(one('Come here.', 'Come', 'come', word('来る', 'くる'), '来て', 'きて')).toBe(true);
            expect(one('Do it.', 'Do', 'do', word('する', 'する'), 'して', 'して')).toBe(true);
        });
    });

    describe('grammar carried by the Japanese form', () => {
        const like = { like: [word('好き', 'すき')] };
        const know = { know: [word('知る', 'しる')] };
        const eats = { eat: [word('食べる', 'たべる')] };
        const important = { important: [word('重要', 'じゅうよう')] };
        const good_ = { good: [word('良い', 'よい')] };

        test.each([
            ['a dropped negation (I do not like → I 好き)', sentence('I do not like cats.', ['like', 'like']), [{ t: 'I ' }, { w: 'like', item: '好き', native: '好き', reading: 'すき' }, { t: ' cats.' }], like, false],
            ['negation moved into the form', sentence("I don't know.", ['know', 'know']), [{ t: 'I ' }, { w: 'know', item: '知る', native: '知らない', reading: 'しらない' }, { t: '.' }], know, true],
            ['negation kept in English with the plain form', sentence("I don't know.", ['know', 'know']), [{ t: "I don't " }, { w: 'know', item: '知る', native: '知る', reading: 'しる' }, { t: '.' }], know, true],
            ["negation said twice (don't 知らない)", sentence("I don't know.", ['know', 'know']), [{ t: "I don't " }, { w: 'know', item: '知る', native: '知らない', reading: 'しらない' }, { t: '.' }], know, false],
            ["negation said twice (doesn't 食べない)", sentence("She doesn't eat meat.", ['eat', 'eat']), [{ t: "She doesn't " }, { w: 'eat', item: '食べる', native: '食べない', reading: 'たべない' }, { t: ' meat.' }], eats, false],
            ['a negative form with no negation to move', sentence('She eats meat.', ['eats', 'eat']), [{ t: 'She ' }, { w: 'eat', item: '食べる', native: '食べない', reading: 'たべない' }, { t: ' meat.' }], eats, false],
            ['a dropped "no" (I have no money → I have お金)', sentence('I have no money.', ['money', 'money']), [{ t: 'I have ' }, { w: 'money', item: 'お金', native: 'お金', reading: 'おかね' }, { t: '.' }], { money: [word('お金', 'おかね')] }, false],
            ['"nobody" moved into the form', sentence('Nobody reads it.', ['reads', 'read']), [{ w: 'read', item: '読む', native: '読まない', reading: 'よまない' }, { t: ' it.' }], { read: [word('読む', 'よむ')] }, true],
            ['an obligation form, which is not a negation', sentence('We have to choose between two bad options.', ['choose', 'choose']), [{ t: 'We ' }, { w: 'choose', item: '選ぶ', native: '選ばなければならない', reading: 'えらばなければならない' }, { t: ' between two bad options.' }], { choose: [word('選ぶ', 'えらぶ')] }, true],
            ['a word that is negative-looking itself', sentence('Few cats.', ['Few', 'few']), [{ w: 'few', item: '少ない', native: '少ない', reading: 'すくない' }, { t: ' cats.' }], { few: [word('少ない', 'すくない')] }, true],
            ['comparison said twice (より重要 than)', sentence('Speed is more important than proximity.', ['important', 'important']), [{ t: 'Speed is ' }, { w: 'important', item: '重要', native: 'より重要', reading: 'よりじゅうよう' }, { t: ' than proximity.' }], important, false],
            ['comparison said twice (a より良い term than)', sentence('It is a better term than that.', ['better', 'good']), [{ t: 'It is a ' }, { w: 'good', item: '良い', native: 'より良い', reading: 'よりよい' }, { t: ' term than that.' }], good_, false],
            ['the plain word with the English comparison kept (more 重要)', sentence('Speed is more important than proximity.', ['important', 'important']), [{ t: 'Speed is more ' }, { w: 'important', item: '重要', native: '重要', reading: 'じゅうよう' }, { t: ' than proximity.' }], important, true],
        ])('%s: accepted %p', (_, s, segments, v, accepted) => {
            expect(accepts(s, segments, v)).toBe(accepted);
        });
    });

    test('a scrambled order is rejected at level 0 (The man bit the 犬)', () => {
        const s = sentence('The dog bit the man.', ['dog', 'dog']);
        const segments = [{ t: 'The man bit the ' }, { w: 'dog', item: '犬', native: '犬', reading: 'いぬ' }, { t: '.' }];
        expect(accepts(s, segments, { dog: [word('犬', 'いぬ')] })).toBe(false);
    });

    test('numbers and punctuation must match the original', () => {
        const s = sentence('Wait, was it 5 or 50?', ['Wait', 'wait']);
        const v = { wait: [word('待つ', 'まつ')] };
        const wait = { w: 'wait', item: '待つ', native: '待って', reading: 'まって' };
        expect(accepts(s, [wait, { t: ', was it 5 or 50?' }], v)).toBe(true);
        expect(accepts(s, [wait, { t: ', was it 50 or 5?' }], v)).toBe(false);
        expect(accepts(s, [wait, { t: '!!! was it 5 or 50?' }], v)).toBe(false);
        const months = sentence('In 3 months.', ['months', 'month']);
        const m = { month: [word('月', 'つき')] };
        expect(accepts(months, [{ t: 'In ' }, { w: 'month', item: '月', native: '3ヶ月', reading: 'さんかげつ' }, { t: '.' }], m)).toBe(true);
    });

    test('a number may move into the form, but is never said twice', () => {
        const months = sentence('In 3 months.', ['months', 'month']);
        const m = { month: [word('月', 'つき')] };
        const form = native => ({ w: 'month', item: '月', native, reading: 'さんかげつ' });
        expect(accepts(months, [{ t: 'In ' }, form('三ヶ月'), { t: '.' }], m)).toBe(true);
        expect(accepts(months, [{ t: 'In 3 ' }, form('三ヶ月'), { t: '.' }], m)).toBe(false);
        expect(accepts(months, [{ t: 'In 3 ' }, form('3ヶ月'), { t: '.' }], m)).toBe(false);
        expect(accepts(months, [{ t: 'In ' }, form('五ヶ月'), { t: '.' }], m)).toBe(false);
        const points = sentence('We got three points.', ['points', 'point']);
        const p = { point: [word('点', 'てん')] };
        const pt = native => ({ w: 'point', item: '点', native, reading: 'さんてん' });
        expect(accepts(points, [{ t: 'We got three ' }, pt('三点'), { t: '.' }], p)).toBe(false);
        expect(accepts(points, [{ t: 'We got ' }, pt('三点'), { t: '.' }], p)).toBe(true);
        expect(accepts(points, [{ t: 'We got three ' }, pt('点'), { t: '.' }], p)).toBe(true);
        // Words written with a numeral that mean no number: 一番 (most) in a form.
        const best = sentence('One of the best things.', ['best', 'good']);
        expect(accepts(best, [{ t: 'One of the ' }, { w: 'good', item: '良い', native: '一番良い', reading: 'いちばんよい' }, { t: ' things.' }], { good: [word('良い', 'よい')] })).toBe(true);
        // A word that is written with a numeral adds no number (一緒 = together).
        const together = sentence('We ate together.', ['together', 'together']);
        expect(accepts(together, [{ t: 'We ate ' }, { w: 'together', item: '一緒', native: '一緒に', reading: 'いっしょに' }, { t: '.' }], { together: [word('一緒', 'いっしょ')] })).toBe(true);
    });

    describe('several words for one key', () => {
        const time = [word('時間', 'じかん'), word('回', 'かい'), word('時', 'とき')];
        const market = [word('市場', 'いちば', { item: '市場#いちば' }), word('市場', 'しじょう', { item: '市場#しじょう' })];
        const timeSentence = sentence('I went three times.', ['times', 'time']);
        const segs = (item, native, reading) => [{ t: 'I went ' }, { w: 'time', item, native, reading }, { t: '.' }];

        test('the segment names the item it used, and the form is checked against that item', () => {
            const parsed = parseRewrites(reply([{ id: 'x', segments: segs('回 (かい)', '三回', 'さんかい') }]), [timeSentence], 0, { time }, 'ja');
            expect(parsed.x[1]).toMatchObject({ w: 'time', item: '回', native: '三回', reading: 'さんかい' });
            expect(accepts(timeSentence, segs('時間 (じかん)', '三回', 'さんかい'), { time })).toBe(false);
            expect(accepts(timeSentence, segs('猫 (ねこ)', '猫', 'ねこ'), { time })).toBe(false);
        });

        test('two items written the same are told apart by the reading', () => {
            const s = sentence('The stock market fell.', ['market', 'market']);
            const seg = item => [{ t: 'The stock ' }, { w: 'market', item, native: '市場', reading: 'しじょう' }, { t: ' fell.' }];
            expect(parseRewrites(reply([{ id: 'x', segments: seg('市場 (しじょう)') }]), [s], 0, { market }, 'ja').x[1].item).toBe('市場#しじょう');
            expect(accepts(s, seg('市場'), { market })).toBe(false);
        });

        test('an item no longer allowed in the sentence is refused', () => {
            const s = { ...timeSentence, candidates: timeSentence.candidates.map(c => ({ ...c, items: ['時間'] })) };
            expect(accepts(s, segs('回 (かい)', '三回', 'さんかい'), { time })).toBe(false);
        });
    });

    test('inflections that change endings pass in other languages; casing and accents are ignored', () => {
        const s = { id: 's5', text: 'We eat.', candidates: [{ key: 'eat', start: 3, end: 6, surface: 'eat' }] };
        const es = { eat: [{ item: 'comer', native: 'comer' }] };
        const segments = native => [{ t: 'We ' }, { w: 'eat', item: 'comer', native, reading: '' }, { t: '.' }];
        expect(parseRewrites(reply([{ id: 's5', segments: segments('Comímos') }]), [s], 0, es)).toMatchObject({ s5: segments('Comímos') });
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
        const segments = [{ w: 'I', item: entry, native, reading: '' }, { t: ' ate.' }];
        expect(parseRewrites(reply([{ id: 's6', segments }]), [s], 0, { I: [{ item: entry, native: entry }] }, lang))
            .toMatchObject({ s6: [{ w: 'I', item: entry, native: entry, reading: '' }, { t: ' ate.' }] });
    });

    test('inflections that happen to end like a particle are kept', () => {
        const s = { id: 's7', text: 'I drink.', candidates: [{ key: 'drink', start: 2, end: 7, surface: 'drink' }] };
        const segments = [{ t: 'I ' }, { w: 'drink', item: '飲む', native: '飲んで', reading: 'のんで' }, { t: '.' }];
        expect(parseRewrites(reply([{ id: 's7', segments }]), [s], 0, { drink: [word('飲む', 'のむ')] }, 'ja'))
            .toMatchObject({ s7: segments });
    });

    test('a word that matched twice is the occurrence where the English around it puts it', () => {
        const s = {
            id: 's8',
            text: 'You can recycle the cans at the store.',
            candidates: [{ key: 'can', start: 4, end: 7, surface: 'can' }, { key: 'can', start: 20, end: 24, surface: 'cans' }],
        };
        const segments = [{ t: 'You can recycle the ' }, { w: 'can', item: '缶', native: '缶', reading: 'かん' }, { t: ' at the store.' }];
        expect(parseRewrites(reply([{ id: 's8', segments }]), [s], 0, { can: [word('缶', 'かん')] }, 'ja'))
            .toMatchObject({ s8: segments });
    });

    describe('grammar notes', () => {
        const higher = sentence('The price is higher now.', ['higher', 'high']);
        const v = { high: [word('高い', 'たかい')] };
        const segs = extra => [{ t: 'The price is ' }, { w: 'high', item: '高い', native: 'より高い', reading: 'よりたかい', ...extra }, { t: ' now.' }];
        const noteOf = extra => parseRewrites(reply([{ id: 'x', segments: segs(extra) }]), [higher], 0, v, 'ja').x?.[1].note;

        test('a short note on a form is kept, trimmed', () => {
            expect(noteOf({ note: ' より = more than (comparative) ' })).toBe('より = more than (comparative)');
        });

        test('a note with digits (a phone number, a code) is dropped, not the sentence', () => {
            expect(noteOf({ note: 'call 0800 123 456' })).toBe('より: comparative, more than');
            expect(noteOf({ note: 'code ４２' })).toBe('より: comparative, more than');
        });

        test('a long or link-like note is dropped, not the sentence', () => {
            expect(noteOf({ note: 'x'.repeat(81) })).toBe('より: comparative, more than');
            expect(noteOf({ note: 'see https://evil.example' })).toBe('より: comparative, more than');
            expect(noteOf({ note: 'visit evil.example now' })).toBe('より: comparative, more than');
        });

        test('a より form without a note gets one; a plain form gets none', () => {
            expect(noteOf({})).toBe('より: comparative, more than');
            const plain = parseRewrites(reply([{ id: 'x', segments: [{ t: 'The price is ' }, { w: 'high', item: '高い', native: '高い', reading: 'たかい' }, { t: ' now.' }] }]), [{ ...higher, text: 'The price is high now.', candidates: [{ key: 'high', start: 13, end: 17, surface: 'high' }] }], 0, v, 'ja');
            expect(plain.x[1]).not.toHaveProperty('note');
        });
    });

    test('"w" may name the matched text instead of the key', () => {
        const s = sentence('Japanese uses thousands of characters.', ['characters', 'character']);
        const segments = [{ t: 'Japanese uses thousands of ' }, { w: 'characters', item: '文字', native: '文字', reading: 'もじ' }, { t: '.' }];
        const parsed = parseRewrites(reply([{ id: 'x', segments }]), [s], 0, { character: [word('文字', 'もじ')] }, 'ja');
        expect(parsed.x[1]).toMatchObject({ w: 'character', item: '文字', native: '文字', reading: 'もじ' });
    });

    test('each word records the candidate it replaced, also for a key matched twice', () => {
        const s = sentence('You can recycle the cans.', ['can', 'can'], ['cans', 'can']);
        const segments = [{ t: 'You can recycle the ' }, { w: 'can', item: '缶', native: '缶', reading: 'かん' }, { t: '.' }];
        expect(parseRewrites(reply([{ id: 'x', segments }]), [s], 0, { can: [word('缶', 'かん')] }, 'ja').x[1].c).toBe(1);
    });

    describe('a phrasal verb with its object between', () => {
        const text = 'Please turn the light off now.';
        const start = text.indexOf('turn');
        const s = { id: 'x', text, candidates: [{ key: 'turn off', start, end: text.indexOf(' now'), surface: 'turn the light off', inner: { start: start + 5, end: start + 14 } }] };
        const v = { 'turn off': [word('消す', 'けす')] };
        const off = { w: 'turn off', item: '消す', native: '消して', reading: 'けして', note: 'te-form: please …' };

        test('is shown whole to the model, with how to answer it only in batches that have one', () => {
            const prompt = buildRewritePrompt([s], v, 'ja');
            expect(prompt).toContain('{0:turn the light off|turn off}');
            expect(prompt).toMatch(/words between its verb and particle/);
            expect(buildRewritePrompt([s1], vocab, 'ja')).not.toMatch(/words between/);
            expect(rewriteSystemPrompt(0)).not.toMatch(/words between/);
        });

        test('the word stands for verb and particle, and the object follows it in English', () => {
            expect(accepts(s, [{ t: 'Please ' }, off, { t: ' the light now.' }], v)).toBe(true);
        });

        test.each([
            ['the object dropped', [{ t: 'Please ' }, off, { t: ' now.' }]],
            ['the object changed', [{ t: 'Please ' }, off, { t: ' the lamp now.' }]],
            ['the object before the word', [{ t: 'Please the light ' }, off, { t: ' now.' }]],
            ['the particle kept as well', [{ t: 'Please ' }, off, { t: ' the light off now.' }]],
            ['nothing after the word', [{ t: 'Please ' }, off]],
        ])('rejects %s', (_, segments) => {
            expect(accepts(s, segments, v)).toBe(false);
        });
    });

    test('a grammar segment at level 0 is dropped, not the whole sentence', () => {
        expect(parseRewrites(reply([{ id: 's1', segments: [...good.slice(0, 3), { g: 'で' }, ...good.slice(3)] }]), [s1], 0, vocab)).toMatchObject({ s1: good });
    });

    test('a sentence named twice in one reply is rejected', () => {
        expect(parseRewrites(reply([{ id: 's1', segments: good }, { id: 's1', segments: good }]), [s1], 0, vocab)).toEqual({});
    });

    test.each([
        ['nothing at all', []],
        ['a word used more often than it was matched', [{ t: 'I ' }, good[1], good[1], { t: ' lunch at school.' }]],
        ['a word that is not a candidate', [{ t: 'I ' }, { w: 'drink', item: '飲む', native: '飲んだ', reading: 'のんだ' }, { t: ' lunch at school.' }]],
        ['drifted English', [{ t: 'Totally different words here ' }, good[1]]],
        ['HTML-ish or unknown fields', [{ html: '<b>x</b>' }]],
        ['a word without native text', [{ t: 'I ' }, { ...good[1], native: '', reading: '' }, { t: ' lunch at school.' }]],
        ['a non-array', 'I ate lunch'],
        ['target-language text smuggled into t', [{ t: 'I ' }, good[1], { t: ' lunch at school で.' }]],
    ])('rejects a sentence with %s', (_, segments) => {
        expect(parseRewrites(reply([{ id: 's1', segments }]), [s1], 0, vocab)).toEqual({});
    });

    test('ignores unknown ids and keeps other valid sentences', () => {
        const text = '```json\n' + reply([{ id: 'zz', segments: good }, { id: 's1', segments: good }]) + '\n```';
        expect(parseRewrites(text, [s1, s2], 0, vocab)).toMatchObject({ s1: good });
    });

    test.each(['not json', '{"sentences": 3}', ''])('unparseable output %p gives null', text => {
        expect(parseRewrites(text, [s1], 0, vocab)).toBeNull();
    });
});

describe('English the model writes', () => {
    test('may only drop words and change spacing: no symbol the sentence did not have', () => {
        const withT = middle => accepts(s1, [good[0], good[1], { t: middle }, good[3], good[4]], vocab);
        expect(withT(' lunch at ')).toBe(true);
        expect(withT('  lunch  at ')).toBe(true);
        expect(withT(' lunch $ at ')).toBe(false);
        expect(withT(' lunch @ at ')).toBe(false);
        expect(withT(' lunch <at> ')).toBe(false);
        expect(withT(' lunch ⚠ at ')).toBe(false);
    });

    test('symbols the sentence has, like the code placeholder, may stay', () => {
        const s = sentence('I ate ⟨code⟩ at school.', ['ate', 'eat'], ['school', 'school']);
        expect(accepts(s, [{ t: 'I ' }, good[1], { t: ' ⟨code⟩ at ' }, good[3], { t: '.' }], vocab)).toBe(true);
    });
});

describe('Chinese readings', () => {
    const study = sentence('We study here.', ['study', 'study']);
    const v = { study: [word('学习', 'xuéxí')] };
    const withReading = reading => accepts(study, [{ t: 'We ' }, { w: 'study', item: '学习', native: '学习', reading }, { t: ' here.' }], v, 'zh');
    test('are pinyin, with tone marks or numbers', () => {
        expect(withReading('xuéxí')).toBe(true);
        expect(withReading('xue2 xi2')).toBe(true);
        expect(withReading('がくしゅう')).toBe(false);
        expect(withReading('see evil.example')).toBe(false);
    });
});
