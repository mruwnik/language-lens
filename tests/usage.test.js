import { dailyUsage, formatTokens, formatCost } from '../src/lib/usage.js';

const D1 = '2026-12-18';
const D2 = '2026-12-19';

test('each day sums every model, priced per model; OpenWebUI is free', () => {
    const counts = {
        'claude-haiku-5-5': { provider: 'anthropic', input: { [D1]: 1e6 }, output: { [D1]: 1e6 } },
        'claude-opus-5-5': { provider: 'anthropic', input: { [D2]: 1e6 }, output: { [D2]: 0 } },
        'llama3': { provider: 'openwebui', input: { [D2]: 5e5 }, output: { [D2]: 5e5 } },
    };
    const [d1, d2] = dailyUsage(counts, [D1, D2], 'claude-haiku-5-5');
    expect(d1).toMatchObject({ date: D1, input: 1e6, output: 1e6, unpriced: 0, estimated: false });
    expect(d1.cost).toBeCloseTo(0.6);
    expect(d2).toMatchObject({ input: 1.5e6, output: 5e5, unpriced: 0 });
    expect(d2.cost).toBeCloseTo(4);
});

test('models without a known price add tokens but no cost', () => {
    const counts = { 'gpt-x': { provider: 'openai', input: { [D1]: 100 }, output: { [D1]: 50 } } };
    expect(dailyUsage(counts, [D1], 'gpt-x')[0]).toMatchObject({ input: 100, output: 50, cost: 0, unpriced: 150 });
});

test('entries recorded before providers were are priced by model id; ones with no model are estimated at the current model\'s price', () => {
    const counts = { 'claude-sonnet-5-5': { input: { [D1]: 1e6 }, output: {} } };
    expect(dailyUsage(counts, [D1], 'claude-opus-5-5')[0]).toMatchObject({ cost: 2, estimated: false });

    counts.undefined = { input: { [D1]: 1e6 }, output: {} };
    const [day] = dailyUsage(counts, [D1], 'claude-opus-5-5');
    expect(day.estimated).toBe(true);
    expect(day.cost).toBeCloseTo(2 + 4);
});

test.each([
    [0, '0'], [950, '950'], [1234, '1.23k'], [322345, '322k'], [1_000_000, '1M'], [1_540_000, '1.54M'], [20_000_000, '20M'],
])('formatTokens(%p) = %p', (n, text) => expect(formatTokens(n)).toBe(text));

test.each([
    [0, '$0.00'], [0.004, '<$0.01'], [0.4234, '$0.42'], [12.5, '$12.50'],
])('formatCost(%p) = %p', (n, text) => expect(formatCost(n)).toBe(text));
