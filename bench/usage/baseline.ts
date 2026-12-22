import {openSync,readSync,closeSync,statSync} from 'node:fs';

function count(n: number) { return Number.isSafeInteger(n) && n >= 0 ? n : undefined; }
const start = performance.now();
const totals = Object.create(null);
function add(line: string) {
	const {tool, usage:u, costMicros} = JSON.parse(line);
	if (typeof tool !== 'string' || !u || typeof u !== 'object' || Array.isArray(u)) throw Error('Invalid projection');
	const input = count(u.input), output = count(u.output);
	const read = count(u.cacheRead) ?? 0, write = count(u.cacheWrite) ?? 0;
	const total = count(u.totalTokens) ?? (input != null && output != null ? count(input + output + (tool === 'codex' ? 0 : read + write)) : undefined);
	const s = totals[tool] ??= [0,0,0,0,0,0,0,0];
	s[0]++; s[1] += Number(total != null); s[2] += total ?? 0;
	s[3] += input ?? 0; s[4] += output ?? 0; s[5] += read; s[6] += write; s[7] += count(costMicros) ?? 0;
}
// One scan per process or worker. Find boundaries in bytes before decoding UTF-8.
export function scan(file:string, from:number, end:number) {
	const fd = openSync(file,'r');
	const buffer = Buffer.allocUnsafe(256*1024);
	let pos = Math.max(0,from-1), skip = from>0, tail = Buffer.alloc(0);
	try {
		while (pos < end || tail.length) {
			const n = readSync(fd,buffer,0,buffer.length,pos);
			if (!n) {
				if (tail.length) add(tail.toString());
				break;
			}
			let begin = 0;
			if (skip) {
				begin = buffer.subarray(0,n).indexOf(10)+1;
				if (!begin) { pos += n; continue; }
				skip = false;
			}
			const text = (tail.length ? Buffer.concat([tail,buffer.subarray(begin,n)]) : buffer.subarray(begin,n));
			const base = pos+begin-tail.length;
			let i = 0;
			while (base+i < end) {
				const j = text.indexOf(10,i);
				if (j<0) break;
				add(text.toString('utf8',i,j));
				i = j+1;
			}
			if (base+i >= end) break;
			tail = Buffer.from(text.subarray(i));
			pos += n;
		}
	} finally { closeSync(fd); }
	return totals;
}

if (import.meta.main) {
	const file = process.argv[2], size = statSync(file).size;
	if (process.argv.includes('--parallel')) {
		const parts = await Promise.all(Array.from({length:4},(_,i)=>new Promise<Record<string,number[]>>((resolve,reject)=>{
			const worker = new Worker(new URL('reader.ts',import.meta.url).href);
			worker.onmessage = e=>{ resolve(e.data); worker.terminate(); };
			worker.onerror = e=>{ reject(e); worker.terminate(); };
			worker.postMessage([file,Math.floor(size*i/4),Math.floor(size*(i+1)/4)]);
		})));
		for (const part of parts) for (const [tool,row] of Object.entries(part)) {
			const s = totals[tool] ??= Array(8).fill(0);
			for (let i=0;i<8;i++) s[i]+=row[i];
		}
	} else scan(file,0,size);
	for (const s of Object.values(totals) as number[][]) if (!s.every(Number.isSafeInteger)) throw Error('Unsafe total');
	console.log(performance.now()-start,JSON.stringify(totals));
	if (process.argv.includes('--sample')) await Bun.stdin.text();
}
