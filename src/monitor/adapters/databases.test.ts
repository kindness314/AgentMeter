import { Database } from "bun:sqlite";
import { afterEach, expect, test } from "bun:test";
import { closeSync, mkdirSync, mkdtempSync, openSync, readFileSync, readSync, readdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import { basename } from "node:path";
import { exclude, matches, read } from "./databases";
import { openHistory } from '../history';
import { analyze } from '../../../web/analytics.js';
import { summarize } from '../../../desktop/monitor-hud.cjs';

mkdirSync(".tmp", { recursive: true });
const dirs: string[] = [];
const time = 1_750_000_000_000;
const conversation = "11111111-1111-4111-8111-111111111111.db";
function fixture(tool: string, relative: string, sql?: string) {
	const dir = mkdtempSync(".tmp/db #%-");
	dirs.push(dir);
	const file = `${dir}/${basename(relative)}`;
	if (sql) {
		const db = new Database(file);
		try { db.exec(sql); } finally { db.close(); }
	}
	return {
		file,
		snapshot: () => readdirSync(dir).map(name => {
			const path = `${dir}/${name}`, { size, mtimeMs } = statSync(path);
			if (!name.endsWith("-shm")) return [name, readFileSync(path), mtimeMs];
			// SQLite reserves bytes 120..127 for mandatory Windows file locks.
			const bytes = Buffer.alloc(size), fd = openSync(path, "r");
			try {
				expect(readSync(fd, bytes, 0, 120, 0)).toBe(120);
				expect(readSync(fd, bytes, 128, size - 128, 128)).toBe(size - 128);
			} finally { closeSync(fd); }
			return [name, bytes, mtimeMs];
		}),
		collect: () => read({ tool, file, relative, offset: 0, size: statSync(file).size, modified: time + 999 }),
	};
}
afterEach(() => { for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true }); });

test("only native stores and legacy message records qualify, never auth, config, arbitrary db, sidecars or encrypted conversations", () => {
	for (const [tool, accepted, excluded] of [
		["opencode", ["opencode.db", "opencode-next.db", "storage/message/ses_a/msg_b.json"], ["auth.json", "opencode-auth.db", "opencode.db-wal", "storage/message/ses_a/credentials.json", "storage/part/msg_a/prt_b.json"]],
		["dsh", [".segments/sessions.sqlite", "sessions/.segments/sessions.sqlite"], ["auth/sessions.sqlite", ".segments/sessions.sqlite.cold/a.zst"]],
		["antigravity", [conversation, `conversations/${conversation}`], ["settings.db", "auth.db", "conversation_summaries.db", "config/token.db", "conversations/auth.db", "old.pb"]],
		["omp", ["stats.db", "profiles/work/stats.db"], ["agent.db", "config/stats.db", "profiles/../stats.db"]],
	] as const) {
		for (const path of accepted) expect(matches(tool, path)).toBe(true);
		for (const path of excluded) expect(matches(tool, path)).toBe(false);
	}
});

test("discovery avoids unrelated OpenCode repository snapshots and dsh cold payload trees", () => {
	expect(exclude("opencode", "snapshot")).toBe(true);
	expect(exclude("opencode", "storage/part")).toBe(true);
	expect(exclude("opencode", "storage/message/ses_x")).toBe(false);
	expect(exclude("dsh", ".segments/sessions.sqlite.cold")).toBe(true);
	expect(exclude("dsh", ".segments")).toBe(false);
	expect(exclude("dsh", "id/session")).toBe(false);
});

const openSchema = `CREATE TABLE message(id TEXT, session_id TEXT, data TEXT);`;
test('OpenCode question parts request attention until the question has an end time', async () => {
	const sample = fixture('opencode','opencode.db',`${openSchema}
		CREATE TABLE part(id TEXT, session_id TEXT, message_id TEXT, data TEXT);
		INSERT INTO part VALUES ('p','s','m','{"type":"tool","tool":"question","callID":"c","state":{"status":"running","time":{"start":${time}}}}'),
		('other','s','m','{"type":"tool","tool":"read","state":{"status":"running","time":{"start":${time}}}}');`);
	expect((await sample.collect()).events.map(e=>e.kind)).toEqual(['waiting']);
	const db = new Database(sample.file);
	try { db.exec(`UPDATE part SET data=json_set(data,'$.state.status','completed','$.state.time.end',${time+2000}) WHERE id='p'`); }
	finally { db.close(); }
	const settled = (await sample.collect()).events;
	expect(settled.find(e=>e.kind==='active')?.time).toBe(time+2000);
	expect(settled.find(e=>e.kind==='tool')?.time).toBe(time+2000);
});
test('OpenCode keeps the same session waiting when only one of two parallel questions has finished', async () => {
	const sample = fixture('opencode','opencode.db',`${openSchema}
		CREATE TABLE part(id TEXT, session_id TEXT, message_id TEXT, data TEXT);
		INSERT INTO part VALUES ('a','s','m','{"type":"tool","tool":"question","state":{"status":"completed","time":{"start":${time},"end":${time+20}}}}'),
		('b','s','m','{"type":"tool","tool":"question","state":{"status":"running","time":{"start":${time+10}}}}');`);
	const pending = async () => analyze((await sample.collect()).events.map(row=>({...row,tool:'opencode',instance:'i'}))).totals.waiting;
	expect(await pending()).toBe(1);
	const db = new Database(sample.file);
	try { db.exec(`UPDATE part SET data=json_set(data,'$.state.status','error','$.state.time.end',${time+30}) WHERE id='b'`); }
	finally { db.close(); }
	expect(await pending()).toBe(0);
});

const assistant = {
	role: "assistant", modelID: "test-model", providerID: "test-provider", time: { created: time, completed: time + 321 },
	tokens: { input: 4, output: 7, reasoning: 2, cache: { read: 8, write: 1 } }, cost: 0.12,
	path: { root: "D:/demo" }, credentialID: "PRIVATE_SENTINEL", text: "PRIVATE_SENTINEL",
};

test("reads committed WAL frames while a writer is live, ignores cumulative sessions, and never touches sidecars or row payloads", async () => {
	const source = fixture("opencode", "opencode.db");
	const writer = new Database(source.file);
	try {
		writer.exec(`PRAGMA journal_mode=WAL; PRAGMA wal_autocheckpoint=0; ${openSchema}
			CREATE TABLE session(id TEXT, parent_id TEXT, time_created INTEGER, directory TEXT, tokens_input INTEGER);
			INSERT INTO session VALUES ('ses_a','ses_parent',${time - 100},'D:/demo',900);
			INSERT INTO message VALUES ('msg_user','ses_a','{"role":"user","text":"PRIVATE_SENTINEL"}');`);
		writer.run("INSERT INTO message VALUES ('msg_a','ses_a',?)", [JSON.stringify(assistant)]);
		writer.exec("BEGIN IMMEDIATE; DELETE FROM message;");
		const before = source.snapshot();
		const { events, next } = await source.collect();
		expect(source.snapshot()).toEqual(before);
		expect(next).toBe(statSync(source.file).size);
		expect(events).toHaveLength(2);
		expect(events.find(e => e.kind === "session")).toMatchObject({ session: "ses_a", time: time - 100, parent: "ses_parent" });
		expect(events.find(e => e.kind === "usage")).toMatchObject({ session: "ses_a", id: "msg_a", time, parent: "ses_parent", origin: "child", model: "test-model", provider: "test-provider", project: "D:/demo", input: 4, output: 9, cacheRead: 8, cacheWrite: 1, total: 22, durationMs: 321, amount: 0.12, amountType: "estimated", currency: "USD" });
		expect(JSON.stringify(events)).not.toContain("PRIVATE_SENTINEL");
		writer.exec("ROLLBACK");
	} finally { writer.close(); }
	const closed = source.snapshot();
	expect((await source.collect()).events.find(e => e.kind === "usage")?.total).toBe(22);
	expect(source.snapshot()).toEqual(closed);
});

test("a WAL without an SHM remains intact, including an incomplete trailing frame", async () => {
	const source = fixture("opencode", "opencode.db"), copy = fixture("opencode", "opencode.db");
	const writer = new Database(source.file);
	try {
		writer.exec(`PRAGMA journal_mode=WAL; PRAGMA wal_autocheckpoint=0; ${openSchema}`);
		writer.run("INSERT INTO message VALUES ('msg_a','ses_a',?)", [JSON.stringify(assistant)]);
		writeFileSync(copy.file, readFileSync(source.file));
		writeFileSync(`${copy.file}-wal`, Buffer.concat([readFileSync(`${source.file}-wal`), Buffer.alloc(23, 1)]));
	} finally { writer.close(); }
	const before = copy.snapshot();
	expect((await copy.collect()).events[0]?.total).toBe(22);
	expect(copy.snapshot()).toEqual(before);
});

test("OpenCode v2 migrated assistants and legacy JSON keep one identity, error metadata excludes private details", async () => {
	const source = fixture("opencode", "opencode-next.db", `${openSchema}
		CREATE TABLE session_message(id TEXT, session_id TEXT, type TEXT, data TEXT);
		INSERT INTO message VALUES ('msg_a','ses_a','${JSON.stringify(assistant)}');
		INSERT INTO session_message VALUES ('msg_a','ses_a','assistant','{"model":{"id":"test-model","providerID":"test-provider"},"tokens":{"input":4,"output":7,"reasoning":2,"cache":{"read":8,"write":1}},"time":{"created":${time},"completed":${time+321}},"cost":0.12}');
		INSERT INTO session_message VALUES ('msg_e','ses_a','assistant','{"time":{"created":${time+500}},"error":{"status":429,"message":"PRIVATE_SENTINEL"}}');
		INSERT INTO session_message VALUES ('msg_i','ses_a','idle','{"time":{"created":${time+512}},"outcome":"failed"}');`);
	const { events } = await source.collect();
	expect(events.filter(e => e.kind === "usage")).toHaveLength(1);
	expect(events.find(e => e.kind === "error")).toMatchObject({ errorClass: "限流", time: time + 500 });
	expect(events.find(e => e.kind === "failed")?.time).toBe(time + 512);
	const legacy = fixture("opencode", "storage/message/ses_a/msg_a.json");
	writeFileSync(legacy.file, JSON.stringify({ ...assistant, sessionID: "ses_a", id: "msg_a" }));
	const old = await legacy.collect();
	expect(old.events[0]).toMatchObject({ id: "msg_a", session: "ses_a", total: 22 });
	expect(events.find(e => e.kind === "usage")).toMatchObject({ id: "msg_a", session: "ses_a", total: 22, model: "test-model", provider: "test-provider" });
	expect(JSON.stringify([events, old.events])).not.toContain("PRIVATE_SENTINEL");
});

test('OpenCode counts a completed compaction once across migrations and keeps its bill separate', async () => {
	const old = {...assistant, summary:true, finish:'stop'};
	const source = fixture('opencode','opencode.db',`${openSchema}
		CREATE TABLE session(id TEXT, parent_id TEXT, directory TEXT);
		INSERT INTO session VALUES ('ses_a','parent','D:/demo');
		CREATE TABLE session_message(id TEXT, session_id TEXT, type TEXT, time_created INTEGER, data TEXT);
		INSERT INTO message VALUES ('msg_a','ses_a','${JSON.stringify(old)}');
		INSERT INTO session_message VALUES
		('msg_a','ses_a','compaction',${time},'${JSON.stringify({...assistant,status:'completed',summary:'PRIVATE'})}'),
		('msg_b','ses_a','compaction',${time+1},'{"status":"completed","summary":"PRIVATE"}'),
		('msg_c','ses_a','compaction',${time+2},'{"status":"running","summary":"PRIVATE"}'),
		('msg_d','ses_a','compaction',${time+3},'{"status":"failed","error":{"status":429,"message":"PRIVATE"}}');`);
	const {events} = await source.collect();
	const context = {session:'ses_a',parent:'parent',origin:'child',project:'D:/demo',kind:'compaction'};
	expect(events.filter(e=>e.kind==='compaction')).toEqual([
		{...context,id:'compaction:msg_a',time,model:'test-model',provider:'test-provider'},
		{...context,id:'compaction:msg_b',time:time+1,model:null,provider:null},
	]);
	expect(events.filter(e=>e.kind==='usage')).toMatchObject([{id:'msg_a',total:22,amount:0.12}]);
	expect(events.filter(e=>e.kind==='error')).toMatchObject([{id:'msg_d',errorClass:'限流'}]);
	const legacy = fixture('opencode','storage/message/ses_a/msg_a.json');
	writeFileSync(legacy.file, JSON.stringify(old));
	const prior = (await legacy.collect()).events;
	expect(prior.filter(e=>e.kind==='compaction')).toMatchObject([{id:'compaction:msg_a',time,project:'D:/demo'}]);
	expect(JSON.stringify([events,prior])).not.toContain('PRIVATE');
});

test('OpenCode accepts explicit compaction roles without counters and ignores unfinished or non-boolean assistant summaries', async () => {
	const source = fixture('opencode','opencode.db',`${openSchema}
		INSERT INTO message VALUES
		('m','s','{"role":"compaction","time":{"created":${time}}}'),
		('n','s','{"role":"compaction","time":{"created":${time+1},"completed":${time+2}}}'),
		('a','s','{"role":"assistant","summary":true,"time":{"created":${time}}}'),
		('b','s','{"role":"assistant","summary":"PRIVATE","finish":"stop","time":{"created":${time}}}'),
		('c','s','{"role":"assistant","summary":1,"finish":"stop","time":{"created":${time}}}'),
		('d','s','{"role":"assistant","summary":true,"finish":"stop","time":{"created":${time}}}'),
		('e','s','{"role":"assistant","summary":true,"finish":1,"time":{"created":${time}}}'),
		('f','s','{"role":"compaction","time":{"created":${time}},"cost":"PRIVATE"}');`);
	expect((await source.collect()).events.map(e=>[e.kind,e.id])).toEqual([
		['compaction','compaction:m'],['compaction','compaction:n'],['compaction','compaction:d'],['compaction','compaction:f'],
	]);
});

test('dsh can read summary metadata before the model call index is available', async () => {
	const source = fixture('dsh','sessions.sqlite',`
		CREATE TABLE sessions(session_id TEXT, head_segment_id INTEGER, parent_session TEXT, created_at INTEGER, cwd TEXT, inherited_count INTEGER);
		INSERT INTO sessions VALUES ('s',2,NULL,${time},'D:/demo',0);
		CREATE TABLE events(segment_id INTEGER, seq INTEGER, time INTEGER, type TEXT, codec INTEGER, data ANY);
		INSERT INTO events VALUES (2,1,${time+1},'compaction/summary',1,X'001122');`);
	expect((await source.collect()).events).toMatchObject([
		{kind:'session',session:'s'}, {kind:'compaction',id:'compaction:1',time:time+1,session:'s'},
	]);
});

test('dsh deduplicates owned summary markers across SQLite indexes, including cold and unmetered events', async () => {
	const source = fixture('dsh','sessions.sqlite',`
		CREATE TABLE sessions(session_id TEXT, head_segment_id INTEGER, parent_session TEXT, created_at INTEGER, cwd TEXT, inherited_count INTEGER);
		INSERT INTO sessions VALUES ('child',2,'a',${time},'D:/demo',2);
		CREATE TABLE llm_calls(segment_id INTEGER, seq INTEGER, time INTEGER, turn INTEGER, step INTEGER, provider TEXT, model TEXT, input_tokens INTEGER, output_tokens INTEGER, cache_read_tokens INTEGER, cache_write_tokens INTEGER);
		INSERT INTO llm_calls VALUES (2,2,${time+2},1,1,'p','m',1,2,NULL,NULL),(2,3,${time+3},1,1,'p','m',5,2,NULL,NULL);
		CREATE TABLE events(segment_id INTEGER, seq INTEGER, time INTEGER, type TEXT, codec INTEGER, data ANY);
		INSERT INTO events VALUES (2,1,${time+1},'compaction/summary',254,X''), (2,3,${time+3},'compaction/summary',254,X''),
			(2,4,${time+4},'compaction/summary',0,'{"summary":"PRIVATE","shadowedTokenCount":900}'),
			(2,5,${time+5},'compaction/end',0,'{"error":"PRIVATE"}');
		CREATE TABLE compactions(segment_id INTEGER, seq INTEGER, time INTEGER, kind TEXT, shadowed_tokens INTEGER);
		INSERT INTO compactions VALUES (2,1,${time+1},'summary',10),(2,3,${time+3},'summary',20),
			(2,6,${time+6},'summary',30),(2,7,${time+7},'prune',40);`);
	const {events} = await source.collect();
	const markers = events.filter(e=>e.kind==='compaction');
	expect(markers.map(e=>[e.id,e.time])).toEqual([['compaction:3',time+3],['compaction:4',time+4],['compaction:6',time+6]]);
	expect(markers[0]).toEqual({session:'child',parent:'a',origin:'child',entry:'CLI',project:'demo',kind:'compaction',
		id:'compaction:3',time:time+3,model:'m',provider:'p'});
	expect(events.filter(e=>e.kind==='usage').map(e=>[e.request,e.total])).toEqual([['1:1',3],['compaction:3:1:1',7]]);
	expect(JSON.stringify(events)).not.toContain('PRIVATE');
});

test("dsh reads physical derived calls including archived metadata and excludes inherited fork prefixes and tool bodies", async () => {
	const source = fixture("dsh", ".segments/sessions.sqlite", `
		CREATE TABLE sessions(session_id TEXT, head_segment_id INTEGER, parent_session TEXT, created_at INTEGER, cwd TEXT, inherited_count INTEGER);
		INSERT INTO sessions VALUES ('a',1,NULL,${time},'/demo',0),('b',2,'a',${time+10},'/demo',4);
		CREATE TABLE llm_calls(segment_id INTEGER, seq INTEGER, time INTEGER, turn INTEGER, step INTEGER, provider TEXT, model TEXT, input_tokens INTEGER, output_tokens INTEGER, cache_read_tokens INTEGER, cache_write_tokens INTEGER, reasoning_tokens INTEGER);
		INSERT INTO llm_calls VALUES (1,2,${time+2},1,1,'company','model',2,3,5,0,2),(2,2,${time+2},1,1,'company','model',2,3,5,0,2),(2,4,${time+12},2,1,'p','m',6,7,NULL,NULL,4);
		CREATE TABLE tool_results(segment_id INTEGER, seq INTEGER, time INTEGER, is_error INTEGER, call_seq INTEGER, error_code TEXT);
		INSERT INTO tool_results VALUES (2,6,${time+14},1,5,'PRIVATE_SENTINEL');
		CREATE TABLE events(segment_id INTEGER, seq INTEGER, time INTEGER, type TEXT, codec INTEGER, data BLOB);
		INSERT INTO events VALUES (1,2,${time+2},'assistant/message',254,X''),(2,4,${time+12},'assistant/message',1,X'001122');`);
	const { events } = await source.collect();
	expect(events.filter(e => e.kind === "usage").map(e => e.total).sort((a,b) => a! - b!)).toEqual([10,13]);
	expect(events.find(e => e.kind === "usage" && e.session === "b")).toMatchObject({ parent: "a", origin: "child", input: 6, output: 7, cacheRead: null, model: "m", provider: "p" });
	expect(events.find(e => e.kind === "tool_error")).toMatchObject({ session: "b", time: time + 14 });
	expect(JSON.stringify(events)).not.toContain("PRIVATE_SENTINEL");
});

test("dsh reconciles compressed attempts with settled calls, keeps errors and turn status, and distinguishes a rewind", async () => {
	const source = fixture("dsh", "sessions.sqlite", `
		CREATE TABLE sessions(session_id TEXT, head_segment_id INTEGER, parent_session TEXT, created_at INTEGER, cwd TEXT, inherited_count INTEGER, origin TEXT);
		INSERT INTO sessions VALUES ('b',2,'a',${time},'D:/work/demo',0,'rewind');
		CREATE TABLE llm_calls(segment_id INTEGER, seq INTEGER, time INTEGER, turn INTEGER, step INTEGER, provider TEXT, model TEXT, input_tokens INTEGER, output_tokens INTEGER, cache_read_tokens INTEGER, cache_write_tokens INTEGER);
		INSERT INTO llm_calls VALUES (2,4,${time+4},1,1,'p','m',20,1,5,NULL);
		CREATE TABLE events(segment_id INTEGER, seq INTEGER, time INTEGER, type TEXT, codec INTEGER, data ANY);
		INSERT INTO events VALUES (2,2,${time+2},'llm/retry-started',0,'{"turn":1,"step":1}'),
			(2,3,${time+3},'assistant/attempt',0,'{"turn":1,"step":1,"stream":[{"type":"chunk","chunk":{"type":"usage","usage":{"inputTokens":20,"outputTokens":1}}}]}'),
			(2,4,${time+4},'assistant/message',0,'{"turn":1,"step":1,"usage":{"inputTokens":20,"outputTokens":1,"cacheReadTokens":5}}'),
			(2,5,${time+5},'turn/end',0,'{"turn":1,"reason":{"kind":"completed"}}');`);
	const attempt = { turn: 1, step: 1, stream: [
		{ type: "chunk", chunk: { type: "usage", usage: { inputTokens: 4, outputTokens: 1 } } },
		{ type: "chunk", chunk: { type: "finish", reason: { kind: "error", failure: { status: 429, message: "PRIVATE_SENTINEL" } } } },
	] };
	const writer = new Database(source.file);
	try { writer.run(`INSERT INTO events VALUES (2,1,${time+1},'assistant/attempt',1,?)`, [Bun.zstdCompressSync(JSON.stringify(attempt))]); }
	finally { writer.close(); }
	const { events } = await source.collect();
	expect(events.find(e => e.kind === "session")).toMatchObject({ parent: "a", origin: "main", project: "demo" });
	expect(events.filter(e => e.kind === "usage").map(e => [e.id, e.attempt, e.total])).toEqual([["usage:1",1,5],["usage:4",2,26]]);
	expect(events.find(e=>e.id==='usage:4')?.replaces).toEqual(['usage:3']);
	expect(events.find(e => e.kind === "error")).toMatchObject({ id: "error:1", request: "1:1", attempt: 1, errorClass: "限流" });
	expect(events.find(e => e.kind === "completed")?.time).toBe(time + 5);
	expect(JSON.stringify(events)).not.toContain("PRIVATE_SENTINEL");
});

test("OpenCode skips incomplete and duplicated tool states, reports settled tool errors with no arguments", async () => {
	const source = fixture("opencode", "opencode.db", `${openSchema}
		CREATE TABLE part(id TEXT, session_id TEXT, message_id TEXT, data TEXT);
		INSERT INTO part VALUES ('prt_1','ses_a','msg_1','{"type":"tool","callID":"call_x","state":{"status":"error","input":"PRIVATE_SENTINEL","time":{"end":${time}}}}');
		CREATE TABLE session_part(call_id TEXT, session_id TEXT, message_id TEXT, type TEXT, data TEXT);
		INSERT INTO session_part VALUES ('call_x','ses_a','msg_1','tool','{"state":{"status":"error"},"time":{"completed":${time}}}'),
			('call_y','ses_a','msg_2','tool','{"state":{"status":"running"}}');`);
	const { events } = await source.collect();
	expect(events).toHaveLength(1);
	expect(events[0]).toMatchObject({ request: "msg_1", time, kind: "tool_error", errorClass: "工具" });
	expect(JSON.stringify(events)).not.toContain("PRIVATE_SENTINEL");
});

test('omp indexed projections keep old backfill, late inserts and alias precedence', async () => {
	const source = fixture('omp','stats.db',`
		CREATE TABLE messages(session_file TEXT,entry_id TEXT,timestamp INTEGER,input_tokens INTEGER,output_tokens INTEGER,UNIQUE(session_file,entry_id));
		CREATE TABLE tool_calls(session_file TEXT,tool_call_id TEXT,timestamp INTEGER,is_error INTEGER,UNIQUE(session_file,tool_call_id));
		INSERT INTO messages VALUES ('current.jsonl','a',${time},1,2),('current.jsonl','b',${time-1},2,3),
			('history.jsonl','x',${time},4,5),('a/copy.jsonl','c',${time},1,1),('b/copy.jsonl','c',${time-1},3,3);
		INSERT INTO tool_calls VALUES ('current.jsonl','x',${time},0),('current.jsonl','y',${time-1},1);`);
	const collect = () => read({tool:'omp',file:source.file,relative:'stats.db',offset:0,modified:time,size:statSync(source.file).size,
		ompCutoff: session => session === 'history' ? Infinity : time});
	expect((await collect()).events.map(e=>[e.id,e.time])).toEqual([['b',time-1],['x',time],['c',time],['tool:y',time-1]]);
	const writer = new Database(source.file);
	try { writer.exec(`INSERT INTO messages VALUES ('current.jsonl','late',${time-2},6,7)`); }
	finally { writer.close(); }
	expect((await collect()).events.find(e=>e.id==='late')?.total).toBe(13);
});

test('omp rounds fractional durations but keeps token counts integral and WAL files unchanged', async () => {
	const source = fixture('omp','stats.db');
	const writer = new Database(source.file);
	try {
		writer.exec(`PRAGMA journal_mode=WAL; CREATE TABLE messages(session_file TEXT, entry_id TEXT, timestamp INTEGER,
			input_tokens INTEGER, output_tokens INTEGER, duration REAL);
			INSERT INTO messages VALUES ('s.jsonl','a',${time},2,3,33.75),('s.jsonl','b',${time},1,1,0.2)`);
		const before = source.snapshot();
		expect((await source.collect()).events.map(e=>[e.durationMs,e.total])).toEqual([[34,5],[0,2]]);
		expect(source.snapshot()).toEqual(before);
		writer.exec(`INSERT INTO messages VALUES ('s.jsonl','c',${time},1.5,1,5)`);
		await expect(source.collect()).rejects.toThrow('malformed');
	} finally { writer.close(); }
});

test("omp stats fallback collapses Windows path aliases, preserves measured totals and excludes unpriced cost and error text", async () => {
	const id = conversation.slice(0, -3);
	const source = fixture("omp", "stats.db", `
		CREATE TABLE messages(session_file TEXT, entry_id TEXT, timestamp INTEGER, input_tokens INTEGER, output_tokens INTEGER, cache_read_tokens INTEGER, cache_write_tokens INTEGER, total_tokens INTEGER, provider TEXT, model TEXT, cost_total REAL, cost_unpriced INTEGER, agent_type TEXT, error_message TEXT, duration INTEGER, api TEXT);
		INSERT INTO messages VALUES ('C:\\Sessions\\test_${id}.jsonl','a',${time},5,2,1,1,9,'p','m',0,1,'sub','PRIVATE_SENTINEL',33,'protocol');
		INSERT INTO messages SELECT 'c:/sessions/test_${id}.jsonl',entry_id,timestamp,input_tokens,output_tokens,cache_read_tokens,cache_write_tokens,total_tokens,provider,model,cost_total,cost_unpriced,agent_type,error_message,duration,api FROM messages;
		CREATE TABLE tool_calls(session_file TEXT, tool_call_id TEXT, timestamp INTEGER, is_error INTEGER);
		INSERT INTO tool_calls VALUES ('c:/sessions/test_${id}.jsonl','x',${time+1},1);`);
	const { events } = await source.collect();
	expect(events).toHaveLength(2);
	expect(events.find(e => e.id === "a")).toMatchObject({ session: id, kind: "error", protocol: "protocol", origin: "child", amount: null, total: 9, durationMs: 33 });
	expect(events.find(e => e.kind === "tool_error")?.session).toBe(id);
	expect(JSON.stringify(events)).not.toContain("PRIVATE_SENTINEL");
});

// Synthetic Google protobuf wire fields. 1,750,000,000 seconds, 12 input, 7 output (3 reasoning), 1 write and 5 read.
const stamp = [8, 128, 195, 187, 194, 6];
const counters = [16, 12, 24, 7, 32, 1, 40, 5, 72, 3, 90, 2, 65, 66];
const step = Buffer.from([10, stamp.length, ...stamp, 74, counters.length, ...counters]);
const agSchema = "CREATE TABLE steps(idx INTEGER, step_type INTEGER, status INTEGER, metadata BLOB, step_payload TEXT);";

test("Antigravity step usage accepts completed model steps only, with native timestamps and no thinking double count", async () => {
	const source = fixture("antigravity", conversation, agSchema);
	const writer = new Database(source.file);
	try {
		for (const [idx, type, state] of [[0,15,3],[1,15,2],[2,14,3]]) writer.run("INSERT INTO steps VALUES (?,?,?,?,'PRIVATE_SENTINEL')", [idx,type,state,step]);
	} finally { writer.close(); }
	const { events } = await source.collect();
	expect(events).toHaveLength(1);
	expect(events[0]).toMatchObject({ kind: "usage", input: 12, output: 7, cacheWrite: 1, cacheRead: 5, total: 25, time });
	const db = openHistory(':memory:');
	try {
		const source = {tool:'antigravity',instance:'default',stream:conversation,generation:1};
		db.appendBatch(source,{from:0,to:2,events:[events[0],{...events[0],id:'second',time:time+1}]});
		const group = () => summarize({sources:[],status:'active'},db.overview(time,time+10)).tools[0];
		expect(group()).toMatchObject({sessionCount:1,sessions:0,unknown:1,total:50});
		db.appendBatch({...source,stream:'conversation_metadata.json'},{from:0,to:1,events:[
			{session:events[0].session,id:'modified',kind:'session',time:time+2}]});
		expect(group().sessionCount).toBe(1);
		expect(analyze(db.events()).totals).toMatchObject({sessionCount:1,newSessions:0,unknownSessions:1,total:50});
	} finally { db.close(); }
	expect(JSON.stringify(events)).not.toContain("PRIVATE_SENTINEL");
});

test("Antigravity skips undated steps without reserving their response IDs or inventing dates", async () => {
	const source = fixture("antigravity", conversation, agSchema);
	const writer = new Database(source.file);
	try {
		writer.run("INSERT INTO steps VALUES (1,15,3,?,NULL)", [Buffer.from([74,counters.length,...counters])]);
		expect((await source.collect()).events).toEqual([]);
		writer.run("INSERT INTO steps VALUES (2,15,3,?,NULL)", [step]);
		writer.run("INSERT INTO steps VALUES (3,23,3,?,NULL)", [Buffer.from([74,2,16,99])]);
		const { events } = await source.collect();
		expect(events.map(e => [e.id,e.time,e.total])).toEqual([["AB",time,25]]);
	} finally { writer.close(); }
});

test("Antigravity retains dated generations on both sides of an undated call", async () => {
	const source = fixture("antigravity", conversation, "CREATE TABLE gen_metadata(idx INTEGER, data BLOB);");
	const writer = new Database(source.file);
	try {
		const timing = [74,stamp.length+2,34,stamp.length,...stamp];
		for (const idx of [1,2,3]) {
			const chat = [34,2,16,idx,...(idx === 2 ? [] : timing)];
			writer.run("INSERT INTO gen_metadata VALUES (?,?)", [idx,Buffer.from([10,chat.length,...chat])]);
		}
	} finally { writer.close(); }
	expect((await source.collect()).events.map(e => [e.id,e.time,e.total])).toEqual([
		["generation:1",time,1], ["generation:3",time,3],
	]);
});

test("Antigravity dates only verified generations from non-completed steps", async () => {
	const source = fixture("antigravity", conversation, `${agSchema} CREATE TABLE gen_metadata(idx INTEGER, data BLOB);`);
	const writer = new Database(source.file);
	try {
		for (const i of [1,2,3,4,5,6,7,8,9,10,11]) {
			const usage = [16,12,24,7,90,1,64+i];
			const link = i === 2 || i === 9 ? [] : [162,1,2,24,i === 3 ? 99 : i];
			const metadata = Buffer.from([10,stamp.length,...stamp,74,usage.length,...usage,...link]);
			writer.run("INSERT INTO steps VALUES (?,15,?,?,NULL)",[i,i >= 8 ? 7 : i === 2 ? 6 : 5,metadata]);
			if (i === 7) continue;
			if (i === 4) usage[6] = 90;
			if (i === 5 || i === 10) usage[1] = 13;
			if (i === 11) usage[6] = 90;
			const chat = [34,usage.length,...usage];
			writer.run("INSERT INTO gen_metadata VALUES (?,?)",[i,Buffer.from([10,chat.length,...chat,18,1,i === 6 ? 7 : i])]);
		}
	} finally { writer.close(); }
	expect((await source.collect()).events.map(e=>[e.id,e.time,e.total])).toEqual([["A",time,19],["B",time,19],["H",time,19],["I",time,19]]);
});

test("Antigravity generation metadata joins step time by response ID without replaying steps, estimates or duplicated responses", async () => {
	const source = fixture("antigravity", conversation, `${agSchema} CREATE TABLE gen_metadata(idx INTEGER, data BLOB);`);
	const chat = [34,counters.length,...counters,154,1,3,97,98,99];
	const writer = new Database(source.file);
	try {
		writer.run("INSERT INTO steps VALUES (3,15,3,?,NULL)", [step]);
		for (const idx of [4,5]) writer.run("INSERT INTO gen_metadata VALUES (?,?)", [idx,Buffer.from([10,chat.length,...chat])]);
		writer.run("INSERT INTO gen_metadata VALUES (6,?)", [Buffer.from([10,6,74,4,82,2,8,99])]);
	} finally { writer.close(); }
	const { events } = await source.collect();
	expect(events).toHaveLength(1);
	expect(events[0]).toMatchObject({ total: 25, time, model: "abc" });
});

test("unrecognized schema, malformed data and concurrent rollback journals fail without leaking file names or creating files", async () => {
	const foreign = fixture("omp", "stats.db", "CREATE TABLE unrelated(key TEXT);");
	await expect(foreign.collect()).rejects.toThrow(/^unsupported$/);
	const corrupt = fixture("antigravity", conversation, `${agSchema} INSERT INTO steps VALUES (1,15,3,X'4A0518',NULL);`);
	await expect(corrupt.collect()).rejects.toThrow(/^malformed$/);
	const rollback = fixture("opencode", "opencode.db", openSchema);
	writeFileSync(`${rollback.file}-journal`, Buffer.alloc(1024,1));
	const before = rollback.snapshot();
	await expect(rollback.collect()).rejects.toThrow(/^locked$/);
	expect(rollback.snapshot()).toEqual(before);
});
