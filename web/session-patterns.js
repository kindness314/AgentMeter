import { inputSize } from './analytics.js';
import { repeatMinutes } from './insights.js';
import { shortTokens } from './token-format.js';

const minute = 60000;
const maxGap = repeatMinutes * minute;

// Only usage projections carry token totals. Keep a known zero distinct from no measurement.
function intervalTokens(rows, from, time) {
	let tokens = null;
	for (const row of rows) {
		if (row.time > time) break;
		if (row.time >= from && row.kind === 'usage' && row.total != null) tokens = (tokens ?? 0) + row.total;
	}
	return tokens;
}

function rebound(rows, emit) {
	let previous, marker, before, base, steps, amount, count = 0, first, last, tokens = null;
	// An ambiguous timestamp invalidates both the pending recovery and the next baseline.
	for (let i = 0; i < rows.length;) {
		const time = rows[i].time;
		let sample;
		do {
			const row = rows[i++];
			if (row.kind === 'usage' || row.kind === 'compaction') sample = sample === undefined ? row : null;
		} while (rows[i]?.time === time);
		if (sample === undefined) continue;
		if (!sample || sample.failedUsage) {
			previous = marker = null;
			continue;
		}
		if (sample.kind === 'compaction') {
			before = previous;
			previous = null;
			marker = null;
			if (!before || time - before.time > maxGap) continue;
			base = inputSize(before);
			if (!(base > 0)) continue;
			marker = sample;
			steps = 0;
			// Two recoveries may share one usage at their boundary.
			amount = before === last ? null : before.total ?? null;
			continue;
		}
		previous = sample;
		if (!marker) continue;
		const size = inputSize(sample);
		steps++;
		if (!(size > 0) || time - marker.time > maxGap || steps > 5 || (steps === 1 && size > base * 0.75)) {
			marker = null;
			continue;
		}
		if (sample.total != null) amount = (amount ?? 0) + sample.total;
		if (size < base * 0.9) continue;
		if (amount != null) tokens = (tokens ?? 0) + amount;
		first ??= before;
		last = sample;
		count++;
		marker = null;
	}
	if (count >= 2) emit('rebound', {row:last, from:first.time, time:last.time, count, tokens, confidence:'high', source:'上下文管理',
		reason:`有 ${count} 次压缩后，输入量先下降至少四分之一，又在 ${repeatMinutes} 分钟内恢复到原来的九成以上。`});
}

function windowTotals(usage, start) {
	let input = 0, output = 0;
	for (let i = start; i < start + 3; i++) {
		const row = usage[i], size = inputSize(row);
		if (!(size > 0) || row.output == null) return null;
		input += size;
		output += row.output;
	}
	return {input, output};
}

function extended(rows, emit) {
	if (rows.at(-1).time - rows[0].time < 30*minute) return;
	const usage = rows.filter(row => row.kind === 'usage' && !row.failedUsage);
	let best;
	for (let start = 0, end; start < usage.length; start = end) {
		end = start + 1;
		while (end < usage.length && usage[end].time - usage[end-1].time <= maxGap) end++;
		const row = usage[end-1], from = usage[start].time, duration = row.time - from;
		if (end - start < 6 || duration < 30*minute || (best && best.duration > duration)) continue;
		if (usage[start+2].time === usage[start+3].time || usage[end-4].time === usage[end-3].time) continue;
		const a = windowTotals(usage,start), b = windowTotals(usage,end-3);
		if (!a?.output || !b || b.input < a.input * 2 || b.input - a.input < 3 * 4096) continue;
		if (2 * b.output * a.input > a.output * b.input) continue;
		best = {row, from, duration, count:end-start, a, b};
	}
	if (!best) return;
	const {row, from, duration, count, a, b} = best;
	emit('extended', {row, from, time:row.time, count, tokens:intervalTokens(rows,from,row.time), confidence:'medium', source:'模型用量',
		reason:`连续使用 ${Math.floor(duration/minute)} 分钟，首尾各 3 次请求的平均输入从 ${shortTokens(a.input/3)} 增至 ${shortTokens(b.input/3)} Token，每千输入的输出减少至少一半。`});
}

function repeatedRetry(retries, emit) {
	const requests = new Map();
	let best;
	for (const {error,usage,next} of retries) {
		let item = requests.get(error.request);
		if (!item) requests.set(error.request, item = {row:next, from:error.time, time:next.time, count:0, tokens:null, measured:0});
		item.from = Math.min(item.from,error.time,usage?.time ?? error.time);
		item.time = Math.max(item.time,next.time,usage?.time ?? next.time);
		item.count++;
		if (usage?.total != null) {
			item.tokens = (item.tokens ?? 0) + usage.total;
			item.measured++;
		}
		if (!best || item.count > best.count || (item.count === best.count && item.time > best.time)) best = item;
	}
	if (best.count < 2) return;
	const {row,from,time,count,tokens,measured} = best;
	emit('retry', {row, from, time, count, tokens, confidence:'high', source:'请求重试',
		reason:`同一请求失败后重试了 ${count} 次。${!measured ? '缺少失败用量。' : measured < count ? `其中 ${measured} 次有失败用量记录。` : '失败消耗不含后续成功请求。'}`});
}

function toolErrors(rows, emit) {
	let first, last, count = 0, best;
	for (let i = 0; i < rows.length;) {
		const time = rows[i].time;
		let failures = 0, success = false, error;
		do {
			const row = rows[i++];
			if (row.kind === 'tool') success = true;
			if (row.kind === 'tool_error') { failures++; error = row; }
		} while (rows[i]?.time === time);
		// A success at the same timestamp cannot be ordered relative to a failure.
		if (success || (last && time - last.time > maxGap)) count = 0;
		if (success || !failures) continue;
		if (!count) first = error;
		last = error;
		count += failures;
		if (count >= 3 && (!best || count >= best.count)) best = {row:error, from:first.time, time, count};
	}
	if (best) emit('tools', {...best, tokens:intervalTokens(rows,best.from,best.time), confidence:'high', source:'工具执行',
		reason:`连续 ${best.count} 次工具调用报错，期间未见成功调用。`});
}

// Process tied events together so neither end of the window can split a timestamp.
function requestGroup(rows, start, group) {
	const time = rows[start].time;
	group.row = null;
	group.errors = group.measured = group.output = 0;
	group.incomplete = false;
	do {
		const row = rows[start++];
		if (row.kind !== 'error' && row.kind !== 'usage') continue;
		if (!row.failedUsage) group.row = row;
		if (row.kind === 'error') group.errors++;
		else {
			if (!row.failedUsage) group.measured++;
			if (row.output == null) group.incomplete = true;
			else group.output += row.output;
		}
	} while (rows[start]?.time === time);
	return start;
}

function stall(rows, emit) {
	const incoming = {}, outgoing = {};
	let best, left = 0, last = -Infinity, errors = 0, measured = 0, output = 0;
	// Only actual attempts establish continuity. A late usage projection cannot bridge an idle gap.
	for (let i = 0; i < rows.length;) {
		const start = i, time = rows[i].time;
		i = requestGroup(rows,start,incoming);
		if (incoming.incomplete || time - last > maxGap) errors = measured = output = 0;
		if (incoming.incomplete) continue;
		if (!errors && !measured) {
			if (!incoming.row) continue;
			left = start;
		}
		output += incoming.output;
		errors += incoming.errors;
		measured += incoming.measured;
		// Move past productive requests without starting on a settlement.
		if (output > 256) while (left < i) {
			const end = requestGroup(rows,left,outgoing);
			if (output <= 256 && outgoing.row) break;
			output -= outgoing.output;
			errors -= outgoing.errors;
			measured -= outgoing.measured;
			left = end;
		}
		if (!incoming.row) continue;
		last = time;
		if (errors < 3 || measured < 3 || errors < measured) continue;
		const from = rows[left].time, duration = time - from;
		if (duration >= 15*minute && (!best || duration >= best.duration)) best = {row:incoming.row, from, time, duration, errors, measured, output};
	}
	if (!best) return;
	const {row,from,time,duration,errors:failed,measured:samples,output:sum} = best;
	emit('stall', {row, from, time, count:failed+samples, tokens:intervalTokens(rows,from,time), confidence:'medium', source:'模型用量',
		reason:`${Math.floor(duration/minute)} 分钟内 ${failed+samples} 次请求中有 ${failed} 次报错，已记录的输出合计仅 ${sum} Token。`});
}

export function sessionPatterns({events, sessions, retries, emit}) {
	const groups = new Map();
	let current;
	for (const row of events) {
		const {kind,tool,instance,session} = row;
		if (kind !== 'usage' && kind !== 'error' && kind !== 'tool' && kind !== 'tool_error' && kind !== 'compaction') continue;
		if (!current || current.tool !== tool || current.instance !== instance || current.session !== session) {
			const key = JSON.stringify([tool,instance,session]);
			current = groups.get(key);
			if (!current) groups.set(key, current = {tool,instance,session,rows:[],compactions:0,errors:0,toolErrors:0,usage:0});
		}
		current.rows.push(row);
		if (kind === 'compaction') current.compactions++;
		else if (kind === 'error') current.errors++;
		else if (kind === 'tool_error') current.toolErrors++;
		else if (kind === 'usage' && !row.failedUsage) current.usage++;
	}
	for (const entry of retries) {
		const {tool,instance,session} = entry.error;
		const group = groups.get(JSON.stringify([tool,instance,session]));
		(group.retries ??= []).push(entry);
	}
	for (const group of groups.values()) {
		if (group.compactions >= 2) rebound(group.rows,emit);
		if (group.usage >= 6) extended(group.rows,emit);
		if (group.retries?.length >= 2) repeatedRetry(group.retries,emit);
		if (group.toolErrors >= 3) toolErrors(group.rows,emit);
		if (group.errors >= 3 && group.usage >= 3) stall(group.rows,emit);
	}
}
