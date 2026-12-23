import { expect, test } from 'bun:test';
import { analyze, prepareHistory, report, summarizeHistory } from './analytics.js';
import { changes, changeEvidence, changeValue, diagnostics, diagnosticRows, contextSummary, contextEvidence, costLeaders, errorGroups,
	habitReport, habitTrend, compressionFrequency, habitChange } from './insights.js';

const row = (time: number, fields = {}) => ({ time, tool: 'omp', instance: 'a', session: 's', id: `item-${time}`, kind: 'usage',
	model: 'm', provider: 'p', ...fields });
const period = { from: 10, to: 20, compare: 'previous' };

test('cost leaders separate currencies, providers and subscription equivalents, using inherited projects', () => {
	const leaders = costLeaders();
	for (const [currency, amount, amountType, provider, project] of [
		['USD',0.1,'actual','a','x'], ['USD',0.2,'estimated','a','y'], ['USD',0.25,'local','b','y'],
		['USD',9,'subscription','b','x'], ['EUR',0,'actual','b','y'], ['CNY',5,'actual','c','z'],
	]) leaders.add(row(1,{currency,amount,amountType,provider}),project);
	expect(leaders.read()).toMatchObject([
		{currency:'USD', project:{key:'y',amount:0.45}, model:{provider:'a',amount:0.3}, tool:{key:'omp',amount:0.55}},
		{currency:'CNY', project:{key:'z',amount:5}},
	]);
});

test('error summary separates tool errors from request outcomes and ranks common causes', () => {
	const errors = [row(1,{kind:'tool_error',errorClass:'network'}), row(2,{kind:'error',errorClass:'network',outcome:'failed'}),
		row(3,{kind:'error',errorClass:'网络',outcome:'recovered'}), row(4,{kind:'error',outcome:'unknown'})];
	expect(errorGroups(errors)).toMatchObject([{key:'network',count:2,failed:1,top:'omp',hits:2},{key:'unknown',count:1,failed:0}]);
	expect(errorGroups(errors.slice(0,1))).toEqual([]);
});

test('plain-language compression frequency distinguishes no observation, rare and multiple markers per request', () => {
	expect(compressionFrequency({requests:113896,compressions:276})).toBe('约每 413 次请求压缩 1 次');
	expect(compressionFrequency({requests:0,compressions:2})).toBe('记录到 2 次压缩');
	expect(compressionFrequency({requests:0,compressions:0})).toBe('缺少记录');
	expect(compressionFrequency({requests:90,compressions:0})).toBe('未见压缩');
	expect(compressionFrequency({requests:2,compressions:3})).toBe('2 次请求中压缩 3 次');
});

test('habit changes compare raw values, distinguish percentage points and avoid false certainty', () => {
	expect(habitChange(458504,163185)).toBe('减少 64%');
	expect(habitChange(0.97219,0.95179,true)).toBe('下降 2 个百分点');
	expect(habitChange(0.171,0.395)).toBe('增加 131%');
	expect(habitChange(0.965,0.9649,true)).toBe('下降不足 1 个百分点');
	expect(habitChange(0,0)).toBe('持平');
	expect(habitChange(0,5)).toBe('仅后半段有记录');
	expect(habitChange(5,0)).toBe('降至 0');
	expect(habitChange(10000,1)).toBe('减少超过 99%');
	expect(habitChange(null,0)).toBe('数据不足');
});

const compact = (time: number, fields = {}) => row(time, { kind: 'compaction', ...fields });
test('habits compare elapsed halves and use paired input/output, weighted cache and supported request denominators', () => {
	const rows = [row(10, { tool:'codex', input:100, output:10, cacheRead:60 }), compact(11),
		row(12, { tool:'gemini', input:50, output:0, cacheRead:0 }), row(13, { input:100, cacheRead:20 }),
		row(15, { input:250, cacheWrite:50, cacheRead:100, output:90 }), row(16, { tool:'codex', input:50, output:0 }),
		row(17, { input:6, cacheRead:4, cacheWrite:0 }), compact(30)];
	const result = analyze(rows, {from:10,to:30});
	const {first,last,all,split} = habitReport(result,19);
	expect(split).toBe(15);
	expect(first).toMatchObject({ compressions:1, requests:2, perHundred:50, inputPerK:15000, cacheRate:0.4 });
	expect(last).toMatchObject({ compressions:0, requests:3, perHundred:0, inputPerK:5000, cacheSamples:2 });
	expect(all).toMatchObject({ compressions:1, requests:5, perHundred:20, inputPerK:6000, paired:4, cacheRate:164/560 });
	expect(all.cacheRate).toBe(result.totals.cacheReadRate);
	expect(habitReport(analyze(rows,{filters:{tool:'gemini'}})).all).toMatchObject({perHundred:null,inputPerK:null,cacheRate:0});
	expect(habitReport(analyze([compact(20)])).all).toMatchObject({perHundred:null,cacheRate:null,inputPerK:null});
});

test('trends use local calendar buckets and keep marker-only periods distinct from an observed zero', () => {
	const d = new Date(2026,1,28,23).getTime();
	const result = analyze([compact(d),row(d+3600000),compact(d+7200000),row(d+7200100)]);
	expect(habitTrend(result.events,'month').map(p=>[p.key,p.perHundred])).toEqual([['2026-02',null],['2026-03',50]]);
	expect(habitTrend(result.events,'hour').map(p=>p.perHundred)).toEqual([null,0,100]);
});

test('only failed attempts with a subsequent retry contribute measured tokens once, even with late settlements', () => {
	const error = (time:number,attempt:number|null,extra={})=>row(time,{request:'r',attempt,kind:'error',...extra});
	const events = [error(1,0),error(2,0),error(3,1),row(4,{request:'r',attempt:2,total:900}),
		row(5,{request:'r',attempt:0,failedUsage:1,total:320}),row(6,{request:'r',attempt:0,failedUsage:1,total:320}),
		error(7,3),row(8,{request:'r',attempt:4,instance:'b'}),row(9,{request:'r',attempt:4,session:'other'}),
		row(10,{request:'r',attempt:4,tool:'pi'}),row(11,{request:'r',attempt:3,total:90}),
		error(12,null,{request:'q'}),row(12,{request:'q',failedUsage:1,id:'item-12',total:0}),row(13,{request:'q',total:50})];
	const result = habitReport(analyze(events,{from:0,to:10}));
	expect(result.all).toMatchObject({retried:2,measured:1,retryTokens:320});
	expect(result.first.retryTokens).toBe(320);
	expect(result.last.retried).toBe(0);
	expect(habitReport(analyze(events)).all).toMatchObject({retried:3,measured:2,retryTokens:320});
	expect(habitReport(analyze(events,{from:7})).all).toMatchObject({retried:1,measured:1,retryTokens:0});
	expect(habitReport(analyze(events,{to:3})).all).toMatchObject({retried:0,retryTokens:null});
	expect(habitReport(analyze([error(1,null),row(2,{request:'r',total:500})])).all).toMatchObject({retried:1,measured:0,retryTokens:null});
	const sparse = habitReport(analyze([error(1,1),row(2,{kind:'error'}),row(3,{kind:'tool_error'})]));
	expect(sparse).toMatchObject({failureCount:2,identified:1,all:{retried:0,retryTokens:null}});
	const tied = habitReport(analyze([row(1,{attempt:1,request:'r'}),error(1,0)]));
	expect(tied.all.retried).toBe(1);
	expect(habitReport(analyze([])).all).toMatchObject({inputPerK:null, perHundred:null,cacheRate:null});
});

test('context signals stay within tool, instance, session and filter boundaries and do not inflate requests', () => {
	const rows = [compact(1), compact(2, { tool: 'pi' }), compact(3, { instance: 'b' }), compact(4, { session: 'other' }),
		row(5, { kind: 'error', errorClass: '上下文' }), row(6, { kind: 'error', errorClass: 'network' }),
		row(7, { kind: 'failed', errorClass: 'context', session: 'failed' }),
		compact(600001), compact(1200002), row(1200003, { input: 80000, total: 80001 }), row(1200004, { input: 200, total: 201 })];
	const result = analyze(rows);
	expect(result.totals).toMatchObject({ requests: 4, count: 2, total: 80202, errorCount: 2 });
	const summary = contextSummary(result.events);
	expect(summary).toMatchObject({ compressions: 6, compressedSessions: 4, repeatedSessions: 1, errorSessions: 2 });
	expect(summary.items[0]).toMatchObject({ session: 's', tool: 'omp', instance: 'a', compressions: 3, repeats: 1, errors: 1 });
	expect(contextSummary(analyze(rows, { from: 2, to: 600001 }).events).repeatedSessions).toBe(0);
	expect(contextSummary(analyze(rows, { search: '上下文压缩' }).events)).toMatchObject({ compressions: 6, errorSessions: 0 });
	expect(contextSummary(rows.slice(-2)).items).toEqual([]);
	expect(diagnostics(rows)).toEqual([]);
});

test('context evidence compares only adjacent measured inputs, respecting ties, gaps and successive compactions', () => {
	const usage = (time: number, input: number) => row(time, { input, cacheRead: 10, cacheWrite: 5 });
	const rows = [usage(1, 100), compact(2), usage(3, 30), usage(4, 90), compact(5), compact(6),
		row(7, {input: 33}), compact(8), usage(8, 12), usage(9, 1), usage(9, 2), compact(10),
		row(11, {kind:'error',errorClass:'上下文'})];
	expect(contextEvidence(rows).map(e => [e.row.time, e.before, e.after, e.interval])).toEqual([
		[2, 115, 45, null], [5, 105, null, 3], [6, null, null, 1], [8, null, null, 2], [10, null, null, 2], [11, null, null, null],
	]);
	expect(contextEvidence([row(1,{tool:'codex', input:100, cacheRead:40}),compact(2,{tool:'codex'}),
		row(3,{tool:'codex',input:0})])[0]).toMatchObject({before:100,after:0});
	for (const pair of [[compact(2), usage(2, 400)], [usage(2, 400), compact(2)]]) {
		expect(contextEvidence([usage(1,100), ...pair, usage(3,20)])[0]).toMatchObject({before:null,after:null});
	}
});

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
