import { expect, test } from 'bun:test';
import { digestText } from './digest-panel.js';

const stats = { count: 2, known: 1, total: 0, requests: 3, errorCount: 1, unpriced: 0,
	costs: [{currency:'USD',amountType:'subscription',amount:5}, {currency:'CNY',amountType:'actual',amount:0}] };
const from = new Date(2024,1,29).getTime();
const digest = { kind:'day', from, to:new Date(2024,2,1).getTime(), generatedAt:from+86400000,
	...stats, tools:[{tool:'omp', ...stats}, {tool:'pi',requests:1,errorCount:0,count:1,known:0,total:null,unpriced:1,costs:[]}] };

test('archive export preserves incomplete coverage, real zero, and subscription equivalents separately', () => {
	const text = digestText(digest,'md');
	expect(text).toContain('2024-02-29');
	expect(text).toContain('订阅等价 USD 5');
	expect(text).toContain('实际金额 CNY 0');
	expect(text).toContain('Pi | —');
	expect(digestText(digest,'csv')).toContain('"omp","0","1","2","3","1","0"');
	expect(JSON.parse(digestText(digest,'json')).tools[1].total).toBeNull();
});

test('Markdown and CSV match the archived amount even beyond 14 significant digits', () => {
	const amount = 123456.12345678912;
	const report = { ...digest, costs: [{currency:'USD',amountType:'estimated',amount}] };
	const saved = JSON.parse(digestText(report,'json')).costs[0].amount;
	for (const format of ['md','csv']) expect(digestText(report,format)).toContain(`USD ${saved}`);
});

test('archive totals and per-tool values retain every digit when exported', () => {
	const report = { ...digest, total: 1234567, tools: [{ ...digest.tools[0], total: 1234567 }] };
	expect(digestText(report,'md')).toContain('| 全部 | 1234567 |');
	expect(digestText(report,'csv')).toContain('"omp","1234567"');
	expect(JSON.parse(digestText(report,'json')).total).toBe(1234567);
});
