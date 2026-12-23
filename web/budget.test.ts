import { expect, test } from 'bun:test';
import { budgetOutlook, visibleBudgetStatus, defaults, intervalCosts, monthlyWatch, projectCosts, spending, validatePolicy, watchSpan } from './budget.js';
import { budgetPercent, spendText } from './amount.js';
import { applyPrices, priceBook } from './pricing.js';
import { prepareHistory, summarizeHistory } from './analytics.js';

const date = (day: number, hour = 0) => new Date(2024, 1, day, hour).getTime();
const now = date(15, 12);
const policy = { ...defaults, budgets: [{ currency: 'USD', limit: 10 }, { currency: 'CNY', limit: 100 }] };
const usage = (time: number, data = {}) => ({ tool: 'omp', instance: 'a', session: 's', id: String(time), kind: 'usage', time, ...data });
const cost = (time: number, amount: number, amountType = 'actual', currency = 'USD') => usage(time, { amount, amountType, currency });

test('project spending uses matching sessions, excludes equivalents and separates zero from missing costs', () => {
	const history = prepareHistory([
		usage(1, { kind: 'session', project: 'A' }), cost(3, 1), cost(4, 2, 'local'), cost(5, 100, 'subscription'),
		{ ...cost(6, 6, 'actual', 'CNY'), project: 'B' }, { ...cost(7, 9, 'estimated'), project: 'B' },
		usage(8, { instance: 'b', total: 12 }), { ...cost(9, 0), session: 'free', project: 'C' },
		{ ...cost(10, 20), project: 'C' }, usage(2, { kind: 'error', project: 'D' }),
	]);
	const read = (filters = {}) => summarizeHistory(history, { groupBy: 'project', from: 2, to: 10, filters });
	const result = read();
	const usd = projectCosts(result.groups, 'USD');
	expect(usd.map(item => [item.key, item.spent, item.share])).toEqual([['B', 9, 0.75], ['A', 3, 0.25], ['C', 0, 0], ['未知', null, null]]);
	expect(usd[1]).toMatchObject({ actual: 1, estimated: 2 });
	expect(usd[3]).toMatchObject({ unpriced: 1, total: 12 });
	expect(projectCosts(result.groups, 'CNY')[0]).toMatchObject({ key: 'B', spent: 6, share: 1 });
	expect(projectCosts(read({ project: 'C' }).groups, 'USD')[0]).toMatchObject({ spent: 0, share: null });
	history.append([{ ...cost(4, 9), id: 'late', project: 'A' }]);
	expect(projectCosts(read().groups, 'USD')[0]).toMatchObject({ key: 'A', spent: 12 });
	expect(usd[1].spent).toBe(3);
});

test('filtered spending reports known zero, tiny charges, currency boundaries and excluded equivalents', () => {
	const costs = intervalCosts([cost(now,0.1),cost(now,0.2,'estimated'),cost(now,0,'actual','CNY'),
		cost(now,0.000001,'local','EUR'),cost(now,6,'subscription')]);
	expect(costs.map(c => [c.currency,c.spent,c.estimated])).toEqual([['USD',0.3,0.2],['CNY',0,0],['EUR',0.000001,0.000001]]);
	expect(spendText(costs,1,true)).toContain('USD 0.3 · CNY 0 · EUR <0.001');
	expect(spendText([],0,true)).toBe('仅有订阅等价');
	expect(spendText([],1,false)).toBe('暂无计价');
});

test('free estimates retain their origin across interval and incremental spending', () => {
	const actual = cost(now, 0);
	expect(spendText(intervalCosts([actual]),0,false)).toBe('费用 USD 0');
	for (const type of ['local','estimated']) {
		const free = cost(now,0,type);
		expect(spendText(intervalCosts([actual,free]),0,false)).toBe('费用（含估算） USD 0');
		const batch = spending([]), combined = spending([]);
		batch.add(free);
		combined.merge(structuredClone(batch.result(now)));
		combined.add(cost(now,1));
		expect(spendText(combined.result(now).costs,0,false,true)).toBe('估算 USD 1');
	}
});

test('monthly spending ignores out-of-month, future, subscription, cache and incomplete amounts', () => {
	const rows = [cost(date(1) - 1, 80), cost(date(1), 4), cost(now, 2, 'estimated'), cost(now + 1, 30),
		cost(now, 5, 'subscription'), cost(now, 0, 'actual', 'EUR'), usage(now, { amount: 8 }),
		usage(now, { kind: 'error', amount: 7, currency: 'USD', amountType: 'actual' })];
	const result = monthlyWatch(rows, policy, now);
	expect(result).toMatchObject({ count: 5, unpriced: 1, subscriptions: 1, nextAt: now + 1, days: 29, elapsed: 15 });
	expect(result.costs[0]).toMatchObject({ actual: 4, estimated: 2, spent: 6, remaining: 4, daily: 0.4, status: 'forecast' });
	expect(result.costs[0].forecast).toBeCloseTo(11.6, 10);
	expect(result.costs[1]).toMatchObject({ currency: 'CNY', spent: 0, remaining: null, daily: null, forecast: null, status: 'empty' });
	expect(result.todayTotal).toBeNull();
	expect(monthlyWatch([usage(now, { total: 0 })], policy, now).todayTotal).toBe(0);
	expect(result.costs[2]).toMatchObject({ currency: 'EUR', spent: 0, daily: 0, forecast: 0, status: 'unset' });
});

test('budget outlook separates currencies and spreads the balance over today through month end', () => {
	const watch = monthlyWatch([cost(date(1), 3), cost(now, 3), cost(date(2), 10, 'actual', 'CNY'),
		cost(now, 5, 'estimated', 'CNY'), cost(now, 9, 'actual', 'EUR')], policy, now);
	const [usd, cny, eur] = watch.costs.map(item => budgetOutlook(item, watch));
	expect(usd).toMatchObject({ daysLeft: 15, allowance: 4 / 15, coverage: 10, balance: -1.6 });
	expect(cny).toMatchObject({ allowance: 85 / 15, coverage: 85, balance: 71 });
	expect(eur).toMatchObject({ allowance: null, coverage: null, balance: null });
});

test('incomplete or exhausted budgets never promise usable days or savings', () => {
	const outlook = (rows: object[], at = now) => {
		const watch = monthlyWatch(rows, policy, at);
		return budgetOutlook(watch.costs[0], watch);
	};
	const unknown = { allowance: null, coverage: null, balance: null };
	expect(outlook([])).toMatchObject(unknown);
	expect(outlook([cost(date(1), 1), cost(now, 1), usage(now)])).toMatchObject(unknown);
	for (const amount of [10, 11]) expect(outlook([cost(date(1), 0), cost(now, amount)])).toMatchObject(unknown);
	expect(outlook([cost(now, 1)])).toMatchObject({ allowance: 9 / 15, coverage: null, balance: null });
	expect(outlook([cost(date(1), 1), cost(date(1), 2)], date(1))).toMatchObject({ coverage: null, balance: null });
	expect(outlook([cost(date(1), 0), cost(now, 0)])).toMatchObject({ allowance: 10 / 15, coverage: null, balance: null });
	expect(outlook([cost(date(1), 2), cost(now, 1)], date(29))).toMatchObject({ daysLeft: 1, allowance: 7, coverage: null, balance: null });
});

test('insufficient forecast evidence leaves measured budget thresholds intact', () => {
	for (const [amount,status] of [[6,'ok'],[8,'near'],[10,'reached'],[11,'over']] as const) {
		const watch = monthlyWatch([cost(now,amount)],policy,now);
		expect(visibleBudgetStatus(watch.costs[0],watch)).toBe(status);
	}
	const watch = monthlyWatch([cost(date(2),3),cost(now,3)],policy,now);
	expect(visibleBudgetStatus(watch.costs[0],watch)).toBe('forecast');
	expect(visibleBudgetStatus(watch.costs[0],{...watch,unpriced:1})).toBe('ok');
});

test('budget warnings distinguish threshold, exact exhaustion, overrun and month rollover', () => {
	const budget = (amount: number) => monthlyWatch([cost(date(29), amount)], policy, date(29)).costs[0];
	expect(budget(7.99).status).toBe('ok');
	expect(budget(8).status).toBe('near');
	expect(budget(10).status).toBe('reached');
	expect(budget(11)).toMatchObject({ remaining: -1, status: 'over' });
	const small = { ...defaults, budgets: [{ currency: 'USD', limit: 0.2 }] };
	expect(monthlyWatch([cost(date(29), 0.16)], small, date(29)).costs[0].status).toBe('near');
	const fractional = { ...defaults, budgets: [{ currency: 'USD', limit: 0.3 }] };
	expect(monthlyWatch([cost(now, 0.1), cost(now, 0.2)], fractional, now).costs[0]).toMatchObject({ remaining: 0, status: 'reached' });
	expect(monthlyWatch([cost(date(29, 23), 10)], policy, date(30)).costs[0].status).toBe('empty');
});

test('rounded budget progress distinguishes missing, free, tiny and just over or under the limit', () => {
	const usage = (amount: number) => monthlyWatch([cost(now, amount)], policy, now).costs[0];
	const empty = monthlyWatch([], policy, now).costs[0];
	expect(budgetPercent(usage(100000), true)).toBe('>999999%');
	expect(budgetPercent(usage(100000))).toBe('1,000,000%');
	for (const compact of [false, true]) {
		expect(budgetPercent(empty, compact)).toBe('');
		expect(budgetPercent(usage(0), compact)).toBe('0%');
		expect(budgetPercent(usage(0.00001), compact)).toBe(compact ? '<0.1%' : '<0.01%');
		expect(budgetPercent(usage(9.99999), compact)).toBe('<100%');
		expect(budgetPercent(usage(10), compact)).toBe('100%');
		expect(budgetPercent(usage(10.00001), compact)).toBe('>100%');
		expect(budgetPercent(usage(12.3456), compact)).toBe(compact ? '123.5%' : '123.46%');
	}
});

test('ten thousand cent charges reach the limit exactly for either charge type', () => {
	for (const type of ['actual', 'estimated']) {
		const charges = spending([{ currency: 'USD', limit: 100 }]);
		const cent = cost(now, 0.01, type);
		for (let i = 0; i < 10_000; i++) charges.add(cent);
		expect(charges.result(now).costs[0]).toMatchObject({ [type]: 100, spent: 100, remaining: 0, status: 'reached' });
		charges.add(cost(now, 1e-12, type));
		expect(charges.result(now).costs[0]).toMatchObject({ spent: 100.000000000001, remaining: -1e-12, status: 'over' });
	}
});

test('repeated cents keep their scale after merging a microscopic charge', () => {
	const charges = spending([{ currency: 'USD', limit: 10_000 }]);
	const cent = cost(now, 0.01);
	charges.add(cent);
	const tiny = spending([]);
	tiny.add(cost(now, 1e-24));
	charges.merge(tiny.result(now));
	for (let i = 1; i < 1_000_000; i++) charges.add(cent);
	expect(charges.result(now).costs[0]).toMatchObject({ spent: 10_000, remaining: -1e-24, status: 'over' });
});

test('mixed batches preserve separate totals and sub-cent charges across merges', () => {
	const budgets = [{ currency: 'USD', limit: 100 }];
	const batch = spending(budgets);
	batch.add(cost(now, 0.01));
	batch.add(cost(now, 0.01, 'estimated'));
	const page = batch.result(now);
	page.costs = page.costs.map(item => ({ ...item }));
	const charges = spending(budgets);
	for (let i = 0; i < 5000; i++) charges.merge(page);
	expect(charges.result(now).costs[0]).toEqual({ currency: 'USD', limit: 100, actual: 50, estimated: 50, hasEstimate: true, count: 10_000,
		spent: 100, daily: 100 / 15, forecast: 193.33333333333, remaining: 0, status: 'reached' });
	const tiny = spending(budgets);
	tiny.add(cost(now, 1e-20, 'estimated'));
	expect(tiny.result(now).costs[0].spent).toBe(1e-20);
	charges.merge(tiny.result(now));
	expect(charges.result(now).costs[0]).toMatchObject({ remaining: -1e-20, status: 'over' });
	const combined = spending(budgets);
	const snapshot = charges.result(now);
	charges.add(cost(now, 1));
	combined.merge(snapshot);
	expect(combined.result(now).costs[0]).toMatchObject({ count: 10_001, remaining: -1e-20, status: 'over' });
});

test('late historical prices count once per usage, and a newly reported amount takes precedence', () => {
	const rows = [usage(now, { id: 'a', model: 'm', input: 1e6, output: 0, cacheRead: 1e6, cacheWrite: 0 })];
	const book = priceBook([1, 10].map(day => ({ effectiveFrom: day === 1 ? '2024-02-01' : '2024-02-10',
		tool: 'omp', model: 'm', provider: '', currency: 'USD', input: day, output: 0, cacheRead: 0, cacheWrite: 0 })));
	applyPrices(rows, book);
	const history = prepareHistory(rows);
	const late = [{ ...rows[0], id: 'b', time: date(2) }];
	applyPrices(late, book);
	history.append(late);
	expect(monthlyWatch(rows, policy, now).costs[0]).toMatchObject({ spent: 11, estimated: 11, status: 'over' });
	const source = { ...cost(now, 2), model: 'm', input: 1e6, output: 0, cacheRead: 1e6, cacheWrite: 0 };
	const replaced = [source, ...late];
	applyPrices(replaced, book);
	expect(monthlyWatch(replaced, policy, now).costs[0]).toMatchObject({ spent: 3, actual: 2, estimated: 1 });
});

test('spike baseline spans year boundary, skips incomplete and idle days and needs three positive days', () => {
	const today = new Date(2025, 0, 1).getTime();
	const ago = (d: number) => new Date(2025, 0, 1 - d).getTime();
	const rows = [usage(ago(8), { total: 1e6 }), usage(ago(7), { total: 80 }), usage(ago(5), { total: 120 }),
		usage(ago(4), { total: 1e6 }), usage(ago(4)), usage(ago(2), { total: 0 }), usage(today, { total: 200 })];
	expect(watchSpan(today)).toEqual({ from: ago(7), to: ago(-1) });
	expect(monthlyWatch(rows, defaults, today)).toMatchObject({ sampleDays: 2, alerts: [] });
	rows.push(usage(ago(1), { total: 100 }));
	const result = monthlyWatch(rows, defaults, today);
	expect(result.count).toBe(1);
	expect(result.alerts).toMatchObject([{ kind: 'spike', value: 200, baseline: 100 }]);
	expect(result.alerts[0].events).toEqual([rows[6]]);
});

test('rolling 60-second peaks cross minute boundaries and stay within exact session identities', () => {
	const options = { ...defaults, perMinute: 3, sessionTokens: 500 };
	const start = date(14) + 59_000;
	const rows = [usage(start + 60_000, { total: 100 }), usage(start, { total: 400 }), usage(start + 1, { kind: 'error' }),
		usage(start + 4, { instance: 'b', total: 400 }), usage(start + 3, { tool: 'pi', total: 400 }), usage(start + 2, { kind: 'tool_error' })];
	const before = monthlyWatch(rows, options, now);
	expect(before.alerts).toMatchObject([{ kind: 'session', value: 500 }]);
	expect(before.alerts[0].events).toEqual([rows[1], rows[0]]);
	rows.push(usage(start + 59_999, { kind: 'error' }));
	const burst = monthlyWatch(rows, options, now).alerts.find(a => a.kind === 'burst');
	expect(burst.events).toEqual([rows[1], rows[2], rows[6]]);
	expect(burst.value).toBe(3);
});

test('threshold corrections distinguish missing, fractional, low and unsafe counts', () => {
	for (const [field, min] of [['sessionTokens', 1], ['perMinute', 2]] as const) {
		const check = (value: number) => () => validatePolicy({ ...defaults, [field]: value });
		expect(check(NaN)).toThrow(`至少为 ${min} 的整数`);
		expect(check(min - 1)).toThrow(`至少为 ${min}。`);
		expect(check(min + 0.5)).toThrow(/须为整数。/);
		expect(check(Number.MAX_SAFE_INTEGER + 1)).toThrow(/不能超过 9,007,199,254,740,991/);
	}
});

test('invalid settings cannot replace stored budget limits', () => {
	for (const change of [{ budgets: null }, { budgets: [policy.budgets[0], policy.budgets[0]] },
		{ budgets: [{ currency: 'usd', limit: 1 }] }, { budgets: [{ currency: 'USD', limit: 0 }] },
		{ perMinute: 2.5 }, { sessionTokens: -1 }, { spike: 1 }]) {
		expect(() => validatePolicy({ ...defaults, ...change })).toThrow();
	}
});
