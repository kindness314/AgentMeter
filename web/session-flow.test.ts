import { expect, test } from 'bun:test';
import { flowBins } from './session-flow.js';

const usage = (time: number, fields = {}) => ({ time, kind: 'usage', ...fields });

test('a single timestamp preserves measured zeroes and excludes non-usage records from coverage', () => {
	const measured = usage(0, { total: 0, currency: 'USD', amount: 0, amountType: 'actual' });
	const { bins } = flowBins([measured, usage(0, { input: 80 }), { time: 0, kind: 'session', total: 120 }]);
	expect(bins).toHaveLength(1);
	expect(bins[0]).toMatchObject({ from: 0, to: 0, events: 3, count: 2, known: 1, total: 0, priced: 1 });
	expect(bins[0].costs.get('USD')).toMatchObject({ samples: 1, value: 0 });
	expect(bins[0].largest).toBe(measured);
});

test('estimates share only their own currency and subscription equivalents stay separate', () => {
	const charge = (currency: string, amountType: string, amount: number) => usage(50, { currency, amountType, amount });
	const local = charge('USD', 'local', 3);
	const [bin] = flowBins([charge('USD', 'actual', 2), local, charge('CNY', 'estimated', 7),
		charge('USD', 'subscription', 9), charge('', 'actual', 12), charge('USD', '', 5), usage(50)]).bins;
	expect(bin).toMatchObject({ count: 7, known: 0, total: null, priced: 4 });
	expect(bin.costs.get('USD')).toMatchObject({ samples: 2, value: 5 });
	expect(bin.costs.get('USD').largest).toBe(local);
	expect(bin.costs.get('CNY')).toMatchObject({ samples: 1, value: 7 });
	expect(bin.subscriptions.get('USD')).toMatchObject({ samples: 1, value: 9 });
});

test('equal decimal charges in different intervals tie for the peak without merging subscriptions', () => {
	const charge = (time: number, amount: number, amountType = 'actual') => usage(time, { currency:'USD', amountType, amount });
	const { bins } = flowBins([charge(0, 0.1), charge(0, 0.2, 'local'), charge(0, 0.01, 'subscription'),
		charge(0, 0.05, 'subscription'), charge(1000, 0.3), charge(1000, 0.06, 'subscription')]);
	for (const bin of [bins[0], bins.at(-1)!]) {
		expect(bin.costs.get('USD').value).toBe(0.3);
		expect(bin.subscriptions.get('USD').value).toBe(0.06);
	}
});

test('time gaps remain visible and endpoint events and ties land exactly once', () => {
	const last = usage(60000, { total: 13 });
	const { bins } = flowBins([usage(0), usage(1, { total: 0 }), usage(60000, { total: 4 }), last]);
	expect(bins[0]).toMatchObject({ from: 0, events: 2, known: 1, total: 0 });
	expect(bins[1]).toMatchObject({ events: 0, known: 0, total: null });
	expect(bins.at(-1)).toMatchObject({ to: 60000, events: 2, known: 2, total: 17 });
	expect(bins.at(-1)?.largest).toBe(last);
});

test('retry evidence follows the request across intervals, ignores duplicate attempts and time ties', () => {
	const error = { time: 0, kind: 'error', request: 'a', attempt: 1 };
	const retry = usage(30000, { request: 'a', attempt: 2 });
	const { bins } = flowBins([error, usage(0, { request: 'a' }), { time: 1, kind: 'tool_error', attempt: 2 },
		retry, usage(30001, { request: 'a', attempt: 2 }), { time: 40000, kind: 'error', request: 'b' },
		usage(60000, { request: 'b' }), usage(60000, { request: 'c', attempt: 4 })]);
	expect(bins[0]).toMatchObject({ errors: 1, toolErrors: 1, retries: 0 });
	expect(bins[0].firstError).toBe(error);
	expect(bins.find(bin => bin.retries)?.firstRetry).toBe(retry);
	expect(bins.reduce((n, bin) => n + bin.retries, 0)).toBe(3);
	expect(bins.at(-1)?.retries).toBe(2);
});

test('missing and invalid times never become epoch events or extend the chart', () => {
	expect(flowBins([]).bins).toEqual([]);
	expect(flowBins([{ kind: 'error' }, usage(NaN), usage(Infinity), usage(9e15)])).toMatchObject({ bins: [], skipped: 4 });
	const { bins, skipped } = flowBins([usage(42, { total: NaN, amount: Infinity, currency: 'USD', amountType: 'actual' }), usage(NaN)]);
	expect(skipped).toBe(1);
	expect(bins[0]).toMatchObject({ from: 42, to: 42, events: 1, total: null, known: 0, priced: 0 });
});

test('large sessions keep a bounded chart and preserve all charges and usage across boundaries', () => {
	const rows = Array.from({ length: 20000 }, (_, i) => usage(i * 60000, { total: 2, currency: 'USD', amountType: 'actual', amount: 1 }));
	const { bins } = flowBins(rows);
	expect(bins.length).toBeLessThanOrEqual(32);
	expect(bins.reduce((n, bin) => n + (bin.total ?? 0), 0)).toBe(40000);
	expect(bins.reduce((n, bin) => n + bin.costs.get('USD').value, 0)).toBe(20000);
});
