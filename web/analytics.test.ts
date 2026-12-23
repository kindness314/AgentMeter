import { expect, test } from 'bun:test';
import { decodeHistoryPage } from './analytics.js';
import { applyPrices, priceBook } from './pricing.js';
import { activityHistory, analyze, comparisonPeriod, decodePage, efficiency, efficiencyRows, inputSize, modelTrend, prepareHistory, range, report, summarizeHistory } from './analytics.js';

const at = (month: number, day: number, hour = 0, year = 2024) => new Date(year, month - 1, day, hour).getTime();
function row(time: number, data: Record<string, unknown> = {}) {
	return { tool: 'omp', instance: 'a', session: 's', origin: 'main', kind: 'usage', id: String(time), time, ...data };
}

test('compact history preserves time offsets, errors, sparse columns and repricing across page boundaries', () => {
	const page = [4,{tool:'omp',instance:'a',session:'s',id:['a','b','c','d'],kind:['error',[3,'usage']],
		request:[[2,'r'],null,'d'],model:'m',time:[0,1,2,3],input:2,cacheRead:0,cacheWrite:0,output:1,total:3,
		amount:[null,null,0,null],amountType:[null,null,'actual',null],currency:[null,null,'USD',null]},1700000000000];
	const rows = decodeHistoryPage(page);
	const plain = decodePage(page);
	const book = priceBook([{tool:'omp',model:'m',provider:'',currency:'USD',input:1,output:2,cacheRead:0,cacheWrite:0}]);
	for (const prices of [new Map(), book, new Map()]) {
		applyPrices(rows,prices);
		applyPrices(plain,prices);
		expect(JSON.parse(JSON.stringify(rows))).toEqual(plain);
		const result = analyze(rows);
		expect(result.totals).toEqual(analyze(plain).totals);
		expect(result.errors[0]).toMatchObject({id:'a',request:'r',recovered:true});
	}
});

test('a smaller view keeps whole sessions, prior owner evidence and comparisons without unrelated tools', () => {
	const held = [['omp','a','held']];
	const rows = [row(2,{session:'held',kind:'active'}), row(1,{session:'s',kind:'session',project:'p'}),
		row(11,{total:7}),row(40,{total:9}),row(3,{session:'then',total:4}),row(20,{tool:'pi',total:12})];
	const source = prepareHistory(rows,[],held);
	const ranges = [{from:10,to:20},{from:3,to:4}];
	const membership = new Set<string>();
	const selected = source.sessionRows(ranges,true,membership);
	expect(selected).toEqual(rows.slice(0,5));
	expect(source.sessionRows(ranges,false)).toEqual(rows.slice(1,5));
	expect(membership.has(JSON.stringify(['pi','a','s']))).toBe(false);
	expect(membership.has(JSON.stringify(['omp','a','s']))).toBe(true);
	const span = {...ranges[0],currentWindow:true};
	expect(analyze(prepareHistory(selected,[],held),span)).toEqual(analyze(source,span));
	source.append([row(18,{tool:'pi',total:5})]);
	const next = source.sessionRows(ranges,true);
	expect(next.filter(r=>r.tool==='pi').map(r=>r.total)).toEqual([5,12]);
	expect(analyze(next,span).totals.total).toBe(12);
});

test('packed pages preserve sparse fields, repeated strings and measured zeroes across row shapes', () => {
	const common = {tool:'omp', instance:'work', session:'s', kind:'usage', project:'repo', origin:'main',
		access:'api', protocol:'chat', provider:'local', metering:'reported', attempt:1, output:0, durationMs:1};
	const page = decodePage([4, {...common, id:['a','b','c','d'], time:[1,2,3,4], model:[[2,'m'],null,'n'],
		input:[0,null,1,2], cacheRead:[0,1,null,3], total:[0,null,1,2], request:[[2,'r'],[2,'s']],
		amount:[0,null,null,1], currency:['USD',null,null,'USD'], amountType:['actual',null,null,'actual']}]);
	expect(page).toEqual([
		{...common,id:'a',time:1,model:'m',input:0,cacheRead:0,total:0,request:'r',amount:0,currency:'USD',amountType:'actual'},
		{...common,id:'b',time:2,model:'m',cacheRead:1,request:'r'},
		{...common,id:'c',time:3,input:1,total:1,request:'s'},
		{...common,id:'d',time:4,model:'n',input:2,cacheRead:3,total:2,request:'s',amount:1,currency:'USD',amountType:'actual'},
	]);
	expect('total' in page[1]).toBe(false);
	expect('model' in page[2]).toBe(false);
	expect(analyze(page).totals).toMatchObject({count:4, known:3, total:3, unpriced:2});
});

test('packed runs keep zero, missing amounts and literal identifiers aligned across a whole page', () => {
	const columns = {tool:'pi', instance:'default', session:[[511,'first'],'second'], kind:'usage',
		id:Array.from({length:512},(_,i)=>String(i)), time:[[256,10],[256,20]],
		model:[[4,null],[504,'[5,0]'],[4,null]], total:[[4,0],[504,null],3,2,1,0]};
	const rows = decodePage([512,columns]);
	expect(rows[3]).toMatchObject({session:'first',id:'3',total:0});
	expect('total' in rows[4]).toBe(false);
	expect(rows[255]).toMatchObject({model:'[5,0]',time:10});
	expect(rows[256]).toMatchObject({model:'[5,0]',time:20});
	expect('model' in rows[508]).toBe(false);
	expect(rows[511]).toMatchObject({session:'second',id:'511',total:0});
	expect(analyze(rows).totals).toMatchObject({count:512,known:8,total:6});
});

test('exit hides a single session until new activity while preserving its historical charge and tokens', () => {
	const history = prepareHistory([row(1,{total:10,amount:2,amountType:'actual',currency:'USD'}),
		row(2,{instance:'b',kind:'completed'}),row(3,{session:'c',kind:'waiting',origin:'child'})]);
	const before = summarizeHistory(history);
	history.append([row(4,{kind:'exited'}),row(5,{session:'c',kind:'exited',origin:'child'})]);
	const after = summarizeHistory(history);
	expect(before.totals.exited).toBe(0);
	expect(after.totals).toMatchObject({sessionCount:3,exited:2,exitedMain:1,exitedChildren:1,total:10,costs:[{amount:2}]});
	expect(analyze(history,{filters:{status:'exited'}}).sessions).toHaveLength(2);
	history.append([row(6,{kind:'active'}),row(7,{origin:'child',session:'c',total:3})]);
	expect(summarizeHistory(history).totals).toMatchObject({exited:0,active:1,total:13});
	expect(analyze(history,{to:6}).totals.exited).toBe(2);
});

test('current occupancy respects identity, child roles, exits and period filters without changing historical charges', () => {
	const id = '12345678-1234-4567-890a-123456789abc';
	const events = [row(1,{session:id,instance:'default',kind:'active'}),row(2,{session:id,instance:'default',total:40}),
		row(3,{kind:'completed',origin:'child'}),row(4,{tool:'codex',kind:'completed'}),row(5,{instance:'b',total:9}),
		row(6,{tool:'antigravity',origin:null,total:8})];
	const held = [['omp','a','s'],['antigravity','a','s']];
	const history = prepareHistory(events,[],held);
	const view = () => analyze(history,{currentWindow:true});
	expect(view().totals).toMatchObject({occupied:2,occupiedChildren:1,sessionCount:5,active:0,total:57});
	expect(view().sessions.filter(s=>s.occupied).map(s=>s.tool)).toEqual(['antigravity','omp']);
	expect(analyze(history,{currentWindow:true,filters:{tool:'codex'}}).totals.occupied).toBe(0);
	expect(analyze(history,{currentWindow:false}).totals.active).toBe(1);
	history.append([row(7,{kind:'exited',origin:'child'})]);
	expect(view().totals).toMatchObject({occupied:1,occupiedChildren:0,exited:1});
	history.append([row(8,{origin:'child',total:1})]);
	expect(view().totals).toMatchObject({occupied:2,occupiedChildren:1,total:58});
	expect(analyze(prepareHistory(events,[],[['omp','default',id]]),{currentWindow:true}).totals).toMatchObject({active:1,occupied:1});
});

test('waiting drilldown keeps one row per tool, instance and session until answered or closed', () => {
	const history = prepareHistory([row(1,{kind:'waiting'}),row(2,{kind:'waiting'}),row(3,{kind:'waiting',instance:'b'}),
		row(4,{tool:'pi',kind:'waiting'}),row(5,{session:'failed',kind:'failed'}),row(6,{session:'user',kind:'active'})]);
	const waiting = () => analyze(history,{filters:{status:'waiting',tool:'omp'}});
	expect(summarizeHistory(history).totals.waiting).toBe(3);
	expect(waiting().sessions.map(e=>e.instance)).toEqual(['b','a']);
	history.append([row(7,{kind:'active'}),row(8,{instance:'b',kind:'exited'})]);
	expect(summarizeHistory(history).totals.waiting).toBe(1);
	expect(waiting().sessions).toEqual([]);
});

test('delayed rolling views use current health only for the primary period, including appended rows', () => {
	const span = range('24h', at(5, 8));
	const history = prepareHistory([row(span.from - 1,{kind:'waiting'}),row(span.from,{kind:'waiting'})], [['omp','a','s']]);
	const rolling = {...span,preset:'24h',compare:'previous'};
	expect(analyze(history,span).totals.waiting).toBe(1);
	const result = summarizeHistory(history,rolling);
	expect(result.totals.waiting).toBe(0);
	expect(result.totals.unverified).toBe(1);
	expect(result.comparison.waiting).toBe(1);
	history.append([row(span.to - 1,{kind:'waiting'})]);
	expect(analyze(history,rolling).sessions[0].status).toBe('unverified');
	expect(analyze(history,span).sessions[0].status).toBe('waiting');
});

test('uncertain attention is isolated by session and instance without losing historical amounts', () => {
	const history=prepareHistory([row(1,{kind:'waiting'}),row(2,{instance:'b',kind:'waiting'}),row(3,{total:42})],[['omp','a','s']]);
	expect(analyze(history,{filters:{status:'waiting'}}).sessions.map(r=>r.instance)).toEqual(['b']);
	expect(analyze(history,{filters:{status:'unverified'}}).totals.total).toBe(42);
	expect(analyze(history).totals.total).toBe(42);
	expect(summarizeHistory(history).totals).toMatchObject({ waiting: 1, unverified: 1 });
	history.append([row(5,{kind:'completed'})]);
	expect(summarizeHistory(history).totals).toMatchObject({ waiting: 1, unverified: 0 });
});

test('mixed collector labels and error codes share a group, search results and drilldown', () => {
	const rows = ['网络','network','配额'].map((errorClass,i) => row(i+1,{kind:'error',errorClass}));
	const result = analyze(rows,{groupBy:'errorClass'});
	expect(result.groups.map(g=>[g.key,g.errorCount]).sort()).toEqual([['network',2],['quota',1]]);
	for (const value of ['网络','network']) {
		expect(analyze(rows,{filters:{errorClass:value}}).events).toEqual(rows.slice(0,2));
		expect(analyze(rows,{search:value}).events).toEqual(rows.slice(0,2));
	}
});

test('failed turn keeps its evidence under a usage filter and clears on recovery', () => {
	const history = prepareHistory([row(1,{kind:'failed',errorClass:'配额'}),row(2,{total:7}),
		row(3,{instance:'other',kind:'tool_error'}),row(4,{instance:'other',total:5})]);
	const selected = () => analyze(history,{from:2,filters:{kind:'usage',status:'failed'}});
	expect(selected().sessions).toMatchObject([{instance:'a',statusTime:1,failureClass:'配额'}]);
	expect(selected().totals).toMatchObject({failed:1,errorCount:0});
	history.append([row(5,{kind:'completed'})]);
	expect(selected().sessions).toEqual([]);
	expect(analyze(history).totals.failed).toBe(0);
});

test('time-interleaved sessions with the same id keep tool, instance and status evidence separate', () => {
	const history = prepareHistory([row(1,{kind:'active'}),row(4,{total:3}),
		row(2,{instance:'b',kind:'failed'}),row(5,{instance:'b',total:7}),row(3,{tool:'pi',total:11})]);
	const before = analyze(history);
	expect(before.events.map(event => event.time)).toEqual([1,2,3,4,5]);
	expect(before.totals).toMatchObject({sessions:3,active:1,failed:1,total:21});
	expect(analyze(history,{filters:{status:'failed'}}).totals.total).toBe(7);
	history.append([row(6,{instance:'b',kind:'completed'}),row(7,{tool:'pi',kind:'failed'})]);
	expect(analyze(history,{filters:{status:'failed'}}).totals.total).toBe(11);
	expect(analyze(history,{to:6,filters:{status:'failed'}}).totals.total).toBe(7);
	expect(before.events.map(event => event.time)).toEqual([1,2,3,4,5]);
});

test('rolling 24 hours includes now, excludes its lower endpoint and compares the preceding 24 hours', () => {
	const now = at(3,1,13)+12345, day = 86400000;
	const span = range('24h',now);
	const rows = [-2*day,-day,-day+1,0,1].map((ms,i)=>row(now+ms,{total:2**i}));
	const result = analyze(rows,{...span,preset:'24h',compare:'previous',bucket:'hour'});
	expect(result.totals.total).toBe(12);
	expect(result.comparison?.total).toBe(2);
	expect(result.metadata.comparisonRange).toEqual({from:span.from-day,to:span.from});
	expect(result.trend).toHaveLength(2);
});

test('five hours rolls independently of midnight and compares equal elapsed spans', () => {
	const now = at(3, 1, 1), width = 5 * 3600000;
	const span = range('5h', now);
	expect(span).toEqual({ from: now + 1 - width, to: now + 1 });
	const options = { ...span, preset: '5h', bucket: 'hour', compare: 'previous' };
	const result = analyze([-2*width,-width,-width+1,0,1].map((d,i) => row(now+d,{total:2**i})), options);
	expect(result.metadata.currentWindow).toBe(true);
	expect(result.totals.total).toBe(12);
	expect(result.comparison?.total).toBe(2);
	const prior = at(3,1,1,2023) + 1;
	expect(analyze([], {...options,compare:'year'}).metadata.comparisonRange).toEqual({from:prior-width,to:prior});
});

test('local calendar presets cross leap days, Mondays and year boundaries', () => {
	const now = at(3, 1, 13);
	for (const [preset, from, to] of [
		['today', at(3, 1), at(3, 2)], ['yesterday', at(2, 29), at(3, 1)],
		['7d', at(2, 24), at(3, 2)], ['30d', at(2, 1), at(3, 2)],
		['week', at(2, 26), at(3, 4)], ['lastWeek', at(2, 19), at(2, 26)],
		['month', at(3, 1), at(4, 1)], ['lastMonth', at(2, 1), at(3, 1)],
		['year', at(1, 1), at(1, 1, 0, 2025)],
	] as const) expect(range(preset, now)).toEqual({ from, to });
});


test('previous calendar month and previous year preserve filters and exclusive ends', () => {
	const rows = [row(at(2, 29), { total: 4 }), row(at(2, 1), { total: 9, tool: 'pi' }),
		row(at(3, 1), { total: 5 }), row(at(4, 1), { total: 6 }), row(at(3, 31, 0, 2023), { total: 3 })];
	const options = { ...range('month', at(3, 9)), filters: { tool: 'omp' } };
	const result = analyze(rows, { ...options, compare: 'previous' });
	expect(result.totals.total).toBe(5);
	expect(result.comparison?.total).toBe(4);
	expect(analyze(rows, { ...options, compare: 'year' }).comparison?.total).toBe(3);
	expect(analyze(rows, { ...range('all'), bucket: 'week' }).trend.map(x => x.total)).toEqual([3, 9, 9, 6]);
});

test('year comparisons retain February 28, whole months and isolated local days', () => {
	const feb28 = at(2, 28, 0, 2023), march = at(3, 1, 0, 2023);
	const history = prepareHistory([row(feb28 - 1, { total: 2 }), row(march - 1, { total: 3 }), row(march, { total: 7 }),
		row(at(2, 28), { total: 11 }), row(at(2, 29), { total: 13 }), row(at(3, 1), { total: 17 })]);
	const prior = (from: number, to: number) => summarizeHistory(history, { from, to, compare: 'year' });
	expect(prior(at(2, 1), at(2, 29)).comparison.total).toBe(5);
	for (const day of [28, 29]) {
		expect(prior(at(2, day), at(2, day + 1)).metadata.comparisonRange).toEqual({ from: feb28, to: march });
	}
	const end = at(3, 1, 0, 2025);
	expect(prior(at(2, 1, 0, 2025), end).comparison.total).toBe(24);
	expect(prior(at(2, 28, 0, 2025), end).comparison.total).toBe(11);
});

test('switching between April and rolling 30 days updates comparison totals and attribution', () => {
	const history = prepareHistory([row(at(3, 1), { total: 2 }), row(at(3, 2), { total: 3 }), row(at(4, 1), { total: 7 })]);
	for (const preset of ['month', '30d', 'month']) {
		const result = summarizeHistory(history, { ...range(preset, at(4, 30)), preset, compare: 'previous' });
		const start = at(3, preset === '30d' ? 2 : 1);
		expect(result.metadata.comparisonRange).toEqual({ from: start, to: at(4, 1) });
		expect(result.comparison.total).toBe(preset === '30d' ? 3 : 5);
		const previous: number[] = [];
		history.visitUsage(result.metadata, () => {}, (event: { time: number }) => previous.push(event.time));
		expect(previous).toEqual(preset === '30d' ? [at(3, 2)] : [at(3, 1), at(3, 2)]);
	}
});

test('repeated queries retain evidence without sharing filtered state or looking past the end date', () => {
	const rows = [row(1, { kind: 'active', project: '中文 Alpha' }), row(2, { input: 0, request: 'r', kind: 'error' }),
		row(3, { request: 'r', total: 0 }), row(4, { kind: 'completed' }), row(5, { instance: 'b', kind: 'failed' })];
	const source = prepareHistory(rows);
	for (const options of [{ search: 'ALPHA' }, { search: '中文', filters: { kind: 'error' } }, { search: '未知' },
		{ search: '0' }, { search: 'missing' }, { from: 2, to: 4, filters: { status: 'active' } },
		{ from: 3, to: 5, compare: 'previous' }, { from: 3, to: 5, compare: 'previous', search: 'alpha' }, { from: 2, to: 5 }, {}]) {
		expect(analyze(source, options)).toEqual(analyze(rows, options));
	}
	const first = analyze(source, { from: 2, to: 4, search: 'alpha' });
	expect(first.totals).toMatchObject({ active: 1, recovered: 1, total: 0 });
	expect(analyze(source, { from: 2, to: 5, filters: {kind:'usage'} }).trend[0].active).toBe(0);
	expect(first.trend[0].active).toBe(1);
});

type HistoryRow = { tool: string; instance: string; session: string; id: string; time: number; kind: string; origin: string };

function historyFixture(initial: HistoryRow[]) {
	const rows = initial.map(event => ({ ...event }));
	const history = prepareHistory(rows);
	let baseline = initial;
	return {
		append(...batch: typeof rows) {
			baseline = baseline.concat(batch).sort((a, b) => {
				for (const key of ['tool', 'instance', 'session', 'id'] as const) {
					if (a[key] !== b[key]) return a[key] < b[key] ? -1 : 1;
				}
				return 0;
			});
			history.append(batch.map(event => ({ ...event })));
			expect(rows).toEqual(baseline);
		},
		check(options = {}) {
			const result = analyze(history, options);
			const expected = analyze(baseline, options);
			expect(result).toEqual(expected);
			return { result, expected };
		},
	};
}

test('overview, drilldown and reports retain status and retry evidence across live updates', () => {
	const start = at(3, 1, 8);
	const rows = [row(start - 1, { kind:'active' }), row(start, { kind:'error', request:'r', attempt:1 }),
		row(start + 1, { session:'t', total:0, model:'other' })];
	const history = prepareHistory(rows);
	function check(options = {}) {
		const summary = summarizeHistory(history, options);
		const full = analyze(rows, options);
		expect(summary.eventCount).toBe(full.events.length);
		for (const format of ['json','csv','md']) expect(report(summary, format)).toBe(report(full, format));
		return summary;
	}
	const before = check();
	history.append([row(start + 2, { kind:'failed', session:'t' })]);
	expect(check().totals).toMatchObject({active:1, failed:1, total:0});
	history.append([row(start + 3, { request:'r', attempt:2, total:5 })]);
	expect(check().totals.recovered).toBe(1);
	expect(analyze(history).errors[0]).toMatchObject({outcome:'recovered', evidenceTime:start+3});
	check();
	history.append([row(start + 4, { kind:'completed' })]);
	expect(check().totals.active).toBe(0);
	expect(analyze(history).sessions.find(s => s.session === 's')).toMatchObject({status:'completed', total:5});
	check({from:start, to:start+5, compare:'previous', bucket:'hour', filters:{kind:'error'}, groupBy:'status'});
	check({search:'other',groupBy:'model'});
	expect(check({search:'no-match'}).eventCount).toBe(0);
	expect(before.totals).toMatchObject({active:1, failed:0, recovered:0, total:0});
});

test('successive appends update hourly metrics and leave earlier results intact', () => {
	const start = at(3, 1, 8), next = at(3, 1, 9);
	const price = { currency: 'USD', amountType: 'actual' };
	const { append, check } = historyFixture([row(start, { kind: 'active' }), row(start + 1, { ...price, amount: 1 }),
		row(start + 2, { kind: 'error', request: 'r', attempt: 1 })]);
	const options = { bucket: 'hour' };
	const before = check(options);
	append(row(start + 3, { ...price, amount: 2, total: 0, request: 'r', attempt: 2 }));
	const retry = check(options);
	expect(retry.result.totals).toMatchObject({ active: 1, recovered: 1, known: 1, total: 0 });
	append(row(start + 4, { kind: 'failed' }), row(next, { kind: 'session', session: 't' }),
		row(next + 1, { session: 't', amount: 0, amountType: 'actual', currency: 'CNY', total: 5 }));
	const failed = check(options);
	expect(failed.result.trend.map(p => [p.failed, p.newSessions])).toEqual([[1, 0], [0, 1]]);
	append(row(next + 2, { kind: 'active' }), row(next + 3, { input: 0 }));
	check(options);
	for (const { result, expected } of [before, retry, failed]) expect(result).toEqual(expected);
});

test('cent charges and fractional cache estimates survive live snapshots and export', () => {
	const start = at(3, 1, 8);
	const sample = (i: number) => row(start + i, { total: 100, currency: 'USD', amountType: 'actual', amount: 0.01,
		cacheEstimate: { currency: 'USD', count: 1, withoutCache: 0.3, withCache: 0.2, readSavings: 0.1, writePremium: 0 } });
	const history = prepareHistory(Array.from({ length: 10 }, (_, i) => sample(i)));
	const before = analyze(history);
	history.append([sample(10)]);
	const after = analyze(history);
	for (const stats of [before.totals, before.groups[0], before.trend[0], before.sessions[0]]) {
		expect(stats.costs[0].amount).toBe(0.1);
		expect(stats.cacheCosts[0]).toMatchObject({ withoutCache: 3e-6, withCache: 2e-6, readSavings: 1e-6 });
	}
	expect(efficiency(before.events).models[0].costs.get('USD').amount).toBe(0.1);
	expect(JSON.parse(report(after, 'json')).totals.costs[0].amount).toBe(0.11);
	expect(report(before, 'csv')).toContain('实际 USD 0.1');
});

test('comparison totals isolate returned prices and refresh for filters and earlier arrivals', () => {
	const priced = (time: number, model: string) => row(time, { model, total: time, amount: time, currency: 'USD', amountType: 'actual',
		cacheEstimate: { currency: 'USD', count: 1, withoutCache: time, withCache: 1, readSavings: time - 1, writePremium: 0 } });
	const history = prepareHistory([priced(1, 'red'), priced(2, 'blue'), priced(10, 'red')]);
	const period = { from: 10, to: 20, compare: 'previous' };
	const first = analyze(history, period);
	first.comparison.costs[0].amount = 99;
	first.comparison.cacheCosts[0].count = 99;
	history.append([priced(11, 'blue')]);
	const second = summarizeHistory(history, period);
	expect(second.comparison).toMatchObject({ total: 3, costs: [{ amount: 3 }], cacheCosts: [{ count: 2 }] });
	expect(summarizeHistory(history, { ...period, filters: { model: 'red' } }).comparison.total).toBe(1);
	expect(summarizeHistory(history, { ...period, search: 'blue' }).comparison.total).toBe(2);
	history.append([priced(4, 'blue')]);
	expect(summarizeHistory(history, { ...period, search: 'blue' }).comparison.total).toBe(6);
	history.append([priced(3, 'red')]);
	expect(analyze(history, period).comparison.total).toBe(10);
	expect(second.comparison.total).toBe(3);
	expect(first.events.map(event => event.time)).toEqual([10]);
});

test('large interleaved additions preserve previous prices and match a full rebuild after metadata changes', () => {
	const price = { currency: 'USD', amountType: 'actual', amount: 2 };
	const { append, check } = historyFixture([row(1, price), row(2, { session:'z', total:0 })]);
	const before = check();
	append(...Array.from({length: 150}, (_,i) => row(200-i, { ...price, session: ['s','z','a'][i % 3] })));
	const priced = check();
	expect(priced.result.totals.costs[0].amount).toBe(302);
	expect(before.result).toEqual(before.expected);
	append(row(201, { project:'alpha', origin:'child', parent:'z', kind:'session' }));
	expect(check({filters:{sessionType:'child'},search:'alpha'}).result.totals.count).toBe(51);
	check();
	expect(priced.result).toEqual(priced.expected);
});

test('late batches preserve id ties, retry evidence and filtered comparison periods', () => {
	const from = at(3, 2), to = at(3, 3);
	const period = { from, to, compare: 'previous', groupBy: 'status' };
	const { append, check } = historyFixture([row(from, { id: 'b', kind: 'active' }),
		row(from + 2, { id: 'd', request: 'r', attempt: 2, total: 5 })]);
	const before = check(period);
	append(row(to, { kind: 'completed' }), row(from + 1, { id: 'c', kind: 'error', request: 'r', attempt: 1 }),
		row(from, { id: 'a', kind: 'failed' }), row(from - 1, { project: 'Alpha', total: 7 }));
	const current = check(period);
	expect(current.result.comparison?.total).toBe(7);
	expect(current.result.totals).toMatchObject({ active: 1, recovered: 1 });
	const errors = { ...period, search: 'alpha', filters: { kind: 'error' } };
	expect(check(errors).result.errors[0]).toMatchObject({ recovered: true, evidenceTime: from + 2 });
	append(row(from + 1, { instance: 'b', total: 3 }), row(from + 1, { tool: 'claude', total: 2 }),
		row(from - 2, { total: 4 }), row(from + 1, { session: 'other', total: 0 }));
	check(errors);
	check({ ...period, filters: { status: 'active' }, bucket: 'hour' });
	check({ ...period, to: from + 2, filters: { kind: 'error' } });
	check(period);
	expect(before.result).toEqual(before.expected);
	expect(current.result).toEqual(current.expected);
});

test('search finds mixed-case evidence, zero and unknown fields without joining neighboring fields', () => {
	const events = [row(4,{project:'中文 Mixed',model:'beta',total:0,provider:'İ'}),row(5,{project:'other',model:'gamma',total:12})];
	const history = prepareHistory(events);
	for (const search of ['中文 miX','0','BETA','i\u0307']) expect(analyze(history,{search}).events).toEqual([events[0]]);
	expect(analyze(history,{search:'mixedbeta'}).events).toEqual([]);
	expect(analyze(history,{search:'未知'}).events).toEqual(events);
});

test('search matches displayed names and original values within each field', () => {
	const usage = row(1,{tool:'claude',entry:'terminal',amountType:'actual',currency:'USD',amount:1,total:7});
	const error = row(2,{kind:'error',errorClass:'quota',session:'other',model:'actual',total:null});
	const history = prepareHistory([usage,error]);
	for (const search of ['Claude Code','claude','CODE','终端','用量','实际金额']) {
		expect(analyze(history,{search}).events).toEqual([usage]);
	}
	for (const search of ['请求错误','配额','quota']) expect(analyze(history,{search}).events).toEqual([error]);
	expect(analyze(history,{search:'actual'}).events).toEqual([usage,error]);
	expect(analyze(history,{search:'用量实际金额'}).events).toEqual([]);
	expect(analyze(history,{search:'实际金额',filters:{tool:'omp'}}).events).toEqual([]);
});

test('localized session status follows changes across narrowed searches, activity and reports', () => {
	const history = prepareHistory([row(1,{kind:'active'}),row(2,{total:11})]);
	expect(summarizeHistory(history,{search:'已'}).eventCount).toBe(0);
	history.append([row(3,{kind:'completed'})]);
	expect(summarizeHistory(history,{search:'已完'}).totals.total).toBe(11);
	const search = '已完成';
	expect(activityHistory(history,{search}).eventCount).toBe(1);
	const result = analyze(history,{search});
	expect(result.events).toEqual(analyze(history,{search:'completed'}).events);
	expect(result.totals.total).toBe(11);
	expect(JSON.parse(report(result,'json')).metadata.search).toBe('已应用（隐藏关键词）');
});

test('narrowed searches retain unselected status evidence and reset across filters, edits and new rows', () => {
	const start = at(3,1,8);
	const rows = [row(start,{kind:'active',id:'a'}),row(start+1,{id:'b',model:'Alpha',total:4}),
		row(start+2,{id:'c',kind:'failed'}),row(start+3,{id:'d',model:'Alpine',total:7})];
	const history = prepareHistory(rows);
	const search = (search:string, filters = {}) => analyze(history,{search,filters,bucket:'hour'});
	expect(search('alp').totals.total).toBe(11);
	const narrowed = search('ALPH');
	expect(narrowed.events.map(event=>event.id)).toEqual(['b']);
	expect(narrowed.trend[0]).toMatchObject({active:0,failed:1});
	expect(search('alph',{model:'Alpine'}).events).toEqual([]);
	expect(search('alpha').totals.total).toBe(4);
	expect(search('al').totals.total).toBe(11);
	expect(search('alpi').totals.total).toBe(7);
	expect(search('completed').events).toEqual([]);
	history.append([row(start+4,{id:'e',kind:'completed'})]);
	expect(search('completed').totals.total).toBe(11);
	expect(search('new-model').events).toEqual([]);
	history.append([row(start+5,{id:'f',model:'new-model',total:13})]);
	expect(search('new-model').totals.total).toBe(13);
	history.append([row(start-1,{id:'0',project:'中文 Alpha',kind:'session'})]);
	expect(search('中文 ALPHA').totals.total).toBe(24);
	expect(narrowed.trend[0].failed).toBe(1);
});

test('searching a growing history preserves previous hits and tests new rows against the current filters', () => {
	const history = prepareHistory([row(1,{model:'Model-A',total:6}),row(2,{model:'Model-B',total:7})]);
	const filters = {kind:'usage'};
	expect(summarizeHistory(history,{search:'model',filters}).eventCount).toBe(2);
	history.append(Array.from({length:600},(_,i) => row(i+3,{model:i%2?'model-A':'other',total:1})));
	expect(summarizeHistory(history,{search:'model-a',filters}).totals.total).toBe(306);
	history.append([row(603,{model:'Model-A',total:2}),row(604,{kind:'error',model:'Model-A'})]);
	expect(analyze(history,{search:'MODEL-A',filters}).totals).toMatchObject({total:308,errorCount:0});
	expect(analyze(history,{search:'MODEL-A'}).totals.errorCount).toBe(1);
	expect(analyze(history,{search:'model-b'}).totals.total).toBe(7);
	expect(analyze(history,{search:'model-b',from:3}).events).toEqual([]);
});

test('search keeps missing numbers distinct from zero and supports decimal and exponent fragments', () => {
	const events = [row(1,{id:'a',amount:1.23e-7}),row(2,{id:'b',amount:0.023}),row(3,{id:'c',total:0})];
	const history = prepareHistory(events);
	for (const [term,id] of [['E-','a'],['e-7','a'],['.02','b'],['.023','b'],['0','bc']]) {
		expect(analyze(history,{search:term}).events.map(event=>event.id).join('')).toBe(id);
	}
});

test('a late session marker is counted only in its creation bucket', () => {
	const result = analyze([row(at(3, 1, 8)), row(at(3, 1, 9), { kind: 'session' })], { bucket: 'hour' });
	expect(result.trend.map(point => point.newSessions)).toEqual([0, 1]);
});

test('unknown totals remain missing and currencies never combine across price types', () => {
	const rows = [row(1, { input: 7, cacheRead: 5, total: 9, output: 2, durationMs: 500, amount: 1, amountType: 'actual', currency: 'USD' }),
		row(2, { output: 50, amount: 0, amountType: 'actual', currency: 'CNY' }),
		row(3, { total: 0, amount: 2, amountType: 'subscription', currency: 'USD' }), row(4, { amount: 10 })];
	expect(analyze(rows).totals).toMatchObject({ count: 4, known: 2, total: 9, cacheWrite: null, speed: 4, unpriced: 1,
		costs: [{ currency: 'USD', amountType: 'actual', amount: 1 }, { currency: 'CNY', amountType: 'actual', amount: 0 }, { currency: 'USD', amountType: 'subscription', amount: 2 }] });
	expect(analyze([row(1, { input: 10, output: 2 })]).totals.total).toBeNull();
	expect(analyze([]).totals).toMatchObject({ total: null, speed: null, errorRate: null });
});

test('model trend ranks filtered usage per local day, keeping tools, providers, zero and unknown distinct', () => {
	const shared = { model: 'shared', provider: 'host' }, midnight = at(4, 1);
	const result = analyze([
		row(midnight - 2, { ...shared, total: 999 }), row(midnight - 1, { ...shared, total: 100 }),
		row(midnight, { ...shared, tool: 'pi', total: 0 }), row(midnight + 1, { input: 3 }),
		row(midnight + 2, { ...shared, provider: 'second', total: 4 }),
		row(midnight + 3, { ...shared, kind: 'error', total: 80 }),
		row(midnight + 4, { ...shared, failedUsage: true, total: 5 }), row(midnight + 5, shared),
		row(midnight + 6, { ...shared, instance: 'b', total: 500 }), row(midnight + 7, { ...shared, total: 900 }),
	], { from: midnight - 1, to: midnight + 7, filters: { instance: 'a' } });
	const rows = modelTrend(result.events.values(), 'day');
	expect(rows.map(r => [r.key, r.tool, r.provider, r.model, r.count, r.known, r.total])).toEqual([
		['2024-04-01', 'omp', 'host', 'shared', 2, 1, 5], ['2024-04-01', 'omp', 'second', 'shared', 1, 1, 4],
		['2024-04-01', 'pi', 'host', 'shared', 1, 1, 0], ['2024-04-01', 'omp', '未知', '未知', 1, 0, null],
		['2024-03-31', 'omp', 'host', 'shared', 1, 1, 100],
	]);
	expect(modelTrend(result.events, 'week').map(r => r.key)).toEqual([
		'2024-04-01', '2024-04-01', '2024-04-01', '2024-04-01', '2024-03-25',
	]);
	expect(modelTrend([row(midnight, { kind: 'error' })], 'day')).toEqual([]);
});

test('monthly model usage sums measured counters and exact amounts separately by currency and type', () => {
	const charge = { provider: 'host', model: 'm', amountType: 'actual', currency: 'USD' };
	const rows = [row(at(3, 5), { ...charge, amount: 0.1, input: 7, cacheRead: 5, total: 9 }),
		row(at(3, 6), { ...charge, amount: 0.2, output: 2, cacheRead: 1, total: 0 }),
		row(at(3, 6, 1), { ...charge, amount: 0, currency: 'CNY' }),
		row(at(3, 6, 2), { ...charge, amount: 4, amountType: 'subscription' }),
		row(at(3, 6, 3), { ...charge, input: 0 })];
	expect(modelTrend(rows, 'month')).toEqual([{
		key: '2024-03', tool: 'omp', provider: 'host', model: 'm', count: 5, known: 2, total: 9,
		input: 7, output: 2, cacheRead: 6, cacheWrite: null, unpriced: 1,
		costs: [{ currency: 'USD', amountType: 'actual', amount: 0.3 }, { currency: 'CNY', amountType: 'actual', amount: 0 },
			{ currency: 'USD', amountType: 'subscription', amount: 4 }],
	}]);
});

test('manual model trend reports escape cells, hide identifiers and omit details from ordinary summaries', () => {
	const time = at(6, 1), model = '=a|b', provider = ' @host';
	const result = analyze([row(time, { model, provider, session: 'private-session', request: 'private-request', id: 'private-id',
		total: 8, output: 0, cacheWrite: 3, amount: 0.5, amountType: 'local', currency: 'CNY' }),
		row(time + 1, { model: 'excluded', total: 99 })],
		{ search: 'private-id', filters: { session: 'private-session' }, groupBy: 'request' });
	const details = modelTrend(result.events, 'day');
	const json = report(result, 'json', details), csv = report(result, 'csv', details), md = report(result, 'md', details);
	for (const text of [json, csv, md]) {
		expect(text).not.toContain('private-');
		expect(text).not.toContain('excluded');
	}
	expect(JSON.parse(json).modelTrend).toEqual([{ key: '2024-06-01', tool: 'omp', provider, model, count: 1, known: 1,
		total: 8, input: null, output: 0, cacheRead: null, cacheWrite: 3, unpriced: 0,
		costs: [{ amount: 0.5, currency: 'CNY', amountType: 'local' }] }]);
	const line = csv.split('\r\n').find(s => s.startsWith('"时段模型明细"'));
	expect(line).toContain(`"'=a|b","1","1","8","未知","0","未知","3"`);
	expect(line).toContain(`"omp","' @host","2024-06-01"`);
	expect(line).toContain('本地估算 CNY 0.5');
	const identity = '| 2024-06-01 | omp |  @host | =a\\|b |';
	expect(md).toContain(`${identity} 1 | 1 | 8 |`);
	expect(md).toContain(`${identity} 未知 | 0 | 未知 | 3 |`);
	expect(md).toContain(`${identity} 0 | 本地估算 CNY 0.5 |`);
	expect(JSON.parse(report(result, 'json')).modelTrend).toBeUndefined();
	for (const format of ['csv', 'md']) expect(report(result, format)).not.toContain('时段模型明细');
});

test('pricing distinguishes recorded zero, incomplete cost fields and non-usage events in the same session', () => {
	const rows = [
		row(1, { kind: 'session' }), row(2, { kind: 'error', total: 999 }),
		row(3, { amount: 0, amountType: 'actual', currency: 'USD', total: 30 }),
		row(4, { amount: 0.5, amountType: 'estimated', currency: 'USD', total: 5 }),
		row(5, { amount: 1, amountType: 'subscription', currency: 'CNY' }),
		row(6, { amount: 2, amountType: 'actual', total: 40 }),
		row(7, { amount: 3, currency: 'USD', total: 0 }),
		row(8, { currency: 'USD', amountType: 'estimated' }),
	];
	const result = analyze(rows, { groupBy: 'pricing' });
	const coverage = { count: 6, unpriced: 3, unpricedKnown: 2, unpricedTokens: 40, pricingRate: 0.5 };
	for (const stats of [result.totals, result.sessions[0], result.trend[0]]) expect(stats).toMatchObject(coverage);
	expect(result.groups.find(g => g.key === 'priced')).toMatchObject({ count: 3, pricingRate: 1, unpricedTokens: 0 });
	expect(result.groups.find(g => g.key === 'unpriced')).toMatchObject({ count: 3, pricingRate: 0, unpricedTokens: 40, costs: [] });
	expect(result.groups.find(g => g.key === 'na')).toMatchObject({ count: 0, pricingRate: null, unpricedTokens: null });
	expect(result.evaluation.find(item => item.title === '计价覆盖率')?.detail).toContain('3/6');
	for (const [pricing, times] of Object.entries({ na: [1, 2], priced: [3, 4, 5], unpriced: [6, 7, 8] })) {
		expect(analyze(rows, { filters: { pricing } }).events.map(event => event.time)).toEqual(times);
	}
});

test('filtered pricing gaps survive narrowed search, late records, comparisons and all report formats', () => {
	const history = prepareHistory([row(1, { model: 'alpha', total: 9 }), row(5, { model: 'alpha' }),
		row(6, { model: 'alpha', amount: 0, amountType: 'estimated', currency: 'USD', total: 7 }),
		row(7, { model: 'beta', total: 500 }), row(8, { kind: 'error', model: 'alpha' })]);
	const options = { from: 5, to: 10, compare: 'previous', filters: { pricing: 'unpriced' }, search: 'alp', groupBy: 'model' };
	const before = summarizeHistory(history, options);
	expect(before.totals).toMatchObject({ count: 1, pricingRate: 0, unpricedKnown: 0, unpricedTokens: null });
	expect(before.comparison).toMatchObject({ unpriced: 1, unpricedTokens: 9 });
	expect(analyze(history, { ...options, filters: { pricing: 'priced' } }).totals.total).toBe(7);
	history.append([row(9, { model: 'alpha', total: 0 })]);
	expect(summarizeHistory(history, { ...options, search: 'alpha' }).totals.unpricedTokens).toBe(0);
	history.append([row(6, { id: 'late', model: 'alpha', total: 41 })]);
	const updated = analyze(history, options);
	expect(updated.groups[0]).toMatchObject({ key: 'alpha', unpriced: 3, unpricedKnown: 2, unpricedTokens: 41 });
	expect(before.totals.unpricedTokens).toBeNull();
	const json = JSON.parse(report(updated, 'json'));
	expect(json.metadata.filters).toEqual({ pricing: 'unpriced' });
	expect(json.totals.unpricedTokens).toBe(41);
	for (const format of ['md', 'csv']) {
		const text = report(updated, format);
		expect(text).toContain('计价覆盖率');
		expect(text).toContain('已知未计价 Token');
		expect(text).toContain(format === 'csv' ? '"2","41","0"' : '| 2 | 41 | 0% |');
	}
});

test('unpriced models separate providers and tools, distinguish zero from missing and freeze prior rankings', () => {
	const model = { model: 'shared', provider: 'host' };
	const rows = [row(1, { ...model, total: 7 }), row(2, { ...model }),
		row(3, { ...model, provider: 'second', total: 10 }), row(4, { ...model, tool: 'pi', total: 0 }),
		row(5, {}), row(6, { ...model, kind: 'error', total: 500 }),
		row(7, { ...model, amount: 0, currency: 'USD', amountType: 'actual', total: 200 })];
	const history = prepareHistory(rows);
	const before = summarizeHistory(history);
	expect(before.unpricedModels).toEqual([
		{ tool: 'omp', model: 'shared', provider: 'second', count: 1, known: 1, total: 10 },
		{ tool: 'omp', ...model, count: 2, known: 1, total: 7 },
		{ tool: 'pi', ...model, count: 1, known: 1, total: 0 },
		{ tool: 'omp', model: '未知', provider: '未知', count: 1, known: 0, total: null },
	]);
	history.append([row(8, { ...model, total: 6 })]);
	const current = summarizeHistory(history);
	expect(current.unpricedModels[0]).toMatchObject({ ...model, total: 13, count: 3, known: 2 });
	expect(before.unpricedModels[1]).toMatchObject({ total: 7, count: 2 });
	for (const { tool, provider, model, count, known, total } of current.unpricedModels) {
		const result = analyze(history, { filters: { tool, provider, model, pricing: 'unpriced' } });
		expect(result.totals).toMatchObject({ count, known, total, unpriced: count });
	}
	expect(analyze(history, { filters: { pricing: 'priced' } }).unpricedModels).toEqual([]);
});

test('unpriced breakdown exports only matching aggregates with safe provider and model text', () => {
	const rows = [row(1, { model: 'previous', total: 999 }), row(5, { model: '=a|b', provider: '@host', total: 17, id: 'private-id' }),
		row(6, { model: 'filtered', total: 58 }), row(7, { model: '=a', total: 1, tool: 'pi' })];
	const options = { from: 5, to: 10, compare: 'previous', search: '=a', filters: { tool: 'omp' } };
	const result = summarizeHistory(rows, options);
	expect(JSON.parse(report(result, 'json')).unpricedModels).toEqual([
		{ tool: 'omp', provider: '@host', model: '=a|b', total: 17, known: 1, count: 1 },
	]);
	for (const format of ['json', 'csv', 'md']) {
		const text = report(result, format);
		expect(text).toBe(report(analyze(rows, options), format));
		expect(text).not.toContain('private-id');
		expect(text).not.toContain('filtered');
	}
	expect(report(result, 'csv')).toContain(`"未计价明细","'=a|b"`);
	expect(report(result, 'csv')).toContain(`"'@host"`);
	expect(report(result, 'md')).toContain('| omp | @host | =a\\|b | 17 | 1 | 1 |');
});

test('group drilldown keeps historical status evidence, parent and instance scope', () => {
	const rows = [row(1, { kind: 'session', project: 'Alpha' }), row(2, { kind: 'waiting' }), row(3, { total: 9 }),
		row(4, { instance: 'b', parent: 'p', origin: null, total: 3 }), row(5, { kind: 'completed' })];
	const period = { from: 3, to: 5, groupBy: 'sessionType' };
	const result = analyze(rows, period);
	expect(result.totals).toMatchObject({ sessions: 1, newSessions: 0, children: 1, active: 0 });
	expect(result.groups.find(g => g.key === 'child')?.total).toBe(3);
	const detail = analyze(rows, { ...period, search: 'alpha', filters: { sessionType: 'main', status: 'waiting', model: '未知' } });
	expect(detail.events).toEqual([rows[2]]);
	expect(detail.sessions[0]).toMatchObject({ startTime: 1, lastTime: 3, statusTime: 2, status: 'waiting', total: 9 });
});

test('explicit main forks retain lineage and file modification times do not imply new sessions', () => {
	const result = analyze([
		row(1, { tool: 'dsh', parent: 'base', kind: 'session' }),
		row(2, { tool: 'cursor', id: 'modified:2', kind: 'session' }),
		row(3, { tool: 'claude', kind: 'usage' }),
	]);
	expect(result.totals).toMatchObject({ sessions: 3, newSessions: 1, children: 0 });
	expect(result.sessions.find(item => item.tool === 'dsh')).toMatchObject({ parent: 'base', sessionType: 'main' });
});

test('recovery needs later matching request evidence even when filtering errors', () => {
	const error = { kind: 'error', request: 'r', attempt: 1 };
	const rows = [row(8, { request: 'r', attempt: 2 }), row(1, error), row(2, { ...error, session: 'other' }),
		row(3, { ...error, request: 'q' }), row(4, { kind: 'failed', request: 'q' }), row(5, { kind: 'tool_error' }),
		row(6, { ...error, request: null }), row(7, { ...error, instance: 'b' })];
	const result = analyze(rows);
	expect(result.totals).toMatchObject({ requests: 6, errorRate: 5 / 6, recovered: 1, finalFailures: 1, unresolved: 3 });
	const errors = analyze(rows, { filters: { kind: 'error' } }).errors;
	expect(errors.find(e => e.id === '1')).toMatchObject({ recovered: true, evidenceTime: 8 });
	expect(errors.find(e => e.id === '3')?.outcome).toBe('failed');
	expect(analyze(rows, { to: 8 }).totals.recovered).toBe(0);
});

test('hourly buckets count a session as new only in its first hour and preserve status at hour end', () => {
	const result = analyze([row(at(3, 1, 8), { kind: 'session' }), row(at(3, 1, 8), { kind: 'active' }), row(at(3, 1, 9), { kind: 'completed' })], { bucket: 'hour' });
	expect(result.trend.map(x => [x.newSessions, x.active])).toEqual([[1, 1], [0, 0]]);
});

test('session input uses full measured prompts and never counts inclusive reads twice', () => {
	for (const tool of ['codex', 'gemini']) {
		expect(inputSize(row(4, { tool, input: 100, cacheRead: 90 }))).toBe(100);
		expect(inputSize(row(4, { tool, input: 100 }))).toBe(100);
		expect(inputSize(row(4, { tool, input: 100, cacheRead: 101 }))).toBeNull();
	}
	const data = [row(3, { input: 20, cacheRead: 150, cacheWrite: 30 }), row(1, { input: 50, cacheRead: 0, cacheWrite: 0 }),
		row(4, { input: 50, cacheRead: 30, cacheWrite: 0 }), row(5, { input: 100 }), row(6, { kind: 'error' }),
		row(7, { instance: 'b', input: 0, cacheRead: 0, cacheWrite: 0 }), row(8, { tool: 'pi', input: 1, cacheRead: 0, cacheWrite: 0 })];
	const result = analyze(data);
	const { contexts } = efficiency(result.events);
	expect(contexts).toHaveLength(3);
	expect(contexts[0]).toMatchObject({ count: 4, samples: 3, first: 50, last: 80, growth: 30, peak: 200, input: 330, cacheRate: 180 / 330 });
	expect(contexts[1]).toMatchObject({ samples: 1, first: 0, last: 0, peak: 0, growth: null, cacheRate: null });
	expect(efficiencyRows(result.events, contexts[0]).map(r => r.time)).toEqual([1, 3, 4, 5]);
});

test('late records, tied endpoints and filters preserve the original context snapshot', () => {
	const sample = (time: number, input: number, model = 'x') => row(time, { id: String(input), tool: 'codex', model, input });
	const history = prepareHistory([sample(1, 90), sample(3, 40), sample(5, 33, 'y')]);
	const read = () => efficiency(analyze(history, { filters: { model: 'x' }, search: 'codex' }).events).contexts[0];
	const before = read();
	expect(before).toMatchObject({ first: 90, last: 40, growth: -50, cacheRate: null });
	history.append([sample(2, 200), sample(3, 80)]);
	expect(read()).toMatchObject({ first: 90, last: null, growth: null, peak: 200 });
	history.append([sample(4, 0), sample(1, 70)]);
	expect(read()).toMatchObject({ first: null, last: 0, growth: null, samples: 6 });
	expect(before.growth).toBe(-50);
});

test('model efficiency separates hosts, currencies and incomplete denominators', () => {
	const sample = (time: number, fields = {}) => row(time, { tool: 'codex', model: 'same', provider: 'a', ...fields });
	const rows = [sample(1, { output: 100, durationMs: 1000, input: 300, cacheRead: 150, total: 400, currency: 'USD', amountType: 'actual', amount: 0.2 }),
		sample(2, { output: 20, durationMs: 3000, input: 100, cacheRead: 0, total: 120, currency: 'USD', amountType: 'local', amount: 0.06 }),
		sample(3, { output: 30, durationMs: 0, input: 20, total: 50, currency: 'CNY', amountType: 'estimated', amount: 0 }),
		sample(4, { currency: 'USD', amount: 99, amountType: 'actual' }), sample(5, { total: 0, amount: 3, amountType: 'actual', currency: 'USD' }),
		sample(6, { total: 100, amount: 3, amountType: 'subscription', currency: 'USD' }), sample(7, { kind: 'error' }),
		sample(8, { provider: 'b', kind: 'error' }), sample(9, { tool: 'pi', total: 0 }), sample(10, { kind: 'tool_error' }), sample(11, { kind: 'session' })];
	const events = analyze(rows).events;
	const { models, currencies } = efficiency(events);
	expect(models).toHaveLength(3);
	const model = models[0];
	expect(model).toMatchObject({ count: 6, requests: 7, total: 670, known: 5, speed: 30, timed: 2, errorRate: 1 / 7,
		average: 140, samples: 3, cacheSamples: 2, cacheRate: 150 / 400 });
	expect(currencies).toEqual(['CNY', 'USD']);
	expect(model.costs.get('USD')).toMatchObject({ count: 2, tokens: 520, perMillion: 500 });
	expect(model.costs.get('CNY')).toMatchObject({ count: 1, perMillion: 0 });
	expect(models[1]).toMatchObject({ provider: 'b', total: null, errorRate: 1, speed: null });
	expect(models[2]).toMatchObject({ tool: 'pi', total: 0, cacheRate: null });
	expect(efficiencyRows(events, model).map(r => r.time)).toEqual([1, 2, 3, 4, 5, 6, 7]);
});

test('activity separates local years and counts leap-day streaks without treating errors as usage', () => {
	const rows = [row(at(12, 31, 23, 2023), { total: 6 }), row(at(1, 1), { total: 9 }),
		row(at(2, 28, 23), { total: 0 }), row(at(2, 29)), row(at(2, 29, 9), { total: 4 }),
		row(at(3, 1, 9), { total: 8 }), row(at(3, 2), { kind: 'error', total: 999 }), row(at(3, 3))];
	const result = activityHistory(rows);
	expect(result.eventCount).toBe(7);
	expect(result.years.get(2023)).toMatchObject({ count: 1, total: 6, longest: 1 });
	const year = result.years.get(2024);
	expect(year).toMatchObject({ count: 6, total: 21, known: 4, longest: 3, latest: 1, lastDate: '2024-03-03' });
	expect(year.days.size).toBe(5);
	expect(year.days.get(58)).toMatchObject({ total: 0, count: 1, known: 1 });
	expect(year.days.get(59).events.map(event => event.time)).toEqual([at(2, 29), at(2, 29, 9)]);
	expect(year.days.get(62)).toMatchObject({ total: null, count: 1, known: 0 });
	expect(year.hours[9]).toMatchObject({ total: 12, count: 2 });
	expect(year.weekdays[3]).toMatchObject({ total: 4, known: 1, count: 2 });
	expect(year.weekdays[3].hours[9]).toEqual({ total: 4, known: 1, count: 1 });
	expect(year.weekdays[3].hours[0]).toEqual({ total: null, known: 0, count: 1 });
	expect(year.weekdays[2].hours[23]).toEqual({ total: 0, known: 1, count: 1 });
	expect(year.weekdays[5].hours[0].count).toBe(0);
});

test('activity reuses filtered evidence and stays isolated from later arrivals and ordinary searches', () => {
	const history = prepareHistory([row(at(1, 1), { kind: 'session', project: 'Alpha' }),
		row(at(1, 2), { total: 10 }), row(at(1, 4), { total: 20 }), row(at(1, 5), { kind: 'completed' })]);
	const options = { from: at(1, 2), to: at(1, 6), search: 'alp', filters: { status: 'completed' } };
	const before = activityHistory(history, options).years.get(2024);
	expect(before.longest).toBe(1);
	expect(analyze(history, options).events.map(event => event.kind)).toEqual(['usage', 'usage', 'completed']);
	history.append([row(at(1, 3), { total: 5 })]);
	expect(activityHistory(history, options).years.get(2024)).toMatchObject({ total: 35, longest: 3 });
	history.append([row(at(1, 5, 8), { kind: 'active' }), row(at(1, 6), { total: 100 })]);
	expect(activityHistory(history, options).eventCount).toBe(0);
	expect(activityHistory(history, { ...options, filters: { status: 'active' } }).eventCount).toBe(3);
	expect(before.total).toBe(30);
});

test('filtered status evidence follows local hours across half-hour DST changes and midnight', () => {
	const previous = process.env.TZ;
	const zone = Intl.DateTimeFormat().resolvedOptions().timeZone;
	try {
		process.env.TZ = 'Australia/Lord_Howe';
		const rollback = Date.parse('2024-04-06T15:00Z'), jump = Date.parse('2024-10-05T15:30Z');
		const midnight = at(4, 8);
		const rows = [row(rollback - 2), row(rollback - 1, { kind: 'active' }), row(rollback, { kind: 'completed' }),
			row(rollback + 1), row(midnight - 2), row(midnight - 1, { kind: 'failed' }), row(midnight, { kind: 'completed' }),
			row(jump - 1), row(jump), row(jump + 1800000)];
		expect(modelTrend([row(rollback), row(rollback - 1)], 'hour').map(r => r.key)).toEqual([
			'2024-04-07 01:00 +10:30', '2024-04-07 01:00 +11:00',
		]);
		const filters = { kind: 'usage' };
		const year = activityHistory([...rows, row(midnight + 1)], { filters }).years.get(2024);
		expect(year.days.size).toBe(3);
		expect(year.hours[1].count).toBe(3);
		expect(year.hours[2].count).toBe(1);
		expect(year.longest).toBe(2);
		expect(analyze(rows, { bucket: 'hour', filters }).trend.map(p => [p.key, p.active, p.failed])).toEqual([
			['2024-04-07 01:00 +11:00', 1, 0], ['2024-04-07 01:00 +10:30', 0, 0], ['2024-04-07 23:00 +10:30', 0, 1],
			['2024-10-06 01:00 +10:30', 0, 0], ['2024-10-06 02:00 +11:00', 0, 0], ['2024-10-06 03:00 +11:00', 0, 0],
		]);
		expect(analyze(rows, { bucket: 'day', filters }).trend.map(p => [p.key, p.failed])).toEqual([
			['2024-04-07', 1], ['2024-10-06', 0],
		]);
	} finally {
		process.env.TZ = previous ?? zone;
		if (previous === undefined) delete process.env.TZ;
	}
});

test('cache share weights input tokens and respects inclusive and separate source counters', () => {
	const rows = [row(1,{tool:'codex',input:900,cacheRead:810,output:500,total:1400}),
		row(2,{tool:'gemini',input:100,cacheRead:10,total:160}),
		row(3,{tool:'claude',input:20,cacheRead:30,cacheWrite:50,total:105}),
		row(4,{input:100,cacheRead:0,cacheWrite:0,total:120}),
		row(5,{kind:'error',input:100,cacheRead:100,cacheWrite:0})];
	const result = analyze(rows);
	expect(result.totals).toMatchObject({total:1785,cacheRead:850,cacheSamples:4,cacheSampleRead:850,
		cacheSampleInput:1200,cacheReadRate:850/1200});
	expect(result.trend[0].cacheReadRate).toBe(850/1200);
	for (const [tool,rate] of Object.entries({codex:0.9,gemini:0.1,claude:0.3,omp:0})) {
		expect(result.groups.find(group=>group.key===tool)?.cacheReadRate).toBe(rate);
		expect(result.sessions.find(session=>session.tool===tool)?.cacheReadRate).toBe(rate);
	}
	expect(summarizeHistory(rows,{filters:{tool:'claude'}}).totals.cacheReadRate).toBe(0.3);
	expect(result.evaluation.find(e=>e.title==='缓存读取频率')?.detail).toContain('3/4');
	expect(result.evaluation.find(e=>e.title==='缓存读取占比')?.detail).toContain('850/1200');
});

test('missing counters, empty prompts and impossible inclusive reads never distort measured cache share', () => {
	const rows = [row(1,{input:0,cacheRead:0,cacheWrite:0}),row(2,{cacheRead:20,cacheWrite:0}),
		row(3,{input:100,cacheWrite:0}),row(4,{input:50,cacheRead:20}),row(5,{tool:'codex',input:10,cacheRead:11}),
		row(6,{tool:'other',input:10,cacheRead:5,cacheWrite:0})];
	const history = prepareHistory(rows);
	const before = summarizeHistory(history);
	expect(before.totals).toMatchObject({cacheRead:56,cacheSamples:0,cacheSampleRead:null,cacheSampleInput:null,cacheReadRate:null});
	history.append([row(7,{tool:'pi',input:0,cacheRead:50,cacheWrite:0})]);
	const full = summarizeHistory(history);
	expect(full.totals).toMatchObject({cacheSamples:1,cacheReadRate:1,cacheSampleInput:50,cacheSampleRead:50});
	history.append([row(8,{tool:'codex',input:150,cacheRead:0})]);
	const latest = summarizeHistory(history);
	expect(latest.totals).toMatchObject({count:8,cacheRead:106,cacheSamples:2,cacheSampleRead:50,cacheSampleInput:200,cacheReadRate:0.25});
	expect(before.totals.cacheReadRate).toBeNull();
	expect(full.totals.cacheReadRate).toBe(1);
	expect(JSON.parse(report(latest,'json')).totals).toEqual(latest.totals);
	for (const format of ['md','csv']) {
		const output = report(latest,format);
		expect(output).toContain('缓存读取占比');
		expect(output).toContain(format === 'csv' ? '0.25' : '| 25% |');
	}
});

test('cache comparison and model filters preserve separate denominators after a late record', () => {
	const period = {from:at(3,2),to:at(3,3),compare:'previous',groupBy:'model',search:'alpha'};
	const history = prepareHistory([row(at(3,1),{tool:'dsh',model:'alpha',input:3,cacheRead:1,cacheWrite:0}),
		row(at(3,2,8),{tool:'opencode',model:'alpha',input:1,cacheRead:3,cacheWrite:0}),
		row(at(3,2,9),{tool:'omp',model:'beta',input:100,cacheRead:0,cacheWrite:0})]);
	expect(summarizeHistory(history,period).totals.cacheReadRate).toBe(0.75);
	history.append([row(at(3,2,7),{tool:'antigravity',model:'alpha',input:1,cacheRead:1,cacheWrite:2})]);
	const result = analyze(history,period);
	expect(result.comparison).toMatchObject({cacheSamples:1,cacheReadRate:0.25});
	expect(result.groups[0]).toMatchObject({key:'alpha',cacheSamples:2,cacheReadRate:0.5});
	expect(report(result,'json')).toBe(report(summarizeHistory(history,period),'json'));
});

test('same-attempt usage cannot consume pending evidence for a later retry', () => {
	const result = analyze([row(1, { request: 'a', kind: 'error', attempt: 1 }), row(2, { request: 'a', attempt: 1 }),
		row(3, { request: 'a', attempt: 2 })]);
	expect(result.errors[0].evidenceTime).toBe(3);
	expect(result.evaluation.find(e => e.title === '重试率')?.detail).toContain('1/2');
});

test('concurrent timed records contribute only their union inside the selected period', () => {
	const result = analyze([row(5000, { durationMs: 4000 }), row(6000, { durationMs: 3000 })], { from: 2000, to: 7000 });
	expect(result.evaluation.find(e => e.title === '请求活跃时长')?.detail).toContain('4.0 秒');
});

test('Markdown keeps comparison, groups and time buckets readable without rounding small charges or rates', () => {
	const start = at(6, 2);
	const result = analyze([row(at(6, 1), { total: 42 }),
		row(start, { total: 1234567, amountType: 'actual', currency: 'USD', amount: 0.0000123456789123 }),
		row(start + 1, { total: 0 }), row(start + 2, { kind: 'error' })],
		{ from: start, to: at(6, 3), compare: 'previous' });
	const md = report(result, 'md');
	expect(md).toContain('环比');
	expect(md).toContain('| 本期 | 1234567 |');
	expect(md).toContain('| 对比期 | 42 |');
	expect(md).toContain('| 分组 | omp | 2 | 2 | 1234567 |');
	expect(md).toContain('| 趋势 | 2024-06-02 | 2 | 2 | 1234567 |');
	expect(md).toContain('实际 USD 0.0000123456789123');
	expect(md).toContain('33.33333333333333%');
	expect(md).toContain('50%');
	for (const line of md.split('\n')) {
		if (line.startsWith('|')) expect(line.split('|').length - 2).toBeLessThanOrEqual(8);
	}
});

test('reports preserve filtered totals without exporting event payloads or executable spreadsheet cells', () => {
	const result = analyze([row(1, { model: '=1+2', prompt: 'PRIVATE', id: 'PRIVATE', total: 3 })],
		{ from: 0, to: 10, filters: { tool: 'omp' }, groupBy: 'model' });
	for (const format of ['md', 'csv', 'json']) {
		const text = report(result, format);
		expect(text).not.toContain('PRIVATE');
		expect(text).toContain('omp');
		expect(text).toContain(Intl.DateTimeFormat().resolvedOptions().timeZone);
	}
	expect(JSON.parse(report(result, 'json')).totals).toEqual(result.totals);
	expect(report(result, 'csv')).toContain("'=1+2");
});
