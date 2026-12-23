import { pricingStatus, range } from './analytics.js';
import { Amount } from './amount.js';

export const defaults = { budgets: [], sessionTokens: 1_000_000, perMinute: 20, spike: 2 };

function validateThreshold(field, label, value, min) {
	if (Number.isSafeInteger(value) && value >= min) return;
	let message;
	if (!Number.isFinite(value)) message = `${label}请填写至少为 ${min} 的整数。`;
	else if (value < min) message = `${label}至少为 ${min}。`;
	else if (value > Number.MAX_SAFE_INTEGER) message = `${label}不能超过 9,007,199,254,740,991。`;
	else message = `${label}须为整数。`;
	throw Object.assign(new RangeError(message), { field });
}

export function validatePolicy({ budgets, sessionTokens, perMinute, spike }) {
	if (!Array.isArray(budgets)) throw new TypeError('预算列表无效。');
	const currencies = new Set();
	for (let index = 0; index < budgets.length; index++) {
		const { currency, limit } = budgets[index];
		if (typeof currency !== 'string' || !/^[A-Z]{3}$/.test(currency))
			throw Object.assign(new TypeError('币种须为三个英文字母。'), { index, field: 'currency' });
		if (currencies.has(currency))
			throw Object.assign(new Error(`${currency} 已设置预算，每个币种只需填写一次。`), { index, field: 'currency' });
		if (!Number.isFinite(limit) || limit <= 0)
			throw Object.assign(new TypeError(`${currency} 每月限额须大于 0。`), { index, field: 'limit' });
		currencies.add(currency);
	}
	if (!Number.isFinite(spike) || spike <= 1)
		throw Object.assign(new RangeError('突增倍数须大于 1。'), { field: 'spike' });
	validateThreshold('sessionTokens', '单会话 Token 阈值', sessionTokens, 1);
	validateThreshold('perMinute', '60 秒内请求次数', perMinute, 2);
}

export function watchSpan(now = Date.now()) {
	const today = range('today', now);
	const start = new Date(today.from);
	start.setDate(start.getDate() - 7);
	return { from: Math.min(range('month', now).from, start.getTime()), to: today.to };
}

function account(currency, limit = null) {
	return { currency, limit, actual: new Amount(), estimated: new Amount(), hasEstimate: false, count: 0 };
}

function totalCharge({ actual, estimated }) {
	const total = new Amount();
	total.combine(actual.units, actual.scale);
	total.combine(estimated.units, estimated.scale);
	return total;
}

const rounded = value => Number(value.toPrecision(14));
function addCharge(entry, row) {
	entry.count++;
	if (row.amountType === 'actual') entry.actual.add(row.amount);
	else {
		entry.hasEstimate = true;
		entry.estimated.add(row.amount);
	}
}

// Preserve currency boundaries and source zeroes when summarizing a filtered report.
export function intervalCosts(costs) {
	const accounts = new Map();
	for (const cost of costs) {
		if (cost.amountType === 'subscription') continue;
		let entry = accounts.get(cost.currency);
		if (!entry) accounts.set(cost.currency,entry = account(cost.currency));
		addCharge(entry,cost);
	}
	return Array.from(accounts.values(),entry => ({currency:entry.currency, spent:totalCharge(entry).number(),
		estimated:entry.estimated.number(), hasEstimate:entry.hasEstimate}));
}

// Reuse project groups so attribution, filters and session drilldown always agree.
export function projectCosts(groups, currency) {
	const projects = [];
	const sum = new Amount();
	for (const group of groups) {
		if (!group.count) continue;
		const entry = account(currency);
		for (const cost of group.costs) {
			if (cost.currency === currency && cost.amountType !== 'subscription') addCharge(entry, cost);
		}
		const charge = entry.count ? totalCharge(entry) : null;
		if (charge) sum.combine(charge.units, charge.scale);
		const spent = charge?.number() ?? null;
		projects.push({ key: group.key, total: group.total, unpriced: group.unpriced, count: group.count,
			actual: entry.actual.number(), estimated: entry.estimated.number(), spent, share: null });
	}
	const total = sum.number();
	if (total > 0) for (const item of projects) if (item.spent != null) item.share = item.spent / total;
	return projects.sort((a, b) => (b.spent ?? -1) - (a.spent ?? -1) || (b.total ?? -1) - (a.total ?? -1));
}

// In-memory batches can carry more precision than their public numeric fields.
// Snapshot the sums so later additions cannot change a previously returned batch.
const batchAmounts = new WeakMap();

function forecast(cost, elapsed, days) {
	const { actual, estimated, limit, count } = cost;
	const total = totalCharge(cost);
	const spent = total.number();
	const daily = count ? spent / elapsed : null;
	const forecast = count ? rounded(daily * days) : null;
	let remaining = null;
	if (limit != null && count) {
		const balance = new Amount();
		balance.add(limit);
		balance.combine(-total.units, total.scale);
		remaining = balance.number();
	}
	let status = 'ok';
	if (limit == null) status = 'unset';
	else if (!count) status = 'empty';
	else if (remaining < 0) status = 'over';
	else if (remaining === 0) status = 'reached';
	else if (forecast > limit) status = 'forecast';
	else if (spent >= rounded(limit * 0.8)) status = 'near';
	const result = { currency: cost.currency, limit, actual: actual.number(), estimated: estimated.number(), count,
		hasEstimate: cost.hasEstimate, spent, daily, forecast, remaining, status };
	batchAmounts.set(result, { actual: { ...actual }, estimated: { ...estimated } });
	return result;
}

export const budgetStatus = { unset: '未设限额', empty: '暂无计价', ok: '预算内', near: '已用八成以上', forecast: '预计超支', reached: '已达限额', over: '已超支' };
export const budgetWarning = cost => ['over', 'reached', 'forecast', 'near'].includes(cost.status);

export function canForecast(cost, {elapsed,unpriced}) {
	return elapsed >= 2 && cost.count >= 2 && !unpriced;
}

export function visibleBudgetStatus(cost, watch) {
	if (cost.status !== 'forecast' || canForecast(cost,watch)) return cost.status;
	return cost.spent >= rounded(cost.limit * 0.8) ? 'near' : 'ok';
}

export function budgetOutlook(cost, watch) {
	const { days, elapsed, unpriced } = watch;
	const daysLeft = days - elapsed + 1;
	const result = { daysLeft, allowance: null, coverage: null, balance: null, reason: '' };
	if (cost.limit == null) result.reason = '未设月限额，无法判断是否超支';
	else if (!cost.count) result.reason = '本月暂无可计入的金额，无法计算日均和月底预计';
	else if (cost.remaining < 0) result.reason = '已超支';
	else if (cost.remaining === 0) result.reason = '已达月限额';
	else if (unpriced) result.reason = '有未计价记录，暂不估算可用额度和天数';
	else {
		result.allowance = cost.remaining / daysLeft;
		if (daysLeft === 1) result.reason = '今天是本月最后一天';
		else if (!canForecast(cost,watch)) result.reason = '样本不足，暂不预测月底费用';
		else if (!cost.daily) result.reason = '已计入金额为零，无法推算可用天数';
		else {
			result.coverage = cost.remaining / cost.daily;
			const balance = new Amount();
			balance.add(cost.limit);
			balance.add(-cost.forecast);
			result.balance = balance.number();
		}
	}
	return result;
}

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
				let entry = accounts.get(cost.currency);
				if (!entry) {
					if (budgets.length) continue;
					accounts.set(cost.currency, entry = account(cost.currency));
				}
				entry.count += cost.count;
				entry.hasEstimate ||= cost.hasEstimate;
				const amounts = batchAmounts.get(cost);
				if (amounts) {
					entry.actual.combine(amounts.actual.units, amounts.actual.scale);
					entry.estimated.combine(amounts.estimated.units, amounts.estimated.scale);
				} else {
					entry.actual.add(cost.actual);
					entry.estimated.add(cost.estimated);
				}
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
	if (attempts.some(row => row.failedUsage)) attempts = attempts.filter(row => !row.failedUsage);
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
