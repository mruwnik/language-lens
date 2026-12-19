import { loadLlmSettings } from "../lib/settings.js";
import { LLM_PROVIDERS, MODEL_PRICES } from "./constants.js";
import { formatCost, formatTokens, usageBetween } from "./usage.js";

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

const LIMITS = [['Daily', 'daily', getDateKey], ['Monthly', 'monthly', getMonthStartKey]];

/**
 * The caps that apply to calls to `llmModel`, with what has been used so far, summed over all
 * models: USD for a model with a price, else tokens of unpriced models. Self-hosted is free.
 * @returns {Promise<{name: string, unit: 'usd'|'tokens', used: number, limit: number}[]>}
 */
export async function spendingLimits({ llmProvider, llmModel }) {
  if (llmProvider === LLM_PROVIDERS.OPENWEBUI) return [];
  const settings = await loadLlmSettings();
  const counts = await loadTokenCounts();
  const priced = Boolean(MODEL_PRICES[llmModel]);
  return LIMITS.map(([name, period, start]) => {
    const usage = usageBetween(counts, start(), getDateKey(), llmModel);
    return priced
      ? { name, unit: 'usd', used: usage.cost, limit: settings[`${period}CostLimit`] }
      : { name, unit: 'tokens', used: usage.unpriced, limit: settings[`${period}UnpricedTokenLimit`] };
  }).filter(({ limit }) => limit > 0);
}

export const formatLimitAmount = (unit, amount) => {
  if (unit !== 'usd') return formatTokens(amount);
  return Number.isInteger(amount) ? `$${amount}` : formatCost(amount);
};

// Estimates for calls in flight, which are not in the stored counts yet, per unit.
const reserved = { usd: 0, tokens: 0 };

/**
 * Checks the caps counting calls in flight and, if allowed, reserves the estimate until
 * `release()`, which callers must call once the call is over (it has tracked its real usage).
 * @returns {Promise<{allowed: boolean, reason?: string, release: () => void}>}
 */
export function reserveTokens({ llmProvider, llmModel }, inputTokens, outputTokens) {
  return serially(async () => {
    const limits = await spendingLimits({ llmProvider, llmModel });
    if (!limits.length) return { allowed: true, release: () => {} };
    const price = MODEL_PRICES[llmModel];
    const unit = price ? 'usd' : 'tokens';
    const estimate = price
      ? (inputTokens * price.input + outputTokens * price.output) / 1e6
      : inputTokens + outputTokens;
    for (const { name, used, limit } of limits) {
      const total = used + reserved[unit];
      if (total + estimate > limit) {
        const what = unit === 'usd' ? 'spending cap' : 'token limit for unpriced models';
        return {
          allowed: false,
          reason: `${name} ${what} of ${formatLimitAmount(unit, limit)} would be exceeded. Used: ${formatLimitAmount(unit, total)}`,
          release: () => {},
        };
      }
    }
    reserved[unit] += estimate;
    let released = false;
    const release = () => {
      if (released) return;
      released = true;
      reserved[unit] -= estimate;
    };
    return { allowed: true, release };
  });
}
