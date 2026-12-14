import { expect, test } from 'bun:test';
import { applyPrices, priceBook } from './pricing.js';
import { simulate } from './scenarios.js';
import { mergeCatalog, readCatalog } from '../desktop/monitor-prices.cjs';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { analyze, prepareHistory, report, summarizeHistory } from './analytics.js';

const rate = { tool: 'omp', provider: 'p', model: 'm', currency: 'CNY', input: 2, output: 8, cacheRead: 0.5, cacheWrite: 3 };
const usage = { tool: 'omp', provider: 'p', model: 'm', instance: 'a', session: 's', kind: 'usage', time: 5, id: 'a',
	input: 100, output: 20, cacheRead: 40, cacheWrite: 10, total: 170 };

const catalogData = (input: number) => ({p:{models:{m:{cost:{input,output:5,cache_read:1,cache_write:3,
	tiers:[{tier:{type:'context',size:150},input:4,output:10,cache_read:2,cache_write:6}]}}}}});

test('damaged downloads leave manual pricing available and a fresh download replaces invalid history', () => {
	const directory = mkdtempSync(join(process.cwd(), '.price-test-'));
	const file = join(directory, 'model-prices.json');
	const initial = mergeCatalog(catalogData(2), null, 10);
	const key = JSON.stringify(['p','m']);
	const [base, tier] = initial.prices[key][0].rule;
	const manual = {...rate, model:'manual'};
	try {
		for (const prices of [null, [], {bad: initial.prices[key]}, ...[[], {}, [null], [{from:0,rule:{}}],
			[{from:0,rule:[]}], [{from:0,rule:[null]}], [{from:0,rule:[{...base,input:-1}]}],
			[{from:0,rule:[tier]}], [{from:0,rule:[base,tier,tier]}], [{from:0,rule:[base]},{from:11,rule:null}],
		].map(versions => ({[key]:versions}))]) {
			const damaged = {...initial, prices};
			writeFileSync(file, JSON.stringify(damaged));
			expect(() => readCatalog(directory)).toThrow('Invalid price catalog');
			const rows = [usage, {...usage,model:'manual'}];
			applyPrices(rows,priceBook([manual],damaged));
			expect(rows[0]).toEqual(usage);
			expect(rows[1]).toMatchObject({amount:0.00041,currency:'CNY'});
			const fresh = mergeCatalog(catalogData(3),damaged,20);
			expect(fresh.prices[key]).toMatchObject([{from:0,rule:[{input:3},tier]}]);
		}
		const removed = mergeCatalog({p:{models:{other:{cost:{input:1,output:2}}}}},initial,20);
		writeFileSync(file, JSON.stringify(removed));
		const rows = [usage,{...usage,time:20}];
		applyPrices(rows,priceBook([],readCatalog(directory)));
		expect(rows[0]).toMatchObject({amount:0.00037});
		expect(rows[1]).not.toHaveProperty('amount');
	} finally { rmSync(directory,{recursive:true,force:true}); }
});

test('published prices honor observation dates, exact context thresholds, local overrides and source zeroes', () => {
	const initial = mergeCatalog(catalogData(2), null, 10);
	const catalog = mergeCatalog(catalogData(3),initial,20);
	const rows = [usage, {...usage,time:20}, {...usage,input:101}, {...usage,provider:'other'}, {...usage,amount:0,amountType:'actual',currency:'USD'}];
	applyPrices(rows,priceBook([],catalog));
	expect(rows.map((r:any)=>r.amount)).toEqual([0.00037,0.00047,0.000744,undefined,0]);
	applyPrices(rows,priceBook([rate],catalog));
	expect(rows.map((r:any)=>r.currency)).toEqual(['CNY','CNY','CNY',undefined,'USD']);
	expect(() => mergeCatalog({},catalog,30)).toThrow();
	expect(() => mergeCatalog(catalogData(-1),catalog,30)).toThrow();
});

test('catalog never guesses missing cache charges, unknown providers, or distinct reasoning prices', () => {
	const cost = {input:2,output:5};
	const catalog = mergeCatalog({openai:{models:{m:{cost},r:{cost:{...cost,reasoning:10}}}}},null,10);
	const base = {...usage,tool:'codex',provider:'',cacheRead:0,cacheWrite:undefined};
	const rows = [base,{...base,cacheRead:1},{...base,tool:'pi',cacheWrite:0},{...base,provider:'proxy'},
		{...base,model:'r'},{...base,cacheRead:undefined},{...base,provider:'openai',tool:'pi',cacheWrite:1}];
	applyPrices(rows,priceBook([],catalog));
	expect(rows.map((r:any)=>r.amount)).toEqual([0.0003,undefined,undefined,undefined,undefined,undefined,undefined]);
});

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
	expect(rows).toMatchObject(original);
	expect(analyze(rows).totals.costs).toEqual([{ currency: 'USD', amountType: 'estimated', amount: 0 },
		{ currency: 'USD', amountType: 'actual', amount: 4 }]);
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

test('decimal prices reconcile local estimates and simulations with independent per-million totals', () => {
	const decimal = {...rate,input:0.1,output:0.2,cacheRead:0.01,cacheWrite:0.15};
	const rows = [{...usage,input:3,output:0,cacheRead:0,cacheWrite:0,total:3},
		{...usage,id:'b',input:120,output:40,cacheRead:30,cacheWrite:20,total:210}];
	applyPrices(rows,priceBook([decimal]));
	// 3 fresh tokens, then (120×10 + 40×20 + 30×1 + 20×15) hundredths per million.
	expect(rows.map((r:any)=>r.amount)).toEqual([3e-7,0.0000233]);
	expect(analyze(rows).totals.costs[0].amount).toBe(0.0000236);
	expect(simulate(rows,decimal)).toMatchObject({total:0.0000236,delta:0,comparable:2});
});

test('cache simulations preserve source money and compare equal output under one local rate', () => {
	const source = { ...usage, currency: 'USD', amount: 0.25, amountType: 'actual' };
	const rows = [source, { ...source, id: 'b', cacheWrite: undefined }, { ...source, id: 'c', provider: 'other' }];
	applyPrices(rows, priceBook([rate]));
	const result = analyze(rows);
	const estimate = { currency: 'CNY', count: 1, withoutCache: 0.00046, withCache: 0.00041,
		readSavings: 0.00006, writePremium: 0.00001, netSavings: 0.00005 };
	for (const stats of [result.totals, result.groups[0], result.trend[0], result.sessions[0]]) {
		expect(stats.cacheCosts).toMatchObject([estimate]);
		expect(stats.cacheCosts[0].savingsRate).toBeCloseTo(5 / 46, 12);
	}
	expect(result.totals.costs).toEqual([{ currency: 'USD', amountType: 'actual', amount: 0.75 }]);
	applyPrices(rows, priceBook([]));
	expect(rows[0]).toEqual(source);
	expect(analyze(rows).totals.cacheCosts).toEqual([]);
	expect(result.totals.cacheCosts[0]).toMatchObject(estimate);
});

test('net savings weight totals by currency, include write losses and keep a zero baseline undefined', () => {
	const book = priceBook([rate, { ...rate, tool: 'codex', currency: 'USD', cacheWrite: 0 },
		{ ...rate, tool: 'gemini', currency: 'EUR', input: 0, output: 0, cacheWrite: 0 }]);
	const rows = [{ ...usage, id: 'a', time: 1, cacheRead: 0, cacheWrite: 100 }, usage];
	applyPrices(rows, book);
	const history = prepareHistory(rows);
	const before = summarizeHistory(history);
	const updates = [{ ...usage, id: 'b', time: 6, cacheRead: 0, cacheWrite: 100 },
		{ ...usage, tool: 'codex', id: 'c', time: 7, cacheWrite: undefined },
		{ ...usage, tool: 'gemini', id: 'd', time: 8, cacheWrite: undefined }];
	applyPrices(updates, book);
	history.append(updates);
	expect(before.totals.cacheCosts[0].count).toBe(2);
	expect(summarizeHistory(history).totals.cacheCosts[0].count).toBe(3);
	const options = { from: 5, to: 10, compare: 'previous' };
	const current = summarizeHistory(history, options);
	const [cny, usd, eur] = current.totals.cacheCosts;
	expect(cny).toMatchObject({ count: 2, currency: 'CNY', withoutCache: 0.00102, withCache: 0.00107, netSavings: -0.00005 });
	expect(cny.savingsRate).toBeCloseTo(-5 / 102, 12);
	expect(usd).toMatchObject({ currency: 'USD', withoutCache: 0.00036, withCache: 0.0003, writePremium: 0, netSavings: 0.00006 });
	expect(eur).toMatchObject({ currency: 'EUR', withoutCache: 0, netSavings: -0.00002, savingsRate: null });
	expect(current.comparison.cacheCosts[0]).toMatchObject({ count: 1, netSavings: -0.0001 });
	expect(analyze(history, { ...options, filters: { tool: 'codex' } }).totals.cacheCosts).toEqual([usd]);
	expect(JSON.parse(report(current, 'json')).totals.cacheCosts).toEqual([cny, usd, eur]);
	for (const format of ['md', 'csv']) {
		const text = report(current, format);
		expect(text).toContain('缓存净节省');
		expect(text).toContain('CNY -0.00005');
		expect(text).toContain('EUR 未知');
	}
});

test('zero reads and decimal break-even never signal a loss', () => {
	const rows = [{ ...usage, cacheRead: 0, cacheWrite: 0 }, { ...usage, model: 'decimal', cacheRead: 2, cacheWrite: 2 }];
	applyPrices(rows, priceBook([{ ...rate, cacheRead: 4, cacheWrite: 1 },
		{ ...rate, model: 'decimal', input: 0.3, cacheRead: 0.1, cacheWrite: 0.5 }]));
	const result = analyze(rows, { groupBy: 'model' });
	expect(result.groups[0].cacheCosts[0]).toMatchObject({ readSavings: 0, writePremium: 0, netSavings: 0, savingsRate: 0 });
	expect(result.groups[1].cacheCosts[0]).toMatchObject({ netSavings: 0, savingsRate: 0 });
	expect(report(result, 'csv')).not.toContain('CNY -0');
});

test('local midnight selects the newest applicable rate, independent of insertion and arrival order', () => {
	const leap = new Date(2024, 1, 29).getTime(), march = new Date(2024, 2, 1).getTime();
	const change = { ...rate, effectiveFrom: '2024-02-29', output: 0 };
	const latest = { ...rate, effectiveFrom: '2024-03-01', currency: 'EUR', input: 4 };
	const rows = [march, leap - 1, leap, march - 1].map(time => ({ ...usage, time, id: String(time) }));
	const original = rows.slice();
	applyPrices(rows, priceBook([latest, rate, change]));
	expect(rows).toMatchObject([{ amount: 0.00061, currency: 'EUR' }, { amount: 0.00041, currency: 'CNY' },
		{ amount: 0.00025, currency: 'CNY' }, { amount: 0.00025, currency: 'CNY' }]);
	const before = analyze(rows);
	applyPrices(rows, priceBook([change, latest]));
	expect(rows[1]).toEqual(original[1]);
	expect(analyze(rows).unpricedModels[0]).toMatchObject({ total: 170, count: 1 });
	applyPrices(rows, priceBook([rate, latest]));
	expect(rows[2]).toMatchObject({ amount: 0.00041 });
	expect(rows[0]).toMatchObject({ currency: 'EUR', amount: 0.00061 });
	expect(before.totals.costs.find(item => item.currency === 'CNY').amount).toBeCloseTo(0.00091, 12);
	applyPrices(rows, priceBook([]));
	expect(rows).toEqual(original);
});

test('dated rules use event time for late arrivals, source-backed simulations, comparisons and exports', () => {
	const cut = new Date(2025, 0, 1).getTime();
	const book = priceBook([rate, { ...rate, effectiveFrom: '2025-01-01', currency: 'USD', cacheRead: 2, cacheWrite: 2 }]);
	const rows = [{ ...usage, time: cut }, { ...usage, time: cut + 1, id: 'b', amount: 0, amountType: 'actual', currency: 'JPY' }];
	applyPrices(rows, book);
	const history = prepareHistory(rows);
	const late = [{ ...usage, time: cut - 1, id: 'c' }];
	applyPrices(late, book);
	history.append(late);
	const result = summarizeHistory(history, { from: cut, to: new Date(2025, 0, 2).getTime(), compare: 'previous' });
	expect(result.totals.costs).toContainEqual({ currency: 'JPY', amountType: 'actual', amount: 0 });
	expect(result.totals.costs).toContainEqual({ currency: 'USD', amountType: 'local', amount: 0.00046 });
	expect(result.totals.cacheCosts).toMatchObject([{ currency: 'USD', count: 2, netSavings: 0 }]);
	expect(result.comparison.cacheCosts).toMatchObject([{ currency: 'CNY', count: 1, netSavings: 0.00005 }]);
	expect(JSON.parse(report(result, 'json')).comparison.costs[0].amount).toBe(0.00041);
	for (const format of ['csv', 'md']) {
		const text = report(result, format);
		expect(text).toContain('本地估算 CNY 0.00041');
		expect(text).toContain('本地估算 USD 0.00046');
	}
});

test('date-only rules have no implicit price before the start and reject ambiguous boundaries', () => {
	const dated = { ...rate, effectiveFrom: '2024-02-29' };
	const rows = [usage];
	applyPrices(rows, priceBook([dated]));
	expect(analyze(rows).totals).toMatchObject({ costs: [], unpriced: 1, cacheCosts: [] });
	for (const effectiveFrom of ['2023-02-29', '2024-11-31', '2024-13-01', '2024-2-9', '2024-01-01Z', '', null, 1]) {
		expect(() => priceBook([{ ...rate, effectiveFrom }])).toThrow('日期');
	}
	expect(() => priceBook([dated, rate, { ...dated, currency: 'EUR' }])).toThrow('已有单价');
	const perHost = [{ ...usage, time: new Date(2024, 2, 1).getTime(), provider: 'other' }];
	applyPrices(perHost, priceBook([dated, { ...dated, provider: 'other', output: 0 }]));
	expect(perHost[0]).toMatchObject({ amount: 0.00025 });
});

test('invalid or duplicate rates cannot silently change a bill', () => {
	for (const invalid of [{ input: -1 }, { cacheRead: null }, { output: Infinity }, { currency: '123' }, { model: ' ' }, { tool: 'cursor' }]) {
		expect(() => priceBook([{ ...rate, ...invalid }])).toThrow();
	}
	expect(() => priceBook([rate, { ...rate, currency: 'USD' }])).toThrow();
});
