import { jest } from '@jest/globals';
import { callLlm } from '../src/lib/llmProviders.js';
import { REWRITE_SCHEMA } from '../src/lib/rewrite.js';

const okJson = body => ({ ok: true, status: 200, json: async () => body });
const lastBody = () => JSON.parse(global.fetch.mock.calls.at(-1)[1].body);
const lastUrl = () => global.fetch.mock.calls.at(-1)[0];
const storedTokens = () => browser.storage.local.set.mock.calls.at(-1)[0].tokenCounts;

beforeEach(() => {
    global.fetch = jest.fn();
    browser.storage.local.get.mockResolvedValue({});
    browser.storage.local.set.mockResolvedValue();
});

const request = { system: 'SYS', prompt: 'PROMPT', schema: REWRITE_SCHEMA };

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
            format: { type: 'json_schema', schema: REWRITE_SCHEMA },
        });
        expect(body).not.toHaveProperty('temperature');
        expect(body.max_tokens).toBeGreaterThan(1024);
        expect(Object.values(storedTokens()['claude-haiku-5-5'].input)).toEqual([11]);
        expect(storedTokens()['claude-haiku-5-5'].provider).toBe('anthropic');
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

    test.each(['refusal', 'max_tokens'])('stop_reason %s throws without retry, after counting its tokens', async stopReason => {
        fetch.mockResolvedValue(okJson({
            content: [{ type: 'text', text: '{"sent' }], stop_reason: stopReason, usage: { input_tokens: 5, output_tokens: 16000 },
        }));
        const err = await callLlm(settings('claude-haiku-5-5'), request).catch(e => e);
        expect(err.message).toMatch(stopReason);
        expect(err.retryable).toBeFalsy();
        expect(Object.values(storedTokens()['claude-haiku-5-5'].output)).toEqual([16000]);
    });

    const failWith = (status, headers = {}) => fetch.mockResolvedValue({
        ok: false, status, statusText: 'Error', headers: new Headers(headers),
        json: async () => ({ type: 'error', error: { type: 'some_error', message: 'bad model' } }),
    });

    test('API errors carry a readable message', async () => {
        failWith(400);
        const err = await callLlm(settings('nope'), request).catch(e => e);
        expect(err.message).toBe('anthropic API error 400: bad model');
        expect(err.retryable).toBeFalsy();
    });

    test('rate limits, server errors and network failures are retryable; rate limits say when', async () => {
        failWith(429, { 'retry-after': '3' });
        expect(await callLlm(settings('m'), request).catch(e => e)).toMatchObject({ retryable: true, retryAfterMs: 3000 });
        failWith(529);
        expect(await callLlm(settings('m'), request).catch(e => e)).toMatchObject({ retryable: true });
        fetch.mockRejectedValue(new TypeError('Failed to fetch'));
        expect(await callLlm(settings('m'), request).catch(e => e)).toMatchObject({ retryable: true });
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

    test('requests carry a timeout signal that the caller can also abort', async () => {
        fetch.mockResolvedValue(reply);
        await callLlm({ llmProvider: 'openai', llmModel: 'gpt-4o-mini', apiKey: 'k' }, request);
        expect(fetch.mock.calls.at(-1)[1].signal).toBeInstanceOf(AbortSignal);

        const controller = new AbortController();
        await callLlm({ llmProvider: 'anthropic', llmModel: 'claude-haiku-5-5', apiKey: 'k' }, { ...request, signal: controller.signal })
            .catch(() => {});
        const signal = fetch.mock.calls.at(-1)[1].signal;
        expect(signal.aborted).toBe(false);
        controller.abort();
        expect(signal.aborted).toBe(true);
    });

    test('OpenWebUI uses the configured base URL', async () => {
        fetch.mockResolvedValue(reply);
        browser.permissions = { contains: jest.fn(async () => true) };
        await callLlm({ llmProvider: 'openwebui', llmModel: 'llama', apiKey: 'k', baseUrl: 'https://box:8080/' }, request);
        expect(lastUrl()).toBe('https://box:8080/v1/chat/completions');
        expect(lastBody()).not.toHaveProperty('response_format');
        await callLlm({ llmProvider: 'openwebui', llmModel: 'llama' }, request);
        expect(lastUrl()).toBe('http://localhost:5000/v1/chat/completions');
        expect(global.fetch.mock.calls.at(-1)[1].headers).not.toHaveProperty('Authorization');
    });

    test('OpenWebUI gets nothing over plain http off this machine, nor before access is granted', async () => {
        fetch.mockResolvedValue(reply);
        browser.permissions = { contains: jest.fn(async () => false) };
        const call = baseUrl => callLlm({ llmProvider: 'openwebui', llmModel: 'llama', apiKey: 'k', baseUrl }, request);
        await expect(call('http://box.example')).rejects.toThrow(/https/);
        await expect(call('https://box.example')).rejects.toThrow(/access/);
        expect(browser.permissions.contains).toHaveBeenCalledWith({ origins: ['https://box.example/*'] });
        expect(fetch).not.toHaveBeenCalled();
    });

    test('error objects are not printed as [object Object]', async () => {
        fetch.mockResolvedValue({
            ok: false, status: 401, statusText: 'Unauthorized', headers: new Headers(),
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
