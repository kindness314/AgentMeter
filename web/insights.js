import { inputSize, pricingStatus } from './analytics.js';
import { Amount } from './amount.js';

const rounded = value => Number(value.toPrecision(14));
const billable = row => row.amountType !== 'subscription' && pricingStatus(row) === 'priced';
const bin = () => ({ count: 0, samples: 0, value: null });

function keyForDimension(dimension) {
	if (dimension === 'project') return (row, project) => project;
	if (dimension !== 'model') return row => row.tool;
	// Serialize each distinct model once per traversal, including across the period boundary.
	const tools = new Map();
	return row => {
		const provider = row.provider || null, model = row.model || null;
		let providers = tools.get(row.tool);
		if (!providers) tools.set(row.tool, providers = new Map());
		let models = providers.get(provider);
		if (!models) providers.set(provider, models = new Map());
		let key = models.get(model);
		if (!key) models.set(model, key = JSON.stringify([row.tool, provider, model]));
		return key;
	};
}

export function changeValue(row, currency) {
	if (!currency) return row.total;
	return row.currency === currency && billable(row) ? row.amount : null;
}

// Attribute known totals only. No matches in either period is different from a measured zero.
export function changes(history, metadata, dimension, currency) {
	const groups = new Map();
	const groupKey = keyForDimension(dimension);
	const collect = period => (row, project) => {
		const key = groupKey(row, project);
		let item = groups.get(key);
		if (!item) {
			item = { key, current: bin(), previous: bin() };
			if (dimension === 'model') Object.assign(item, { tool: row.tool, provider: row.provider, model: row.model });
			groups.set(key, item);
		}
		const side = item[period];
		side.count++;
		const value = changeValue(row, currency);
		if (value == null) return;
		side.samples++;
		if (currency) (side.value ??= new Amount()).add(value);
		else side.value = (side.value ?? 0) + value;
	};
	history.visitUsage(metadata, collect('current'), collect('previous'));
	let increase = currency ? new Amount() : 0, decrease = currency ? new Amount() : 0, measured = false;
	const items = [...groups.values()];
	for (const item of items) {
		const { current, previous } = item;
		item.delta = null;
		if (!current.samples && !previous.samples) continue;
		measured = true;
		if (currency) {
			const delta = current.value ?? new Amount();
			current.value = current.value?.number() ?? null;
			if (previous.value) {
				delta.combine(-previous.value.units, previous.value.scale);
				previous.value = previous.value.number();
			}
			item.delta = delta.number();
			if (delta.units > 0n) increase.combine(delta.units, delta.scale);
			else decrease.combine(-delta.units, delta.scale);
		} else {
			item.delta = (current.value ?? 0) - (previous.value ?? 0);
			if (item.delta > 0) increase += item.delta;
			else decrease -= item.delta;
		}
	}
	items.sort((a, b) => (b.delta ?? -Infinity) - (a.delta ?? -Infinity));
	if (!measured) return { items, order: 'increase', increase: null, decrease: null, net: null };
	if (!currency) return { items, order: 'increase', increase, decrease, net: increase - decrease };
	const gained = increase.number();
	increase.combine(-decrease.units, decrease.scale);
	return { items, order: 'increase', increase: gained, decrease: decrease.number(), net: increase.number() };
}

export function changeEvidence(history, metadata, dimension, key) {
	const current = [], previous = [];
	const groupKey = keyForDimension(dimension);
	const collect = rows => (row, project) => {
		if (groupKey(row, project) === key) rows.push(row);
	};
	history.visitUsage(metadata, collect(current), collect(previous));
	return { current, previous };
}

function windowStats(rows, offset) {
	let input = 0, read = 0, amount = new Amount();
	const currency = rows[offset].currency;
	for (let i = offset; i < offset + 3; i++) {
		const row = rows[i];
		const size = inputSize(row);
		if (size == null) input = null;
		else if (input != null) input += size;
		if (!size || row.cacheRead == null) read = null;
		else if (read != null) read += row.cacheRead;
		if (!billable(row) || row.currency !== currency) amount = null;
		else amount?.add(row.amount);
	}
	return { input: input == null ? null : input / 3, cache: read == null ? null : read / input,
		currency, amount: amount == null ? null : rounded(amount.number() / 3) };
}

function compareWindows(item, first, last) {
	// A timestamp tie across a boundary makes the choice of three samples arbitrary.
	if (first[2].time === first[3].time || last[0].time === last[1].time) return;
	const a = windowStats(first, 0), b = windowStats(last, 1);
	if (a.input > 0 && b.input >= 2 * a.input && b.input - a.input >= 4096) item.input = [a.input, b.input];
	if (a.cache != null && b.cache != null && rounded(a.cache - b.cache) >= 0.2) item.cache = [a.cache, b.cache];
	if (a.currency === b.currency && a.amount > 0 && b.amount >= 2 * a.amount) {
		item.currency = a.currency;
		item.cost = [a.amount, b.amount];
	}
}

function attemptCount(attempts, row) {
	let record = attempts.get(row.request);
	// Most requests occur once. Store the first attempt directly until a retry arrives.
	if (record === undefined) {
		attempts.set(row.request, row.attempt ?? null);
		return 1;
	}
	if (record === null || typeof record !== 'object') {
		if (record != null && record === row.attempt) return 1;
		attempts.set(row.request, record = { count: 1, first: record });
	}
	if (row.attempt != null) {
		if (record.first === row.attempt || record.seen?.has(row.attempt)) return record.count;
		(record.seen ??= new Set()).add(row.attempt);
	}
	return ++record.count;
}

// Input is the same time-ordered, filtered stream used for evaluation. Retain only the two ends.
export function diagnostics(events) {
	const sessions = new Map();
	let state;
	for (const row of events) {
		if (row.kind !== 'usage' && row.kind !== 'error' && row.kind !== 'tool_error') continue;
		const { tool, instance, session } = row;
		if (!state || state.item.tool !== tool || state.item.instance !== instance || state.item.session !== session) {
			const key = JSON.stringify([tool, instance, session]);
			state = sessions.get(key);
			if (!state) {
				const item = { tool, instance, session, requests: 0, errors: 0, attempts: 0, toolErrors: 0, count: 0 };
				state = { item, first: [], last: [] };
				sessions.set(key, state);
			}
		}
		const { item, first, last } = state;
		item.time = row.time;
		if (row.kind === 'tool_error') { item.toolErrors++; continue; }
		if (!row.failedUsage) {
			item.requests++;
			if (row.request) {
				const count = attemptCount(state.attempts ??= new Map(), row);
				if (count === 3) (item.retryRequests ??= new Set()).add(row.request);
				item.attempts = Math.max(item.attempts, count);
			}
		}
		if (row.kind === 'error') { item.errors++; continue; }
		item.count++;
		if (first.length < 4) first.push(row);
		if (last.length === 4) last.shift();
		last.push(row);
	}
	const flagged = [];
	for (const { item, first, last } of sessions.values()) {
		if (item.count >= 6) compareWindows(item, first, last);
		item.frequentErrors = item.errors >= 3 && item.errors / item.requests >= 0.2;
		item.signals = Number(item.frequentErrors) + Number(item.attempts >= 3) + Number(item.toolErrors >= 3)
			+ Number(!!item.input) + Number(!!item.cache) + Number(!!item.cost);
		if (item.signals) flagged.push(item);
	}
	return flagged.sort((a, b) => b.signals - a.signals || b.time - a.time);
}

export function diagnosticRows(events, item) {
	return events.filter(row => row.tool === item.tool && row.instance === item.instance && row.session === item.session
		&& (row.kind === 'usage' || row.kind === 'error' || row.kind === 'tool_error'));
}
