import { pricingStatus, range } from './analytics.js';

export const defaults = { budgets: [], sessionTokens: 1_000_000, perMinute: 20, spike: 2 };

export function validatePolicy({ budgets, sessionTokens, perMinute, spike }) {
	if (!Array.isArray(budgets)) throw new TypeError('预算列表无效。');
	const currencies = new Set();
	for (const { currency, limit } of budgets) {
		if (typeof currency !== 'string' || !/^[A-Z]{3}$/.test(currency) || !Number.isFinite(limit) || limit <= 0)
			throw new TypeError('请输入三个字母的币种和大于零的预算。');
		if (currencies.has(currency)) throw new Error(`${currency} 已设置预算，每个币种只需填写一次。`);
		currencies.add(currency);
	}
	if (!Number.isSafeInteger(sessionTokens) || sessionTokens < 1 || !Number.isSafeInteger(perMinute) || perMinute < 2
		|| !Number.isFinite(spike) || spike <= 1) throw new RangeError('请检查提醒阈值，突增倍数须大于 1。');
}

export function watchSpan(now = Date.now()) {
	const today = range('today', now);
	const start = new Date(today.from);
	start.setDate(start.getDate() - 7);
	return { from: Math.min(range('month', now).from, start.getTime()), to: today.to };
}

function account(currency, limit = null) {
	return { currency, limit, actual: 0, estimated: 0, count: 0 };
}

// Round floating-point noise only at the currency total, never per request.
const rounded = value => Number(value.toPrecision(14));
function addCharge(entry, row) {
	entry.count++;
	if (row.amountType === 'actual') entry.actual += row.amount;
	else entry.estimated += row.amount;
}

// Reuse project groups so attribution, filters and session drilldown always agree.
export function projectCosts(groups, currency) {
	const projects = [];
	let total = 0;
	for (const group of groups) {
		if (!group.count) continue;
		const entry = account(currency);
		for (const cost of group.costs) {
			if (cost.currency === currency && cost.amountType !== 'subscription') addCharge(entry, cost);
		}
		const spent = entry.count ? rounded(entry.actual + entry.estimated) : null;
		total += spent ?? 0;
		projects.push({ key: group.key, total: group.total, unpriced: group.unpriced, count: group.count,
			actual: entry.actual, estimated: entry.estimated, spent, share: null });
	}
	if (total > 0) for (const item of projects) if (item.spent != null) item.share = item.spent / total;
	return projects.sort((a, b) => (b.spent ?? -1) - (a.spent ?? -1) || (b.total ?? -1) - (a.total ?? -1));
}

function forecast(cost, elapsed, days) {
	const { actual, estimated, limit, count } = cost;
	const spent = rounded(actual + estimated);
	const daily = count ? spent / elapsed : null;
	const forecast = count ? rounded(daily * days) : null;
	const remaining = limit == null || !count ? null : rounded(limit - spent);
	let status = 'ok';
	if (limit == null) status = 'unset';
	else if (!count) status = 'empty';
	else if (spent > limit) status = 'over';
	else if (spent === limit) status = 'reached';
	else if (forecast > limit) status = 'forecast';
	else if (spent >= rounded(limit * 0.8)) status = 'near';
	return { ...cost, spent, daily, forecast, remaining, status };
}

export const budgetStatus = { unset: '未设限额', empty: '暂无计价', ok: '预算内', near: '已用八成以上', forecast: '预计超支', reached: '已达限额', over: '已超支' };
export const budgetWarning = cost => ['over', 'reached', 'forecast', 'near'].includes(cost.status);

export function spending(budgets) {
	const accounts = new Map(budgets.map(({ currency, limit }) => [currency, account(currency, limit)]));
	let unpriced = 0, subscriptions = 0;
	return {
		add(row) {
			if (pricingStatus(row) !== 'priced') { unpriced++; return; }
			if (row.amountType === 'subscription') { subscriptions++; return; }
			let entry = accounts.get(row.currency);
			if (!entry) accounts.set(row.currency, entry = account(row.currency));
			addCharge(entry, row);
		},
		merge(batch) {
			unpriced += batch.unpriced;
			subscriptions += batch.subscriptions;
			for (const cost of batch.costs) {
				const entry = accounts.get(cost.currency);
				if (!entry) continue;
				entry.count += cost.count;
				entry.actual += cost.actual;
				entry.estimated += cost.estimated;
			}
		},
		result(now) {
			const month = range('month', now);
			const elapsed = new Date(now).getDate(), days = new Date(month.to - 1).getDate();
			return { unpriced, subscriptions, elapsed, days, from: month.from,
				costs: Array.from(accounts.values(), cost => forecast(cost, elapsed, days)) };
		},
	};
}

function sessionAlerts(alerts, { attempts, total }, policy) {
	const heavy = total >= policy.sessionTokens;
	if (!heavy && attempts.length < policy.perMinute) return;
	// Worker pages and late arrivals are ordered by event key, not timestamp.
	attempts.sort((a, b) => a.time - b.time);
	if (heavy) alerts.push({ kind: 'session', value: total, events: attempts.filter(event => event.kind === 'usage') });
	if (attempts.length < policy.perMinute) return;
	let start = 0, peak = 0, first = 0;
	for (let i = 0; i < attempts.length; i++) {
		while (attempts[i].time - attempts[start].time >= 60_000) start++;
		if (i + 1 - start > peak) {
			peak = i + 1 - start;
			first = start;
		}
	}
	if (peak >= policy.perMinute) alerts.push({ kind: 'burst', value: peak, events: attempts.slice(first, first + peak) });
}

export function monthlyWatch(rows, policy, now = Date.now()) {
	const month = range('month', now), today = range('today', now);
	const date = new Date(now), elapsed = date.getDate();
	const prior = Array.from({ length: 7 }, (_, i) => ({ from: new Date(date.getFullYear(), date.getMonth(), elapsed - 7 + i).getTime(), total: 0 }));
	const charges = spending(policy.budgets);
	const sessions = new Map();
	let count = 0, todayTotal = null, nextAt = today.to;
	let session, last;
	const from = Math.min(month.from, prior[0].from);
	for (const row of rows) {
		if (row.time < from || (row.kind !== 'usage' && row.kind !== 'error')) continue;
		if (row.time > now) {
			nextAt = Math.min(nextAt, row.time);
			continue;
		}
		if (row.kind === 'usage') {
			if (row.time >= today.from) {
				if (row.total != null) todayTotal = (todayTotal ?? 0) + row.total;
			} else if (row.time >= prior[0].from) {
				let i = 6;
				while (row.time < prior[i].from) i--;
				// A partially measured day would artificially lower the baseline.
				if (row.total == null) prior[i].total = null;
				else if (prior[i].total != null) prior[i].total += row.total;
			}
		}
		if (row.time < month.from) continue;
		if (!last || row.tool !== last.tool || row.instance !== last.instance || row.session !== last.session) {
			const key = JSON.stringify([row.tool, row.instance, row.session]);
			session = sessions.get(key);
			if (!session) sessions.set(key, session = { attempts: [], total: 0 });
			last = row;
		}
		session.attempts.push(row);
		if (row.kind !== 'usage') continue;
		session.total += row.total ?? 0;
		count++;
		charges.add(row);
	}
	const alerts = [];
	for (const session of sessions.values()) sessionAlerts(alerts, session, policy);
	alerts.sort((a, b) => b.events.at(-1).time - a.events.at(-1).time);
	const samples = prior.filter(day => day.total > 0);
	const baseline = samples.length >= 3 ? samples.reduce((sum, day) => sum + day.total, 0) / samples.length : null;
	if (baseline && todayTotal >= baseline * policy.spike) {
		const events = rows.filter(row => row.time >= today.from && row.time <= now && row.kind === 'usage' && row.total != null);
		events.sort((a, b) => a.time - b.time);
		alerts.unshift({ kind: 'spike', value: todayTotal, baseline, events });
	}
	return { ...charges.result(now), count, todayTotal, baseline, sampleDays: samples.length, alerts, nextAt };
}
