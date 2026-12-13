import { cacheInput, inclusiveInput } from './pricing.js';

export function decimal(text) {
	const value = text.trim();
	if (!/^(?:\d+(?:\.\d*)?|\.\d+)$/.test(value)) return null;
	const n = Number(value);
	return Number.isFinite(n) && (n || !/[1-9]/.test(value)) ? n : null;
}

function estimate(event, rate) {
	const input = cacheInput(event);
	if (input == null || event.output == null) return null;
	const writes = inclusiveInput(event.tool) ? 0 : event.cacheWrite;
	// An inclusive tariff has no write price. Its stored zero is not a free tier.
	if (writes && inclusiveInput(rate.tool)) return null;
	const cost = (input - event.cacheRead - writes) * rate.input + event.output * rate.output
		+ event.cacheRead * rate.cacheRead + writes * rate.cacheWrite;
	return Number.isFinite(cost) ? cost : null;
}

function difference(a, b) {
	if (!Number.isFinite(a) || !Number.isFinite(b)) return null;
	return Math.abs(a - b) <= Number.EPSILON * Math.max(Math.abs(a), Math.abs(b)) ? 0 : a - b;
}

export function simulate(events, rate) {
	const rows = [];
	let count = 0, comparable = 0, excluded = 0, total = 0, paired = 0, baseline = 0;
	for (const event of events) {
		if (event.kind !== 'usage') continue;
		if (event.amountType === 'subscription') {
			excluded++;
			continue;
		}
		const cost = rate ? estimate(event, rate) : null;
		const matched = cost != null && event.currency === rate.currency && Number.isFinite(event.amount)
			&& (event.amountType === 'actual' || event.amountType === 'estimated' || event.amountType === 'local');
		if (cost != null) {
			count++;
			total += cost;
			if (matched) {
				comparable++;
				paired += cost;
				baseline += event.amount;
			}
		}
		rows.push({ event, cost: cost == null ? null : cost / 1e6, matched });
	}
	return { rows, excluded, count, comparable, total: count ? total / 1e6 : null,
		baseline: comparable ? baseline : null, paired: comparable ? paired / 1e6 : null,
		delta: comparable ? difference(paired / 1e6, baseline) : null };
}

export function subscription(events, tool, currency, price, mode, rate) {
	const simulated = mode === 'simulated';
	const rows = [];
	let count = 0, total = 0;
	for (const event of events) {
		if (event.kind !== 'usage' || event.tool !== tool) continue;
		let cost = null;
		if (simulated) {
			if (rate && rate.currency === currency) cost = estimate(event, rate);
		} else if (event.amountType === 'subscription' && currency && event.currency === currency && Number.isFinite(event.amount)) {
			cost = event.amount;
		}
		if (cost != null) {
			count++;
			total += cost;
		}
		rows.push({ event, cost: cost != null && simulated ? cost / 1e6 : cost });
	}
	if (simulated) total /= 1e6;
	return { rows, count, total: count ? total : null, delta: count ? difference(total, price) : null,
		ratio: count && price > 0 ? total / price : null };
}
