import { expect, test } from 'bun:test';
import { simulate, subscription, decimal } from './scenarios.js';
import { applyPrices, priceBook } from './pricing.js';

const rate = { currency: 'USD', input: 2, output: 5, cacheRead: 1, cacheWrite: 3 };
const row = Object.freeze({ kind: 'usage', tool: 'omp', input: 1000000, output: 0, cacheRead: 500000, cacheWrite: 100000,
	currency: 'USD', amountType: 'actual', amount: 4 });
const included = { ...row, tool: 'codex', cacheWrite: undefined };
const marked = { ...row, amountType: 'subscription', amount: 9 };

test('same-currency deltas use only matched events, excluding subscription equivalents', () => {
	const result = simulate([row, { ...included, currency: 'CNY' }, { ...included, amount: undefined }, marked,
		{ ...row, kind: 'error' }, { ...row, amountType: 'local', amount: 0 }], rate);
	expect(result).toMatchObject({ count: 4, comparable: 2, baseline: 4, paired: 5.6, total: 8.6, excluded: 1 });
	expect(result.delta).toBeCloseTo(1.6);
	expect(result.rows[0].event).toBe(row);
	expect(result.rows[1].cost).toBe(1.5);
});

test('simulation and reported equivalents retain decimal charges through subtraction', () => {
	const cents = { ...rate, input: 0.01 };
	const event = { ...row, cacheRead: 0, cacheWrite: 0, amount: 0.01 };
	expect(simulate(Array(1000).fill(event), cents)).toMatchObject({ total: 10, baseline: 10, paired: 10, delta: 0 });
	expect(subscription([{ ...marked, amount: 1e21 }, { ...marked, amount: 1e-20 }], 'omp', 'USD', 1e21, 'reported', rate).delta).toBe(1e-20);
	expect(simulate([{ ...event, input: 3, output: 1, amount: 5e-6 }], { ...rate, input: 1e-20 }).delta).toBe(3e-26);
});

test('local comparisons recover exact charges after serialization and retain genuine tiny differences', () => {
	const tiny = {...rate,tool:'omp',provider:'p',model:'m',input:1e-20};
	const rows = [{kind:'usage',tool:'omp',provider:'p',model:'m',time:1,input:3,output:1,cacheRead:0,cacheWrite:0}];
	applyPrices(rows,priceBook([tiny]));
	const saved = JSON.parse(JSON.stringify(rows));
	expect(saved[0]).toMatchObject({amount:5e-6,amountType:'local'});
	expect(simulate(saved,tiny)).toMatchObject({baseline:5e-6,paired:5e-6,delta:0});
	expect(simulate(saved,{...tiny,input:2e-20}).delta).toBe(3e-26);
	expect(simulate(saved,{...tiny,input:0}).delta).toBe(-3e-26);
});

test('incomplete counts and unpriced writes cannot silently become zero', () => {
	const result = simulate([{ ...row, cacheWrite: undefined }, { ...included, cacheRead: 1000001 },
		{ ...included, output: null }, { ...row, tool: 'cursor' }, row], { ...rate, tool: 'gemini', cacheWrite: 0 });
	expect(result).toMatchObject({ count: 0, comparable: 0, baseline: null, paired: null, delta: null, total: null });
	expect(simulate([{ ...row, input: 0, cacheWrite: 0, cacheRead: 0, amount: 0 }], rate)).toMatchObject({ count: 1, delta: 0, total: 0 });
});

test('subscription scope requires explicit hypothetical mode and never mixes currencies', () => {
	const rows = [row, marked, { ...marked, currency: 'EUR' }, included, { ...marked, amount: undefined }];
	expect(subscription(rows, 'omp', 'USD', 3, 'reported', rate)).toMatchObject({ count: 1, total: 9, delta: 6, ratio: 3 });
	expect(subscription(rows, 'omp', 'EUR', 3, 'simulated', rate).total).toBeNull();
	expect(subscription(rows, 'omp', 'USD', 0, 'simulated', rate)).toMatchObject({ count: 4, total: 11.2, ratio: null });
	expect(subscription([row], 'omp', 'USD', 3, 'reported', rate).delta).toBeNull();
	expect(subscription([{ ...marked, amount: 0 }], 'omp', 'USD', null, 'reported', rate)).toMatchObject({ total: 0, delta: null, ratio: null });
});

test('blank or invalid prices stay unknown', () => {
	for (const text of ['', ' ', '-1', 'NaN', 'Infinity', '0xff', '1e999']) expect(decimal(text)).toBeNull();
	expect(decimal('0')).toBe(0);
	expect(decimal('.25')).toBe(0.25);
});
