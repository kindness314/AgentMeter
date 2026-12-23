import { test, expect, spyOn } from "bun:test";
import { Database } from "bun:sqlite";
import { desktopWatches } from "./watch";
import { discover } from "./discovery";
import { mkdirSync, mkdtempSync, writeFileSync, appendFileSync, readFileSync, readdirSync, rmSync } from "node:fs";
import { resolve } from "node:path";
import { startMonitor } from "./service";
import { fixtureSource } from "./testing/fixture";
import { openHistory } from "./history";
import { attentionHealth } from './signals';
import { FileOwners } from './occupancy';

mkdirSync(".tmp", { recursive: true });
test('a log replaced after decoding is collected from its own header on ordinary refresh', async () => {
	const home = mkdtempSync(resolve('.tmp/desktop-rotate-'));
	const root = resolve(home,'.pi/agent/sessions'), file = resolve(root,'live.jsonl');
	mkdirSync(root,{recursive:true});
	const timestamp = 1700000000000;
	const header = (id:string) => JSON.stringify({type:'session',id,timestamp})+'\n';
	const usage = (id:string) => JSON.stringify({type:'message',id,timestamp,message:{role:'assistant',usage:{input:3,output:1}}})+'\n';
	writeFileSync(file,header('old')+usage('one'));
	const catalog = discover(home), reader = catalog.readers[0], read = reader.read;
	reader.read = async input => {
		const batch = await read(input);
		reader.read = read;
		writeFileSync(file,header('new')+usage('one')+usage('two'));
		return batch;
	};
	const service = startMonitor(resolve(home,'db/history.db'),catalog);
	try {
		await service.refresh();
		await service.refresh();
		expect([...service.sync().rows].filter(e=>e.kind==='usage' && e.session==='new').map(e=>e.id).sort()).toEqual(['one','two']);
	} finally { await service.stop(); rmSync(home,{recursive:true}); }
});

test('a live append during collection preserves the original log boundary', async () => {
	const home = mkdtempSync(resolve('.tmp/desktop-append-'));
	const root = resolve(home,'.pi/agent/sessions'), file = resolve(root,'live.jsonl');
	mkdirSync(root,{recursive:true});
	const timestamp = 1700000000000;
	const row = (id:string) => JSON.stringify({type:'message',id,timestamp,message:{role:'assistant',usage:{input:1,output:1}}})+'\n';
	writeFileSync(file,JSON.stringify({type:'session',id:'s',timestamp})+'\n'+row('one'));
	const catalog = discover(home), reader = catalog.readers[0], read = reader.read;
	reader.read = input => {
		reader.read = read;
		appendFileSync(file,row('two'));
		return read(input);
	};
	const service = startMonitor(resolve(home,'db/history.db'),catalog);
	try {
		await service.refresh();
		expect(service.snapshot().known).toBe(1);
		await service.refresh();
		expect(service.snapshot().known).toBe(2);
	} finally { await service.stop(); rmSync(home,{recursive:true}); }
});

test('dsh resumes unchanged lower logs after the higher generation disappears, including compressed peers', async () => {
	const home = mkdtempSync(resolve('.tmp/desktop-dsh-'));
	const root = resolve(home,'.dsh/sessions/demo'), high = resolve(root,'session.v4.jsonl.zstd');
	mkdirSync(root,{recursive:true});
	const time = 1700000000000;
	const log = (version:number,seq:number) => JSON.stringify({type:'session',id:'s',version,createdAt:time})+'\n'+
		JSON.stringify({type:'assistant/message',seq,time:time+seq,data:{turn:seq,step:1,usage:{inputTokens:seq,outputTokens:1}}})+'\n';
	writeFileSync(high,Bun.zstdCompressSync(log(4,3)));
	writeFileSync(resolve(root,'session.v3.jsonl'),log(3,1));
	writeFileSync(resolve(root,'session.v3.jsonl.zstd'),Bun.zstdCompressSync(log(3,2)));
	const service = startMonitor(resolve(home,'db/history.db'),discover(home));
	try {
		await service.refresh();
		expect(service.snapshot()).toMatchObject({known:1,total:4});
		rmSync(high);
		await service.refresh();
		expect(service.snapshot()).toMatchObject({known:3,total:9});
	} finally { await service.stop(); rmSync(home,{recursive:true}); }
});

test('an unchanged transcript backfills compression markers once, then appends without recounting usage', async () => {
	const home = mkdtempSync(resolve('.tmp/desktop-context-'));
	const root = resolve(home,'.pi/agent/sessions'), file = resolve(root,'sample.jsonl'), path = resolve(home,'db/history.db');
	mkdirSync(root,{recursive:true});
	const time = 1700000000000;
	const marker = (n:number) => JSON.stringify({type:'compaction',id:`c${n}`,timestamp:time+n,summary:'PRIVATE_SUMMARY'})+'\n';
	writeFileSync(file,JSON.stringify({type:'session',id:'ctx',timestamp:time})+'\n'+
		JSON.stringify({type:'message',id:'a',timestamp:time+1,message:{role:'assistant',usage:{input:3,output:1}}})+'\n'+marker(2));
	let monitor = startMonitor(path,discover(home));
	try {
		await monitor.refresh();
		await monitor.stop();
		const db = new Database(path);
		try { db.exec("DELETE FROM events WHERE kind='compaction'; UPDATE checkpoints SET stamp='v5/' || substr(stamp,instr(stamp,'/')+1) WHERE tool='pi'"); }
		finally { db.close(); }
		monitor = startMonitor(path,discover(home));
		await monitor.refresh();
		const markers = () => monitor.events().filter(e=>e.kind==='compaction').map(e=>e.time).sort();
		expect(markers()).toEqual([time+2]);
		await monitor.refresh();
		expect(monitor.snapshot().sources.find(s=>s.tool==='pi')?.filesSkipped).toBe(1);
		appendFileSync(file,marker(3));
		await monitor.refresh();
		expect(markers()).toEqual([time+2,time+3]);
		expect(monitor.snapshot()).toMatchObject({known:1,total:4});
		expect(JSON.stringify(monitor.events())).not.toContain('PRIVATE_SUMMARY');
	} finally { await monitor.stop(); rmSync(home,{recursive:true}); }
});

test('Codex quotas survive restart and one-time checkpoint replay without changing usage', async () => {
	const root = mkdtempSync(resolve('.tmp/service-')), path = `${root}/db/history.db`;
	const entries = ['one','two'].map(instance=>({tool:'codex',instance,root:resolve(root,instance)}));
	const catalog = {readers:discover(root).readers,defaults:async()=>entries};
	const now = Math.floor(Date.now()/1000), time = (now-60)*1000;
	const row = (used_percent:number,timestamp=time) => JSON.stringify({timestamp,type:'event_msg',payload:{type:'token_count',
		rate_limits:{limit_id:'codex',primary:{used_percent,window_minutes:300,resets_at:now+120}}}})+'\n';
	for (const [i,entry] of entries.entries()) {
		mkdirSync(entry.root);
		writeFileSync(`${entry.root}/log.jsonl`,JSON.stringify({timestamp:time-10,type:'session_meta',payload:{id:'same'}})+'\n'+row(i));
	}
	let monitor = startMonitor(path,catalog);
	try {
		await monitor.refresh();
		const {count,total} = monitor.snapshot();
		expect(total).toBeNull();
		expect(monitor.events().map(e=>e.kind)).toEqual(['session','session']);
		await monitor.stop();
		const db = new Database(path);
		try { db.exec("DROP TABLE quota_snapshots; UPDATE checkpoints SET stamp=replace(stamp,'q/','/')"); }
		finally { db.close(); }
		monitor = startMonitor(path,catalog);
		await monitor.refresh();
		expect(monitor.snapshot().sources.map(s=>s.filesRead)).toEqual([1,1]);
		await monitor.refresh();
		expect(monitor.snapshot().sources.map(s=>s.filesSkipped)).toEqual([1,1]);
		appendFileSync(`${entries[0].root}/log.jsonl`,row(42,time+1));
		await monitor.refresh();
		appendFileSync(`${entries[0].root}/log.jsonl`,row(99,time-1));
		await monitor.refresh();
		expect(monitor.snapshot()).toMatchObject({count,total});
		await monitor.stop();
		monitor = startMonitor(path,catalog);
		expect(monitor.quotas()).toEqual(entries.map(({instance},i)=>({tool:'codex',instance,limitId:'codex',time:i?time:time+1,
			primary:{usedPercent:i?1:42,windowMinutes:300,resetAt:(now+120)*1000}})));
	} finally { await monitor.stop(); rmSync(root,{recursive:true}); }
});

test("read-only rows, partial tail, stop in flight and restart without source", async () => {
	const root = mkdtempSync(resolve(".tmp/service-"));
	const dir = `${root}/input`;
	mkdirSync(dir);
	const file = `${dir}/rows`;
	const path = `${root}/history/data.db`;
	writeFileSync(`${dir}/config.yml`, "FORBIDDEN");
	writeFileSync(file, "12\nnull\n0");
	const source = fixtureSource(dir);
	const service = startMonitor(path, source);
	try {
		await service.refresh();
		expect(service.snapshot()).toMatchObject({ status: "active", count: 2, known: 1, total: 12 });
		appendFileSync(file, "\n");
		const reading = Promise.withResolvers<void>();
		const resume = Promise.withResolvers<void>();
		const reader = source.readers[0];
		const read = reader.read;
		reader.read = async input => {
			reading.resolve();
			await resume.promise;
			return read(input);
		};
		const pending = service.refresh();
		await reading.promise;
		const first = service.stop();
		resume.resolve();
		await Promise.all([pending, first, service.stop()]);
		expect(readdirSync(dir).sort()).toEqual(["config.yml", "rows"]);
		expect(readFileSync(file, "utf8")).toBe("12\nnull\n0\n");
		expect(readFileSync(`${dir}/config.yml`, "utf8")).toBe("FORBIDDEN");
		expect(source.opened).toEqual(["rows", "rows"]);
		rmSync(dir, { recursive: true });
		const reopened = startMonitor(path, source);
		await reopened.refresh();
		expect(reopened.snapshot()).toMatchObject({ status: "empty", count: 3, known: 2, total: 12 });
		await reopened.stop();
		const history = openHistory(path);
		expect(history.checkpoint({ tool: "codex", instance: "i1", stream: resolve(file), generation: 0 })?.offset).toBe(3);
		history.close();
	} finally {
		await service.stop();
		rmSync(root, { recursive: true });
	}
});

test('Antigravity history browsing does not count as occupancy and a truncated WAL clears prior ownership', () => {
	const owners = new FileOwners();
	const log = {file:'db',session:'live',priority:100,walSize:4152};
	const idle = {file:'idle',session:'idle',priority:100,walSize:0};
	const partial = {...idle,file:'partial',walSize:32};
	expect(owners.order([idle,log,partial],0)).toEqual([log]);
	owners.record(log,true,0);
	expect([...owners.sessions()]).toEqual(['live']);
	owners.order([{...log,walSize:0},idle],3500);
	expect([...owners.sessions()]).toEqual([]);
	owners.record(log,true,7000);
	owners.order([],10500);
	expect([...owners.sessions()]).toEqual([]);
});

test('incremental refresh rechecks stale owners without a directory sweep',()=>{
	const owners=new FileOwners();
	owners.record({file:'closed',session:'a',priority:0},true,0);
	owners.record({file:'open',session:'b',priority:0},true,0);
	owners.record({file:'fresh',session:'c',priority:0},true,9500);
	const checked:string[]=[];
	owners.refresh(10000,file=>{checked.push(file);return file==='open';});
	expect(checked).toEqual(['closed','open']);
	expect([...owners.sessions()]).toEqual(['b','c']);
	owners.refresh(10500,()=>false);
	expect([...owners.sessions()]).toEqual(['b','c']);
});

test('two open log paths for the same session count once until both close', () => {
	const owners = new FileOwners();
	const a = {file:'old',session:'resumed',priority:1}, b = {...a,file:'new'};
	owners.record(a,true,0);
	owners.record(b,true,0);
	expect([...owners.sessions()]).toEqual(['resumed']);
	owners.record(a,false,1000);
	expect([...owners.sessions()]).toEqual(['resumed']);
	owners.record(b,false,2000);
	expect([...owners.sessions()]).toEqual([]);
});

test('old files get checked even while recent logs stay open, and unchecked occupancy expires', () => {
	const owners = new FileOwners();
	const files = Array.from({length:14},(_,i)=>({file:String(i),session:String(i),priority:100-i}));
	const seen = new Set<string>();
	for (let round=0;round<14;round++) {
		const stamp = round*3500;
		const batch = owners.order(files,stamp).slice(0,4);
		if (!round) expect(batch[0].session).toBe('0');
		for (const entry of batch) {
			seen.add(entry.file);
			owners.record(entry,entry.session==='0',stamp);
		}
		expect([...owners.sessions()]).toEqual(['0']);
	}
	expect(seen.size).toBe(files.length);
	owners.order(files,90000);
	expect([...owners.sessions()]).toEqual([]);
});

test('a saved OMP question without a current lease needs verification even while other sessions write', async () => {
	const session = '12345678-1234-4567-890a-123456789abc', time = Date.now();
	const file = {tool:'omp',instance:'default',session,time,stream:import.meta.path};
	const report = {tool:'omp',instance:'default',status:'active' as const,lastSuccess:time,root:import.meta.dir,custom:false,error:null,capabilities:[]};
	expect(await attentionHealth([file],[report],undefined,[])).toEqual([['omp','default',session]]);
	expect(await attentionHealth([file],[report],undefined,[['omp','default',session]])).toEqual([]);
});

test('Claude permission appears without a transcript, ignores menus and separates lost evidence from exit', async () => {
	const home = mkdtempSync(resolve('.tmp/claude-live-'));
	const dir = resolve(home,'.claude/sessions');
	mkdirSync(dir,{recursive:true});
	const service = startMonitor(resolve(home,'db/history.db'),discover(home));
	const now = Date.now()-100;
	const status = (pid:number,waitingFor:string,t:number) => writeFileSync(resolve(dir,`${pid}.json`),JSON.stringify({
		pid,sessionId:'live-s',status:'waiting',waitingFor,statusUpdatedAt:now+t,cwd:'PRIVATE'}));
	const read = () => service.overview(now,now+10000).totals;
	try {
		status(process.pid,'dialog open',1); await service.refresh(); expect(read().waiting).toBe(0);
		expect(service.snapshot().occupied).toEqual([['claude','default','live-s']]);
		status(process.pid,'permission prompt',2); await service.refresh(); expect(read().waiting).toBe(1);
		expect(JSON.stringify(service.events())).not.toContain('PRIVATE');
		await service.refresh(); expect(read().waiting).toBe(1);
		status(process.pid,'input needed',3); await service.refresh(); expect(read().waiting).toBe(1);
		rmSync(resolve(dir,`${process.pid}.json`));
		await service.refresh(); expect(service.snapshot().uncertain).toEqual([['claude','default','live-s']]);
		expect(service.snapshot().occupied).toEqual([]);
		status(2147483647,'permission prompt',4); await service.refresh();
		expect(read()).toMatchObject({waiting:0,exited:1});
	} finally {await service.stop();rmSync(home,{recursive:true});}
});

test('a reused Claude PID cannot reaffirm a previous session across restart', async () => {
	const home = mkdtempSync(resolve('.tmp/claude-reuse-'));
	const dir = resolve(home,'.claude/sessions'), db = resolve(home,'db/history.db');
	mkdirSync(dir,{recursive:true});
	let service = startMonitor(db,discover(home));
	const statusUpdatedAt = Date.now()-86401000;
	const status = (sessionId:string) => writeFileSync(resolve(dir,`${process.pid}.json`),JSON.stringify({
		pid:process.pid,sessionId,status:'waiting',waitingFor:'permission prompt',statusUpdatedAt}));
	try {
		status('first'); await service.refresh(); expect(service.snapshot().uncertain).toEqual([]);
		status('second'); await service.refresh();
		expect(service.snapshot().uncertain).toEqual([['claude','default','first']]);
		await service.stop(); service = startMonitor(db,discover(home)); await service.refresh();
		expect(service.snapshot().uncertain).toEqual([['claude','default','first']]);
	} finally { await service.stop(); rmSync(home,{recursive:true}); }
});

test('Codex same-name approvals survive duplicate, unrelated and ambiguous completions', () => {
	const home = mkdtempSync(resolve('.tmp/codex-parallel-'));
	const {observe} = require('../../scripts/monitor-codex-hook.cjs');
	const file = resolve(home,'.omp-see/codex/session-parallel.json');
	function send(hook_event_name:string,ids = {}) {
		observe({session_id:'parallel',turn_id:'t',tool_name:'PRIVATE-tool',hook_event_name,...ids},home);
		const saved = readFileSync(file,'utf8');
		expect(saved).not.toContain('PRIVATE');
		return JSON.parse(saved).status;
	}
	try {
		send('PermissionRequest',{tool_use_id:'PRIVATE-a'});
		send('PermissionRequest',{call_id:'PRIVATE-b'});
		expect(send('PostToolUse',{call_id:'PRIVATE-a'})).toBe('waiting');
		expect(send('PostToolUse',{call_id:'PRIVATE-a'})).toBe('waiting');
		expect(send('PostToolUse',{call_id:'PRIVATE-other'})).toBe('waiting');
		expect(send('PostToolUse')).toBe('waiting');
		expect(send('PostToolUse',{tool_use_id:'PRIVATE-b'})).toBe('active');
		send('PermissionRequest'); send('PermissionRequest');
		expect(send('PostToolUse')).toBe('waiting');
		expect(send('PostToolUse')).toBe('waiting');
		expect(send('Stop')).toBe('completed');
	} finally { rmSync(home,{recursive:true}); }
});

test('Codex hook preserves parallel requests, ignores unrelated results and never saves tool inputs', async () => {
	const home = mkdtempSync(resolve('.tmp/codex-live-'));
	const service = startMonitor(resolve(home,'db/history.db'),discover(home));
	const {observe} = require('../../scripts/monitor-codex-hook.cjs');
	const send = async (hook_event_name:string,tool_name:string) => {
		observe({session_id:'test-session',hook_event_name,turn_id:'turn',tool_name,tool_input:{command:'PRIVATE'}},home);
		await service.refresh();
		return service.overview(0,Date.now()+10000).totals.waiting;
	};
	try {
		expect(await send('PermissionRequest','Bash')).toBe(1);
		expect(await send('PermissionRequest','apply_patch')).toBe(1);
		expect(await send('PostToolUse','Bash')).toBe(1);
		expect(await send('PostToolUse','read')).toBe(1);
		expect(await send('PostToolUse','apply_patch')).toBe(0);
		expect(await send('PermissionRequest','Bash')).toBe(1);
		expect(await send('SessionEnd','')).toBe(0);
		expect(readFileSync(resolve(home,'.omp-see/codex/session-test-session.json'),'utf8')).not.toContain('PRIVATE');
	} finally {await service.stop();rmSync(home,{recursive:true});}
});

test('a silent older question is still reachable, and removing only one source leaves its peer live', async () => {
	const home = mkdtempSync(resolve('.tmp/attention-health-'));
	const service = startMonitor(resolve(home,'db/history.db'),discover(home));
	const root = resolve(home,'custom'), dir=resolve(home,'.pi/agent/sessions');
	const now = Date.now();
	function question(folder:string,id:string,timestamp:number) {
		mkdirSync(folder,{recursive:true});
		writeFileSync(resolve(folder,id+'.jsonl'),[{type:'session',id,timestamp},{type:'message',id:'q',timestamp,
			message:{role:'assistant',content:[{type:'toolCall',id:'q',name:'ask'}]}}].map(row=>JSON.stringify(row)+'\n').join(''));
	}
	try {
		question(dir,'old',now-86401000); question(dir,'recent',now); question(root,'recent',now);
		expect(await service.add('pi',root)).toBe(true);
		const custom=service.snapshot().sources.find(r=>r.tool==='pi' && r.custom)!;
		expect(service.snapshot().uncertain).toEqual([['pi','default','old']]);
		expect(await service.remove('pi',custom.instance)).toBe(true);
		expect(service.snapshot().uncertain?.sort()).toEqual([['pi','default','old'],['pi',custom.instance,'recent']].sort());
		expect(service.overview(0,now+100).totals.waiting).toBe(3);
	} finally {await service.stop();rmSync(home,{recursive:true});}
});

test('disappearing individual transcripts move to uncertain and return without new usage', async () => {
	const home = mkdtempSync(resolve('.tmp/attention-'));
	const dir = resolve(home,'.pi/agent/sessions'); mkdirSync(dir,{recursive:true});
	const file = resolve(dir,'a.jsonl'), timestamp = Date.now();
	const rows = [{type:'session',id:'a',timestamp},{type:'message',id:'q',timestamp,message:{role:'assistant',content:[{type:'toolCall',id:'q',name:'ask'}]}}].map(r=>JSON.stringify(r)+'\n').join('');
	writeFileSync(file,rows); writeFileSync(resolve(dir,'b.jsonl'),JSON.stringify({type:'session',id:'b',timestamp})+'\n');
	const db = resolve(home,'db/history.db'), copy = resolve(dir,'copy.jsonl');
	let service = startMonitor(db,discover(home));
	try {
		await service.refresh(); expect(service.snapshot().uncertain).toEqual([]);
		rmSync(file); await service.refresh(); expect(service.snapshot().uncertain).toEqual([['pi','default','a']]);
		await service.stop();
		const legacy = new Database(db);
		try {
			legacy.exec(`ALTER TABLE waiting_files RENAME TO saved;
				CREATE TABLE waiting_files (tool TEXT,instance TEXT,session TEXT,id TEXT,stream TEXT NOT NULL,
				PRIMARY KEY(tool,instance,session,id)) STRICT, WITHOUT ROWID;
				INSERT INTO waiting_files SELECT * FROM saved; DROP TABLE saved`);
		} finally { legacy.close(); }
		service = startMonitor(db,discover(home)); await service.refresh();
		expect(service.snapshot().uncertain).toEqual([['pi','default','a']]);
		writeFileSync(copy,rows); await service.rescan('pi','default'); expect(service.snapshot().uncertain).toEqual([]);
		writeFileSync(file,rows); await service.refresh(); expect(service.snapshot().uncertain).toEqual([]);
		await service.stop(); service = startMonitor(db,discover(home)); await service.refresh();
		rmSync(copy); await service.refresh(); expect(service.snapshot().uncertain).toEqual([]);
		rmSync(file); await service.refresh(); expect(service.snapshot().uncertain).toEqual([['pi','default','a']]);
	} finally {await service.stop();rmSync(home,{recursive:true});}
});

test("Antigravity rereads a changed database once, preserving history on persistent contention", async () => {
	const root = mkdtempSync(resolve(".tmp/service-"));
	const file = `${root}/input.db`;
	writeFileSync(file,"1");
	let reads = 0;
	const service = startMonitor(`${root}/db/history.db`, {
		defaults: async () => [{tool:"antigravity",instance:"default",root:file}],
		readers: [{matches:()=>true, async read(input) {
			reads++;
			if (reads === 1) appendFileSync(file,"2");
			if (reads !== 2) throw Error("locked");
			return {next:input.size, events:[{kind:"usage",id:"a",session:"s",time:1700000000000,total:input.size}]};
		}}],
	});
	try {
		await service.refresh();
		expect(service.snapshot()).toMatchObject({status:"active",known:1,total:2});
		appendFileSync(file,"3");
		await service.refresh();
		expect(service.snapshot()).toMatchObject({status:"failed",known:1,total:2});
		expect(reads).toBe(4);
	} finally { await service.stop(); rmSync(root,{recursive:true}); }
});

test('offline rows survive interrupted catch-up and older independent sources are published first',async()=>{
	const root=mkdtempSync(resolve('.tmp/service-')), path=resolve(root,'history/data.db');
	const entries=['omp','codex'].map(tool=>({tool,instance:'default',root:resolve(root,tool)}));
	for(const entry of entries){mkdirSync(entry.root);writeFileSync(resolve(entry.root,'rows'),'1\n');}
	const catalog=fixtureSource(root);
	catalog.defaults=async()=>entries;
	const start=()=>startMonitor(path,catalog,()=>{},()=>{},desktopWatches(()=>{}).listen);
	const seed=start();
	try {await seed.refresh();} finally {await seed.stop();}
	const db=openHistory(path);
	try {db.markSuccess(entries[0],200);db.markSuccess(entries[1],100);} finally {db.close();}
	for(const entry of entries) appendFileSync(resolve(entry.root,'rows'),'7\n');
	const reader=catalog.readers[0], original=reader.read;
	const pause=Promise.withResolvers<void>(),resume=Promise.withResolvers<void>(),order:string[]=[];
	reader.read=async input=>{order.push(input.tool);if(order.length===2){pause.resolve();await resume.promise;}return original(input);};
	const service=start();
	try {
		const scan=service.refresh();await pause.promise;
		expect(order).toEqual(['codex','omp']);
		expect(service.snapshot()).toMatchObject({status:'scanning',total:9,catchup:{tool:'omp',done:0,total:1}});
		const stop=service.stop();resume.resolve();await Promise.all([scan,stop]);
		const saved=openHistory(path);
		try {expect(saved.lastSuccess(entries[0])).toBe(200);} finally {saved.close();}
		const next=start();
		try {
			await next.refresh();await next.refresh();
			expect(next.snapshot()).toMatchObject({status:'active',known:4,total:16});
			expect(next.snapshot().sources.map(r=>r.tool)).toEqual(['omp','codex']);
		} finally {await next.stop();}
	} finally {resume.resolve();await service.stop();rmSync(root,{recursive:true});}
});

test('desktop restart exposes saved history while the first source is still being checked', async () => {
	const root = mkdtempSync(resolve('.tmp/service-'));
	const dir = resolve(root,'input'), path = resolve(root,'history/data.db');
	mkdirSync(dir);
	writeFileSync(resolve(dir,'rows'),'12\n');
	const source = fixtureSource(dir);
	const paused = Promise.withResolvers<void>(), resume = Promise.withResolvers<void>();
	let service = startMonitor(path,source);
	try {
		await service.refresh();
		await service.stop();
		appendFileSync(resolve(dir,'rows'),'8\n');
		const reader = source.readers[0], read = reader.read;
		reader.read = async input => { paused.resolve(); await resume.promise; return read(input); };
		let readable = false, published = 0;
		service = startMonitor(path,source,()=>{ readable=true; },()=>{ published++; },desktopWatches(()=>{}).listen);
		const initial = service.refresh();
		await paused.promise;
		expect(readable).toBe(true);
		expect(service.snapshot()).toMatchObject({status:'scanning',total:12,progress:undefined});
		const saved = service.sync();
		expect(Array.from(saved.rows).map(row=>row.total)).toEqual([12]);
		resume.resolve();
		await initial;
		expect(service.snapshot()).toMatchObject({status:'active',total:20});
		expect(published).toBe(1);
		expect(Array.from(service.sync(saved.cursor).rows).map(row=>row.total)).toEqual([8]);
	} finally { resume.resolve(); await service.stop(); rmSync(root,{recursive:true}); }
});

test('desktop can show import progress before a single large transcript finishes',async()=>{
	const root=mkdtempSync(resolve('.tmp/service-'));
	const dir=resolve(root,'logs');
	mkdirSync(dir);
	writeFileSync(resolve(dir,'a.jsonl'),'x');
	let readable=false, early=false;
	const catalog={defaults:async()=>[{tool:'codex',instance:'default',root:dir}],readers:[{matches:()=>true,async read(){
		early=readable;
		return {next:1,events:[{session:'s',id:'a',kind:'usage' as const,time:1700000000000,total:10}]};
	}}]};
	const service=startMonitor(resolve(root,'history/data.db'),catalog,()=>{readable=true;},undefined,desktopWatches(()=>{}).listen);
	try {
		await service.refresh();
		expect(early).toBe(true);
		expect(service.snapshot()).toMatchObject({status:'active',total:10});
	} finally {await service.stop();rmSync(root,{recursive:true});}
});

test('cold import publishes committed batches and isolates a conflicting transcript', async () => {
	const root = mkdtempSync(resolve('.tmp/service-'));
	const dir = resolve(root,'logs');
	mkdirSync(dir);
	for (let i=0;i<40;i++) writeFileSync(resolve(dir,`${i}.jsonl`),'x');
	const paused = Promise.withResolvers<void>(), resume = Promise.withResolvers<void>();
	const order = new Map<string,number>();
	let repaired = false;
	const path = resolve(root,'history/data.db');
	const catalog = {
		defaults: async () => [{tool:'omp',instance:'default',root:dir}],
		readers: [{matches:()=>true, async read({relative}:{relative:string}) {
			const n = order.get(relative) ?? order.size;
			order.set(relative,n);
			if (n === 32) { paused.resolve(); await resume.promise; }
			const event = {session:'s',id:String(n),time:1700000000000,kind:'usage',total:1};
			return {next:1,events:n===3 && !repaired ? [event,{...event,id:'0',total:10}] : [event]};
		}}],
	};
	let service = startMonitor(path,catalog);
	try {
		const pending = service.refresh();
		await paused.promise;
		const partial = service.snapshot();
		expect(partial.progress).toMatchObject({tool:'omp',total:40});
		expect(partial.known).toBeGreaterThan(0);
		expect(partial.total).toBe(partial.known);
		expect(service.events().length).toBe(partial.known);
		expect(service.events().some(e=>e.id==='3')).toBe(false);
		resume.resolve();
		await pending;
		expect(service.snapshot()).toMatchObject({status:'failed',known:39,total:39});
		expect(service.snapshot().progress).toBeUndefined();
		await service.stop();
		repaired = true;
		service = startMonitor(path,catalog);
		await service.refresh();
		expect(service.snapshot()).toMatchObject({status:'active',known:40,total:40});
	} finally { resume.resolve(); await service.stop(); rmSync(root,{recursive:true}); }
});

test('a vanished transcript leaves its neighbors readable across duplicate roots and rebuilds', async () => {
	const root = mkdtempSync(resolve('.tmp/service-'));
	const dir = resolve(root,'logs');
	mkdirSync(dir);
	for (let i=0;i<20;i++) writeFileSync(resolve(dir,`${i}.jsonl`),'1\n');
	const entry = {tool:'codex',instance:'default',root:dir};
	let missing = '', reads = 0;
	const service = startMonitor(resolve(root,'db/history.db'), {
		defaults: async () => [entry,entry],
		readers: [{incremental:true, matches(_,relative) {
			if (!missing) {
				missing = resolve(dir,relative);
				rmSync(missing);
			}
			return true;
		}, async read({relative,size}) {
			reads++;
			return {next:size,events:[{session:relative,id:'e',kind:'usage',time:1700000000000,total:1}]};
		}}],
	});
	try {
		await service.refresh();
		expect(service.snapshot()).toMatchObject({status:'failed',total:19});
		expect(service.snapshot().sources[0]).toMatchObject({filesRead:19,filesFailed:1,filesSkipped:19,duplicateFiles:19});
		writeFileSync(missing,'1\n');
		await service.refresh();
		expect(service.snapshot()).toMatchObject({status:'active',total:20});
		expect(reads).toBe(20);
		expect(service.snapshot().sources[0]).toMatchObject({filesRead:1,filesFailed:0,filesSkipped:39,duplicateFiles:20});
		await service.refresh(true);
		expect(reads).toBe(40);
		expect(service.snapshot().total).toBe(20);
	} finally { await service.stop(); rmSync(root,{recursive:true}); }
});

test('forced source checks respect earlier owners and isolate unrelated changes', async () => {
	const home = mkdtempSync(resolve('.tmp/rescan-'));
	const parent = resolve(home,'logs'), child = resolve(parent,'nested'), other = resolve(home,'other');
	mkdirSync(child,{recursive:true});
	mkdirSync(other);
	for (const dir of [parent,child,other]) writeFileSync(resolve(dir,'rows'),'1\n');
	const source = fixtureSource(parent);
	source.readers[0].matches = () => true;
	const entries = [other,child,parent].map((root,i) => ({root,tool:'codex',instance:String(i)}));
	const service = startMonitor(resolve(home,'db/history.db'),{readers:source.readers,defaults:async () => entries},
		undefined,undefined,() => ({close(){}}));
	try {
		await service.refresh();
		expect(service.snapshot().total).toBe(3);
		const untouched = service.snapshot().sources[0];
		appendFileSync(resolve(other,'rows'),'5\n');
		source.opened.length = 0;
		expect(await service.rescan('codex','unknown')).toBe(false);
		expect(await service.rescan('codex','2')).toBe(true);
		expect(source.opened).toEqual(['rows']);
		const reports = service.snapshot().sources;
		expect(reports[0]).toBe(untouched);
		expect(reports[1]).toMatchObject({filesSkipped:1,filesRead:0});
		expect(reports[2]).toMatchObject({scope:'forced',filesRead:1,filesSkipped:1,duplicateFiles:1,filesFailed:0});
		expect(reports[2].checkedAt).toBeGreaterThan(0);
		expect(service.snapshot().total).toBe(3);
		writeFileSync(resolve(parent,'rows'),'broken\n');
		expect(await service.rescan('codex','2')).toBe(false);
		expect(service.snapshot().sources[2]).toMatchObject({status:'failed',filesFailed:1,filesRead:0});
		expect(service.snapshot().total).toBe(3);
	} finally { await service.stop(); rmSync(home,{recursive:true}); }
});

function desktopSweeps(known:() => number) {
	// Advance just the scheduled sweeps. Reads, watch messages and SQLite commits are real.
	let scheduled = Promise.withResolvers<() => void>();
	const timeout = globalThis.setTimeout;
	const timer = spyOn(globalThis,'setTimeout').mockImplementation((callback,ms,...args) => {
		if (ms && ms > 2900 && ms <= 3000) scheduled.resolve(() => callback(...args));
		return timeout(callback,ms,...args);
	});
	async function sweep() {
		const run = await scheduled.promise;
		scheduled = Promise.withResolvers<() => void>();
		run();
		await scheduled.promise;
		return known();
	}
	return {sweep,timer};
}

test('idle desktop logs reconcile a silent append, failed subscriptions and new overlapping roots', async () => {
	const home = mkdtempSync(resolve('.tmp/idle-'));
	const root = resolve(home,'.pi/agent/sessions');
	const file = resolve(root,'live.jsonl');
	const timestamp = Date.now();
	const entry = (id:string) => JSON.stringify({type:'message',id,timestamp,
		message:{role:'assistant',usage:{input:1,output:0}}}) + '\n';
	mkdirSync(root,{recursive:true});
	writeFileSync(file,JSON.stringify({type:'session',id:'live',timestamp}) + '\n' + entry('seed'));
	const catalog = discover(home);
	const registrations = await catalog.defaults();
	catalog.defaults = async () => registrations;
	let id = 0;
	const host = desktopWatches(message => { if (message.type === 'watch') id = message.id; });
	const service = startMonitor(resolve(home,'db/history.db'),catalog,undefined,undefined,host.listen);
	const {sweep,timer} = desktopSweeps(() => service.snapshot().known);
	try {
		await service.refresh();
		await sweep();
		await sweep();
		appendFileSync(file,entry('missed'));
		expect(await sweep()).toBe(1);
		expect(await sweep()).toBe(1);
		expect(await sweep()).toBe(1);
		expect(await sweep()).toBe(2);
		await sweep();
		await sweep();
		registrations.push({tool:'pi',instance:'alias',root});
		appendFileSync(file,entry('shared'));
		expect(await sweep()).toBe(3);
		expect(service.snapshot().sources.find(source => source.instance === 'alias')?.status).toBe('empty');
		registrations.pop();
		await sweep();
		await sweep();
		host.receive({type:'watchError',id});
		appendFileSync(file,entry('offline'));
		expect(await sweep()).toBe(4);
		await service.refresh(true);
		expect(service.snapshot().total).toBe(4);
	} finally {
		timer.mockRestore();
		await service.stop();
		rmSync(home,{recursive:true});
	}
});

test('a newly nested source invalidates idle ownership even when the number of roots stays fixed', async () => {
	const home = mkdtempSync(resolve('.tmp/idle-'));
	const logs = resolve(home,'logs'), nested = resolve(logs,'nested'), sibling = resolve(home,'logs-other');
	mkdirSync(nested,{recursive:true});
	mkdirSync(sibling);
	const file = resolve(logs,'rows');
	writeFileSync(file,'1\n');
	const source = fixtureSource(logs);
	const reader = source.readers[0], read = reader.read;
	reader.matches = () => true;
	reader.read = async input => {
		const batch = await read(input);
		for (const event of batch.events) event.id = `${input.relative}/${event.id}`;
		return batch;
	};
	let other = sibling;
	const service = startMonitor(resolve(home,'db/history.db'), {
		readers:source.readers, defaults:async () => [logs,other].map((root,i) => ({root,tool:'codex',instance:String(i)})),
	},undefined,undefined,desktopWatches(() => {}).listen);
	const {sweep,timer} = desktopSweeps(() => service.snapshot().known);
	try {
		await service.refresh();
		await sweep();
		await sweep();
		appendFileSync(file,'2\n');
		expect(await sweep()).toBe(1);
		other = nested;
		writeFileSync(resolve(nested,'rows'),'4\n');
		expect(await sweep()).toBe(3);
		expect(service.snapshot().total).toBe(7);
		expect(service.snapshot().sources[0]).toMatchObject({status:'active',filesRead:2});
		expect(service.snapshot().sources[1]).toMatchObject({status:'empty',duplicateFiles:1});
	} finally { timer.mockRestore(); await service.stop(); rmSync(home,{recursive:true}); }
});

test('an index-only OMP source keeps checking its WAL and picks up a new log directory immediately', async () => {
	const home = mkdtempSync(resolve('.tmp/idle-omp-'));
	const root = resolve(home,'.omp/agent/sessions');
	mkdirSync(resolve(home,'.omp'));
	const db = new Database(resolve(home,'.omp/stats.db'));
	const service = startMonitor(resolve(home,'db/history.db'),discover(home),undefined,undefined,desktopWatches(() => {}).listen);
	const {sweep,timer} = desktopSweeps(() => service.snapshot().known);
	try {
		db.exec(`PRAGMA journal_mode=WAL;
			CREATE TABLE messages(session_file TEXT,entry_id TEXT,timestamp INTEGER,input_tokens INTEGER,output_tokens INTEGER,total_tokens INTEGER);
			INSERT INTO messages VALUES ('first.jsonl','one',1700000000000,2,1,3)`);
		await service.refresh();
		await sweep();
		await sweep();
		expect(await sweep()).toBe(1);
		expect(service.snapshot().sources[0]).toMatchObject({status:'active',scope:'full',filesSkipped:1});
		db.exec("INSERT INTO messages VALUES ('next.jsonl','two',1700000000001,3,2,5)");
		expect(await sweep()).toBe(2);
		await sweep();
		await sweep();
		mkdirSync(root,{recursive:true});
		writeFileSync(resolve(root,'live.jsonl'),JSON.stringify({type:'session',id:'live',timestamp:1700000000002}) + '\n' +
			JSON.stringify({type:'message',id:'three',timestamp:1700000000003,message:{role:'assistant',usage:{input:4,output:1}}}) + '\n');
		expect(await sweep()).toBe(3);
		expect(service.snapshot()).toMatchObject({status:'active',total:13});
	} finally { timer.mockRestore(); await service.stop(); db.close(); rmSync(home,{recursive:true}); }
});

test('idle desktop OMP scans silent logs alongside WAL backfill on the next sweep', async () => {
	const home = mkdtempSync(resolve('.tmp/idle-omp-'));
	const root = resolve(home,'.omp/agent/sessions');
	const file = resolve(root,'live.jsonl');
	const timestamp = 1700000000000;
	const entry = (id:string,input:number) => JSON.stringify({type:'message',id,timestamp,
		message:{role:'assistant',usage:{input,output:2}}}) + '\n';
	mkdirSync(root,{recursive:true});
	writeFileSync(file,JSON.stringify({type:'session',id:'live',timestamp}) + '\n' + entry('seed',1));
	const db = new Database(resolve(home,'.omp/stats.db'));
	const host = desktopWatches(() => {});
	const service = startMonitor(resolve(home,'db/history.db'),discover(home),undefined,undefined,host.listen);
	const {sweep,timer} = desktopSweeps(() => service.snapshot().known);
	try {
		db.exec(`PRAGMA journal_mode=WAL;
			CREATE TABLE messages(session_file TEXT,entry_id TEXT,timestamp INTEGER,input_tokens INTEGER,output_tokens INTEGER,total_tokens INTEGER)`);
		await service.refresh();
		expect(service.snapshot()).toMatchObject({known:1,total:3});
		await sweep();
		await sweep();
		const silent = resolve(root,'renamed.jsonl');
		writeFileSync(silent,JSON.stringify({type:'session',id:'new-session',timestamp}) + '\n' + entry('silent',3));
		expect(await sweep()).toBe(1);
		db.run('INSERT INTO messages VALUES (?,?,?,6,4,10),(?,?,?,3,2,5)',
			['old.jsonl','history',timestamp,silent,'index-id',timestamp]);
		expect(await sweep()).toBe(3);
		expect(service.snapshot().total).toBe(18);
		expect(service.events().filter(row=>row.kind==='usage').map(row=>row.id).sort()).toEqual(['history','seed','silent']);
		expect(await service.rebuild()).toBe(true);
		expect(service.snapshot()).toMatchObject({known:3,total:18});
	} finally {
		timer.mockRestore();
		await service.stop();
		db.close();
		rmSync(home,{recursive:true});
	}
});

test('removing the only OMP index updates an empty watched folder on the next sweep', async () => {
	const home = mkdtempSync(resolve('.tmp/idle-omp-'));
	mkdirSync(resolve(home,'.omp/agent/sessions'),{recursive:true});
	const path = resolve(home,'.omp/stats.db');
	const db = new Database(path);
	db.exec('CREATE TABLE messages(session_file TEXT,entry_id TEXT,timestamp INTEGER,input_tokens INTEGER,output_tokens INTEGER)');
	db.close();
	const service = startMonitor(resolve(home,'db/history.db'),discover(home),undefined,undefined,desktopWatches(() => {}).listen);
	const {sweep,timer} = desktopSweeps(() => service.snapshot().known);
	try {
		await service.refresh();
		await sweep();
		await sweep();
		expect(service.snapshot().status).toBe('active');
		rmSync(path);
		await sweep();
		expect(service.snapshot().status).toBe('empty');
	} finally {
		timer.mockRestore();
		await service.stop();
		rmSync(home,{recursive:true});
	}
});

test('live updates announce committed totals once and skip unchanged scans', async () => {
	const root = mkdtempSync(resolve('.tmp/service-'));
	const dir = resolve(root,'input');
	mkdirSync(dir);
	const file = resolve(dir,'rows');
	writeFileSync(file,'12\n');
	const totals: (number|null)[] = [];
	const service = startMonitor(resolve(root,'db/history.db'),fixtureSource(dir),undefined,() => {
		totals.push(service.snapshot().total);
	});
	try {
		await service.refresh();
		appendFileSync(file,'10\n');
		await Promise.all([service.refresh(),service.refresh()]);
		await service.refresh();
		appendFileSync(file,'10\n');
		await service.refresh();
		expect(totals).toEqual([22,32]);
	} finally { await service.stop(); rmSync(root,{recursive:true}); }
});

test('watch batches writes by source and retains changes arriving during a read', async () => {
	const root = mkdtempSync(resolve('.tmp/service-'));
	const dir = resolve(root,'logs'), other = resolve(root,'idle');
	mkdirSync(dir);
	mkdirSync(other);
	const file = resolve(dir,'rows');
	writeFileSync(file,'1\n');
	writeFileSync(resolve(other,'idle'),'2\n');
	const source = fixtureSource(dir);
	const reading = Promise.withResolvers<void>(), resume = Promise.withResolvers<void>();
	const updated = Promise.withResolvers<void>();
	const reader = source.readers[0];
	const read = reader.read;
	let idleVisits = 0;
	reader.matches = (_,name) => {
		if (name === 'idle') idleVisits++;
		return name === 'rows';
	};
	reader.read = async input => {
		const batch = await read(input);
		if (batch.events.length === 3) { reading.resolve(); await resume.promise; }
		return batch;
	};
	const totals: (number|null)[] = [];
	const service = startMonitor(resolve(root,'db/history.db'), {
		readers: [reader], defaults: async () => [dir,other].map((root,i)=>({tool:'codex',instance:String(i),root})),
	},undefined,() => {
		const {total} = service.snapshot();
		totals.push(total);
		if (total === 10) updated.resolve();
	});
	try {
		await service.refresh();
		appendFileSync(file,'2\n');
		appendFileSync(file,'3\n');
		await reading.promise;
		appendFileSync(file,'4\n');
		resume.resolve();
		await updated.promise;
		expect(totals).toEqual([6,10]);
		expect(idleVisits).toBe(1);
		expect(service.snapshot().sources.map(r=>r.status)).toEqual(['active','empty']);
	} finally {
		resume.resolve();
		await service.stop();
		rmSync(root,{recursive:true,maxRetries:3});
	}
});

test("rejects overlapping data roots and reports source failures", async () => {
	const root = mkdtempSync(resolve(".tmp/service-"));
	const service = startMonitor(`${root}/db/history.db`, fixtureSource(root));
	await service.refresh();
	expect(service.snapshot().status).toBe("failed");
	await service.stop();
	rmSync(root, { recursive: true });
});
