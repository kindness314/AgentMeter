import { expect, test } from 'bun:test';
import { applyPrices, priceBook } from './pricing.js';
import { analyze, prepareHistory, report, summarizeHistory } from './analytics.js';

const rate = { tool: 'omp', provider: 'p', model: 'm', currency: 'CNY', input: 2, output: 8, cacheRead: 0.5, cacheWrite: 3 };
const usage = { tool: 'omp', provider: 'p', model: 'm', instance: 'a', session: 's', kind: 'usage', time: 5, id: 'a',
	input: 100, output: 20, cacheRead: 40, cacheWrite: 10, total: 170 };

test('separate cache pricing, replacement and removal keep source records and earlier snapshots unchanged', () => {
	const rows = [usage];
	applyPrices(rows, priceBook([rate]));
	const before = analyze(rows);
	expect(before.totals).toMatchObject({ total: 170, unpriced: 0, costs: [{ amount: 0.00041, amountType: 'local', currency: 'CNY' }] });
	expect(usage).not.toHaveProperty('amount');
	applyPrices(rows, priceBook([{ ...rate, output: 0 }]));
	expect(analyze(rows).totals.costs[0].amount).toBe(0.00025);
	applyPrices(rows, priceBook([]));
	expect(rows).toEqual([usage]);
	expect(analyze(rows).totals.unpriced).toBe(1);
	expect(before.events[0].amount).toBe(0.00041);
});

test('inclusive input bills only fresh input at the full rate, and rejects incomplete or impossible breakdowns', () => {
	for (const tool of ['codex', 'gemini']) {
		const row = { ...usage, tool, total: 120, cacheWrite: undefined };
		const rows = [row, { ...row, cacheRead: 101 }, { ...row, cacheRead: undefined }, { ...row, output: undefined },
			{ ...row, input: 0, cacheRead: 0, output: 0, total: 0 }];
		applyPrices(rows, priceBook([{ ...rate, tool, cacheWrite: 0 }]));
		expect(rows.map(r => 'amount' in r ? r.amount : undefined)).toEqual([0.0003, undefined, undefined, undefined, 0]);
	}
	const rows = [{ ...usage, cacheWrite: undefined }, { ...usage, input: undefined }, { ...usage, cacheRead: undefined }];
	applyPrices(rows, priceBook([rate]));
	expect(analyze(rows).totals.unpriced).toBe(3);
});

test('exact scope, missing provider and zero amounts never replace an existing source price', () => {
	const rows = [{ ...usage, provider: undefined }, { ...usage, model: 'M' }, { ...usage, tool: 'pi' },
		{ ...usage, provider: 'other' }, { ...usage, kind: 'error' }, { ...usage, amount: 0, amountType: 'estimated', currency: 'USD' },
		{ ...usage, amount: 4, amountType: 'actual', currency: 'USD' }, { ...usage, amount: 3 }];
	const original = rows.slice();
	applyPrices(rows, priceBook([rate]));
	expect(rows).toEqual(original);
	applyPrices(rows, priceBook([{ ...rate, provider: '', input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }]));
	expect(rows[0]).toMatchObject({ amount: 0, amountType: 'local' });
	expect(rows.slice(1)).toEqual(original.slice(1));
});

test('local prices remain identifiable through incremental data, search, comparisons and exports', () => {
	const book = priceBook([rate]);
	const rows = [{ ...usage, time: 1, id: '0' }, usage];
	applyPrices(rows, book);
	const history = prepareHistory(rows);
	const options = { from: 5, to: 10, compare: 'previous', filters: { amountType: 'local' }, search: 'CNY' };
	const before = summarizeHistory(history, options);
	const added = [{ ...usage, time: 7, id: 'b' }, { ...usage, time: 8, id: 'c', amount: 0.2, currency: 'CNY', amountType: 'estimated' }];
	applyPrices(added, book);
	history.append(added);
	const after = analyze(history, options);
	expect(before.totals.costs[0].amount).toBe(0.00041);
	expect(after.comparison.costs[0].amount).toBe(0.00041);
	expect(after.totals.costs).toEqual([{ currency: 'CNY', amountType: 'local', amount: 0.00082 }]);
	expect(after.unpricedModels).toEqual([]);
	expect(JSON.parse(report(after, 'json')).totals.costs).toEqual(after.totals.costs);
	for (const format of ['md', 'csv']) expect(report(after, format)).toContain('本地估算 CNY 0.00082');
});

test('invalid or duplicate rates cannot silently change a bill', () => {
	for (const invalid of [{ input: -1 }, { cacheRead: null }, { output: Infinity }, { currency: '123' }, { model: ' ' }, { tool: 'cursor' }]) {
		expect(() => priceBook([{ ...rate, ...invalid }])).toThrow();
	}
	expect(() => priceBook([rate, { ...rate, currency: 'USD' }])).toThrow();
});
