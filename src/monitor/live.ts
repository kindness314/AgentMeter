import { applyPrices, priceBook } from '../../web/pricing.js';
import { Amount } from '../../web/amount.js';
import type { HistoryRow } from './history';

export type LiveConfig = { perMinute: number; spike: number; book: ReturnType<typeof priceBook> };
type Sample = Omit<HistoryRow, 'id'>;
const minute = 60_000;

// The SQL cursor supplies (now - 1h, now]. Only aggregates leave the worker.
export function liveUsage(rows: Iterable<Sample>, now: number, config: LiveConfig) {
	let hour: number | null = null, five: number | null = null, previous = 0;
	let fiveOutput: number | null = null, timedOutput = 0, milliseconds = 0;
	let next = Infinity, known = 0, count = 0, priced = 0, complete = true, peak = 0, failures = 0;
	const costs = new Map<string, Amount>();
	const tools = new Map<string, number>();
	const sessions = new Map<string, { requests: number; errors: number }>();
	const sample: Sample[] = [];
	for (let row of rows) {
		const age = now - row.time;
		if (age < minute && !row.failedUsage) {
			const key = JSON.stringify([row.tool, row.instance, row.session]);
			let session = sessions.get(key);
			if (!session) sessions.set(key, session = {requests: 0, errors: 0});
			peak = Math.max(peak, ++session.requests);
			if (row.kind === 'error') failures = Math.max(failures, ++session.errors);
			next = Math.min(next, row.time + minute);
		}
		if (row.kind !== 'usage') continue;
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
				tools.set(row.tool, (tools.get(row.tool) ?? 0) + row.total);
			} else if (age < 10 * minute) previous += row.total;
		} else if (age < 10 * minute) complete = false;
		if (row.amount == null && config.book.size) {
			sample[0] = row;
			applyPrices(sample, config.book);
			row = sample[0];
		}
		if (row.amount != null && row.currency && row.amountType && row.amountType !== 'subscription') {
			let cost = costs.get(row.currency);
			if (!cost) costs.set(row.currency, cost = new Amount());
			cost.add(row.amount);
			priced++;
		}
	}
	const alerts = [];
	if (complete && previous > 0 && five != null && five >= previous * config.spike)
		alerts.push(`5 分钟用量达到前段的 ${(five / previous).toFixed(1)} 倍`);
	if (peak >= config.perMinute) alerts.push(`单会话 60 秒内 ${peak} 次请求`);
	if (failures >= 3) alerts.push(`单会话 60 秒内 ${failures} 次错误`);
	let top: string | null = null, largest = 0;
	for (const [tool, value] of tools) if (value > largest) { largest = value; top = tool; }
	const speed = milliseconds ? timedOutput * 1000 / milliseconds : null;
	return { next, data: { five, fiveOutput, hour, speed, perMinute: five == null ? null : five / 5, known, count, top, alerts,
		priced, costs: Array.from(costs, ([currency,amount]) => ({currency, amount: amount.number()})) } };
}
