// Match the Node pipe implementation used by the Electron main process.
const { spawnSync, execFileSync } = require("node:child_process");
const { resolve } = require("node:path");
const { decodePage } = require('../../web/analytics.js');
const { mkdtempSync, rmSync, mkdirSync, writeFileSync } = require("node:fs");
const assert = require("node:assert/strict");
const dir = mkdtempSync(resolve(".tmp/protocol-"));
process.on("exit", () => rmSync(dir, { recursive: true }));
mkdirSync(resolve(dir, "history"));
const file = resolve(dir, "history/history.db");
execFileSync("bun", ["src/monitor/testing/seed.ts", file]);
const routes = ["model", "setting", "settings", "role", "agent-model", "agent-disabled", "agent-settings", "refresh-models",
	"models/override", "models/add", "providers/upsert", "session-refresh/events", "session-refresh/result", "config"];
const comparison = { from: -1, to: 2 };
const badRanges = [null, false, comparison, [], [null], [[0, 1]], [comparison, null], [comparison, comparison, comparison],
	[{ from: 0 }], [{ from: 1, to: 1 }], [{ from: 2, to: 1 }], [{ from: '0', to: 1 }], [{ from: 0, to: 1.5 }],
	[{ from: 0, to: Number.MAX_SAFE_INTEGER + 1 }], [comparison, { ...comparison, extra: true }]];
const invalid = [...routes.map(route => JSON.stringify({ type: `/api/${route}` })), "{", "null", "X".repeat(6000),
	'{"type":"overview","from":0,"to":-1}', '{"type":"overview","from":"0","to":100}',
	'{"type":"events","cursor":-1}', '{"type":"events","cursor":"1"}',
	...badRanges.map(ranges => JSON.stringify({ type: 'events', ranges })),
	...[null, 0, 1.5, Number.MAX_SAFE_INTEGER + 1].map(cursor => JSON.stringify({ type: 'events', cursor, ranges: [comparison] })),
	'{"type":"events","range":[]}', '{"type":"events","cursor":1,"extra":true}',
	JSON.stringify({ type: 'events', ranges: [comparison], extra: true }),
	JSON.stringify({ type: "shutdown", path: "PRIVATE" })];
for (const shutdown of [false, true]) {
	const lines = [...invalid, '{"type":"snapshot"}'];
	if (shutdown) lines.push('{"type":"shutdown"}');
	const result = spawnSync(resolve(".tmp/monitor-worker.exe"), [file], { cwd: dir, input: lines.join("\n") + "\n", encoding: "utf8", timeout: 10000,
		env: { PATH: dir, HOME: dir, USERPROFILE: dir, TEMP: dir, TMP: dir, SystemRoot: process.env.SystemRoot } });
	assert.ifError(result.error);
	assert.equal(result.stderr, "");
	assert.equal(result.status, 0);
	const messages = result.stdout.trim().split(/\r?\n/).map(line => JSON.parse(line));
	assert.deepEqual(messages.pop(), { type: "stopped" });
	const { sources, revision, ...summary } = messages.pop();
	assert.equal(new Set(sources.map(source => source.tool)).size, 9);
	assert.ok(sources.every(source => source.root.startsWith(dir)));
	assert.deepEqual(summary, { type: "summary", status: "empty", count: 1, known: 1, total: 0 });
	assert.deepEqual(messages, [{ type: "ready" }, ...invalid.map(() => ({ type: "invalid" }))]);
}
const sessions = resolve(dir, '.pi/agent/sessions');
mkdirSync(sessions, {recursive:true});
const timestamp = 1700000000000;
const rows = [{type:'session',timestamp,id:'paged'}, ...Array.from({length:1024}, (_,i) => ({type:'message',timestamp,id:`p${i}`,message:{role:'assistant',usage:{input:i,output:1}}}))];
writeFileSync(resolve(sessions,'paged.jsonl'),rows.map(row=>JSON.stringify(row)+'\n').join(''));
const current = { from: timestamp, to: timestamp + 1 };
const requests = [
	{ type: 'overview', ...current }, { type: 'events' }, { type: 'events', cursor: 1 },
	{ type: 'events', ranges: [current] }, { type: 'events', cursor: 3, ranges: [current] },
	{ type: 'events', cursor: 4, ranges: [comparison] },
	{ type: 'events', cursor: 5, ranges: [current, comparison] },
	{ type: 'events', cursor: 6, ranges: [current, comparison] },
	{ type: 'events', cursor: 7, ranges: [{ from: 2, to: timestamp }] },
	{ type: 'events', cursor: 8 }, { type: 'shutdown' },
];
const result = spawnSync(resolve('.tmp/monitor-worker.exe'),[file],{cwd:dir,encoding:'utf8',timeout:10000,maxBuffer:2*1024*1024,
	input:requests.map(request => JSON.stringify(request)).join('\n') + '\n',
	env:{PATH:dir,HOME:dir,USERPROFILE:dir,TEMP:dir,TMP:dir,SystemRoot:process.env.SystemRoot}});
assert.ifError(result.error);
assert.equal(result.status,0);
const pages = result.stdout.trim().split(/\r?\n/).map(line=>JSON.parse(line));
assert.deepEqual(pages[0], { type: 'ready' });
assert.equal(pages[1].type, 'overview');
assert.equal(pages[1].totals.total,524800);
assert.equal(pages[1].groups[0].key,'pi');
assert.equal(pages[1].groups[0].sessions,1);
assert.ok(!JSON.stringify(pages[1]).includes('paged'));
let index = 2;
function readEvents(cursor, append, sizes) {
	const batch = pages.slice(index, index + sizes.length);
	index += batch.length;
	assert.deepEqual(batch.map(page => page[0]), sizes);
	assert.deepEqual(pages[index++], { type: 'end', append, cursor });
	return batch.flatMap(decodePage);
}
const events = readEvents(1, false, [512, 512, 2]);
readEvents(2, true, []);
assert.deepEqual(readEvents(3, false, [512, 512, 1]), events.filter(row => row.session === 'paged'));
readEvents(4, true, []);
assert.deepEqual(readEvents(5, false, [1]), events.filter(row => row.tool === 'fixture'));
assert.deepEqual(readEvents(6, false, [512, 512, 2]), events);
readEvents(7, true, []);
readEvents(8, false, []);
assert.deepEqual(readEvents(9, false, [512, 512, 2]), events);
assert.deepEqual(pages.slice(index), [{ type: 'stopped' }]);
assert.equal(events.find(row=>row.tool==='fixture').total,0);
assert.equal(events.some(row=>Object.values(row).includes(null)),false);
const usage = events.filter(row=>row.session==='paged' && row.kind==='usage');
assert.equal(new Set(usage.map(row=>row.id)).size,1024);
assert.equal(usage.find(row=>row.id==='p0').input,0);
assert.ok(usage.every(row=>row.time===timestamp && row.output===1 && row.total===row.input+1));
assert.ok(events.filter(row=>row.kind==='session').every(row=>!('input' in row)));
assert.equal(usage.reduce((sum,row)=>sum+row.total,0),524800);
