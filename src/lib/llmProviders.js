import { checkServerAccess } from './urls.js';
import { trackTokens } from './tokenCounter.js';
import { LLM_PROVIDERS } from './constants.js';

const ANTHROPIC_5_FAMILY = /^claude-[a-z]+-5(-|$)/;

const apiError = async (provider, response) => {
    const body = await response.json().catch(() => null);
    const detail = body?.error?.message
        ?? (typeof body?.error === 'string' ? body.error : null)
        ?? (body ? JSON.stringify(body) : response.statusText);
    const err = new Error(`${provider} API error ${response.status}: ${detail}`);
    // Anything else (bad key, model or request) fails the same way again.
    err.retryable = response.status === 429 || response.status >= 500;
    const retryAfter = response.headers.get('retry-after');
    if (retryAfter) {
        const ms = Number.isFinite(Number(retryAfter)) ? Number(retryAfter) * 1000 : Date.parse(retryAfter) - Date.now();
        if (ms >= 0) err.retryAfterMs = ms;
    }
    return err;
};

// Under Chrome's 30s limit for a service worker waiting on a fetch.
export const REQUEST_TIMEOUT_MS = 25000;

// AbortSignal.any needs Firefox 124.
const timeoutOr = signal => {
    const timeout = AbortSignal.timeout(REQUEST_TIMEOUT_MS);
    if (!signal) return timeout;
    const controller = new AbortController();
    [timeout, signal].forEach(s => {
        if (s.aborted) controller.abort(s.reason);
        else s.addEventListener('abort', () => controller.abort(s.reason), { once: true });
    });
    return controller.signal;
};

const postJson = async (provider, url, headers, body, signal) => {
    const response = await fetch(url, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', ...headers },
        body: JSON.stringify(body),
        signal: timeoutOr(signal),
    }).catch(err => {
        // fetch rejects with a TypeError when the network fails.
        if (err instanceof TypeError) err.retryable = true;
        throw err;
    });
    if (!response.ok) throw await apiError(provider, response);
    return response.json();
};

async function callOpenAI({ apiKey, llmModel }, { system, prompt, schema, signal }, url, jsonMode) {
    const data = await postJson('openai', url, apiKey ? { Authorization: `Bearer ${apiKey}` } : {}, {
        model: llmModel,
        messages: [
            { role: 'system', content: system },
            { role: 'user', content: prompt },
        ],
        // OpenAI-compatible local servers differ in which response_format values they accept.
        ...(schema && jsonMode ? { response_format: { type: 'json_object' } } : {}),
    }, signal);
    const text = data.choices?.[0]?.message?.content?.trim() ?? '';
    return {
        text,
        usage: data.usage && { inputTokens: data.usage.prompt_tokens, outputTokens: data.usage.completion_tokens },
    };
}

async function callAnthropic({ apiKey, llmModel }, { system, prompt, schema, signal }) {
    const is5Family = ANTHROPIC_5_FAMILY.test(llmModel);
    const data = await postJson('anthropic', 'https://api.anthropic.com/v1/messages', {
        'x-api-key': apiKey,
        'anthropic-version': '2023-06-01',
        'anthropic-dangerous-direct-browser-access': 'true',
    }, {
        model: llmModel,
        // 5-family models think before answering, which shares this budget.
        max_tokens: is5Family ? 16000 : 4096,
        system,
        messages: [{ role: 'user', content: prompt }],
        ...(is5Family ? {
            output_config: {
                effort: 'low',
                ...(schema ? { format: { type: 'json_schema', schema } } : {}),
            },
        } : {}),
    }, signal);
    return {
        text: data.content?.find(block => block.type === 'text')?.text ?? '',
        usage: data.usage && { inputTokens: data.usage.input_tokens, outputTokens: data.usage.output_tokens },
        stopped: ['refusal', 'max_tokens'].includes(data.stop_reason) && `anthropic response stopped: ${data.stop_reason}`,
    };
}

async function callGoogle({ apiKey, llmModel }, { system, prompt, schema, signal }) {
    const url = `https://generativelanguage.googleapis.com/v1beta/models/${llmModel}:generateContent`;
    const data = await postJson('google', url, { 'x-goog-api-key': apiKey }, {
        systemInstruction: { parts: [{ text: system }] },
        contents: [{ role: 'user', parts: [{ text: prompt }] }],
        ...(schema ? { generationConfig: { responseMimeType: 'application/json' } } : {}),
    }, signal);
    const meta = data.usageMetadata;
    return {
        text: data.candidates?.[0]?.content?.parts?.map(p => p.text ?? '').join('') ?? '',
        usage: meta && {
            inputTokens: meta.promptTokenCount,
            outputTokens: (meta.candidatesTokenCount ?? 0) + (meta.thoughtsTokenCount ?? 0),
        },
    };
}

/**
 * Sends one system+user exchange to the configured provider and returns the reply text.
 * `schema` asks for JSON output where the provider supports it; callers must still validate.
 */
export async function callLlm(settings, request) {
    const { llmProvider } = settings;
    let result;
    switch (llmProvider) {
        case LLM_PROVIDERS.OPENAI:
            result = await callOpenAI(settings, request, 'https://api.openai.com/v1/chat/completions', true);
            break;
        case LLM_PROVIDERS.OPENWEBUI: {
            const base = (settings.baseUrl || 'http://localhost:5000').replace(/\/+$/, '');
            await checkServerAccess(base);
            result = await callOpenAI(settings, request, `${base}/v1/chat/completions`, false);
            break;
        }
        case LLM_PROVIDERS.ANTHROPIC:
            result = await callAnthropic(settings, request);
            break;
        case LLM_PROVIDERS.GOOGLE:
            result = await callGoogle(settings, request);
            break;
        default:
            throw new Error(`Unsupported LLM provider: ${llmProvider}`);
    }
    // Cut-off replies are billed too, so they count before they fail.
    await trackTokens(settings.llmModel, request.prompt, request.system, result.text, result.usage, llmProvider);
    if (result.stopped) throw new Error(result.stopped);
    return result.text;
}

export const NEW_WORDS_SYSTEM_PROMPT = 'You suggest vocabulary for language learners. Reply only in the requested format.';

export const buildNewWordsPrompt = (currentWords, language) => {
    const ruby = language === 'ja' ? ', "ruby": "reading"' : '';
    const format = `{ "native": "translation"${ruby} }`;
    const example = language === 'ja'
        ? '{"girl": {"native": "彼女", "ruby": "かのじょ"}}'
        : `{"${currentWords[0]?.en ?? 'water'}": {"native": "${currentWords[0]?.native ?? '...'}"}}`;

    return `Based on the following list of known words and their usage frequency, suggest 10 *new* words that would be useful to learn next. The words should be related to the existing vocabulary but gradually increase in complexity.

Current vocabulary:
${currentWords.map(w => `${w.en} (${w.viewCount ?? 0})`).join('\n')}

Please respond with a JSON object mapping English words to their translations, in this format:
<json>{ "word": ${format} }</json>

Example:
<json>${example}</json>

Only suggest words that are not already in the list.`;
};
