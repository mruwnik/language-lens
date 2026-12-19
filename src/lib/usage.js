import { LLM_PROVIDERS, MODEL_PRICES } from './constants.js';

const FREE = { input: 0, output: 0 };
// Usage counted while no model was configured lands under a key like these.
const NO_MODEL = new Set(['undefined', 'null', '']);

/**
 * Per day, every model's tokens added up and priced. `unpriced` counts tokens of models with
 * no known price; `estimated` marks days holding tokens that had no model, priced as `currentModel`.
 */
export const dailyUsage = (counts, dates, currentModel) => dates.map(date => {
  const day = { date, input: 0, output: 0, cost: 0, unpriced: 0, estimated: false };
  Object.entries(counts).forEach(([model, { provider, input = {}, output = {} }]) => {
    const tokens = { input: input[date] || 0, output: output[date] || 0 };
    if (!tokens.input && !tokens.output) return;
    day.input += tokens.input;
    day.output += tokens.output;
    const unknown = NO_MODEL.has(model);
    if (unknown) day.estimated = true;
    const price = provider === LLM_PROVIDERS.OPENWEBUI ? FREE : MODEL_PRICES[unknown ? currentModel : model];
    if (!price) day.unpriced += tokens.input + tokens.output;
    else day.cost += (tokens.input * price.input + tokens.output * price.output) / 1e6;
  });
  return day;
});

/** `dailyUsage` summed over the dates from `start` to `end`, inclusive. */
export const usageBetween = (counts, start, end, currentModel) => {
  const dates = new Set();
  Object.values(counts).forEach(({ input = {}, output = {} }) =>
    [...Object.keys(input), ...Object.keys(output)].forEach(date => {
      if (date >= start && date <= end) dates.add(date);
    }));
  return dailyUsage(counts, [...dates], currentModel).reduce((total, day) => ({
    input: total.input + day.input,
    output: total.output + day.output,
    cost: total.cost + day.cost,
    unpriced: total.unpriced + day.unpriced,
    estimated: total.estimated || day.estimated,
  }), { input: 0, output: 0, cost: 0, unpriced: 0, estimated: false });
};

const UNITS =[[1e6, 'M'], [1e3, 'k']];

/** 1234 -> "1.23k", 1_000_000 -> "1M": at most three significant figures. */
export const formatTokens = n => {
  const [scale, unit] = UNITS.find(([size]) => n >= size) ?? [1, ''];
  return `${Number((n / scale).toPrecision(3))}${unit}`;
};

export const formatCost = usd => {
  if (usd > 0 && usd < 0.005) return '<$0.01';
  return `$${usd.toFixed(2)}`;
};
