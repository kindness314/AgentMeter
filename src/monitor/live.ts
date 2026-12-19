import { applyPrices, priceBook } from '../../web/pricing.js';
import { Amount } from '../../web/amount.js';
import type { HistoryRow } from './history';

export type LiveConfig = { perMinute: number; spike: number; book: ReturnType<typeof priceBook> };
type Sample = Omit<HistoryRow, 'id'>;
const minute = 60_000;

type Metered = Pick<Sample,'tool'|'kind'|'time'|'model'|'provider'|'input'|'output'|'cacheRead'|'cacheWrite'|'cacheWriteLong'|'amount'|'currency'|'amountType'>;
export function liveCosts(book: LiveConfig['book']) {
	const amounts = new Map<string, Amount>();
	const sample: Metered[] = [];
	let priced = 0;
	return {
		add(row: Metered) {
			if (row.amount == null && book.size) {
				sample[0] = row;
				applyPrices(sample, book);
				row = sample[0];
			}
			if (row.amount == null || !row.currency || !row.amountType || row.amountType === 'subscription') return;
			let cost = amounts.get(row.currency);
			if (!cost) amounts.set(row.currency, cost = new Amount());
			cost.add(row.amount);
			priced++;
		},
		get currencies() { return amounts.size; },
		read: () => ({priced, costs: Array.from(amounts, ([currency,amount]) => ({currency, amount: amount.number()}))}),
	};
}

// Accumulate arrivals until the first sample changes time buckets. Each read
// returns an independent snapshot and never exposes session identifiers.
export function liveUsage(config: LiveConfig) {
	let hour: number | null = null, five: number | null = null, previous = 0;
	let fiveOutput: number | null = null, timedOutput = 0, milliseconds = 0;
	let next = Infinity, latest = -Infinity, known = 0, count = 0, complete = true, peak = 0, failures = 0;
	const costs = liveCosts(config.book);
	const tools = new Map<string, {total:number; first:number}>();
	const sessions = new Map<string, { requests: number; errors: number }>();
	let minuteEnd = Infinity;
	function expire(rows:Iterable<Pick<Sample,'tool'|'instance'|'session'|'kind'>>, nextEnd:number) {
		for (const row of rows) {
			const key = JSON.stringify([row.tool,row.instance,row.session]);
			const session = sessions.get(key)!;
			if (row.kind === 'error') session.errors--;
			if (!--session.requests) sessions.delete(key);
		}
		peak = failures = 0;
		for (const session of sessions.values()) {
			peak = Math.max(peak,session.requests);
			failures = Math.max(failures,session.errors);
		}
		minuteEnd = nextEnd;
	}
	function add(row:Sample, now:number) {
		latest = Math.max(latest,row.time);
		const age = now - row.time;
		if (age < minute && !row.failedUsage) {
			const key = JSON.stringify([row.tool, row.instance, row.session]);
			let session = sessions.get(key);
			if (!session) sessions.set(key, session = {requests: 0, errors: 0});
			peak = Math.max(peak, ++session.requests);
			if (row.kind === 'error') failures = Math.max(failures, ++session.errors);
			minuteEnd = Math.min(minuteEnd, row.time + minute);
		}
		if (row.kind !== 'usage') return;
		count++;
		if (age < 5 * minute && row.output != null) {
			fiveOutput = (fiveOutput ?? 0) + row.output;
			if (row.durationMs != null && row.durationMs > 0) {
				timedOutput += row.output;
				milliseconds += row.durationMs;
			}
		}
		next = Math.min(next, row.time + (age < 5 * minute ? 5 : age < 10 * minute ? 10 : 60) * minute);
		if (row.total != null) {
			hour = (hour ?? 0) + row.total;
			known++;
			if (age < 5 * minute) {
				five = (five ?? 0) + row.total;
				const tool = tools.get(row.tool);
				if (tool) {
					tool.total += row.total;
					tool.first = Math.min(tool.first,row.time);
				} else tools.set(row.tool,{total:row.total,first:row.time});
			} else if (age < 10 * minute) previous += row.total;
		} else if (age < 10 * minute) complete = false;
		costs.add(row);
	}
	function read() {
		const alerts = [];
		if (complete && previous > 0 && five != null && five >= previous * config.spike)
			alerts.push(`5 分钟用量达到前段的 ${(five / previous).toFixed(1)} 倍`);
		if (peak >= config.perMinute) alerts.push(`单会话 60 秒内 ${peak} 次请求`);
		if (failures >= 3) alerts.push(`单会话 60 秒内 ${failures} 次错误`);
		let top: string | null = null, largest = 0;
		// events_by_time breaks timestamp ties by the tool key.
		let earliest = Infinity;
		for (const [tool, {total,first}] of tools) {
			if (total > largest || (total === largest && top !== null && (first < earliest || (first === earliest && tool < top)))) {
				largest = total; top = tool; earliest = first;
			}
		}
		const speed = milliseconds ? timedOutput * 1000 / milliseconds : null;
		return {five, fiveOutput, hour, speed, perMinute: five == null ? null : five / 5, known, count, top, alerts,
			...costs.read()};
	}
	function append(row:Sample, now:number) {
		const late = row.time <= latest;
		add(row,now);
		// Multiple currencies are displayed in index order, including same-time IDs.
		return !late || costs.currencies <= 1;
	}
	return {add,read,append,expire,get minuteEnd() { return minuteEnd; },get expires() { return next; }};
}
