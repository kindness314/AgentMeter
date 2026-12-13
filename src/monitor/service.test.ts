import { test, expect, spyOn } from "bun:test";
import { Database } from "bun:sqlite";
import { desktopWatches } from "./watch";
import { discover } from "./discovery";
import { mkdirSync, mkdtempSync, writeFileSync, appendFileSync, readFileSync, readdirSync, rmSync } from "node:fs";
import { resolve } from "node:path";
import { startMonitor } from "./service";
import { fixtureSource } from "./testing/fixture";
import { openHistory } from "./history";

mkdirSync(".tmp", { recursive: true });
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
