import { loadLlmSettings } from "../lib/settings.js";

/**
 * Get token count for a string based on model
 * This is a rough estimate - for accurate counts you'd want to use model-specific tokenizers
 */
function estimateTokens(text, model) {
  // Rough estimation: ~4 chars per token for English/mixed text
  return Math.ceil(text.length / 4);
}

/**
 * Get today's date in YYYY-MM-DD format
 */
export function getDateKey() {
  return new Date().toISOString().split('T')[0];
}

/**
 * Get the first day of the current month in YYYY-MM-DD format
 */
export function getMonthStartKey() {
  return `${getDateKey().slice(0, 7)}-01`;
}

/**
 * Load token counts from storage
 */
export async function loadTokenCounts() {
  const data = await browser.storage.local.get('tokenCounts');
  return data.tokenCounts || {};
}

/**
 * Update token counts for a model
 */
// Parallel batches would otherwise interleave get/set and lose counts, or all pass the
// limit check before any of them is counted.
let queue = Promise.resolve();
const serially = fn => {
  const run = queue.then(fn);
  queue = run.catch(() => {});
  return run;
};

export function updateTokenCount(model, inputTokens, outputTokens, provider) {
  return serially(() => applyTokenCount(model, inputTokens, outputTokens, provider));
}

async function applyTokenCount(model, inputTokens, outputTokens, provider) {
  const counts = await loadTokenCounts();
  const dateKey = getDateKey();

  // Initialize structure if needed
  counts[model] = counts[model] || { input: {}, output: {} };
  // Prices the usage: a self-hosted model may share a name with a paid one.
  if (provider) counts[model].provider = provider;
  counts[model].input[dateKey] = (counts[model].input[dateKey] || 0) + inputTokens;
  counts[model].output[dateKey] = (counts[model].output[dateKey] || 0) + outputTokens;

  await browser.storage.local.set({ tokenCounts: counts });
  return counts;
}

/**
 * Get token usage for a specific date range
 */
export async function getTokenUsage(model, startDate, endDate) {
  const counts = await loadTokenCounts();
  if (!counts[model]) return { input: 0, output: 0 };

  const modelCounts = counts[model];
  let inputTotal = 0;
  let outputTotal = 0;

  Object.entries(modelCounts.input).forEach(([date, count]) => {
    if (date >= startDate && date <= endDate) {
      inputTotal += count;
    }
  });

  Object.entries(modelCounts.output).forEach(([date, count]) => {
    if (date >= startDate && date <= endDate) {
      outputTotal += count;
    }
  });

  return { input: inputTotal, output: outputTotal };
}

/**
 * Get total token usage for today
 */
export async function getTodayTokenUsage(model) {
  const today = getDateKey();
  return getTokenUsage(model, today, today);
}

/**
 * Track tokens for an API call
 * @param {string} model - The model name
 * @param {string} prompt - The user prompt
 * @param {string} systemPrompt - The system prompt
 * @param {string} response - The model's response
 * @param {Object} actualCounts - Optional actual token counts from the API
 * @param {number} actualCounts.inputTokens - Actual input token count
 * @param {number} actualCounts.outputTokens - Actual output token count
 * @param {string} provider - Which provider served the call
 */
export async function trackTokens(model, prompt, systemPrompt, response, actualCounts = null, provider = undefined) {
  const inputTokens = actualCounts?.inputTokens ?? estimateTokens(prompt + systemPrompt, model);
  const outputTokens = actualCounts?.outputTokens ?? estimateTokens(response, model);
  
  await updateTokenCount(model, inputTokens, outputTokens, provider);
  return { inputTokens, outputTokens };
}

// Estimates for calls in flight, which are not in the stored counts yet.
const reserved = new Map();

/**
 * Checks the limits counting calls in flight and, if allowed, reserves the estimate until
 * `release()`, which callers must call once the call is over (it has tracked its real usage).
 * @returns {Promise<{allowed: boolean, reason?: string, release: () => void}>}
 */
export function reserveTokens(model, inputTokens, outputTokens) {
  return serially(async () => {
    const settings = await loadLlmSettings();
    const estimate = inputTokens + outputTokens;
    const inFlight = reserved.get(model) ?? 0;
    const limits = [
      ['Daily', settings.dailyTokenLimit, getDateKey()],
      ['Monthly', settings.monthlyTokenLimit, getMonthStartKey()],
    ];
    for (const [name, limit, start] of limits) {
      if (!(limit > 0)) continue;
      const usage = await getTokenUsage(model, start, getDateKey());
      const total = usage.input + usage.output + inFlight;
      if (total + estimate > limit) {
        return { allowed: false, reason: `${name} token limit of ${limit} would be exceeded. Current usage: ${total}`, release: () => {} };
      }
    }
    reserved.set(model, inFlight + estimate);
    let released = false;
    const release = () => {
      if (released) return;
      released = true;
      reserved.set(model, reserved.get(model) - estimate);
    };
    return { allowed: true, release };
  });
}
