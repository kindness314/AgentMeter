import { Database } from "bun:sqlite";
import { afterEach, expect, test } from "bun:test";
import { appendFileSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { startMonitor } from "./service";
import { discover } from "./discovery";
import { openHistory } from "./history";
import { scan, type Report } from "./indexer";

mkdirSync(".tmp", { recursive: true });
const dirs: string[] = [];
function setup() {
	const home = mkdtempSync(resolve(".tmp/sources-"));
	dirs.push(home);
	const path = join(home, "monitor", "history.db");
	const source = join(home, ".claude", "projects", "p");
	mkdirSync(source, { recursive: true });
	return { home, path, source, file: join(source, "one.jsonl") };
}
afterEach(() => { for (const root of dirs.splice(0)) rmSync(root, { recursive: true }); });
function entry(n: number) {
	return JSON.stringify({ type: "assistant", sessionId: "one", uuid: "u" + n, requestId: "r" + n,
		timestamp: new Date(1700000000000 + n).toISOString(), cwd: "D:/example", message: {
			role: "assistant", id: "msg_" + n, model: "claude", content: [{ type: "text", text: "REDACTION_SENTINEL" }],
			usage: { input_tokens: n, output_tokens: 3, cache_creation_input_tokens: 0, cache_read_input_tokens: 0 },
		} });
}

test('restricted collector reads only granted roots and rejects directory redirection',async()=>{
	const {home,path,file} = setup();
	const root = join(home,'.claude','projects'), other = join(home,'.claude','transcripts');
	writeFileSync(file,entry(1)+'\n');
	mkdirSync(other);
	writeFileSync(join(other,'other.jsonl'),entry(10)+'\n');
	for (const scope of [null,[],[home],[join(home,'..','sessions')],['.claude']]) expect(()=>discover(home,scope)).toThrow();
	const catalog = discover(home,[root]);
	const service = startMonitor(path,catalog);
	try {
		await service.refresh();
		expect(service.snapshot().total).toBe(4);
		expect(await service.add('claude',other)).toBe(false);
		renameSync(root,root+'.old');
		symlinkSync(other,root,'junction');
		await service.refresh(true);
		expect(service.snapshot().status).toBe('failed');
		expect(service.snapshot().total).toBe(4);
	} finally { await service.stop(); }
});
test("discovers safe logs, resumes, survives truncation and duplicate archive imports", async () => {
	const { home, path, source, file } = setup();
	writeFileSync(file, entry(1) + "\n" + entry(2).slice(0, 25));
	writeFileSync(join(source, "credentials.jsonl"), entry(99) + "\n");
	let service = startMonitor(path, discover(home));
	const rows = () => service.events().filter(row => row.kind === "usage");
	try {
		await service.refresh();
		expect(new Set(service.snapshot().sources.map(s => s.tool)).size).toBe(9);
		expect(rows().map(e => e.total)).toEqual([4]);
		appendFileSync(file, entry(2).slice(25) + "\n");
		await service.refresh();
		expect(rows()).toHaveLength(2);
		await service.stop();
		renameSync(file, join(source, "archive.jsonl"));
		writeFileSync(file, entry(3) + "\n");
		service = startMonitor(path, discover(home));
		await service.refresh();
		expect(rows()).toHaveLength(3);
		writeFileSync(file, entry(4) + "\n" + entry(5) + "\n");
		await service.refresh();
		expect(rows().map(e => e.total).sort()).toEqual([4,5,6,7,8]);
		await service.rebuild();
		expect(rows()).toHaveLength(5);
		expect(JSON.stringify(service.events())).not.toContain("REDACTION_SENTINEL");
	} finally { await service.stop(); }
	expect(readFileSync(path).includes("REDACTION_SENTINEL")).toBe(false);
});

test('a targeted scan isolates unrelated changes, reconciles missing paths and skips replaced directory links', async () => {
	const {home,source,file} = setup();
	const root = join(home,'.claude','projects');
	const sibling = join(root,'second.jsonl');
	const history = openHistory(':memory:');
	const catalog = discover(home);
	const report: Report = {tool:'claude',instance:'default',root,custom:false,status:'scanning',error:null,lastSuccess:null,capabilities:[]};
	const collect = (...names:string[]) => scan(history,catalog,join(home,'monitor'),report,[report],new Set(),false,()=>false,
		undefined,undefined,names.length ? new Map([[root,new Set(names)]]) : undefined);
	try {
		writeFileSync(file,entry(1)+'\n');
		writeFileSync(sibling,entry(2)+'\n');
		await collect();
		appendFileSync(file,entry(3)+'\n');
		appendFileSync(sibling,entry(4)+'\n');
		await collect('p/one.jsonl');
		expect(report).toMatchObject({scope:'watch',filesRead:1,filesSkipped:0,filesFailed:0});
		expect(history.summary().total).toBe(15);
		await collect();
		expect(report).toMatchObject({scope:'full',filesRead:1,filesSkipped:1,filesFailed:0});
		expect(history.summary().total).toBe(22);
		renameSync(sibling,join(root,'rotated.jsonl'));
		appendFileSync(file,entry(5)+'\n');
		await collect('second.jsonl');
		expect(history.summary().total).toBe(30);
		const outside = join(home,'outside');
		renameSync(source,outside);
		appendFileSync(join(outside,'one.jsonl'),entry(6)+'\n');
		symlinkSync(outside,source,'junction');
		await collect('p/one.jsonl');
		expect(history.summary().total).toBe(30);
		expect(report.status).toBe('active');
	} finally { history.close(); }
});

test("automatic updates retain every safe usage across sibling writes, rename and truncation", async () => {
	const { home, path, source, file } = setup();
	const other = join(source, "two.jsonl");
	const blocked = join(source, "secrets");
	mkdirSync(blocked);
	const line = (n: number) => entry(n) + "\n";
	writeFileSync(file, line(1));
	writeFileSync(other, line(2));
	let notify: (() => void) | undefined;
	const service = startMonitor(path, discover(home), undefined, () => notify?.());
	async function expectUpdate(known: number, total: number) {
		const { promise, resolve, reject } = Promise.withResolvers<void>();
		notify = () => { if (service.snapshot().known >= known) resolve(); };
		// Fake time cannot drive OS watch events. Only a real onChange can satisfy this wait.
		const timer = setTimeout(() => reject(new Error(`Expected ${known} usages, saw ${service.snapshot().known}`)), 4000);
		try { await promise; } finally { clearTimeout(timer); notify = undefined; }
		expect(service.snapshot()).toMatchObject({ known, total });
	}
	try {
		await service.refresh();
		expect(service.snapshot()).toMatchObject({ known: 2, total: 9 });
		appendFileSync(file, line(3));
		appendFileSync(other, line(4));
		appendFileSync(other, line(5));
		await expectUpdate(5, 30);

		writeFileSync(join(blocked, "hidden.jsonl"), line(98));
		writeFileSync(join(source, "credentials.jsonl"), line(99));
		const temp = join(source, "three.tmp");
		writeFileSync(temp, line(6));
		renameSync(temp, join(source, "three.jsonl"));
		await expectUpdate(6, 39);

		writeFileSync(other, line(7));
		await expectUpdate(7, 49);
		expect(service.events().filter(e => e.kind === "usage").map(e => e.total).sort((a, b) => Number(a) - Number(b)))
			.toEqual([4, 5, 6, 7, 8, 9, 10]);
	} finally { await service.stop(); }
}, 15000);

test("Claude usage arriving after a text-only fragment survives restart and archive replay", async () => {
	const { home, path, file, source } = setup();
	const fragment = JSON.parse(entry(1));
	delete fragment.message.usage;
	fragment.timestamp = new Date(1700000000000).toISOString();
	writeFileSync(file, JSON.stringify(fragment) + "\n");
	let service = startMonitor(path, discover(home));
	try {
		await service.refresh();
		expect(service.snapshot().known).toBe(0);
		appendFileSync(file, entry(1) + "\n");
		await service.refresh();
		expect(service.snapshot()).toMatchObject({ known: 1, total: 4 });
		await service.stop();
		service = startMonitor(path, discover(home));
		writeFileSync(join(source, "archive.jsonl"), entry(1) + "\n" + entry(2) + "\n");
		await service.refresh();
		expect(service.snapshot()).toMatchObject({status:"active",known:2,total:9});
		const revision = service.snapshot().revision;
		expect(await service.rebuild()).toBe(true);
		expect(service.snapshot()).toMatchObject({revision,known:2,total:9});
	} finally { await service.stop(); }
});

test('Claude fills late costs and late usage independently, without repricing or moving a measured response', async () => {
	const {home,path,file,source} = setup();
	const measured = JSON.parse(entry(1)), second = JSON.parse(entry(2));
	const priceOnly = (response: typeof measured, costUSD: number) => JSON.stringify({...response,costUSD,
		timestamp:'2026-01-01T00:00:00Z',message:{id:response.message.id}})+'\n';
	writeFileSync(file,entry(1)+'\n'+priceOnly(second,0));
	let service = startMonitor(path,discover(home));
	try {
		await service.refresh();
		const initial = service.sync();
		expect([...initial.rows].map(e=>[e.total,e.amount])).toEqual([[4,null],[null,0]]);
		appendFileSync(file,priceOnly(measured,0.25)+JSON.stringify({...second,costUSD:9})+'\n');
		await service.refresh();
		const corrected = service.sync(initial.cursor);
		expect(corrected.append).toBe(false);
		const expected = [[4,0.25,1700000000001],[5,0,1700000000002]];
		expect([...corrected.rows].map(e=>[e.total,e.amount,e.time])).toEqual(expected);
		expect(service.snapshot()).toMatchObject({known:2,count:2,total:9});
		await service.stop();
		service = startMonitor(path,discover(home));
		writeFileSync(join(source,'copy.jsonl'),JSON.stringify({...measured,costUSD:1})+'\n'+entry(2)+'\n');
		await service.refresh();
		const revision = service.snapshot().revision;
		expect(await service.rebuild()).toBe(true);
		expect(service.snapshot()).toMatchObject({revision,known:2,count:2,total:9});
		expect(service.events().map(e=>[e.total,e.amount,e.time])).toEqual(expected);
	} finally { await service.stop(); }
});

test('a previous Claude checkpoint is revisited once to recover a recorded estimate without adding tokens', async () => {
	const {home,path,file} = setup();
	writeFileSync(file,JSON.stringify({...JSON.parse(entry(1)),costUSD:0.125})+'\n');
	const original = startMonitor(path,discover(home));
	try { await original.refresh(); } finally { await original.stop(); }
	const db = new Database(path);
	try {
		db.exec(`UPDATE events SET amount=NULL,amountType=NULL,currency=NULL;
			UPDATE checkpoints SET stamp='v3/' || substr(stamp,4) WHERE tool='claude'`);
	} finally { db.close(true); }
	const service = startMonitor(path,discover(home));
	try {
		await service.refresh();
		expect(service.events()[0]).toMatchObject({total:4,amount:0.125,amountType:'estimated',currency:'USD'});
		const revision = service.snapshot().revision;
		await service.refresh();
		expect(service.snapshot()).toMatchObject({revision,count:1,known:1,total:4});
	} finally { await service.stop(); }
});

for (const parentFirst of [true,false]) test(`v9 fork preserves original parent header and counters, parent first ${parentFirst}`,async()=>{
	const {home,path}=setup(), time=1700000000000;
	const dir=join(home,'.codex','sessions');
	mkdirSync(dir,{recursive:true});
	mkdirSync(join(home,'monitor'));
	const parent=join(dir,parentFirst?'a.jsonl':'b.jsonl'),child=join(dir,parentFirst?'b.jsonl':'a.jsonl');
	const header={type:'session_meta',timestamp:time,payload:{id:'parent'}};
	const usage=(timestamp:number,total_tokens:number)=>({type:'event_msg',timestamp,payload:{type:'token_count',info:{total_token_usage:{total_tokens}}}});
	const before=[header,usage(time+1,100)];
	const encode=(rows:object[])=>rows.map(r=>JSON.stringify(r)+'\n').join('');
	writeFileSync(parent,encode(before));
	writeFileSync(child,encode([{type:'session_meta',timestamp:time+2,payload:{id:'child',forked_from_id:'parent'}},...before,usage(time+3,107)]));
	const db=openHistory(path);
	try {
		db.record({tool:'codex',instance:'default',stream:child,generation:1},{from:0,to:1,events:[
			{session:'child',id:'session',kind:'session',time:time+2,parent:'parent',origin:'main'},
			{session:'parent',id:'session',kind:'session',time,origin:'main'},
			...[100,7].map((total,i)=>({session:'parent',id:`tokens-${time+1+i*2}-${i?107:100}`,time:time+1+i*2,total,kind:'usage' as const,origin:'main' as const,metering:'输入包含缓存读取，输出包含推理'}))]},'v9/legacy','');
	} finally {db.close();}
	for (const rebuild of [false,true]) {
		const service=startMonitor(path,discover(home));
		try {
			await service.refresh();
			const check=()=>{
				expect(service.snapshot()).toMatchObject({status:'active',total:107,known:2});
				expect(service.events().some(e=>e.session==='parent'&&e.kind==='session')).toBe(true);
				expect(service.events().filter(e=>e.kind==='usage').map(e=>[e.session,e.total])).toEqual([['child',7],['parent',100]]);
			};
			check();
			if (rebuild) {await service.rebuild();check();}
		} finally {await service.stop();}
	}
});

test('Codex moves a verified v9 embedded parent replay once and keeps unrelated parent usage',async()=>{
	const {home,path}=setup();
	const dir=join(home,'.codex','sessions');
	mkdirSync(dir,{recursive:true});
	const file=join(dir,'rollout-child.jsonl.zst'), time=1700000000000;
	const rows=[{type:'session_meta',timestamp:time,payload:{id:'child',forked_from_id:'parent'}},
		{type:'session_meta',timestamp:time+1,payload:{id:'parent'}},
		{type:'event_msg',timestamp:time+2,payload:{type:'token_count',info:{total_token_usage:{total_tokens:12}}}}];
	writeFileSync(file,Bun.zstdCompressSync(rows.map(r=>JSON.stringify(r)+'\n').join('')));
	mkdirSync(join(home,'monitor'));
	const db=openHistory(path), key={tool:'codex',instance:'default',stream:file,generation:1};
	const measured={session:'parent',id:`tokens-${time+2}-12`,time:time+2,total:12,kind:'usage',origin:'main',metering:'输入包含缓存读取，输出包含推理'};
	try {
		db.record(key,{from:0,to:1,events:[{session:'child',id:'session',kind:'session',time,parent:'parent',origin:'main'},
			{session:'parent',id:'session',kind:'session',time:time+1,origin:'main'},measured,{...measured,id:'other',time:time-100,total:7}]},'v9/legacy','');
	} finally {db.close();}
	const service=startMonitor(path,discover(home));
	try {
		await service.refresh();
		for(const replay of [false,true]) {
			if(replay)expect(await service.rebuild()).toBe(true);
			expect(service.snapshot()).toMatchObject({status:'active',total:19,known:2});
			expect(service.events().filter(r=>r.kind==='usage').map(r=>[r.session,r.total])).toEqual([['child',12],['parent',7]]);
		}
	} finally {await service.stop();}
});

test('Codex compressed archive, plain duplicate and cumulative-only increments agree across restarts', async () => {
	const {home,path} = setup();
	const dir = join(home,'.codex','archived_sessions');
	mkdirSync(dir,{recursive:true});
	const line = (type:string,payload:object,offset:number) => JSON.stringify({type,payload,timestamp:1700000000000+offset})+'\n';
	const head = line('session_meta',{id:'archive'},0);
	const usage = (input:number,output:number,cached:number,t:number) => line('event_msg',{type:'token_count',info:{
		total_token_usage:{input_tokens:input,output_tokens:output,cached_input_tokens:cached,reasoning_output_tokens:2},
	}},t);
	const body = usage(100,20,60,1)+usage(100,20,60,2)+usage(200,35,90,3);
	writeFileSync(join(dir,'a.jsonl.zst'),Buffer.concat([Bun.zstdCompressSync(head),Bun.zstdCompressSync(body)]));
	for (const duplicate of [false,true]) {
		if (duplicate) writeFileSync(join(dir,'a.jsonl'),head+body);
		const service = startMonitor(path,discover(home));
		try {
			await service.refresh();
			expect(service.snapshot()).toMatchObject({known:2,total:235});
			expect(service.events().filter(e=>e.kind==='usage').map(e=>[e.input,e.output,e.cacheRead,e.total])).toEqual([[100,20,60,120],[100,15,30,115]]);
		} finally { await service.stop(); }
	}
});

test('old checkpoints recover split writes, failed Codex turns and Gemini history once without duplicate charges', async () => {
	const {home,path,file} = setup();
	const timestamp = 1700000000000;
	const split = (n:number) => {
		const row = JSON.parse(entry(n));
		delete row.message.usage.cache_creation_input_tokens;
		row.message.usage.cache_creation = {ephemeral_5m_input_tokens:2,ephemeral_1h_input_tokens:7};
		if (n === 2) row.message.usage.total_tokens = 25;
		return JSON.stringify({...row,costUSD:0.25})+'\n';
	};
	writeFileSync(file,split(1)+split(2)+split(3));
	const codex = join(home,'.codex','sessions'), gemini = join(home,'.gemini','tmp','p','chats');
	for (const root of [codex,gemini]) mkdirSync(root,{recursive:true});
	writeFileSync(join(codex,'rollout-x.jsonl'),[
		{type:'session_meta',timestamp,payload:{id:'turn'}},
		{type:'event_msg',timestamp,id:'done',payload:{type:'task_complete',duration_ms:25,error:{message:'private',codex_error_info:'usage_limit_exceeded'}}},
	].map(row=>JSON.stringify(row)+'\n').join(''));
	writeFileSync(join(gemini,'session-x.jsonl'),JSON.stringify({sessionId:'g',startTime:timestamp,
		messages:[{id:'g1',timestamp,type:'gemini',tokens:{total:6}}]})+'\n');
	const original = startMonitor(path,discover(home));
	try { await original.refresh(); } finally { await original.stop(); }
	const db = new Database(path);
	try {
		db.exec(`UPDATE events SET cacheWriteLong=NULL,cacheWrite=CASE WHEN id='msg_3' THEN cacheWrite ELSE NULL END,
			total=CASE WHEN id='msg_1' THEN 4 ELSE total END WHERE tool='claude';
			UPDATE events SET kind='completed',errorClass=NULL,durationMs=NULL WHERE tool='codex' AND id='done';
			DELETE FROM events WHERE tool='gemini' AND kind='usage';
			UPDATE checkpoints SET stamp=(CASE WHEN tool='claude' THEN 'v9/' ELSE 'v3/' END) || substr(stamp,instr(stamp,'/')+1)`);
	} finally { db.close(true); }
	const service = startMonitor(path,discover(home));
	try {
		await service.refresh();
		expect(service.snapshot()).toMatchObject({status:'active',known:4,total:59});
		expect(service.events().find(e=>e.id==='done')).toMatchObject({kind:'failed',errorClass:'配额',durationMs:25});
		expect(service.events().filter(e=>e.tool==='claude').map(e=>[e.total,e.cacheWrite,e.cacheWriteLong,e.amount])).toEqual([
			[13,9,7,0.25],[25,9,7,0.25],[15,9,7,0.25],
		]);
		const revision = service.snapshot().revision;
		expect(await service.rebuild()).toBe(true);
		expect(service.snapshot()).toMatchObject({revision,known:4,total:59});
	} finally { await service.stop(); }
});

test("complete JSON without newline counts once, delayed duplicate cannot block newer rows", async () => {
	const {home,path,file} = setup();
	writeFileSync(file, entry(1));
	const service = startMonitor(path,discover(home));
	try {
		await service.refresh();
		expect(service.snapshot()).toMatchObject({known:1,total:4});
		appendFileSync(file, "\n" + Array.from({length:70},(_,i)=>entry(i+2)).join("\n") + "\n");
		await service.refresh();
		const late = JSON.parse(entry(1));
		late.timestamp = new Date(1700000010000).toISOString();
		late.message.stop_reason = "end_turn";
		appendFileSync(file, JSON.stringify(late) + "\n" + entry(72));
		await service.refresh();
		expect(service.snapshot()).toMatchObject({status:"active",known:72,total:2844});
		expect(service.events().filter(row=>row.kind === "completed")).toHaveLength(1);
		const revision = service.snapshot().revision;
		appendFileSync(file, "\n");
		await service.refresh();
		expect(service.snapshot().revision).toBe(revision);
	} finally { await service.stop(); }
});

test("a replayed Claude completion cannot mask a new request in a second log", async () => {
	const {home,path,source,file} = setup();
	const done = JSON.parse(entry(1));
	done.message.stop_reason = 'end_turn';
	writeFileSync(file,JSON.stringify(done)+'\n');
	const service = startMonitor(path,discover(home));
	try {
		await service.refresh();
		done.timestamp = new Date(1700000020000).toISOString();
		writeFileSync(join(source,'duplicate.jsonl'),JSON.stringify(done)+'\n'+entry(2)+'\n');
		await service.refresh();
		expect(service.snapshot()).toMatchObject({status:'active',known:2,total:9});
		expect(service.events().filter(row=>row.kind==='completed').map(row=>row.time)).toEqual([1700000000001]);
	} finally { await service.stop(); }
});

test("dsh final usage replaces only the provisional measurement of the same attempt across restarts", async () => {
	const {home,path} = setup();
	const dir = join(home,'.dsh','sessions','demo');
	mkdirSync(dir,{recursive:true});
	const file = join(dir,'session.v4.jsonl');
	const time = 1700000000000;
	const line = (seq:number,type:string,outputTokens?:number) => JSON.stringify({seq,type,time:time+seq,
		data:{turn:1,step:2,usage:outputTokens == null ? undefined : {inputTokens:2,outputTokens}}})+'\n';
	writeFileSync(file,JSON.stringify({id:'s',type:'session',createdAt:time,version:4})+'\n'+
		line(1,'assistant/attempt',1)+line(2,'llm/retry-started')+line(3,'assistant/attempt',2));
	let service = startMonitor(path,discover(home));
	try {
		await service.refresh();
		expect(service.snapshot()).toMatchObject({known:2,total:7});
		await service.stop();
		service = startMonitor(path,discover(home));
		await service.refresh();
		const before = service.sync();
		expect([...before.rows]).toHaveLength(3);
		appendFileSync(file,line(4,'assistant/message',5));
		await service.refresh();
		const after = service.sync(before.cursor);
		expect(after.append).toBe(false);
		expect([...after.rows].filter(e=>e.kind==='usage').map(e=>[e.id,e.attempt,e.total])).toEqual([['usage:1',1,3],['usage:4',2,7]]);
		const revision = service.snapshot().revision;
		expect(await service.rebuild()).toBe(true);
		expect(service.snapshot()).toMatchObject({known:2,total:10,revision});
		await service.stop();
		const alias = join(dir,'archive');
		mkdirSync(alias);
		writeFileSync(join(alias,'session.v4.jsonl'),readFileSync(file,'utf8').split('\n').slice(0,4).join('\n')+'\n');
		service = startMonitor(path,discover(home));
		await service.refresh();
		expect(service.snapshot()).toMatchObject({status:'active',known:2,total:10});
		expect(await service.rebuild()).toBe(true);
		expect(service.snapshot()).toMatchObject({known:2,total:10});
	} finally { await service.stop(); }
});

test("Gemini updates the same message in its append log without blocking subsequent messages", async () => {
	const {home,path} = setup();
	const dir = join(home,'.gemini','tmp','project','chats');
	mkdirSync(dir,{recursive:true});
	const file = join(dir,'session-demo.jsonl');
	const timestamp = 1700000000000;
	const line = (id:string,total:number) => JSON.stringify({id,type:'gemini',timestamp,tokens:{total}})+'\n';
	const original = JSON.stringify({sessionId:'s',startTime:timestamp})+'\n'+line('a',2);
	writeFileSync(file,original);
	let service = startMonitor(path,discover(home));
	try {
		await service.refresh();
		expect(service.snapshot().total).toBe(2);
		appendFileSync(file,line('a',5)+line('b',4));
		await service.refresh();
		expect(service.snapshot()).toMatchObject({status:'active',known:2,total:9});
		const revision = service.snapshot().revision;
		expect(await service.rebuild()).toBe(true);
		expect(service.snapshot()).toMatchObject({revision,known:2,total:9});
		await service.stop();
		writeFileSync(join(dir,'session-old.jsonl'),original+line('c',1));
		service = startMonitor(path,discover(home));
		await service.refresh();
		expect(service.snapshot()).toMatchObject({status:'active',known:3,total:10});
		appendFileSync(file,line('a',3));
		await service.refresh();
		expect(service.snapshot()).toMatchObject({status:'active',known:3,total:8});
		expect(await service.rebuild()).toBe(true);
		expect(service.snapshot().total).toBe(8);
	} finally { await service.stop(); }
});

test('Antigravity CLI follows the latest execution step across same-step changes and a restart without charging it', async () => {
	const {home,path} = setup();
	const dir = join(home,'.gemini','antigravity-cli','conversations');
	mkdirSync(dir,{recursive:true});
	const session = '11111111-1111-4111-8111-111111111111';
	const db = new Database(join(dir,session+'.db'));
	db.exec('CREATE TABLE steps(idx INTEGER PRIMARY KEY, step_type INTEGER, status INTEGER, metadata BLOB)');
	const stamp = [8,128,195,187,194,6];
	const step = (idx:number,status:number,extra:number[]=[]) => db.run('INSERT OR REPLACE INTO steps VALUES (?,15,?,?)',
		[idx,status,Buffer.from([10,stamp.length,...stamp,...extra])]);
	step(1,3,[74,2,16,12]);
	step(2,2,[74,2,16,99]);
	let service = startMonitor(path,discover(home));
	const config = {perMinute:10,spike:2,book:new Map()};
	const held: [string,string,string][] = [['antigravity','default',session]];
	const today = (owners=held) => service.today(1750000000000,config,false,owners).overview.totals;
	try {
		await service.refresh();
		expect(today()).toMatchObject({active:1,total:12,requests:1});
		expect(today([])).toMatchObject({active:0,total:12});
		await service.stop();
		service = startMonitor(path,discover(home));
		await service.refresh();
		expect(today()).toMatchObject({active:1,total:12});
		for (const [status,active] of [[9,0],[8,1],[7,0],[2,1],[12,0],[11,0],[1,0],[6,0],[3,0]]) {
			step(3,status);
			expect(await service.rebuild()).toBe(true);
			expect(today()).toMatchObject({active,total:12,requests:1});
		}
		step(4,2,[66,stamp.length,...stamp]);
		await service.rebuild();
		expect(today().active).toBe(0);
	} finally { await service.stop(); db.close(); }
});

test('Claude terminal error completes an earlier fragment and survives restart and archive replay',async()=>{
	const {home,path,file,source}=setup();
	const fragment=JSON.parse(entry(1)), failure=JSON.parse(entry(1));
	delete fragment.message.usage;
	fragment.timestamp=new Date(1700000000000).toISOString();
	failure.message.stop_reason='error';
	writeFileSync(file,JSON.stringify(fragment)+'\n');
	let service=startMonitor(path,discover(home));
	try {
		await service.refresh();
		appendFileSync(file,JSON.stringify(failure)+'\n'+entry(2)+'\n');
		await service.refresh();
		const check=()=>{
			expect(service.snapshot()).toMatchObject({status:'active',known:2,total:9});
			expect(service.overview(0,1800000000000).totals).toMatchObject({requests:2,errorCount:1,total:9});
		};
		check();
		await service.stop();
		writeFileSync(join(source,'archive.jsonl'),readFileSync(file));
		service=startMonitor(path,discover(home));
		await service.refresh();check();
		await service.rebuild();check();
	} finally {await service.stop();}
});

test('Claude reclassifies an old stop_reason error in place without duplicating its charge', async () => {
	const {home,path,file} = setup();
	const row = JSON.parse(entry(4));
	writeFileSync(file,JSON.stringify(row)+'\n');
	const service = startMonitor(path,discover(home));
	try {
		await service.refresh();
		row.message.stop_reason = 'error';
		writeFileSync(file,JSON.stringify(row)+'\n');
		expect(await service.rebuild()).toBe(true);
		expect(service.overview(0,1800000000000).totals).toMatchObject({requests:1,errorCount:1,failed:1,total:7});
	} finally { await service.stop(); }
});

test('OMP backfill never advances the transcript cutoff, including after restart and index errors', async () => {
	const {home,path} = setup();
	const dir = join(home,'.omp','agent','sessions');
	mkdirSync(dir,{recursive:true});
	const time = 1700000000000;
	writeFileSync(join(dir,'live.jsonl'),[{type:'session',id:'live',timestamp:time},
		{type:'message',timestamp:time+100,id:'original',message:{role:'assistant',usage:{input:3,output:2}}}]
		.map(row=>JSON.stringify(row)+'\n').join(''));
	const db = new Database(join(home,'.omp','stats.db'));
	db.exec(`CREATE TABLE messages(session_file TEXT,entry_id TEXT,timestamp INTEGER,input_tokens INTEGER,output_tokens INTEGER,
		stop_reason TEXT,UNIQUE(session_file,entry_id))`);
	const add = (id:string,offset:number,reason='stop') => db.run('INSERT INTO messages VALUES (?,?,?,1,2,?)',['live.jsonl',id,time+offset,reason]);
	let service = startMonitor(path,discover(home));
	try {
		add('old',20); add('failed',10,'error'); add('alias',100);
		await service.refresh();
		expect(service.snapshot()).toMatchObject({known:3,total:11});
		await service.stop();
		add('late',50);
		service = startMonitor(path,discover(home));
		await service.refresh();
		expect(service.snapshot()).toMatchObject({known:4,total:14});
		expect(await service.rebuild()).toBe(true);
		expect(service.events().filter(e=>e.kind==='usage').map(e=>e.id).sort()).toEqual(['failed','late','old','original']);
		expect(service.overview(time,time+200).totals).toMatchObject({total:14,requests:4,errorCount:1});
	} finally { db.close(); await service.stop(); }
});

test('OpenCode reconciles streaming, settled and failed messages without blocking adjacent calls', async () => {
	const {home,path} = setup();
	const dir = join(home,'.local','share','opencode');
	mkdirSync(dir,{recursive:true});
	const db = new Database(join(dir,'opencode.db'));
	db.exec('CREATE TABLE message(id TEXT PRIMARY KEY,session_id TEXT,data TEXT)');
	const created = 1700000000000;
	const put = (id:string,output:number,final:object={}) => db.run('INSERT OR REPLACE INTO message VALUES (?,?,?)',
		[id,'session',JSON.stringify({role:'assistant',time:{created},tokens:{input:1,output},...final})]);
	let service = startMonitor(path,discover(home));
	try {
		put('a',1); put('b',2);
		await service.refresh();
		expect(service.snapshot()).toMatchObject({known:2,total:5});
		put('a',3);
		await service.refresh();
		expect(service.snapshot()).toMatchObject({known:2,total:7});
		await service.stop();
		put('a',5,{time:{created,completed:created+10}}); put('b',4,{error:{status:429}}); put('c',2);
		service = startMonitor(path,discover(home));
		await service.refresh();
		expect(service.snapshot()).toMatchObject({status:'active',known:3,total:14});
		expect(service.events().find(row=>row.id==='b')).toMatchObject({kind:'error',errorClass:'限流'});
		expect(service.overview(created,created+1).totals).toMatchObject({requests:3,errorCount:1,total:14});
		put('a',2);
		expect(await service.rebuild()).toBe(true);
		expect(service.snapshot()).toMatchObject({known:3,total:14});
	} finally { db.close(); await service.stop(); }
});

test('Claude adds late cache writes to a measured response once across restart and replay', async () => {
	const {home,path,file} = setup();
	const row = JSON.parse(entry(2));
	delete row.message.usage.cache_creation_input_tokens;
	writeFileSync(file,JSON.stringify({...row,costUSD:0.1})+'\n');
	let service = startMonitor(path,discover(home));
	try {
		await service.refresh();
		expect(service.snapshot().total).toBe(5);
		row.message.usage.cache_creation_input_tokens = 7;
		appendFileSync(file,JSON.stringify(row)+'\n');
		await service.refresh();
		expect(service.events()).toMatchObject([{total:12,amount:0.1,cacheWrite:7}]);
		await service.stop();
		service = startMonitor(path,discover(home));
		expect(await service.rebuild()).toBe(true);
		expect(service.snapshot()).toMatchObject({known:1,total:12});
	} finally { await service.stop(); }
});
test("omp keeps historical sessions that exist only in stats.db while preferring live logs", async () => {
	const { home, path } = setup();
	const dir = join(home, ".omp", "agent", "sessions");
	mkdirSync(dir, { recursive: true });
	const timestamp = 1700000000000;
	writeFileSync(join(dir, "current.jsonl"), [
		{ type: "session", id: "current", timestamp },
		{ type: "message", id: "1", timestamp, message: { role: "assistant", usage: { input: 3, output: 2 } } },
	].map(row => JSON.stringify(row) + "\n").join(""));
	const db = new Database(join(home, ".omp", "stats.db"));
	db.exec(`CREATE TABLE messages (session_file TEXT, entry_id TEXT, timestamp INTEGER, input_tokens INTEGER, output_tokens INTEGER, total_tokens INTEGER);
		INSERT INTO messages VALUES ('current.jsonl','index-id',${timestamp},3,2,5), ('old.jsonl','2',${timestamp},6,4,10),
		('current.jsonl','older',${timestamp-1000},2,2,4), ('only-header.jsonl','missing',${timestamp},2,1,3)`);
	writeFileSync(join(dir, "only-header.jsonl"), JSON.stringify({type:"session",id:"only-header",timestamp}) + "\n");
	db.close();
	const service = startMonitor(path, discover(home));
	try {
		await service.refresh();
		expect(service.snapshot()).toMatchObject({ known: 4, total: 22 });
		await service.rebuild();
		expect(service.snapshot()).toMatchObject({ known: 4, total: 22 });
	} finally { await service.stop(); }
});

test('omp late titled transcript reconciles only its own stats after restart and invalidates the panel cursor', async () => {
	const {home,path} = setup();
	const dir = join(home,'.omp','agent','sessions');
	mkdirSync(dir,{recursive:true});
	const file = join(dir,'named.jsonl'), time = 1700000000000;
	const db = new Database(join(home,'.omp','stats.db'));
	db.exec('CREATE TABLE messages(session_file TEXT,entry_id TEXT,timestamp INTEGER,input_tokens INTEGER,output_tokens INTEGER)');
	const add = (name:string,id:string,t:number) => db.run('INSERT INTO messages VALUES (?,?,?,3,2)',[name,id,t]);
	add(file.replaceAll('\\','/'),'same',time-1);
	add(file,'alias',time+1);
	add(file,'older',time-10);
	add(join(dir,'other','named.jsonl'),'other',time);
	let service = startMonitor(path,discover(home));
	try {
		await service.refresh();
		expect(service.snapshot()).toMatchObject({known:4,total:20});
		await service.stop();
		service = startMonitor(path,discover(home));
		await service.refresh();
		const before = service.sync();
		expect([...before.rows].filter(e=>e.kind==='usage')).toHaveLength(4);
		writeFileSync(file,[{type:'session',id:'actual',timestamp:time},
			{type:'message',id:'same',timestamp:time,message:{role:'assistant',usage:{input:3,output:2}}},
			{type:'message',id:'real',timestamp:time+1,message:{role:'assistant',usage:{input:3,output:2}}}]
			.map(row=>JSON.stringify(row)+'\n').join(''));
		await service.refresh();
		const after = service.sync(before.cursor);
		expect(after.append).toBe(false);
		expect([...after.rows].filter(e=>e.kind==='usage').map(e=>[e.session,e.id])).toEqual([
			['actual','older'],['actual','real'],['actual','same'],['named','other']]);
		add(file,'late',time-5);
		expect(await service.rebuild()).toBe(true);
		expect(service.snapshot()).toMatchObject({known:5,total:25});
	} finally { db.close(); await service.stop(); }
});

test('omp resolves a titled log by its exact path before stats backfill, including after restart', async () => {
	const {home,path} = setup();
	const dir = join(home,'.omp','agent','sessions');
	mkdirSync(dir,{recursive:true});
	const file = join(dir,'named.jsonl');
	const timestamp = 1700000000000;
	writeFileSync(join(dir,'changes.jsonl'),'{"type":"change"}\n');
	const line = (id:string) => JSON.stringify({type:'message',timestamp,id,message:{role:'assistant',usage:{input:4,output:2}}})+'\n';
	writeFileSync(file,'{"type":"title","title":"PRIVATE"}\n'+JSON.stringify({type:'session',id:'different',timestamp})+'\n'+line('a'));
	const db = new Database(join(home,'.omp','stats.db'));
	db.exec('CREATE TABLE messages(session_file TEXT,entry_id TEXT,timestamp INTEGER,input_tokens INTEGER,output_tokens INTEGER,duration REAL)');
	const insert = (name:string,id:string) => db.run('INSERT INTO messages VALUES (?,?,?,4,2,12.6)',[name,id,timestamp-100]);
	let service = startMonitor(path,discover(home));
	try {
		insert(file,'a');
		insert(join(dir,'other','named.jsonl'),'a');
		await service.refresh();
		expect(service.snapshot()).toMatchObject({status:'active',known:2,total:12});
		appendFileSync(file,line('b'));
		await service.refresh();
		await service.stop();
		insert(file.replaceAll('\\','/'),'b');
		service = startMonitor(path,discover(home));
		await service.refresh();
		expect(service.snapshot()).toMatchObject({status:'active',known:3,total:18});
		expect(await service.rebuild()).toBe(true);
		expect(service.snapshot().total).toBe(18);
	} finally { db.close(); await service.stop(); }
});

test('omp skips inherited measurements with shifted timestamps and retains genuine history across rebuild', async () => {
	const {home,path} = setup();
	const dir = join(home,'.omp','agent','sessions');
	mkdirSync(dir,{recursive:true});
	const time = 1700000000000;
	const child = join(dir,'branch.jsonl');
	const parent = join(dir,'base.jsonl');
	const line = (row:object) => JSON.stringify(row)+'\n';
	const usage = (id:string) => line({type:'message',id,timestamp:time,message:{role:'assistant',model:'m',provider:'p',
		usage:{input:3,output:2,cacheRead:5}}});
	writeFileSync(parent,line({type:'session',id:'parent',timestamp:time})+['copy','own','model','cache','parts','provider'].map(usage).join(''));
	writeFileSync(child,line({type:'session',id:'child',parentSessionId:'parent',timestamp:time+100}));
	const db = new Database(join(home,'.omp','stats.db'));
	db.exec(`CREATE TABLE messages(session_file TEXT,entry_id TEXT,timestamp INTEGER,input_tokens INTEGER,output_tokens INTEGER,
		cache_read_tokens INTEGER,cache_write_tokens INTEGER,total_tokens INTEGER,model TEXT,provider TEXT)`);
	for (const id of ['copy','own','model','cache','parts','provider','missing']) {
		db.run('INSERT INTO messages VALUES (?,?,?,?,?,?,?,?,?,?)',[child,id,time+(id==='own'?100:10),id==='parts'?2:3,
			id==='parts'?3:2,id==='cache'?0:5,id==='cache'?5:0,10,id==='model'?'other':'m',id==='provider'?'other':'p']);
	}
	db.close();
	const service = startMonitor(path,discover(home));
	try {
		await service.refresh();
		const revision = service.snapshot().revision;
		expect(service.snapshot()).toMatchObject({status:'active',known:12,total:120});
		expect(service.events().filter(e=>e.session==='child' && e.kind==='usage').map(e=>e.id))
			.toEqual(['cache','missing','model','own','parts','provider']);
		expect(await service.rebuild()).toBe(true);
		expect(service.snapshot()).toMatchObject({revision,total:120});
	} finally { await service.stop(); }
});

test('omp repairs provisional copies without requiring the original stats file and refreshes a live panel', async () => {
	const {home,path} = setup();
	const dir = join(home,'.omp','agent','sessions');
	mkdirSync(dir,{recursive:true});
	const time = 1700000000000;
	mkdirSync(join(home,'monitor'));
	const history = openHistory(path);
	const row = {session:'child',id:'copy',kind:'usage',time,total:5,input:3,output:2};
	const key = {tool:'omp',instance:'default',stream:'stats.db',generation:0};
	try {
		for (const instance of ['default','other']) history.record({...key,instance},{from:0,to:1,events:[row]},'old','');
		history.record({...key,stream:'child.jsonl'},{from:0,to:1,events:[{session:'child',id:'session',kind:'session',time:time+50,parent:'parent'}]},'old','');
	} finally { history.close(); }
	let service = startMonitor(path,discover(home));
	try {
		await service.refresh();
		const initial = service.sync();
		expect([...initial.rows].filter(e=>e.kind==='usage')).toHaveLength(2);
		writeFileSync(join(dir,'parent.jsonl'),[{type:'session',id:'parent',timestamp:time-10},
			{type:'message',id:'copy',timestamp:time-5,message:{role:'assistant',usage:{input:3,output:2}}}].map(r=>JSON.stringify(r)+'\n').join(''));
		await service.refresh();
		const corrected = service.sync(initial.cursor);
		expect(corrected.append).toBe(false);
		expect([...corrected.rows].filter(e=>e.kind==='usage').map(e=>[e.instance,e.session])).toEqual([['default','parent'],['other','child']]);
		await service.stop();
		service = startMonitor(path,discover(home));
		await service.refresh();
		expect(service.snapshot()).toMatchObject({known:2,total:10});
	} finally { await service.stop(); }
});

test("restored omp transcripts replace matching index usage once and preserve distinct calls", async () => {
	const {home,path} = setup();
	const dir = join(home,".omp","agent","sessions");
	mkdirSync(dir,{recursive:true});
	const timestamp = 1700000000000;
	const db = new Database(join(home,".omp","stats.db"));
	db.exec(`CREATE TABLE messages(session_file TEXT, entry_id TEXT, timestamp INTEGER, input_tokens INTEGER, output_tokens INTEGER, total_tokens INTEGER);
		INSERT INTO messages VALUES ('restored.jsonl','index-key',${timestamp},3,2,5)`);
	db.close();
	let service = startMonitor(path,discover(home));
	try {
		await service.refresh();
		expect(service.snapshot()).toMatchObject({known:1,total:5});
		await service.stop();
		service = startMonitor(path,discover(home));
		const message = {role:"assistant",model:"restored-model",usage:{input:3,output:2}};
		writeFileSync(join(dir,"restored.jsonl"), [{type:"session",id:"restored",timestamp},
			{type:"message",id:"original",timestamp,message}, {type:"message",id:"separate",timestamp,message}]
			.map(row => JSON.stringify(row)+"\n").join(""));
		await service.refresh();
		expect(service.snapshot()).toMatchObject({status:"active",known:2,total:10});
		expect(service.events().filter(row=>row.kind==="usage").map(row=>row.id).sort()).toEqual(["original","separate"]);
		expect(await service.rebuild()).toBe(true);
		expect(service.snapshot()).toMatchObject({known:2,total:10});
	} finally { await service.stop(); }
});

test("custom directories persist, refuse aliases and history overlap, failures stay local", async () => {
	const { home, path, source, file } = setup();
	const other = join(home, "另一个账号");
	mkdirSync(other);
	writeFileSync(file, "{broken}\n");
	writeFileSync(join(other, "two.jsonl"), entry(8) + "\n");
	let service = startMonitor(path, discover(home));
	try {
		await service.refresh();
		expect(await service.add("claude", source)).toBe(false);
		expect(await service.add("claude", home)).toBe(false);
		expect(await service.add("claude", other)).toBe(true);
		expect(await service.add("claude", join(other, "."))).toBe(false);
		const reports = service.snapshot().sources.filter(s => s.tool === "claude");
		expect(reports.some(s => s.status === "failed")).toBe(true);
		const instance = reports.find(s => s.custom)!;
		expect(instance.lastSuccess).toBeGreaterThan(0);
		await service.stop();
		service = startMonitor(path, discover(home));
		await service.refresh();
		expect(service.snapshot().sources.some(s => s.instance === instance.instance)).toBe(true);
		expect(await service.remove("claude", instance.instance)).toBe(true);
		expect(service.snapshot().sources.some(s => s.instance === instance.instance)).toBe(false);
		expect(service.events().filter(e => e.kind === "usage").map(e => e.total)).toEqual([11]);
	} finally { await service.stop(); }
});
