import { trackTokens } from './tokenCounter.js';
import { LLM_PROVIDERS } from './constants.js';

const ANTHROPIC_5_FAMILY = /^claude-[a-z]+-5(-|$)/;

const apiError = async (provider, response) => {
    const body = await response.json().catch(() => null);
    const detail = body?.error?.message
        ?? (typeof body?.error === 'string' ? body.error : null)
        ?? (body ? JSON.stringify(body) : response.statusText);
    return new Error(`${provider} API error ${response.status}: ${detail}`);
};

const postJson = async (provider, url, headers, body) => {
    const response = await fetch(url, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', ...headers },
        body: JSON.stringify(body),
    });
    if (!response.ok) throw await apiError(provider, response);
    return response.json();
};

async function callOpenAI({ apiKey, llmModel }, { system, prompt, schema }, url, jsonMode) {
    const data = await postJson('openai', url, { Authorization: `Bearer ${apiKey}` }, {
        model: llmModel,
        messages: [
            { role: 'system', content: system },
            { role: 'user', content: prompt },
        ],
        // OpenAI-compatible local servers differ in which response_format values they accept.
        ...(schema && jsonMode ? { response_format: { type: 'json_object' } } : {}),
    });
    const text = data.choices?.[0]?.message?.content?.trim() ?? '';
    return {
        text,
        usage: data.usage && { inputTokens: data.usage.prompt_tokens, outputTokens: data.usage.completion_tokens },
    };
}

async function callAnthropic({ apiKey, llmModel }, { system, prompt, schema }) {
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
    });
    if (data.stop_reason === 'refusal' || data.stop_reason === 'max_tokens') {
        throw new Error(`anthropic response stopped: ${data.stop_reason}`);
    }
    return {
        text: data.content?.find(block => block.type === 'text')?.text ?? '',
        usage: data.usage && { inputTokens: data.usage.input_tokens, outputTokens: data.usage.output_tokens },
    };
}

async function callGoogle({ apiKey, llmModel }, { system, prompt, schema }) {
    const url = `https://generativelanguage.googleapis.com/v1beta/models/${llmModel}:generateContent`;
    const data = await postJson('google', url, { 'x-goog-api-key': apiKey }, {
        systemInstruction: { parts: [{ text: system }] },
        contents: [{ role: 'user', parts: [{ text: prompt }] }],
        ...(schema ? { generationConfig: { responseMimeType: 'application/json' } } : {}),
    });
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
    await trackTokens(settings.llmModel, request.prompt, request.system, result.text, result.usage);
    return result.text;
}

export const SENSE_SYSTEM_PROMPT = `You help a language-learning browser extension. It replaces English words on web pages with words from the learner's vocabulary list. A simple matcher has marked candidate words in each sentence as {index:text|entry}, where entry is the vocabulary word it matched.

For each candidate, decide whether the marked text in that sentence means the same thing as the vocabulary entry, whose translation is given in the vocabulary list. Keep it if it does, whatever its tense, number or form. Drop it if it is used in another sense, is part of a fixed phrase with a different meaning, or is part of a name, title, code or abbreviation.

Examples:
Vocabulary: one = 一 (いち)
s1: No {0:one|one} came, but {1:one|one} dog barked.
Keep [1]. "No one" means nobody, not the number.

Vocabulary: can = 缶 (かん)
s2: You {0:can|can} recycle the {1:can|can}.
Keep [1]. The first "can" is the verb, the entry is the container.

Vocabulary: I = 私 (わたし), read = 読む (よむ)
s3: {0:I|I} {1:read|read} about the {2:I|I}/O bus.
Keep [0, 1]. "I/O" is an abbreviation.

Answer with JSON only, listing every sentence id: {"sentences": [{"id": "s1", "keep": [1]}]}`;

export const SENSE_SCHEMA = {
    type: 'object',
    properties: {
        sentences: {
            type: 'array',
            items: {
                type: 'object',
                properties: {
                    id: { type: 'string' },
                    keep: { type: 'array', items: { type: 'integer' } },
                },
                required: ['id', 'keep'],
                additionalProperties: false,
            },
        },
    },
    required: ['sentences'],
    additionalProperties: false,
};

const markCandidates = ({ text, candidates }) => {
    let out = '';
    let pos = 0;
    candidates.forEach((c, i) => {
        out += text.slice(pos, c.start) + `{${i}:${c.surface}|${c.key}}`;
        pos = c.end;
    });
    return out + text.slice(pos);
};

/** `sentences`: [{id, text, candidates: [{key, start, end, surface}]}] with candidates in text order. */
export const buildSenseFilterPrompt = (sentences, vocab) => {
    const keys = [...new Set(sentences.flatMap(s => s.candidates.map(c => c.key)))];
    const vocabList = keys
        .map(key => {
            const { native = '', ruby } = vocab[key] ?? {};
            return `${key} = ${native}${ruby && ruby !== native ? ` (${ruby})` : ''}`;
        })
        .join('\n');
    const lines = sentences.map(s => `${s.id}: ${markCandidates(s)}`).join('\n');
    return `Vocabulary:\n${vocabList}\n\nSentences:\n${lines}`;
};

const extractJson = text => {
    const start = text.indexOf('{');
    const end = text.lastIndexOf('}');
    if (start < 0 || end < start) return null;
    try {
        return JSON.parse(text.slice(start, end + 1));
    } catch {
        return null;
    }
};

/** Returns {sentenceId: keptIndices} for the sentences the model answered, or null if unusable. */
export const parseSenseFilter = (text, sentences) => {
    const data = extractJson(text ?? '');
    if (!Array.isArray(data?.sentences)) return null;
    const counts = Object.fromEntries(sentences.map(s => [s.id, s.candidates.length]));
    const decisions = {};
    data.sentences.forEach(entry => {
        const count = counts[entry?.id];
        if (count === undefined || !Array.isArray(entry.keep)) return;
        decisions[entry.id] = [...new Set(entry.keep)]
            .filter(i => Number.isInteger(i) && i >= 0 && i < count)
            .sort((a, b) => a - b);
    });
    return decisions;
};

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
