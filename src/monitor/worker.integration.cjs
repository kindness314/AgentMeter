// Match the Node pipe implementation used by the Electron main process.
const { spawn, spawnSync, execFileSync } = require("node:child_process");
const { createInterface } = require("node:readline");
const { resolve } = require("node:path");
const { analyze, decodeHistoryPage, decodePage } = require('../../web/analytics.js');
const { mkdtempSync, rmSync, mkdirSync, writeFileSync, appendFileSync, renameSync } = require("node:fs");
const assert = require("node:assert/strict");
const dir = mkdtempSync(resolve(".tmp/protocol-"));
process.on("exit", () => rmSync(dir, { recursive: true }));
mkdirSync(resolve(dir, "history"));
{
	const {copyFileSync,existsSync} = require('node:fs');
	const runtime = resolve(dir,'monitor-runtime.exe'), code = resolve(dir,'monitor-worker.js');
	copyFileSync(resolve('.tmp/monitor-runtime.exe'),runtime);
	const marker = resolve(dir,'unexpected');
	const env = {HOME:dir,USERPROFILE:dir,TEMP:dir,TMP:dir,SystemRoot:process.env.SystemRoot};
	function rejected() {
		const run = spawnSync(runtime,[resolve(dir,'history/rejected.db')],{cwd:dir,env,encoding:'utf8',input:'',timeout:15000});
		assert.ifError(run.error);
		assert.equal(run.status,1);
		assert.equal(run.stdout,'');
		assert.equal(run.stderr.trim(),'Monitor unavailable');
		assert.equal(existsSync(marker),false);
	}
	writeFileSync(code,`import {writeFileSync} from 'node:fs';writeFileSync('unexpected','executed')`);
	rejected();
	copyFileSync(resolve('.tmp/monitor-worker.js.sha256'),code+'.sha256');
	rejected();
	rmSync(code);
	rejected();
	if (process.platform === 'win32') {
		copyFileSync(resolve('.tmp/monitor-worker.js'),code);
		copyFileSync(resolve('.tmp/e_sqlcipher.dll'),resolve(dir,'e_sqlcipher.dll'));
		rejected();
		writeFileSync(resolve(dir,'monitor-native.dll'),'invalid native library');
		rejected();
		assert.equal(existsSync(resolve(dir,'history/rejected.db')),false);
	}
}
const file = resolve(dir, "history/history.db");
// Exercise the source-mode module graph with a separate, valid history directory.
mkdirSync(resolve(dir, 'source'));
const source = spawnSync('bun', [resolve('src/monitor/worker.ts'), resolve(dir,'source/history.db'), '--desktop-watch'], {
	input:'{"type":"shutdown"}\n', encoding:'utf8', timeout:10000,
	env:{PATH:process.env.PATH, HOME:dir, USERPROFILE:dir, TEMP:dir, TMP:dir, SystemRoot:process.env.SystemRoot},
});
assert.ifError(source.error);
assert.equal(source.status,0,source.stderr);
assert.deepEqual(source.stdout.trim().split(/\r?\n/).map(line=>JSON.parse(line).type),['ready','stopped']);
{
	const home = resolve(dir,'restricted'), root = resolve(home,'.pi/agent/sessions');
	mkdirSync(root,{recursive:true});
	const env = { HOME:dir,USERPROFILE:dir,TEMP:dir,TMP:dir,SystemRoot:process.env.SystemRoot,AGENTMETER_SOURCE_HOME:home,AGENTMETER_ROOTS:JSON.stringify([root]) };
	const args = [resolve(home,'data/history.db'),'--isolated'];
	const input = [{type:'snapshot'},{type:'add',tool:'pi',root:dir},{type:'remove',tool:'pi',instance:'default'},{type:'backupCopy',root:dir},{type:'shutdown'}].map(r=>JSON.stringify(r)+'\n').join('');
	const run = spawnSync(resolve('.tmp/monitor-runtime.exe'),args,{env,input,encoding:'utf8',timeout:15000});
	assert.equal(run.status,0,run.stderr);
	const messages = run.stdout.trim().split(/\r?\n/).map(line=>JSON.parse(line));
	assert.deepEqual(messages.find(r=>r.type==='summary').sources.map(r=>r.root),[root]);
	assert.deepEqual(messages.filter(r=>r.type==='result'||r.type==='invalid').map(r=>r.ok??false),[false,false,false]);
	delete env.AGENTMETER_ROOTS;
	assert.equal(spawnSync(resolve('.tmp/monitor-runtime.exe'),args,{env,input,timeout:10000}).status,1);
}
execFileSync("bun", ["src/monitor/testing/seed.ts", file]);
const routes = ["model", "setting", "settings", "role", "agent-model", "agent-disabled", "agent-settings", "refresh-models",
	"models/override", "models/add", "providers/upsert", "session-refresh/events", "session-refresh/result", "config"];
const comparison = { from: -1, to: 2 };
const badRanges = [null, false, comparison, [], [null], [[0, 1]], [comparison, null], [comparison, comparison, comparison],
	[{ from: 0 }], [{ from: 1, to: 1 }], [{ from: 2, to: 1 }], [{ from: '0', to: 1 }], [{ from: 0, to: 1.5 }],
	[{ from: 0, to: Number.MAX_SAFE_INTEGER + 1 }], [comparison, { ...comparison, extra: true }]];
const invalid = [...routes.map(route => JSON.stringify({ type: `/api/${route}` })), "{", "null", "X".repeat(6000),
	'{"type":"overview","from":0,"to":-1}', '{"type":"overview","from":"0","to":100}',
	'{"type":"wake","id":1,"files":["live.jsonl"]}', '{"type":"watchError","id":1}',
	'{"type":"watch","id":1,"root":"forbidden"}', '{"type":"unwatch","id":1}',
	'{"type":"events","cursor":-1}', '{"type":"events","cursor":"1"}',
	'{"type":"more"}', '{"type":"more","cursor":1}', '{"type":"events","paged":1}',
	'{"type":"dashboard","path":"PRIVATE"}', '{"type":"rescan","tool":"pi"}',
	'{"type":"digests","path":"PRIVATE"}', '{"type":"digests","from":0}',
	'{"type":"backup","path":"PRIVATE"}', '{"type":"restore","id":"../PRIVATE","root":"PRIVATE"}',
	'{"type":"backupCopy","root":null}', '{"type":"backupCopy","root":"PRIVATE"}',
	'{"type":"charges","from":0,"to":1,"cursor":0}', '{"type":"charges","from":1,"to":1}',
	'{"type":"charges","from":0,"to":1,"extra":true}',
	...badRanges.map(ranges => JSON.stringify({ type: 'events', ranges })),
	...[null, [], 's', ['pi','default'], ['pi','default',1], ['pi','default','s',1]].map(session => JSON.stringify({type:'events',session})),
	JSON.stringify({type:'events',session:['pi','default','paged'],cursor:1}),
	JSON.stringify({type:'events',session:['pi','default','paged'],ranges:[comparison]}),
	...[null, 0, 1.5, Number.MAX_SAFE_INTEGER + 1].map(cursor => JSON.stringify({ type: 'events', cursor, ranges: [comparison] })),
	'{"type":"events","range":[]}', '{"type":"events","cursor":1,"extra":true}',
	JSON.stringify({ type: 'events', ranges: [comparison], extra: true }),
	JSON.stringify({ type: "shutdown", path: "PRIVATE" })];
for (const shutdown of [false, true]) {
	const lines = [...invalid, '{"type":"snapshot"}'];
	if (shutdown) lines.push('{"type":"shutdown"}');
	const result = spawnSync(resolve(".tmp/monitor-runtime.exe"), [file], { cwd: dir, input: lines.join("\n") + "\n", encoding: "utf8", timeout: 10000,
		env: { PATH: dir, HOME: dir, USERPROFILE: dir, TEMP: dir, TMP: dir, SystemRoot: process.env.SystemRoot } });
	assert.ifError(result.error);
	assert.equal(result.stderr, "");
	assert.equal(result.status, 0);
	const messages = result.stdout.trim().split(/\r?\n/).map(line => JSON.parse(line));
	assert.deepEqual(messages.pop(), { type: "stopped" });
	const { sources, revision, ...summary } = messages.pop();
	assert.equal(new Set(sources.map(source => source.tool)).size, 9);
	assert.ok(sources.every(source => source.root.startsWith(dir)));
	assert.deepEqual(summary, { type: "summary", status: "empty", count: 1, known: 1, total: 0, uncertain: [], occupied: [] });
	assert.deepEqual(messages, [{ type: "ready" }, ...invalid.map(() => ({ type: "invalid" }))]);
}
const sessions = resolve(dir, '.pi/agent/sessions');
mkdirSync(sessions, {recursive:true});
const timestamp = 1700000000000;
const rows = [{type:'session',timestamp,id:'paged'}, ...Array.from({length:1024}, (_,i) => ({type:'message',timestamp:timestamp+i,id:`p${i}`,
	message:{role:'assistant',model:i%17<8?'模型 A':'模型 B',usage:{input:i,output:1,cacheRead:i<512?0:32}}}))];
writeFileSync(resolve(sessions,'paged.jsonl'),rows.map(row=>JSON.stringify(row)+'\n').join(''));
// A desktop history stream must allow a live snapshot before the final page.
{
	const home = resolve(dir,'paged-client');
	const input = resolve(home,'.pi/agent/sessions');
	mkdirSync(input,{recursive:true});
	const data = [rows[0],...Array.from({length:5200},(_,i)=>({...rows[1],id:`q${i}`}))];
	// Bun's test runner uses UTC. Compare a local timestamp in the real desktop processes.
	const local = '2026-01-02T03:04:05.123';
	data[0] = {...data[0],timestamp:local};
	writeFileSync(resolve(input,'load.jsonl'),data.map(r=>JSON.stringify(r)+'\n').join(''));
	const result = spawnSync(resolve('.tmp/monitor-runtime.exe'),[resolve(home,'data/history.db'),'--desktop-watch'],{
		cwd:home,encoding:'utf8',timeout:10000,env:{HOME:home,USERPROFILE:home,TEMP:home,TMP:home,SystemRoot:process.env.SystemRoot},
		input:[{type:'rescan',tool:'pi',instance:'default'},{type:'events',paged:true},{type:'dashboard'},
			{type:'more'},{type:'more'},{type:'charges',from:timestamp,to:timestamp+1,paged:true},{type:'today'},
			{type:'more'},{type:'more'},{type:'events',paged:true},{type:'more'},{type:'more'},
			{type:'events',cursor:2,paged:true},{type:'events',paged:true},{type:'shutdown'}].map(r=>JSON.stringify(r)+'\n').join('')});
	assert.equal(result.status,0,result.stderr);
	const output = result.stdout.trim().split(/\r?\n/).map(JSON.parse).filter(r=>!['watch','unwatch'].includes(r.type));
	assert.equal(output[0].paged,true);
	assert.equal(output.find(r=>r.type==='result').ok,true);
	let original;
	for (const expected of [5201,5200]) {
		const part = output.splice(0,output.findIndex(r=>r.type==='end')+1);
		const live = part.findIndex(r=>r.type==='summary');
		assert.ok(part.slice(0,live).some(Array.isArray) && part.slice(live).some(Array.isArray));
		assert.equal(part[live].known,5200);
		assert.equal(part.filter(Array.isArray).reduce((n,page)=>n+page[0],0),expected);
		assert.equal(part.filter(r=>r.type==='more').length,2);
		if (expected===5201) original = part.filter(Array.isArray);
		assert.ok(!part.some(r=>r.type==='invalid'));
	}
	assert.equal(original.flatMap(decodePage).find(row=>row.kind==='session').time,Date.parse(local));
	const replay = output.splice(0,output.findIndex(r=>r.type==='end')+1);
	assert.deepEqual(replay.filter(Array.isArray),original);
	assert.equal(replay.at(-1).cursor,2);
	assert.deepEqual(output.shift(),{type:'end',append:true,cursor:3});
	assert.equal(output.at(-2).type,'more');
	assert.equal(output.at(-1).type,'stopped');
	assert.ok(!output.some(r=>r.type==='invalid'));
}
const current = { from: timestamp, to: timestamp + 1 };
const requests = [
	{ type: 'overview', from:timestamp, to:timestamp+1024 }, { type: 'events' }, { type: 'events', cursor: 1 },
	{ type: 'charges', from: timestamp, to: timestamp + 1024 },
	{ type: 'charges', from: timestamp, to: timestamp + 1024, cursor: 1 },
	{ type: 'events', ranges: [current] },
	{ type: 'events', session: ['pi','default','paged'] },
	{ type: 'events', session: ['pi','other','paged'] },
	{ type: 'events', session: ['omp','default','paged'] },
	{ type: 'events', cursor: 3, ranges: [current] },
	{ type: 'events', cursor: 4, ranges: [comparison] },
	{ type: 'events', cursor: 5, ranges: [current, comparison] },
	{ type: 'events', cursor: 6, ranges: [current, comparison] },
	{ type: 'events', cursor: 7, ranges: [{ from: 2, to: timestamp }] },
	{ type: 'events', cursor: 8 }, {type:'dashboard'}, {type:'today'}, {type:'rescan',tool:'pi',instance:'default'}, { type: 'shutdown' },
];
const result = spawnSync(resolve('.tmp/monitor-runtime.exe'),[file],{cwd:dir,encoding:'utf8',timeout:10000,maxBuffer:2*1024*1024,
	input:requests.map(request => JSON.stringify(request)).join('\n') + '\n',
	env:{PATH:dir,HOME:dir,USERPROFILE:dir,TEMP:dir,TMP:dir,SystemRoot:process.env.SystemRoot}});
assert.ifError(result.error);
assert.equal(result.status,0);
const pages = result.stdout.trim().split(/\r?\n/).map(line=>JSON.parse(line));
assert.deepEqual(pages[0], { type: 'ready' });
assert.equal(pages[1].type, 'overview');
assert.equal(pages[1].totals.total,541184);
assert.equal(pages[1].groups[0].key,'pi');
assert.equal(pages[1].groups[0].sessions,1);
assert.ok(!JSON.stringify(pages[1]).includes('paged'));
let index = 2;
function readEvents(cursor, append, sizes) {
	const batch = pages.slice(index, index + sizes.length);
	index += batch.length;
	assert.deepEqual(batch.map(page => page[0]), sizes);
	assert.deepEqual(pages[index++], cursor === undefined ? {type:'end',append} : {type:'end',append,cursor});
	return batch.flatMap(decodePage);
}
const events = readEvents(1, false, [512, 512, 2]);
readEvents(2, true, []);
const charges = pages.slice(index,index+2).flatMap(decodePage);
index += 2;
assert.equal(charges.length,1024);
assert.equal(charges[513].input,513);
assert.ok(charges.every(row => !('session' in row || 'instance' in row || 'id' in row || 'project' in row || 'request' in row)));
assert.deepEqual(pages[index++], {type:'end',cursor:1,append:false,nextAt:null});
assert.deepEqual(pages[index++], {type:'end',cursor:2,append:true,nextAt:null});
function readRange(cursor) {
	const batch = [];
	while (Array.isArray(pages[index])) batch.push(...decodePage(pages[index++]));
	assert.deepEqual(pages[index++], {type:'end',append:false,cursor});
	return batch;
}
const bounded = readRange(3);
assert.ok(bounded.some(row => row.partial) && bounded.length < 1025);
assert.deepEqual(analyze(bounded,current),analyze(events,current));
assert.deepEqual(readEvents(undefined,false,[512,512,1]),events.filter(row => row.session === 'paged'));
readEvents(undefined,false,[]);
readEvents(undefined,false,[]);
readEvents(4, true, []);
assert.deepEqual(readEvents(5, false, [1]), events.filter(row => row.tool === 'fixture'));
const both = readRange(6);
for (const range of [current,comparison]) assert.deepEqual(analyze(both,range),analyze(events,range));
assert.deepEqual(new Set(both.map(row=>row.model)),new Set(events.map(row=>row.model)));
readEvents(7, true, []);
readEvents(8, false, []);
assert.deepEqual(readEvents(9, false, [512, 512, 2]), events);
assert.equal(pages[index].type,'summary');
assert.equal(pages[index].live.hour,null);
assert.equal(pages[index++].sources.find(s=>s.tool==='pi').filesRead,1);
const today = pages[index++];
assert.ok(today.generatedAt >= today.overview.from && today.generatedAt < today.overview.to);
assert.equal(today.overview.totals.requests,0);
assert.equal(today.live.hour,null);
assert.ok(!('quotas' in today) && !('blocks' in today.live));
assert.deepEqual(pages[index++],{type:'result',ok:true});
assert.deepEqual(pages.slice(index), [{ type: 'stopped' }]);
assert.equal(events.find(row=>row.tool==='fixture').total,0);
assert.equal(events.some(row=>Object.values(row).includes(null)),false);
const usage = events.filter(row=>row.session==='paged' && row.kind==='usage');
assert.equal(new Set(usage.map(row=>row.id)).size,1024);
assert.equal(usage.find(row=>row.id==='p0').input,0);
assert.ok(usage.every(row=>row.time===timestamp+row.input && row.output===1 && row.total===row.input+1+row.cacheRead));
assert.ok(usage.every(row=>row.model===(row.input%17<8?'模型 A':'模型 B') && row.cacheRead===(row.input<512?0:32)));
assert.ok(events.filter(row=>row.kind==='session').every(row=>!('input' in row)));
assert.equal(usage.reduce((sum,row)=>sum+row.total,0),541184);

// The latest usage by time can be in the middle of a run in primary-key order.
{
	const home = resolve(dir,'recovery');
	mkdirSync(resolve(home,'history'),{recursive:true});
	const database = resolve(home,'history/history.db');
	execFileSync('bun',['-e',`
		import { openHistory } from './src/monitor/history';
		const db = openHistory(${JSON.stringify(database)});
		for (const tool of ['pi','dsh']) {
			const events = [[1,'usage'],[2,tool === 'pi' ? 'exited' : 'waiting'],[3,'usage'],[1,'usage'],[4,'tool_error'],
				[5,tool === 'pi' ? 'exited' : 'waiting'],[6,'usage'],[7,'tool_error']].map(([time,kind],i) =>
				({session:'s',id:String(i),time,kind,...(kind === 'usage' ? {model:'m',total:1} : {})}));
			db.appendBatch({tool,instance:'i',stream:'s',generation:1},{from:0,to:1,events});
		}
		db.close();
	`]);
	const projects = resolve(home,'.claude/projects');
	mkdirSync(projects,{recursive:true});
	writeFileSync(resolve(projects,'cache.jsonl'),[undefined,0,4].map((long,i)=>JSON.stringify({
		type:'assistant',timestamp:10+i,sessionId:'writes',message:{id:`c${i}`,usage:{input_tokens:1,output_tokens:2,
			cache_creation_input_tokens:5,cache_creation:long === undefined ? undefined : {ephemeral_5m_input_tokens:5-long,ephemeral_1h_input_tokens:long}}},
	})+'\n').join(''));
	const ranges = [{from:7,to:8},{from:4,to:5}];
	const run = spawnSync(resolve('.tmp/monitor-runtime.exe'),[database],{cwd:home,encoding:'utf8',timeout:10000,
		input:[{type:'events'},{type:'events',ranges},{type:'charges',from:10,to:13},{type:'shutdown'}].map(r=>JSON.stringify(r)).join('\n')+'\n',
		env:{PATH:home,HOME:home,USERPROFILE:home,TEMP:home,TMP:home,SystemRoot:process.env.SystemRoot}});
	assert.ifError(run.error);
	assert.equal(run.status,0,run.stderr);
	const [all,subset,bill] = run.stdout.trim().split(/\r?\n/).map(line=>JSON.parse(line)).filter(Array.isArray);
	const full = decodePage(all), compressed = decodePage(subset);
	const durations = rows => rows.map(row=>[row.cacheWrite,row.cacheWriteLong]);
	const writes = decodeHistoryPage(all).filter(row=>row.tool==='claude');
	assert.deepEqual(durations(writes),[[5,undefined],[5,0],[5,4]]);
	assert.deepEqual(durations(decodePage(bill)),durations(writes));
	assert.deepEqual(durations(JSON.parse(JSON.stringify(writes))),durations(writes));
	assert.ok(compressed.length < full.length - writes.length);
	for (const span of ranges) {
		const expected = analyze(full,span);
		assert.deepEqual(expected.sessions.map(s=>s.status),['unknown','unknown']);
		assert.deepEqual(analyze(compressed,span),expected);
	}
}

async function checkWorkerWakeup() {
	const home = resolve(dir, 'wake');
	const root = resolve(home, '.pi/agent/sessions');
	const log = resolve(root, 'live.jsonl');
	const temporary = resolve(root, 'incoming.tmp');
	const entry = input => JSON.stringify({ type: 'message', timestamp, id: `wake-${input}`,
		message: { role: 'assistant', usage: { input, output: 1 } } }) + '\n';
	mkdirSync(root, { recursive: true });
	mkdirSync(resolve(home, 'history'));
	const header = id => JSON.stringify({type:'session', id, timestamp}) + '\n';
	writeFileSync(log, header('live') + entry(1));
	// Stage before startup so only the rename can wake the final scan.
	writeFileSync(temporary, header('incoming') + entry(5));
	const child = spawn(resolve('.tmp/monitor-runtime.exe'), [resolve(home, 'history/history.db')], {
		cwd: home, env: { PATH: home, HOME: home, USERPROFILE: home, TEMP: home, TMP: home, SystemRoot: process.env.SystemRoot },
	});
	let stderr = '';
	child.stderr.setEncoding('utf8').on('data', chunk => { stderr += chunk; });
	const closed = new Promise(resolve => child.once('close', resolve));
	let failure;
	function fail(error) {
		failure ??= error;
		child.kill();
	}
	child.once('error', fail);
	child.stdin.once('error', fail);
	const guard = setTimeout(() => fail(new Error('Worker wakeup test timed out')), 10000);
	const lines = createInterface({ input: child.stdout, crlfDelay: Infinity })[Symbol.asyncIterator]();
	async function receive(type) {
		const { value, done } = await lines.next();
		assert.ifError(failure);
		assert.ok(!done, `Worker closed before ${type}: ${stderr}`);
		const message = JSON.parse(value);
		assert.equal(message.type, type);
		return message;
	}
	async function snapshot(known, total) {
		child.stdin.write('{"type":"snapshot"}\n');
		const summary = await receive('summary');
		assert.equal(summary.status, 'active');
		assert.equal(summary.known, known);
		assert.equal(summary.total, total);
		return summary.count;
	}
	try {
		await receive('ready');
		// Share one deadline across all writes so a periodic scan cannot pass a later step.
		const started = performance.now();
		async function changed(known, total) {
			await receive('changed');
			assert.ok(performance.now() - started < 2500, `Late change for ${known} usage events`);
			await snapshot(known, total);
		}
		await snapshot(1, 2);
		appendFileSync(log, entry(2) + entry(3));
		await changed(3, 9);
		const nested = resolve(root, 'project/archive');
		mkdirSync(nested, { recursive: true });
		const nestedLog = resolve(nested, 'nested.jsonl');
		writeFileSync(nestedLog, header('nested') + entry(4));
		await changed(4, 14);
		appendFileSync(nestedLog, entry(6));
		await changed(5, 21);
		renameSync(temporary, resolve(root, 'incoming.jsonl'));
		await changed(6, 27);
		// A burst can produce a notification for just a subset of the modified files.
		const incoming = resolve(root, 'incoming.jsonl');
		for (const [path, input] of [[log,7], [nestedLog,8], [incoming,9]]) {
			const row = entry(input);
			appendFileSync(path, row + row);
		}
		await changed(9, 54);
		async function request(type, extra = {}) {
			child.stdin.write(JSON.stringify({type,...extra})+'\n');
			return (await receive('result')).ok;
		}
		const count = await snapshot(9,54);
		const prefs = resolve(home,'history/renderer.json');
		for (const [monitorPrices,monitorBudget] of [['{',null],['[]','{}'],['[]',null]]) {
			writeFileSync(prefs,JSON.stringify({monitorPeriod:'week',monitorPrices,monitorBudget}));
			assert.equal(await request('preferences'),true);
			const status = await request('backups');
			assert.equal(status.settingsInvalid,monitorPrices === '{' || monitorBudget !== null);
			assert.ok(status.items.some(item=>item.kind==='auto' && item.count===count));
			if (status.settingsInvalid) {
				const {id} = await request('backup');
				assert.equal((await request('verify',{id})).count,count);
				assert.equal(await request('restore',{id}),true);
				assert.equal((await request('backups')).scheduled,id);
				assert.equal(await request('cancelRestore'),true);
			}
		}
		child.stdin.end('{"type":"shutdown"}\n');
		await receive('stopped');
		const status = await closed;
		assert.ifError(failure);
		assert.equal(status, 0, stderr);
		assert.equal(stderr, '');
	} finally {
		clearTimeout(guard);
		if (child.exitCode === null && !child.killed) child.kill();
		await closed;
	}
}

checkWorkerWakeup().catch(error => {
	console.error(error);
	process.exitCode = 1;
});
