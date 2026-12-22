import {closeSync,openSync,writeSync,writeFileSync} from 'node:fs';
import {join} from 'node:path';
import {openPaged} from '../../src/monitor/history-store';

const root = process.argv[2];
const tools = ['pi','omp','codex','claude'];
function sample(name:string, write:(emit:(row:unknown)=>void)=>unknown) {
	const path = join(root,name+'.jsonl');
	const fd = openSync(path,'wx');
	let block = '';
	try {
		const expected = write(row=>{
			block += JSON.stringify(row)+'\n';
			if (block.length >= 256*1024) { writeSync(fd,block); block = ''; }
		});
		if (block) writeSync(fd,block);
		writeFileSync(path+'.expected',JSON.stringify(expected),{flag:'wx'});
	} finally { closeSync(fd); }
}
for (const n of [100000,1000000]) sample(String(n),emit=>{
	const sums = Object.fromEntries(tools.map(tool=>[tool,Array(8).fill(0)]));
	for (let i=0;i<n;i++) {
		const tool = tools[i%4], input = i%8191, output = i%251, cacheRead = i%4093, cacheWrite = i%53;
		const costMicros = i%1001, missing = i%17===0, explicit = i%13===0;
		const full = input + output + (tool==='codex' ? 0 : cacheRead + cacheWrite);
		emit({tool,usage:{input,output:missing?null:output,cacheRead,cacheWrite,totalTokens:explicit?full+1:undefined},costMicros});
		const s = sums[tool];
		s[0]++;
		if (explicit || !missing) { s[1]++; s[2] += full + Number(explicit); }
		s[3]+=input; s[4]+=missing?0:output; s[5]+=cacheRead; s[6]+=cacheWrite; s[7]+=costMicros;
	}
	return sums;
});
// All three splits land inside a single oversized row. The last row has no LF.
const boundary = join(root,'boundary.jsonl');
writeFileSync(boundary, [
	{tool:'pi',usage:{input:0,output:0}},
	{tool:'pi',usage:{input:1,output:3,cacheRead:4,cacheWrite:2},padding:'x'.repeat(300000)},
	{tool:'pi',usage:{input:-1,output:1.5}},
	{tool:'codex',usage:{input:10,output:5,cacheRead:8}},
].map(row=>JSON.stringify(row)).join('\r\n'),{flag:'wx'});
writeFileSync(boundary+'.expected',JSON.stringify({pi:[3,2,10,1,3,4,2,0],codex:[1,1,15,10,5,8,0,0]}),{flag:'wx'});
// Only an explicitly supplied test database. No auto-discovery or transcript fields.
if (process.argv[3]) {
	const db = openPaged(process.argv[3]);
	try {
		db.exec('BEGIN');
		const amount = 'CAST(round(coalesce(amount,0)*1000000) AS INTEGER)';
		sample('history',emit=>{
			const fields = `tool,input,output,cacheRead,cacheWrite,total,${amount}`;
			for (const [tool,input,output,cacheRead,cacheWrite,totalTokens,costMicros] of db.query(`SELECT ${fields} FROM events WHERE kind='usage'`).values()) {
				emit({tool,usage:{input,output,cacheRead,cacheWrite,totalTokens},costMicros});
			}
			return Object.fromEntries(db.query(`SELECT tool,count(*),count(total),sum(total),sum(input),sum(output),sum(cacheRead),sum(cacheWrite),sum(${amount}) FROM events WHERE kind='usage' GROUP BY tool`).values().map(([tool,...values])=>[tool,values.map(x=>x??0)]));
		});
		db.exec('ROLLBACK');
	} finally { db.close(); }
}
