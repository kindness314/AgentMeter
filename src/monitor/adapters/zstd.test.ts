import { expect, test } from 'bun:test';
import { decodeFrames } from './zstd';

const decode = (data:Uint8Array, limit:number) => Buffer.concat([...decodeFrames(data,limit)]).toString();
test('zstd enforces a single output budget across appended frames and validates trailing data', () => {
	const body = Buffer.concat([Bun.zstdCompressSync('abc'),Bun.zstdCompressSync('def')]);
	expect(decode(body,6)).toBe('abcdef');
	expect(() => decode(body,5)).toThrow('malformed');
	expect(() => decode(body.subarray(0,-1),6)).toThrow('malformed');
	expect(() => decode(Buffer.concat([body,Buffer.from([1])]),6)).toThrow('malformed');
	expect(() => decode(Bun.zstdCompressSync('x'.repeat(65536)),1024)).toThrow('malformed');
});

test('unknown size frames enforce the output and window caps, including RLE and skippable frames', () => {
	const data = Buffer.from([0x28,0xb5,0x2f,0xfd,0,0,0x23,0,0,65]);
	expect(decode(data,4)).toBe('AAAA');
	expect(() => decode(data,3)).toThrow('malformed');
	const skip = Buffer.from([0x50,0x2a,0x4d,0x18,1,0,0,0,9]);
	expect(decode(Buffer.concat([skip,data]),4)).toBe('AAAA');
	data[5] = 255;
	expect(() => decode(data,4)).toThrow('malformed');
});
