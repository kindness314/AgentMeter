import { closeSync, openSync, readSync } from 'node:fs';
import { pipeline } from 'node:stream/promises';
import { setImmediate } from 'node:timers/promises';
import { constants, createZstdDecompress, zstdDecompressSync } from 'node:zlib';

export const archiveLimit = 64 * 1024 * 1024;

// Bun's node:zlib reads just one frame. Walk RFC 8878 framing so each decode
// gets only its own bytes and the remaining output budget, including for streams
// that omit Frame_Content_Size. Cap the decoder's history window independently.
function reject():never { throw Error('malformed'); }
function* frames(length:number, slice:(at:number,size:number)=>Buffer, budget:{remaining:number}) {
	let pos = 0, frames = 0;
	function read(size:number) {
		if (!size) return 0;
		if (pos + size > length) reject();
		const data = slice(pos,size);
		pos += size;
		return size === 8 ? Number(data.readBigUInt64LE(0)) : data.readUIntLE(0,size);
	}
	if (!length) reject();
	while (pos < length) {
		const start = pos, magic = read(4);
		if (++frames > 65536) reject();
		if ((magic >>> 4) === 0x184d2a5) {
			const skip = read(4);
			pos += skip;
			if (pos > length) reject();
			continue;
		}
		if (magic !== 0xfd2fb528) reject();
		const flags = read(1), single = !!(flags & 32);
		if (flags & 8) reject();
		if (!single) {
			const window = read(1);
			if (2 ** (10 + (window >> 3)) * (1 + (window & 7) / 8) > archiveLimit) reject();
		}
		read([0,1,2,4][flags & 3]);
		const size = [single ? 1 : 0,2,4,8][flags >> 6];
		const expected = read(size) + (size === 2 ? 256 : 0);
		if (expected > budget.remaining || (single && expected > archiveLimit)) reject();
		let minimum = 0;
		for (;;) {
			const block = read(3), type = (block >> 1) & 3, length = block >>> 3;
			if (type === 3 || length > 131072) reject();
			if (type !== 2) minimum += length;
			if (minimum > budget.remaining) reject();
			pos += type === 1 ? 1 : length;
			if (block & 1) break;
		}
		if (flags & 4) read(4);
		if (pos > length) reject();
		yield {start,end:pos,expected:size ? expected : undefined};
	}
}

export function* decodeFrames(bytes:Uint8Array, remaining = archiveLimit) {
	if (bytes.byteLength > archiveLimit) reject();
	const data = Buffer.from(bytes.buffer,bytes.byteOffset,bytes.byteLength);
	const budget = {remaining};
	for (const {start,end,expected} of frames(data.length,(at,n)=>data.subarray(at,at+n),budget)) {
		let output: Buffer;
		try { output = zstdDecompressSync(data.subarray(start,end), {maxOutputLength:Math.max(1,budget.remaining)}); }
		catch { reject(); }
		if (output.length > budget.remaining || (expected != null && output.length !== expected)) reject();
		budget.remaining -= output.length;
		yield output;
	}
}

// Job archives can exceed the in-memory document limit. Read only block headers
// to locate each frame, then feed its exact byte range to a bounded decoder.
export async function scanArchive(file:string, size:number, consume:(chunk:Buffer)=>void) {
	const limit = 512 * 1024 * 1024;
	if (size > limit) reject();
	const budget = {remaining:limit};
	const block = 256 * 1024;
	const cache = Buffer.allocUnsafe(Math.min(size,block));
	let base = -1, valid = 0;
	const fd = openSync(file,'r');
	function slice(at:number,n:number) {
		if (base < 0 || at < base || at+n > base+valid) {
			base = at;
			valid = readSync(fd,cache,0,Math.min(size-at,block),at);
			if (valid < n) reject();
		}
		return cache.subarray(at-base,at-base+n);
	}
	async function* chunks(start:number,end:number) {
		while (start < end) {
			const data = Buffer.allocUnsafe(Math.min(block,end-start));
			if (readSync(fd,data,0,data.length,start) !== data.length) reject();
			start += data.length;
			yield data;
		}
	}
	try {
		let yieldAt = performance.now()+16;
		for (const {start,end,expected} of frames(size,slice,budget)) {
			// Reuse the header cache for small, sized frames. Unknown sizes and
			// large outputs still need backpressure from the streaming decoder.
			if (expected != null && expected <= 1024 * 1024 && end-start <= block) {
				const part = zstdDecompressSync(slice(start,end-start),{maxOutputLength:Math.max(1,expected)});
				if (part.length !== expected) reject();
				budget.remaining -= part.length;
				consume(part);
				if (performance.now() >= yieldAt) {
					await setImmediate();
					yieldAt = performance.now()+16;
				}
				continue;
			}
			const before = budget.remaining;
			const decoder = createZstdDecompress({params:{[constants.ZSTD_d_windowLogMax]:26}});
			await pipeline(chunks(start,end),decoder,async (output:AsyncIterable<Buffer>)=>{
				for await (const part of output) {
					budget.remaining -= part.length;
					if (budget.remaining < 0) reject();
					consume(part);
				}
			});
			if (expected != null && before-budget.remaining !== expected) reject();
		}
	} finally { closeSync(fd); }
}
