import { zstdDecompressSync } from 'node:zlib';

export const archiveLimit = 64 * 1024 * 1024;

// Bun's node:zlib reads just one frame. Walk RFC 8878 framing so each decode
// gets only its own bytes and the remaining output budget, including for streams
// that omit Frame_Content_Size. Cap the decoder's history window independently.
export function* decodeFrames(bytes:Uint8Array, remaining = archiveLimit) {
	const data = Buffer.from(bytes.buffer,bytes.byteOffset,bytes.byteLength);
	let pos = 0, frames = 0;
	const reject = ():never => { throw Error('malformed'); };
	function read(size:number) {
		if (pos + size > data.length) reject();
		const start = pos;
		pos += size;
		if (size === 8) return Number(data.readBigUInt64LE(start));
		return size ? data.readUIntLE(start,size) : 0;
	}
	if (!data.length || data.length > archiveLimit) reject();
	while (pos < data.length) {
		const start = pos, magic = read(4);
		if (++frames > 65536) reject();
		if ((magic >>> 4) === 0x184d2a5) {
			const skip = read(4);
			pos += skip;
			if (pos > data.length) reject();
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
		if (expected > remaining) reject();
		let minimum = 0;
		for (;;) {
			const block = read(3), type = (block >> 1) & 3, length = block >>> 3;
			if (type === 3 || length > 131072) reject();
			if (type !== 2) minimum += length;
			if (minimum > remaining) reject();
			pos += type === 1 ? 1 : length;
			if (block & 1) break;
		}
		if (flags & 4) read(4);
		if (pos > data.length) reject();
		let output: Buffer;
		try { output = zstdDecompressSync(data.subarray(start,pos), {maxOutputLength:Math.max(1,remaining)}); }
		catch { throw Error('malformed'); }
		if (output.length > remaining || (size && output.length !== expected)) reject();
		remaining -= output.length;
		yield output;
	}
}
