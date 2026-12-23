import { expect, test } from "bun:test";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { matches, read } from "./documents";
import { openHistory } from '../history';

const modified = 1750000000000;
const uuid = "abbc1234-aaaa-4567-8123-0123456789ab";
async function collect(tool: string, relative: string, data: string | Buffer, newer?: string) {
	await mkdir(".tmp", { recursive: true });
	const dir = await mkdtemp(".tmp/documents-");
	try {
		const file = `${dir}/${relative.split("/").pop()}`;
		await writeFile(file, data);
		if (newer) await writeFile(`${dir}/${newer}`, "");
		const size = Buffer.byteLength(data);
		const batch = await read({tool, relative, file, modified, size, offset: 0});
		expect(batch.next).toBe(newer ? 0 : size);
		expect(JSON.stringify(batch.events)).not.toContain("PRIVATE");
		return batch.events;
	} finally {
		await rm(dir, {recursive: true, force: true});
	}
}
function lines(...rows: unknown[]) {
	return rows.map(row => JSON.stringify(row)).join("\n") + "\n";
}

test("only transcript, metadata and canonical generation paths qualify", () => {
	for (const [tool, path] of [["gemini", "x/chats/oauth_creds.json"], ["cursor", "x/agent-transcripts/config.jsonl"],
		["dsh", "x/session.v01.jsonl"], ["antigravity", "secrets.json"], ["gemini", "../chats/session-x.json"]]) {
		expect(matches(tool, path)).toBe(false);
	}
});

test('Gemini keeps finite usage when another counter overflows', async () => {
	const data = '{"sessionId":"s","startTime":1,"messages":[{"type":"gemini","id":"m","timestamp":2,"tokens":{"input":1e999,"output":3,"total":7}}]}';
	const events = await collect('gemini','p/chats/session-a.json',data);
	expect(events[1]).toMatchObject({output:3,total:7});
	expect(events[1].input).toBeUndefined();
});
test("Gemini preserves total including thoughts without adding cached input twice", async () => {
	const header = {sessionId: uuid, startTime: new Date(modified).toISOString()};
	const msg = {id: "m", timestamp: header.startTime, type: "gemini", model: "gemini-2", content: "PRIVATE",
		tokens: {input: 12, cached: 5, output: 4, thoughts: 2, total: 18}};
	const json = await collect("gemini", "p/chats/session-a.json", JSON.stringify({...header, messages: [msg]}));
	const log = await collect("gemini", "p/chats/session-a.jsonl", lines(header, {...msg, tokens: undefined}, msg));
	expect(log).toEqual(json);
	expect(json.filter(e => e.kind === "usage")).toMatchObject([{input: 12, cacheRead: 5, output: 6, total: 18}]);
	await expect(collect("gemini", "p/chats/session-a.json", "{PRIVATE")).rejects.toThrow("malformed");
});

test("Gemini JSONL counts embedded history and legacy checkpoints once across replay", async () => {
	const timestamp = new Date(modified).toISOString();
	const header = {sessionId: uuid, projectHash: "project", startTime: timestamp};
	const msg = {id: "a", timestamp, type: "gemini", content: "PRIVATE",
		tokens: {input: 12, cached: 5, output: 4, thoughts: 2, tool: 3, total: 21}};
	const next = {...msg, id: "b"};
	const corrected = {...next, tokens: {...next.tokens, output: 5, total: 22}};
	const error = {id: "err", type: "error", timestamp, content: "PRIVATE"};
	const events = await collect("gemini", "p/chats/session-a.jsonl", lines(
		{...header, messages: [msg]}, {$set: {messages: [next, error]}},
		{$set: {messages: [next, error]}}, corrected,
		{$patch: {removeIds: ["b"]}}, {$rewindTo: "a"},
		{type: "user", content: "PRIVATE", messages: [{...msg, id: "fake"}]},
	));
	expect(events).toMatchObject([
		{kind: "session"},
		{kind: "usage", request: "a", input: 12, cacheRead: 5, output: 6, total: 21},
		{kind: "usage", request: "b", output: 7, total: 22, revision: 1},
		{kind: "error", id: "error:err"},
	]);
});

test("Cursor nested JSONL and plain transcripts give session evidence only", async () => {
	for (const [path, text] of [[`${uuid}/${uuid}.jsonl`, lines({role: "assistant", message: {content: "PRIVATE"}, tokens: 21})],
		[`${uuid}.txt`, "user:\nPRIVATE\nassistant:\nPRIVATE"]]) {
		const rows = await collect("cursor", `project/agent-transcripts/${path}`, text);
		expect(rows).toMatchObject([{session: uuid, kind: "session", project: "project", time: modified}]);
		expect(rows[0].total).toBeUndefined();
	}
});

test("Cursor file times fit integer history timestamps even on high-resolution filesystems", async () => {
	const relative = `project/agent-transcripts/${uuid}.txt`;
	const {events} = await read({tool:'cursor',relative,file:relative,modified:modified+0.875,size:9,offset:0});
	expect(events[0]).toMatchObject({id:`modified:${modified}`,time:modified});
});

test("Antigravity cache excludes internal conversations and private fields", async () => {
	const entry = {last_modified_time: new Date(modified).toISOString(), title: "PRIVATE"};
	const data = {conversations: {[uuid]: entry, [uuid.replace("a", "b")]: {...entry, is_internal: true}}};
	expect(await collect("antigravity", "conversation_metadata.json", JSON.stringify(data)))
		.toMatchObject([{kind: "session", session: uuid, time: modified}]);
});

test('DSH records a blocked turn and a later resolution without exposing the prompt', async () => {
	const turn = (seq:number,kind:string) => ({seq,type:'turn/end',time:modified+seq,data:{reason:{kind,text:'PRIVATE'}}});
	const rows = await collect('dsh','p/s/session.v4.jsonl',lines({type:'session',id:'s',version:4,createdAt:modified},turn(1,'blocked'),turn(2,'completed')));
	expect(rows.map(row=>row.kind)).toEqual(['session','waiting','completed']);
	expect(JSON.stringify(rows)).not.toContain('PRIVATE');
});

test("DSH lineage alone does not make a conversation a subagent", async () => {
	for (const origin of ["rewind", "side", undefined, "subagent"]) {
		const data = lines({type: "session", id: "fork", version: 4, parentSession: "source", createdAt: modified, origin});
		const rows = await collect("dsh", "p/fork/session.v4.jsonl", data);
		expect(rows).toMatchObject([{parent: "source", origin: origin === "subagent" ? "child" : "main"}]);
	}
});

test('DSH records owned summaries without usage once, ignoring the lock, tool pruning and inherited summaries', async () => {
	const header = {type:'session',id:'child',parentSession:'parent',origin:'subagent',version:4,createdAt:modified,isSeeded:true};
	const summary = (seq:number) => ({seq,type:'compaction/summary',time:modified+seq,
		data:{provider:'p',model:'m',summary:'PRIVATE',rawOutput:'PRIVATE',shadowedTokenCount:900}});
	const rows = await collect('dsh','p/child/session.v4.jsonl',lines(header,summary(0),
		{seq:1,type:'session/end-seed',data:{inherited:true}}, {seq:2,type:'compaction/start',data:{}},
		summary(3), summary(3), {seq:4,type:'compaction/end',data:{}}, {seq:5,type:'compaction/prune',data:{}}));
	expect(rows.slice(1)).toEqual([{kind:'compaction',id:'compaction:3',session:'child',parent:'parent',origin:'child',
		entry:'CLI',time:modified+3,provider:'p',model:'m'}]);
});

test('DSH compaction is a separate request when an ordinary attempt fails on the same step', async () => {
	const event = (seq:number,type:string,stream:unknown[]=[]) => ({seq,type,time:modified+seq,
		data:{turn:1,step:2,usage:{inputTokens:3,outputTokens:2},stream}});
	const events = await collect('dsh','p/s/session.v4.jsonl',lines({type:'session',id:'s',version:4,createdAt:modified},
		event(1,'assistant/attempt',[{type:'chunk',chunk:{type:'finish',reason:{kind:'error'}}}]),event(2,'compaction/summary')));
	expect(events.filter(e=>e.kind==='compaction')).toMatchObject([{id:'compaction:2',time:modified+2}]);
	const db = openHistory(':memory:');
	const key = {tool:'dsh',instance:'local',stream:'session.v4.jsonl',generation:1};
	try {
		db.appendBatch(key,{from:0,to:3,events:events.map(row=>({...row,request:row.id==='usage:2'?'1:2':row.request}))});
		for (const generation of [2,3]) db.record({...key,generation},{from:0,to:3,events},'stamp','anchor');
		expect(db.overview(modified,modified+5).totals).toMatchObject({requests:2,errorCount:1,total:10});
	} finally {db.close();}
});

test("DSH v0 keeps own calls across empty seed markers and settles each stream attempt once", async () => {
	const header = {type:"session",version:0,id:"legacy",createdAt:modified};
	const event = (seq:number,type:string,extra={}) => ({seq,type,time:modified+seq,data:{turn:1,step:2,...extra}});
	const chunk = (seq:number,inputTokens:number) => event(seq,"assistant/chunk",{chunk:{type:"usage",usage:{inputTokens,outputTokens:0}}});
	const body = lines(chunk(0,3),event(1,"llm/retry-started"),chunk(2,0),event(3,"llm/retry-started"),
		{type:"text-chunks",firstSeq:4,data:{}},chunk(8,5),event(9,"assistant/message",{usage:{inputTokens:5,outputTokens:2}}),
		event(10,"session/end-seed"),event(11,"compaction/summary",{usage:{inputTokens:1,outputTokens:1}}));
	const rows = await collect("dsh","p/session.jsonl.zstd",Bun.zstdCompressSync(lines(header)+body));
	expect(rows.filter(e=>e.kind==='usage').map(e=>[e.id,e.total])).toEqual([["usage:0",3],["usage:9",7],["usage:11",2]]);
	expect(rows.filter(e=>e.kind==='compaction')).toMatchObject([{id:'compaction:11'}]);
	for (const version of [0,1]) {
		const file = version ? "p/session.v1.jsonl" : "p/session.jsonl";
		const own = await collect("dsh",file,lines({...header,version,seedLength:8})+body);
		expect(own.filter(e=>e.kind==='usage').map(e=>[e.id,e.total,e.attempt])).toEqual([["usage:9",7,1],["usage:11",2,1]]);
		expect(own.filter(e=>e.kind==='compaction')).toMatchObject([{id:'compaction:11'}]);
		await expect(collect("dsh",file,lines({...header,version,seedLength:-1})+body)).rejects.toThrow("malformed");
	}
});

test("DSH excludes inherited data and obsolete generations, folds retries and final settlements", async () => {
	const path = "--project--/child/session.v4.jsonl";
	const header = lines({type: "session", id: "child", version: 4, parentSession: "main", createdAt: modified, isSeeded: true});
	const event = (seq: number, type: string, extra = {}) => ({seq, type, time: modified + seq, data: {turn: 1, step: 2, ...extra}});
	const usage = {inputTokens: 3, cacheReadTokens: 7, outputTokens: 1};
	const stream = [{type: "chunk", chunk: {type: "usage", usage}}];
	const body = lines(event(0, "assistant/message", {usage}), event(1, "session/end-seed", {inherited: true}),
		event(2, "assistant/attempt", {stream}), event(3, "llm/retry-started"), event(4, "assistant/attempt", {stream}),
		event(5, "assistant/message", {usage: {...usage, outputTokens: 2}, message: {content: "PRIVATE"}}),
		event(6, "tool/result", {message: {isError: true, content: "PRIVATE"}}));
	const rows = await collect("dsh", path, header + body);
	expect(rows.at(-1)).toMatchObject({id: "tool:6", kind: "tool_error", errorClass: "工具"});
	await expect(collect("dsh", `${path}.zstd`, "PRIVATE")).rejects.toThrow("malformed");
	expect(rows.filter(row => row.kind === "usage")).toMatchObject([{attempt: 1, total: 11}, {attempt: 2, total: 12, parent: "main"}]);
	const compressed = Buffer.concat([Bun.zstdCompressSync(header), Bun.zstdCompressSync(body)]);
	expect(await collect("dsh", `${path}.zstd`, compressed)).toEqual(rows);
	expect(await collect("dsh", path, header + body, "session.v5.jsonl")).toEqual([]);
});
