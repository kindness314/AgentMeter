import { expect, test } from 'bun:test';
import { analyze, prepareHistory, report, summarizeHistory } from './analytics.js';
import { changes, changeEvidence, changeValue, diagnostics, diagnosticRows } from './insights.js';

const row = (time: number, fields = {}) => ({ time, tool: 'omp', instance: 'a', session: 's', id: `item-${time}`, kind: 'usage',
	model: 'm', provider: 'p', ...fields });
const period = { from: 10, to: 20, compare: 'previous' };

test('change attribution covers prior-only groups, dated project evidence, missing totals and late arrivals', () => {
	const history = prepareHistory([row(0, { kind: 'session', project: 'A' }), row(1, { total: 20 }), row(2, { project: 'B', total: 7 }),
		row(9, { kind: 'error', total: 500 }), row(10, { total: 32 }), row(11, { project: 'C', total: 8 }),
		row(12, { instance: 'other' }), row(15, { total: 0, project: 'D' }), row(20, { project: 'D', total: 400 })]);
	const meta = summarizeHistory(history, period).metadata;
	const before = changes(history, meta, 'project', '');
	expect(before).toMatchObject({ increase: 20, decrease: 7, net: 13 });
	expect(before.items.map(item => [item.key, item.delta])).toEqual([['A', 12], ['C', 8], ['D', 0], ['B', -7], ['未知', null]]);
	expect(changeEvidence(history, meta, 'project', 'A').previous.map(r => r.time)).toEqual([1]);
	history.append([row(6, { project: 'A', total: 9 })]);
	expect(changes(history, meta, 'project', '').net).toBe(4);
	expect(before.net).toBe(13);
});

test('currency attribution separates hosts, counts zero charges and excludes subscription equivalents and unpriced amounts', () => {
	const price = (amount: number, currency = 'USD', amountType = 'actual') => ({ amount, currency, amountType });
	const history = prepareHistory([row(2, price(0.3)), row(5, { provider: 'q', ...price(1) }),
		row(10, price(0.1)), row(11, price(0.2, 'USD', 'local')), row(12, price(77, 'USD', 'subscription')),
		row(13, price(123, 'CNY')), row(14, { provider: 'q', ...price(0) }), row(15, { provider: 'q' }),
		row(16, { tool: 'pi', ...price(0.5, 'USD', 'estimated') })]);
	const summary = summarizeHistory(history, period);
	const result = changes(history, summary.metadata, 'model', 'USD');
	expect(result).toMatchObject({ increase: 0.5, decrease: 1, net: -0.5 });
	expect(result.items.map(x => [x.tool, x.provider, x.delta])).toEqual([['pi', 'p', 0.5], ['omp', 'p', 0], ['omp', 'q', -1]]);
	expect(result.items[1].current).toMatchObject({ value: 0.3, samples: 2, count: 4 });
	expect(result.items[2].current).toMatchObject({ value: 0, samples: 1, count: 2 });
	const evidence = changeEvidence(history, summary.metadata, 'model', result.items[1].key);
	expect(evidence.current.map(r => r.time)).toEqual([10, 11, 12, 13]);
	expect(evidence.current.map(r => changeValue(r, 'USD'))).toEqual([0.1, 0.2, null, null]);
	const zero = changeEvidence(history, summary.metadata, 'model', result.items[2].key);
	expect(zero.current.map(r => changeValue(r, 'USD'))).toEqual([0, null]);
	const filtered = summarizeHistory(history, { ...period, search: 'item-', filters: { tool: 'omp', provider: 'q' } });
	expect(changes(history, filtered.metadata, 'tool', 'USD').net).toBe(-1);
	expect(changes(history, filtered.metadata, 'tool', 'CNY').net).toBeNull();
	for (const format of ['md', 'csv', 'json']) expect(report(filtered, format)).not.toContain('item-');
});

test('currency changes preserve tiny differences within and across large groups', () => {
	const charge = (time: number, tool: string, amount: number) => row(time, { tool, amount, currency: 'USD', amountType: 'actual' });
	const history = prepareHistory([charge(1, 'omp', 1e21), charge(2, 'pi', 1e21), charge(10, 'omp', 1e21),
		charge(11, 'omp', 1e-20), charge(12, 'codex', 1e21), charge(13, 'codex', 0.01)]);
	const result = changes(history, summarizeHistory(history, period).metadata, 'tool', 'USD');
	expect(result.items.map(item => item.delta)).toEqual([1e21, 1e-20, -1e21]);
	expect(result.net).toBe(0.01);
});

test('model evidence normalizes missing fields and keeps delimiter-bearing identifiers distinct', () => {
	const history = prepareHistory([row(1, { provider: null, model: '', total: 2 }), row(10, { provider: '', model: null, total: 4 }),
		row(11, { provider: 'a,b', model: 'c', total: 6 }), row(12, { provider: 'a', model: 'b,c', total: 3 })]);
	const meta = summarizeHistory(history, period).metadata;
	const result = changes(history, meta, 'model', '');
	expect(result.items.map(item => item.delta)).toEqual([6, 3, 2]);
	const evidence = changeEvidence(history, meta, 'model', JSON.stringify(['omp', null, null]));
	expect(evidence.current.map(r => r.time)).toEqual([10]);
	expect(evidence.previous.map(r => r.time)).toEqual([1]);
});

test('unknown attempts count separately while repeated zero and later known attempts count once', () => {
	const events = [null, 0, 0, null, 1, 1].map((attempt, i) => row(i, { request: 'r', attempt }));
	expect(diagnostics(events)[0]).toMatchObject({ requests: 6, attempts: 4, signals: 1 });
});

const sample = (time: number, fields = {}) => row(time, { input: time <= 3 ? 200 : 8000, cacheRead: time <= 3 ? 800 : 0,
	cacheWrite: 0, amount: time <= 3 ? 0.25 : 0.5, amountType: 'estimated', currency: 'USD', ...fields });

test('session diagnostics compare disjoint complete windows and ignore tied or incomplete evidence', () => {
	const rows = [6, 2, 5, 1, 3, 4].map(t => sample(t));
	const read = (src: typeof rows) => diagnostics(analyze(src).events);
	const result = read(rows);
	expect(result[0]).toMatchObject({ input: [1000, 8000], cache: [0.8, 0], cost: [0.25, 0.5], currency: 'USD', signals: 3 });
	expect(read(rows.slice(1))).toEqual([]);
	expect(read([...rows, sample(3, { id: 'tied' })])).toEqual([]);
	expect(read([sample(6, { cacheRead: null, currency: 'EUR' }), ...rows.slice(1)])).toEqual([]);
	expect(read([sample(6, { amountType: 'subscription' }), ...rows.slice(1)])[0].signals).toBe(2);
	expect(read([sample(6, { amount: 0 }), ...rows.slice(1)])[0].signals).toBe(2);
	expect(read(rows.map(r => ({ ...r, amount: 0 })))[0].signals).toBe(2);
});

test('diagnostic cutoffs include exact boundaries and weighted reads without treating a zero baseline as growth', () => {
	const windows = (end: number) => [1, 2, 3, 4, 5, 6].map(t => row(t, { tool: 'codex',
		input: t <= 3 ? 4096 : end, cacheRead: t <= 3 ? 3072 : 4506, amountType: 'actual', currency: 'USD', amount: t <= 3 ? 0 : 1 }));
	expect(diagnostics(windows(8191))).toEqual([]);
	expect(diagnostics(windows(8192))[0]).toMatchObject({ signals: 1, input: [4096, 8192] });
	const weighted = [100, 100, 800, 100, 100, 800].map((input, i) => row(i, { tool: 'codex', input, cacheRead: i === 2 ? 600 : i === 5 ? 400 : 0 }));
	expect(diagnostics(weighted)[0]).toMatchObject({ signals: 1, cache: [0.6, 0.4] });
	const attempts = Array.from({ length: 15 }, (_, i) => row(i, { kind: i < 3 ? 'error' : 'usage' }));
	expect(diagnostics(attempts)[0]).toMatchObject({ signals: 1, frequentErrors: true });
	expect(diagnostics([...attempts, row(16)])).toEqual([]);
});

test('repeated attempts deduplicate known numbers and isolate unrelated sessions, tools and tool errors', () => {
	const attempt = (time: number, fields = {}) => row(time, { kind: 'error', request: 'one', attempt: time, ...fields });
	const initial = [attempt(1), attempt(2), attempt(3, { attempt: 2, kind: 'usage' }), attempt(4, { instance: 'b' }),
		attempt(5, { tool: 'pi' }), attempt(6, { session: 's2' }), attempt(7, { kind: 'tool_error' })];
	expect(diagnostics(initial)).toEqual([]);
	const events = [...initial, attempt(8), attempt(9, { kind: 'tool_error' }), attempt(10, { kind: 'tool_error' })];
	const items = diagnostics(events);
	expect(items).toHaveLength(1);
	expect(items[0]).toMatchObject({ attempts: 3, errors: 3, requests: 4, toolErrors: 3, signals: 3 });
	expect(items[0].retryRequests).toEqual(new Set(['one']));
	expect(diagnosticRows(events, items[0]).map(r => r.time)).toEqual([1, 2, 3, 7, 8, 9, 10]);
});

test('retry evidence includes every qualifying request and skips paired usage and duplicate attempts', () => {
	const rows = ['a', 'b', 'c', 'd'].flatMap((request, i) => [1, 2, 3].map(attempt =>
		row(i * 3 + attempt, { request, attempt: request === 'c' ? 1 : attempt, failedUsage: request === 'd' && attempt === 2 })));
	expect(diagnostics(rows)[0].retryRequests).toEqual(new Set(['a', 'b']));
});
