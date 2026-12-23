import { expect, test } from 'bun:test';
import { applyPrices, equivalentSummary, priceBook, validCatalog } from './pricing.js';
import { simulate } from './scenarios.js';
import { mergeCatalog, readCatalog } from '../desktop/monitor-prices.mjs';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { analyze, prepareHistory, report, summarizeHistory } from './analytics.js';

const rate = { tool: 'omp', provider: 'p', model: 'm', currency: 'CNY', input: 2, output: 8, cacheRead: 0.5, cacheWrite: 3 };
const usage = { tool: 'omp', provider: 'p', model: 'm', instance: 'a', session: 's', kind: 'usage', time: 5, id: 'a',
	input: 100, output: 20, cacheRead: 40, cacheWrite: 10, total: 170 };

const catalogData = (input: number) => ({p:{models:{m:{cost:{input,output:5,cache_read:1,cache_write:3,
	tiers:[{tier:{type:'context',size:150},input:4,output:10,cache_read:2,cache_write:6}]}}}}});

const published = (provider:string,model:string,rule:object[],updated=Date.UTC(2026,11,14)) => ({updated,count:1,
	prices:{[JSON.stringify([provider,model])]:[{from:0,rule,official:true,checked:updated,conflict:false}]}});
const standard = {above:0,input:3,output:15,cacheRead:0.3,cacheWrite:3.75,cacheWriteLong:6};

test('equivalent costs split cache writes by duration without replacing the reported USD estimate',()=>{
	const row={...usage,provider:'anthropic',model:'claude-sonnet-4-6',cacheWriteLong:4,amountType:'estimated',currency:'USD',amount:2};
	const catalog=published(row.provider,row.model,[standard]);
	const book=priceBook([{...rate,provider:row.provider,model:row.model,currency:'USD'}],catalog);
	expect(equivalentSummary([row],book)).toMatchObject({amount:0.0006585,officialAmount:0.0006585,supplementAmount:0,sourceAmount:2,priced:1,officialCount:1});
	const charges=[row];
	applyPrices(charges,priceBook([],catalog));
	expect(charges[0]).toMatchObject({amount:2,cacheEstimate:{withCache:658.5,writePremium:16.5}});
	const bad=[{...row,cacheWriteLong:null},{...row,cacheWriteLong:11,total:null}];
	expect(equivalentSummary(bad,book)).toMatchObject({priced:0,unpricedTokens:170,unknownTokens:1,sourceAmount:4});
	expect(validCatalog(published('anthropic','m',[{...standard,cacheWriteLong:-1}]))).toBe(false);
});

test('an official quote missing the required cache price permits a complete manual USD rate',()=>{
	const book=priceBook([{...rate,currency:'USD'}],published('p','m',[{...standard,cacheWrite:null,cacheWriteLong:null}]));
	for (const latest of [false,true]) {
		expect(equivalentSummary([{...usage,amountType:'estimated',amount:4,currency:'USD'}],book,latest))
			.toMatchObject({priced:1,supplementAmount:0.00041,sourceAmount:4,officialCount:0});
		expect(equivalentSummary([{...usage,cacheWrite:0}],book,latest).officialCount).toBe(1);
	}
});

test('whole reference tiers cover missing official cache fields at the correct observation',()=>{
	const row={...usage,provider:'openai',model:'gpt-test'};
	const official={openai:new Map([[row.model,[{above:0,input:7,output:15,cacheRead:0.3,cacheWrite:null}]]])};
	const data=(input:number)=>({openai:{models:{[row.model]:catalogData(input).p.models.m}}});
	const first=mergeCatalog(data(2),null,1,official);
	const next=mergeCatalog(data(3),first,10,official);
	const book=priceBook([],JSON.parse(JSON.stringify(mergeCatalog(null,next,11,official))));
	const rows=[row,{...row,time:10},{...row,input:101},{...row,cacheWrite:0}];
	applyPrices(rows,book);
	expect(rows.map((r:any)=>r.amount)).toEqual([0.00037,0.00047,0.000744,0.001012]);
	expect(rows[0]).toMatchObject({localRate:{source:'models.dev',observedFrom:0},cacheEstimate:{withCache:370}});
	expect(equivalentSummary([row],book)).toMatchObject({supplementAmount:0.00037,officialCount:0});
	expect(equivalentSummary([{...row,provider:'router'}],book,true).supplementAmount).toBe(0.00047);
	const manual=priceBook([{...rate,model:row.model,provider:row.provider,currency:'USD'}],next);
	expect(equivalentSummary([row],manual).amount).toBe(0.00041);
	const removed=mergeCatalog(catalogData(2),next,12,official);
	expect(equivalentSummary([row],priceBook([],removed),true).priced).toBe(0);
});

test('equivalence keeps the exact router price when publisher rates cannot price cache writes',()=>{
	const row={...usage,provider:'router',model:'openai/gpt-test'};
	const official={openai:new Map([['gpt-test',[{above:0,input:7,output:15,cacheRead:0.3,cacheWrite:null}]]])};
	const data={router:{models:{[row.model]:catalogData(2).p.models.m}}};
	const initial=mergeCatalog(data,null,1,official);
	const partial=mergeCatalog({...data,openai:{models:{'gpt-test':{cost:{input:3,output:5,cache_read:1}}}}},initial,10,official);
	const book=priceBook([],partial);
	for (const latest of [false,true]) {
		expect(equivalentSummary([row],book,latest)).toMatchObject({priced:1,supplementAmount:0.00037,officialCount:0});
		expect(equivalentSummary([{...row,cacheWrite:0}],book,latest).officialAmount).toBe(0.001012);
	}
	const manual=priceBook([{...rate,provider:row.provider,model:row.model,currency:'USD'}],partial);
	expect(equivalentSummary([row],manual).amount).toBe(0.00041);
	const complete=mergeCatalog({...data,openai:{models:{'gpt-test':catalogData(3).p.models.m}}},partial,11,official);
	expect(equivalentSummary([row],priceBook([],complete),true).supplementAmount).toBe(0.00047);
});

test('whole reference survives official takeover during outage and cannot borrow missing fields',()=>{
	const row={...usage,provider:'openai',model:'gpt-test'};
	const official={openai:new Map([[row.model,[{above:0,input:7,output:15,cacheRead:null,cacheWrite:2}]]])};
	const data=(cost:object)=>({openai:{models:{[row.model]:{cost}}}});
	const prior=mergeCatalog(data({input:2,output:5,cache_read:1,cache_write:3}),null,1,{});
	const takeover=mergeCatalog(null,prior,2,official);
	const partial=mergeCatalog(data({input:3,output:8,cache_read:2}),takeover,10,official);
	const book=priceBook([],partial);
	expect(equivalentSummary([row],book).supplementAmount).toBe(0.00037);
	expect(equivalentSummary([row],book,true).priced).toBe(0);
	expect(equivalentSummary([{...row,cacheWrite:0}],book,true).supplementAmount).toBe(0.00054);
	expect(equivalentSummary([{...row,cacheRead:0}],book,true).officialCount).toBe(1);
});

test('malformed reference rows survive a sibling refresh until actually removed',()=>{
	const prior=mergeCatalog(catalogData(2),null,1,{});
	const other={cost:{input:2,output:4}};
	const next=mergeCatalog({p:{models:{m:{cost:{input:-1,output:2}},other}}},prior,2,{});
	expect(next.referenceUpdated).toBe(1);
	expect(equivalentSummary([usage],priceBook([],next)).amount).toBe(0.00037);
	expect(equivalentSummary([usage],priceBook([],mergeCatalog({p:{models:{other}}},next,3,{}))).priced).toBe(0);
});

test('Antigravity effort variants use base tariffs only for supplemental equivalents',()=>{
	for (const [host,base,suffixes] of [['google','gemini-4-hydrogen',['-tiered-high','-tiered-xhigh']],
		['anthropic','claude-opus-5-5',['-medium','-high']]] as const) {
		const book=priceBook([],published(host,base,[standard]));
		for (const suffix of suffixes) {
			const row={...usage,tool:'antigravity',provider:null,model:base+suffix,cacheWrite:0,total:160};
			expect(equivalentSummary([row],book,true)).toMatchObject({priced:1,officialCount:0,supplementAmount:0.000612});
			expect(equivalentSummary([{...row,tool:'omp'},{...row,model:row.model+'-fast'}],book,true).priced).toBe(0);
			const exact=priceBook([{...rate,tool:row.tool,model:row.model,provider:'',currency:'USD'}],published(host,base,[standard]));
			expect(equivalentSummary([row],exact,true).amount).toBe(0.00038);
			const unavailable=priceBook([],published(host,base,[{...standard,cacheRead:null}]));
			expect(equivalentSummary([row],unavailable,true).priced).toBe(0);
			const ledger=[row];
			applyPrices(ledger,book);
			expect(ledger[0]).not.toHaveProperty('amount');
		}
	}
});
test('latest revaluation uses the last observed standard price and the original request size',()=>{
	const first={...standard,cacheWriteLong:undefined};
	const catalog=published('google','gemini-test',[first]);
	Object.values(catalog.prices)[0].push({from:10,official:true,checked:10,conflict:true,rule:[{...first,input:4},{...first,input:8,above:100}]});
	const row={...usage,provider:null,model:'gemini-test',tool:'antigravity',input:60,cacheWrite:0,output:0};
	const rows=[row,{...row,input:61}];
	const book=priceBook([],JSON.parse(JSON.stringify(catalog)));
	expect(equivalentSummary(rows,book).amount).toBe(0.000387);
	expect(equivalentSummary(rows,book,true).amount).toBe(0.000752);
	expect(rows[0]).not.toHaveProperty('amount');
	expect(equivalentSummary([usage],priceBook([{...rate,currency:'USD'}]))).toMatchObject({supplementAmount:0.00041,officialAmount:0});
	expect(equivalentSummary([usage],priceBook([rate]))).toMatchObject({priced:0,unpricedTokens:170});
});

test('routed models use only exact publisher IDs or verified aliases and keep unknown cache reads unpriced',()=>{
	const rule={above:0,input:0.15,cacheRead:0.003,output:0.6,cacheWrite:null,peakFactor:2};
	const book=priceBook([],published('deepseek','deepseek-flash',[rule]));
	const row={...usage,tool:'dsh',model:'deepseek-v4-flash-vision-exp',time:Date.UTC(2026,11,14,2),cacheWrite:null};
	const other={...row,tool:'omp',model:'router/vendor/deepseek-v4-1-flash-261017',cacheWrite:0};
	const routed={...row,model:'router/vendor/deepseek-v4.1-flash-1214'};
	for(const latest of [false,true]) {
		expect(equivalentSummary([routed],book,latest)).toEqual(equivalentSummary([row],book,latest));
		expect(equivalentSummary([{...routed,cacheRead:null}],book,latest).priced).toBe(0);
	}
	expect(equivalentSummary([row,other],book,true)).toMatchObject({officialCount:2,amount:0.00010848});
	expect(equivalentSummary([{...row,cacheRead:null},{...other,model:'deepseek-v4-1-flash-000000'}],book,true).priced).toBe(0);
	const openai=priceBook([],published('openai','gpt-6.3-astra',[{...standard,cacheWrite:10,cacheWriteLong:20}]));
	const short={...usage,model:'codex/gpt-6.3-astra',cacheWriteLong:0};
	expect(equivalentSummary([short,{...short,cacheWriteLong:10}],openai)).toMatchObject({officialCount:2,amount:0.001524});
	expect(equivalentSummary([{...short,model:'codex/gpt-6.3-astra-custom'}],openai).priced).toBe(0);
	const glm=priceBook([],mergeCatalog({zai:{models:{'glm-5.3':{cost:{input:1,output:2,cache_read:0.1}}}}},null,10));
	expect(equivalentSummary([{...usage,model:'glm-5.3',cacheWrite:0}],glm)).toMatchObject({officialCount:0,supplementAmount:0.000144});
});

test('DeepSeek peak rates use UTC half-open windows, weekends, holidays and the pricing start date',()=>{
	const rule={above:0,input:0.66,cacheRead:0.022,output:1.98,cacheWrite:null,peakFactor:2};
	const book=priceBook([],published('deepseek','deepseek-v4-pro',[rule]));
	const quote=(time:string,latest=false)=>equivalentSummary([{...usage,model:'deepseek-v4-pro',provider:'deepseek',input:1000000,output:0,cacheRead:0,cacheWrite:0,time:Date.parse(time+'Z')}],book,latest);
	for (const hour of ['01:00','03:59','06:00','09:59']) expect(quote('2026-12-14T'+hour).amount).toBe(1.32);
	for (const hour of ['00:59','04:00','05:59','10:00']) expect(quote('2026-12-14T'+hour).amount).toBe(0.66);
	for (const date of ['2026-12-13','2026-10-01','2027-02-09']) expect(quote(date+'T02:00').amount).toBe(0.66);
	expect(quote('2026-08-14T02:00').priced).toBe(0);
	expect(quote('2026-08-14T02:00',true).amount).toBe(1.32);
	expect(quote('2028-01-04T02:00').priced).toBe(0);
});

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
	const csv = report(current, 'csv'), md = report(current, 'md');
	for (const text of [csv, md]) expect(text).toContain('缓存净节省');
	expect(csv).toContain('CNY -0.00005');
	expect(csv).toContain('EUR 未知');
	expect(md).toContain('| 合计 | 全部 | CNY | 2 | 0.00102 | 0.00107 |');
	expect(md).toMatch(/合计 \| 全部 \| CNY .*\| -0\.00005 \| -4\.90\d+% \|/);
	expect(md).toMatch(/合计 \| 全部 \| EUR .*\| -0\.00002 \| 未知 \|/);
	expect(md).toMatch(/对比 \| 全部 \| CNY .*\| -0\.0001 \|/);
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
