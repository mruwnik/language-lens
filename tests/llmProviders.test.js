import { jest } from '@jest/globals';
import {
    callLlm,
    buildSenseFilterPrompt,
    parseSenseFilter,
    SENSE_SCHEMA,
} from '../src/lib/llmProviders.js';

const okJson = body => ({ ok: true, status: 200, json: async () => body });
const lastBody = () => JSON.parse(global.fetch.mock.calls.at(-1)[1].body);
const lastUrl = () => global.fetch.mock.calls.at(-1)[0];
const storedTokens = () => browser.storage.local.set.mock.calls.at(-1)[0].tokenCounts;

beforeEach(() => {
    global.fetch = jest.fn();
    browser.storage.local.get.mockResolvedValue({});
    browser.storage.local.set.mockResolvedValue();
});

const request = { system: 'SYS', prompt: 'PROMPT', schema: SENSE_SCHEMA };

describe('Anthropic', () => {
    const settings = model => ({ llmProvider: 'anthropic', llmModel: model, apiKey: 'k' });

    test('5-family models get system field, low effort and JSON schema output', async () => {
        fetch.mockResolvedValue(okJson({
            content: [{ type: 'thinking', thinking: '' }, { type: 'text', text: '{"sentences":[]}' }],
            stop_reason: 'end_turn',
            usage: { input_tokens: 11, output_tokens: 7 },
        }));
        const text = await callLlm(settings('claude-haiku-5-5'), request);
        expect(text).toBe('{"sentences":[]}');

        const body = lastBody();
        expect(body.system).toBe('SYS');
        expect(body.messages).toEqual([{ role: 'user', content: 'PROMPT' }]);
        expect(body.output_config).toEqual({
            effort: 'low',
            format: { type: 'json_schema', schema: SENSE_SCHEMA },
        });
        expect(body).not.toHaveProperty('temperature');
        expect(body.max_tokens).toBeGreaterThan(1024);
        expect(Object.values(storedTokens()['claude-haiku-5-5'].input)).toEqual([11]);
    });

    test('older models get no output_config', async () => {
        fetch.mockResolvedValue(okJson({
            content: [{ type: 'text', text: 'x' }], stop_reason: 'end_turn',
            usage: { input_tokens: 1, output_tokens: 1 },
        }));
        await callLlm(settings('claude-3-5-sonnet-latest'), request);
        expect(lastBody()).not.toHaveProperty('output_config');
        expect(lastBody().system).toBe('SYS');
    });

    test.each(['refusal', 'max_tokens'])('stop_reason %s throws', async stopReason => {
        fetch.mockResolvedValue(okJson({
            content: [{ type: 'text', text: '{"sent' }], stop_reason: stopReason, usage: {},
        }));
        await expect(callLlm(settings('claude-haiku-5-5'), request)).rejects.toThrow(stopReason);
    });

    test('API errors carry a readable message', async () => {
        fetch.mockResolvedValue({
            ok: false, status: 400, statusText: 'Bad Request',
            json: async () => ({ type: 'error', error: { type: 'invalid_request_error', message: 'bad model' } }),
        });
        await expect(callLlm(settings('nope'), request)).rejects.toThrow('anthropic API error 400: bad model');
    });
});

describe('OpenAI-compatible', () => {
    const reply = okJson({
        choices: [{ message: { content: '{"sentences":[]}' } }],
        usage: { prompt_tokens: 20, completion_tokens: 5 },
    });

    test('OpenAI uses JSON mode and tracks reported usage', async () => {
        fetch.mockResolvedValue(reply);
        await callLlm({ llmProvider: 'openai', llmModel: 'gpt-4o-mini', apiKey: 'k' }, request);
        expect(lastUrl()).toBe('https://api.openai.com/v1/chat/completions');
        expect(lastBody().response_format).toEqual({ type: 'json_object' });
        expect(lastBody().messages[0]).toEqual({ role: 'system', content: 'SYS' });
        expect(Object.values(storedTokens()['gpt-4o-mini'].output)).toEqual([5]);
    });

    test('OpenWebUI uses the configured base URL', async () => {
        fetch.mockResolvedValue(reply);
        await callLlm({ llmProvider: 'openwebui', llmModel: 'llama', apiKey: 'k', baseUrl: 'http://box:8080/' }, request);
        expect(lastUrl()).toBe('http://box:8080/v1/chat/completions');
        expect(lastBody()).not.toHaveProperty('response_format');
    });

    test('error objects are not printed as [object Object]', async () => {
        fetch.mockResolvedValue({
            ok: false, status: 401, statusText: 'Unauthorized',
            json: async () => ({ error: { message: 'Incorrect API key' } }),
        });
        await expect(callLlm({ llmProvider: 'openai', llmModel: 'm', apiKey: 'k' }, request))
            .rejects.toThrow('openai API error 401: Incorrect API key');
    });
});

describe('Google', () => {
    test('uses v1beta, system instruction, JSON mime type and usageMetadata', async () => {
        fetch.mockResolvedValue(okJson({
            candidates: [{ content: { parts: [{ text: '{"sentences":[]}' }] } }],
            usageMetadata: { promptTokenCount: 30, candidatesTokenCount: 4 },
        }));
        await callLlm({ llmProvider: 'google', llmModel: 'gemini-2.5-flash', apiKey: 'k' }, request);
        expect(lastUrl()).toBe('https://generativelanguage.googleapis.com/v1beta/models/gemini-2.5-flash:generateContent');
        expect(lastBody().systemInstruction).toEqual({ parts: [{ text: 'SYS' }] });
        expect(lastBody().generationConfig).toEqual({ responseMimeType: 'application/json' });
        expect(Object.values(storedTokens()['gemini-2.5-flash'].input)).toEqual([30]);
    });
});

describe('sense filter prompt and parsing', () => {
    const sentences = [
        { id: 's1', text: 'No one has one cat.', candidates: [
            { key: 'one', start: 3, end: 6, surface: 'one' },
            { key: 'one', start: 11, end: 14, surface: 'one' },
        ] },
        { id: 's2', text: 'I saw it.', candidates: [{ key: 'see', start: 2, end: 5, surface: 'saw' }] },
    ];

    test('prompt marks candidates and lists meanings', () => {
        const prompt = buildSenseFilterPrompt(sentences, {
            one: { native: '一', ruby: 'いち' },
            see: { native: '見る', ruby: 'みる' },
        });
        expect(prompt).toContain('s1: No {0:one|one} has {1:one|one} cat.');
        expect(prompt).toContain('s2: I {0:saw|see} it.');
        expect(prompt).toContain('one = 一 (いち)');
        expect(prompt).toContain('see = 見る (みる)');
    });

    test('parses valid output and drops invalid indices and ids', () => {
        const text = '```json\n{"sentences":[{"id":"s1","keep":[1,1,7,-1,"0"]},{"id":"zz","keep":[0]}]}\n```';
        expect(parseSenseFilter(text, sentences)).toEqual({ s1: [1] });
    });

    test.each(['not json', '{"sentences": 3}', ''])('unparseable output %p gives null', text => {
        expect(parseSenseFilter(text, sentences)).toBeNull();
    });
});
