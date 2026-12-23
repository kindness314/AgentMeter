import { dateLabel, errorCode, inputSize, pricingStatus, range } from './analytics.js';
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

// Collect in the same pass as the API quote, including inherited project names.
export function costLeaders() {
	const currencies = new Map(), modelKey = keyForDimension('model');
	function addTo(groups, key, amount) {
		let sum = groups.get(key);
		if (!sum) groups.set(key, sum = new Amount());
		sum.add(amount);
	}
	function highest(groups) {
		let best;
		for (const [key, sum] of groups) {
			const amount = sum.number();
			if (!best || amount > best.amount) best = { key, amount, ties: 1 };
			else if (amount === best.amount) best.ties++;
		}
		return best;
	}
	return {
		add(row, project) {
			if (!billable(row) || !row.amount) return;
			let entry = currencies.get(row.currency);
			if (!entry) currencies.set(row.currency, entry = { project:new Map(), tool:new Map(), model:new Map() });
			addTo(entry.project, project, row.amount);
			addTo(entry.tool, row.tool, row.amount);
			addTo(entry.model, modelKey(row), row.amount);
		},
		read() {
			return Array.from(currencies, ([currency, groups]) => {
				const model = highest(groups.model);
				[model.tool,model.provider,model.name] = JSON.parse(model.key);
				return {currency, model, tool:highest(groups.tool), project:highest(groups.project)};
			});
		},
	};
}


export function errorGroups(rows) {
	const groups = new Map();
	for (const row of rows) {
		if (row.kind !== 'error') continue;
		const key = errorCode(row.errorClass);
		let group = groups.get(key);
		if (!group) groups.set(key, group = { key, count:0, failed:0, tools:new Map(), hits:0 });
		group.count++;
		if (row.outcome === 'failed') group.failed++;
		const hits = (group.tools.get(row.tool) ?? 0) + 1;
		group.tools.set(row.tool, hits);
		if (hits > group.hits) {
			group.hits = hits;
			group.top = row.tool;
		}
	}
	return [...groups.values()].sort((a,b) => b.count - a.count || b.failed - a.failed);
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

export const repeatMinutes = 10;
function contextError(row) {
	return (row.kind === 'error' || row.kind === 'failed') && errorCode(row.errorClass) === 'context';
}

// Filtered events are time ordered. A smaller prompt alone is never a compression signal.
export function contextSummary(events) {
	const sessions = new Map();
	let compressions = 0, compressedSessions = 0, repeatedSessions = 0, errorSessions = 0;
	for (const row of events) {
		if (row.kind !== 'compaction' && !contextError(row)) continue;
		const {tool, instance, session, time} = row;
		const key = JSON.stringify([tool, instance, session]);
		let item = sessions.get(key);
		if (!item) {
			item = {tool, instance, session, compressions: 0, repeats: 0, errors: 0};
			sessions.set(key, item);
		}
		item.time = time;
		if (row.kind === 'compaction') {
			compressions++;
			if (++item.compressions === 1) compressedSessions++;
			if (item.last != null && time - item.last <= repeatMinutes * 60000) {
				if (++item.repeats === 1) repeatedSessions++;
			}
			item.last = time;
		} else if (++item.errors === 1) errorSessions++;
	}
	const items = [...sessions.values()].sort((a,b) => b.repeats - a.repeats || b.errors - a.errors || b.compressions - a.compressions || b.time - a.time);
	return { items, compressions, compressedSessions, repeatedSessions, errorSessions };
}

// One session only. Never reach across a second marker or guess ordering within a timestamp.
export function contextEvidence(rows) {
	const result = [];
	let last;
	function adjacent(index, step) {
		let sample;
		for (let i = index + step; i >= 0 && i < rows.length; i += step) {
			const row = rows[i];
			if (sample && row.time !== sample.time) break;
			if (row.kind === 'compaction') return null;
			if (row.kind !== 'usage') continue;
			if (sample || row.time === rows[index].time) return null;
			sample = row;
		}
		return sample ? inputSize(sample) : null;
	}
	let groupTime, ambiguous;
	for (let i = 0; i < rows.length; i++) {
		const row = rows[i];
		if (row.kind === 'compaction') {
			if (groupTime !== row.time) {
				groupTime = row.time;
				ambiguous = false;
				for (const step of [-1, 1]) {
					for (let j = i + step; rows[j]?.time === groupTime; j += step) {
						if (rows[j].kind === 'usage' || rows[j].kind === 'compaction') { ambiguous = true; break; }
					}
				}
			}
			result.push({row, interval:last == null ? null : row.time - last,
				before:ambiguous ? null : adjacent(i,-1), after:ambiguous ? null : adjacent(i,1)});
			last = row.time;
		} else if (contextError(row)) result.push({row, interval:null, before:null, after:null});
	}
	return result;
}

// Only sources with explicit compression markers contribute to this denominator.
const compressionTools = new Set(['omp','pi','claude','codex','opencode','dsh']);
function habitBin() {
	return { requests:0, compressions:0, paired:0, input:0, output:0, cacheSamples:0, cached:0, cacheInput:0,
		retried:0, measured:0, retryTokens:null };
}
function collectHabit(bin, row, input) {
	if (row.kind === 'compaction') { bin.compressions++; return; }
	if (!row.failedUsage && compressionTools.has(row.tool)) bin.requests++;
	if (input == null) return;
	if (row.output != null) {
		bin.paired++;
		bin.input += input;
		bin.output += row.output;
	}
	if (input > 0 && row.cacheRead != null) {
		bin.cacheSamples++;
		bin.cached += row.cacheRead;
		bin.cacheInput += input;
	}
}
const whole = new Intl.NumberFormat('zh-CN', {maximumFractionDigits:0});
export function compressionFrequency({requests, compressions}) {
	if (!compressions) return requests ? '未见压缩' : '缺少记录';
	if (!requests) return `记录到 ${whole.format(compressions)} 次压缩`;
	const spacing = requests / compressions;
	if (spacing < 2) return `${whole.format(requests)} 次请求中压缩 ${whole.format(compressions)} 次`;
	return `约每 ${whole.format(spacing)} 次请求压缩 1 次`;
}

export function habitChange(before, after, points = false) {
	if (before == null || after == null) return '数据不足';
	if (before === after) return '持平';
	const up = after > before;
	if (points) {
		const delta = Math.abs(after - before) * 100;
		return `${up ? '上升' : '下降'}${delta < 1 - 1e-9 ? '不足 1' : ' ' + whole.format(delta)} 个百分点`;
	}
	if (!before) return '仅后半段有记录';
	if (!after) return '降至 0';
	const delta = Math.abs(after - before) * 100 / before;
	if (!up && delta >= 99.5) return '减少超过 99%';
	return `${up ? '增加' : '减少'}${delta < 1 - 1e-9 ? '不足 1' : ' ' + whole.format(delta)}%`;
}

function finishHabit(bin) {
	bin.perHundred = bin.requests ? bin.compressions * 100 / bin.requests : null;
	bin.inputPerK = bin.output ? bin.input * 1000 / bin.output : null;
	bin.cacheRate = bin.cacheInput ? bin.cached / bin.cacheInput : null;
	return bin;
}

// Error and usage projections may arrive in either order. A successful retry's tokens
// are never attributed to the preceding failure. Retain only requests with errors.
function retryEvidence(events, errors) {
	const requests = new Map();
	const key = row => JSON.stringify([row.tool,row.instance,row.session,row.request]);
	const candidates = new Set();
	let failureCount = 0, identified = 0;
	for (const error of errors) {
		if (error.kind !== 'error') continue;
		failureCount++;
		if (!error.request) continue;
		identified++;
		candidates.add(error.request);
		const id = key(error);
		let group = requests.get(id);
		if (!group) requests.set(id, group = { errors:new Map(), pending:new Set() });
		const attempt = error.attempt ?? error.id;
		if (!group.errors.has(attempt)) group.errors.set(attempt, {error});
	}
	const retries = [];
	if (!requests.size) return {retries, failureCount, identified};
	for (const row of events) {
		if ((row.kind !== 'usage' && row.kind !== 'error') || !candidates.has(row.request)) continue;
		const group = requests.get(key(row));
		if (!group) continue;
		const current = group.errors.get(row.attempt ?? row.id);
		if (row.failedUsage) {
			if (current && current.usage?.total == null) current.usage = row;
			continue;
		}
		// Storage order is arbitrary within one timestamp. Numbered attempts still have a known order.
		if (row.attempt != null) {
			if (group.time !== row.time) { group.time = row.time; group.highest = row; }
			if (row.kind === 'error' && group.highest.attempt > row.attempt) current.next = group.highest;
			if (row.attempt > group.highest.attempt) group.highest = row;
		}
		if (row.kind === 'usage' || row.attempt != null) {
			for (const entry of group.pending) {
				const {error} = entry;
				const numbered = error.attempt != null && row.attempt != null;
				if (numbered ? row.attempt <= error.attempt : row.kind !== 'usage' || row.time <= error.time) continue;
				entry.next = row;
				group.pending.delete(entry);
			}
		}
		if (row.kind === 'error' && !current.next) group.pending.add(current);
	}
	for (const group of requests.values()) for (const entry of group.errors.values()) if (entry.next) retries.push(entry);
	retries.sort((a,b) => b.error.time - a.error.time);
	return {retries, failureCount, identified};
}

export function habitReport({events, errors, metadata}, now = Date.now()) {
	const first = habitBin(), last = habitBin(), all = habitBin();
	const full = metadata.to === range('all').to;
	const from = full ? events[0]?.time ?? now : metadata.from;
	const end = (events.at(-1)?.time ?? now) + 1;
	const to = full ? end : Math.min(metadata.to, Math.max(now + 1, end));
	const split = from + Math.floor((to - from) / 2);
	for (const row of events) {
		if (row.kind !== 'usage' && row.kind !== 'error' && row.kind !== 'compaction') continue;
		const input = inputSize(row);
		collectHabit(all, row, input);
		collectHabit(row.time < split ? first : last, row, input);
	}
	const evidence = retryEvidence(events, errors);
	for (const {error, usage} of evidence.retries) {
		for (const bin of [all, error.time < split ? first : last]) {
			bin.retried++;
			if (usage?.total == null) continue;
			bin.measured++;
			bin.retryTokens = (bin.retryTokens ?? 0) + usage.total;
		}
	}
	return { from, split, to, first:finishHabit(first), last:finishHabit(last), all:finishHabit(all), ...evidence };
}

// The full calendar breakdown is only built when its dialog is opened.
export function habitTrend(events, bucket) {
	const bins = [], clock = new Date(0);
	let bin, end, offset;
	for (const row of events) {
		if (row.kind !== 'usage' && row.kind !== 'error' && row.kind !== 'compaction') continue;
		if (bucket === 'hour') clock.setTime(row.time);
		if (!bin || row.time >= end || (bucket === 'hour' && offset !== clock.getTimezoneOffset())) {
			clock.setTime(row.time);
			if (bucket === 'hour') {
				offset = clock.getTimezoneOffset();
				end = row.time + 3600000 - clock.getMinutes() * 60000 - clock.getSeconds() * 1000 - clock.getMilliseconds();
			} else end = range(bucket === 'day' ? 'today' : bucket, row.time).to;
			bin = habitBin();
			bin.key = dateLabel(clock,bucket);
			bins.push(bin);
		}
		collectHabit(bin,row,inputSize(row));
	}
	return bins.map(finishHabit);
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
