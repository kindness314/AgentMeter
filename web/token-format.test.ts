import { expect, test } from 'bun:test';
import { formatTokens } from './token-format.js';

test('token display keeps zero, fractions, signed changes and promotes rounded unit boundaries', () => {
	for (const [n, text] of [[null,'—'], [undefined,'—'], [0,'0'], [982,'982'], [24.25,'24.25'], [1000,'1K'],
		[12012,'12.01K'], [2402.4,'2.4K'], [-1250000,'-1.25M'], [999999,'1M'], [2345678900,'2.35B'],
		[1000000000000,'1T']] as const) expect(formatTokens(n)).toBe(text);
});
