import { expect, test } from 'bun:test';
import { formatTokens, shortTokens, shortPercent } from './token-format.js';
import { shortAmount } from './amount.js';

test('brief summaries distinguish missing data, credits, small charges and overages', () => {
	for (const [n,text] of [[null,'—'],[0,'0'],[0.00003827,'<0.001'],[-0.0008,'>-0.001'],[0.875,'0.875'],
		[12.38472651,'12.38'],[-12345.678,'-12,345.68']] as const) expect(shortAmount(n)).toBe(text);
	expect(shortPercent(1.00002)).toBe('>100%');
	expect(shortPercent(-0.00002)).toBe('>-0.1%');
});

test('report rounds large counters without hiding tiny amounts or inventing full coverage', () => {
	for (const [n, text] of [[null,'—'],[0,'0'],[0.001,'<0.1'],[2.28,'2.3'],[12.9,'13'],[1025,'1K'],
		[2493,'2.5K'],[244489.75,'244K'],[-14952,'-15K'],[999500,'1M'],[999499,'999K']] as const) expect(shortTokens(n)).toBe(text);
	for (const [n, text] of [[null,'—'],[0,'0%'],[0.00001,'<0.1%'],[0.00395,'0.4%'],[0.9618,'96%'],
		[0.9975,'>99%'],[1,'100%']] as const) expect(shortPercent(n)).toBe(text);
});

test('token display keeps zero, fractions, signed changes and promotes rounded unit boundaries', () => {
	for (const [n, text] of [[null,'—'], [undefined,'—'], [0,'0'], [982,'982'], [24.25,'24.25'], [1000,'1K'],
		[12012,'12.01K'], [2402.4,'2.4K'], [-1250000,'-1.25M'], [999999,'1M'], [2345678900,'2.35B'],
		[1000000000000,'1T']] as const) expect(formatTokens(n)).toBe(text);
});
