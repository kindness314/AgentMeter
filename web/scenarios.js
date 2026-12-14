import { estimate, localTariff, tariff } from './pricing.js';
import { Amount } from './amount.js';

export function decimal(text) {
	const value = text.trim();
	if (!/^(?:\d+(?:\.\d*)?|\.\d+)$/.test(value)) return null;
	const n = Number(value);
	return Number.isFinite(n) && (n || !/[1-9]/.test(value)) ? n : null;
}

export function simulate(events, rate) {
	const rows = [];
	const prices = tariff(rate);
	const total = new Amount(), paired = new Amount(), baseline = new Amount();
	let count = 0, comparable = 0, excluded = 0;
	for (const event of events) {
		if (event.kind !== 'usage') continue;
		if (event.amountType === 'subscription') {
			excluded++;
			continue;
		}
		const cost = estimate(event, prices);
		const matched = cost != null && event.currency === rate.currency && Number.isFinite(event.amount)
			&& (event.amountType === 'actual' || event.amountType === 'estimated' || event.amountType === 'local');
		if (cost != null) {
			count++;
			total.combine(prices.cost.units, prices.cost.scale);
			if (matched) {
				comparable++;
				paired.combine(prices.cost.units, prices.cost.scale);
				// A local amount may have rounded away digits still present in its rate.
				const local = event.amountType === 'local' && event.localRate?.currency === event.currency
					? localTariff(event.localRate,event) : null;
				if (local && estimate(event,local) === event.amount) baseline.combine(local.cost.units,local.cost.scale);
				else baseline.add(event.amount);
			}
		}
		rows.push({ event, cost, matched });
	}
	const pairedCost = comparable ? paired.number() : null;
	if (comparable) paired.combine(-baseline.units, baseline.scale);
	return { rows, excluded, count, comparable, total: count ? total.number() : null,
		baseline: comparable ? baseline.number() : null, paired: pairedCost, delta: comparable ? paired.number() : null };
}

export function subscription(events, tool, currency, price, mode, rate) {
	const simulated = mode === 'simulated';
	const rows = [];
	const prices = simulated && rate?.currency === currency ? tariff(rate) : null;
	const sum = new Amount();
	let count = 0;
	for (const event of events) {
		if (event.kind !== 'usage' || event.tool !== tool) continue;
		let cost = null;
		if (simulated) {
			cost = estimate(event, prices);
		} else if (event.amountType === 'subscription' && currency && event.currency === currency && Number.isFinite(event.amount)) {
			cost = event.amount;
		}
		if (cost != null) {
			count++;
			if (simulated) sum.combine(prices.cost.units, prices.cost.scale);
			else sum.add(cost);
		}
		rows.push({ event, cost });
	}
	const total = count ? sum.number() : null;
	let delta = null;
	if (count && Number.isFinite(price)) {
		sum.add(-price);
		delta = sum.number();
	}
	return { rows, count, total, delta,
		ratio: count && price > 0 ? total / price : null };
}
