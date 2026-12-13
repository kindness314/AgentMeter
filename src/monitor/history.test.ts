import { Database } from "bun:sqlite";
import { afterEach, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { openHistory } from "./history";
import { analyze } from "../../web/analytics.js";
import { summarize } from "../../desktop/monitor-hud.cjs";

mkdirSync(".tmp", { recursive: true });
const roots: string[] = [];
function file() {
	const dir = mkdtempSync(".tmp/history-");
	roots.push(dir);
	return `${dir}/history.db`;
}
afterEach(() => { for (const dir of roots.splice(0)) rmSync(dir, { recursive: true }); });

const stream = { tool: "fixture", instance: "i1", stream: "s", generation: 1 };
const first = { project: "p", session: "root", id: "e1", time: 1700000000000, kind: "usage", total: 12, text: "PRIVATE_SENTINEL" };
const child = { ...first, session: "child", parent: "root", id: "e2", time: first.time + 1, total: null };
const zero = { ...first, id: "e3", time: first.time + 2, total: 0 };
const a = { from: 0, to: 2, events: [first, child] };

test("keeps parent evidence, zero and unknown across reopen without payload", () => {
	const path = file();
	let db = openHistory(path);
	expect(db.summary()).toEqual({ count: 0, known: 0, total: null });
	db.appendBatch(stream, a);
	db.appendBatch(stream, { from: 2, to: 3, events: [zero] });
	db.close();
	db = openHistory(path);
	expect(db.summary()).toEqual({ count: 3, known: 2, total: 12 });
	expect(db.event(stream, "child", "e2")).toMatchObject({ parent: "root", project: "p", total: null });
	expect(db.event(stream, "root", "e3")?.total).toBe(0);
	db.close();
	expect(readFileSync(path).includes("PRIVATE_SENTINEL")).toBe(false);
});

test("conflict rolls back the batch, aliases deduplicate and instances remain independent", () => {
	const path = file();
	let db = openHistory(path);
	db.appendBatch(stream, a);
	expect(() => db.appendBatch(stream, { from: 2, to: 4, events: [zero, { ...first, total: 99 }] })).toThrow("conflict");
	db.close();
	db = openHistory(path);
	expect(db.position(stream)).toBe(2);
	expect(db.event(stream, "root", "e3")).toBeNull();
	db.appendBatch(stream, a);
	db.appendBatch({ ...stream, stream: "alias" }, a);
	db.appendBatch({ ...stream, instance: "i2" }, a);
	expect(db.summary()).toEqual({ count: 4, known: 2, total: 24 });
	db.appendBatch(stream, { from: 2, to: 3, events: [zero] });
	db.appendBatch(stream, a);
	expect(db.position(stream)).toBe(3);
	db.close();
});

test("snapshot totals exclude failed rows, survive a rollback and never mutate previously returned values", () => {
	const db = openHistory(file());
	try {
		const before = db.summary();
		db.appendBatch(stream,{...a,events:[{...first,kind:'error'},child]});
		const failed = db.summary();
		expect(() => db.appendBatch(stream,{from:2,to:4,events:[zero,first]})).toThrow('conflict');
		expect(db.summary()).toEqual({count:2,known:0,total:null});
		db.appendBatch(stream,{from:2,to:3,events:[zero]});
		expect(before).toEqual({count:0,known:0,total:null});
		expect(failed).toEqual({count:2,known:0,total:null});
		expect(db.summary()).toEqual({count:3,known:1,total:0});
	} finally { db.close(); }
});

test("a migrated source fills missing dimensions without downgrading or double-counting", () => {
	const db = openHistory(file());
	const key = { ...stream, tool: "opencode" };
	const enriched = { ...first, model: "M", provider: "P" };
	db.record(key, { from: 0, to: 1, events: [first] }, "a", "");
	expect(db.record({ ...key, stream: "sql" }, { from: 0, to: 1, events: [enriched] }, "b", "")).toBe(true);
	db.record({ ...key, stream: "sql" }, { from: 1, to: 2, events: [child] }, "b2", "");
	db.record({ ...key, generation: 2 }, { from: 0, to: 1, events: [first] }, "c", "");
	expect(db.event(key, "root", "e1")).toMatchObject({ model: "M", provider: "P", total: 12 });
	expect(db.summary()).toEqual({ count: 2, known: 1, total: 12 });
	expect(() => db.record({ ...key, stream: "bad" }, { from: 0, to: 1, events: [{ ...first, total: 15 }] }, "d", "")).toThrow("conflict");
	db.close();
});

test("daily surface matches full analytics across midnight, instance aliases, unknown costs and equal-time status changes", () => {
	const db = openHistory(file());
	const from = new Date(2026, 2, 8).getTime(), to = new Date(2026, 2, 9).getTime();
	const snapshot = {status:"active",sources:[]};
	try {
		const batch = [
			{session:"same",id:"before",kind:"active",time:from-1,origin:"main"},
			{session:"same",id:"request",kind:"usage",time:from,input:3,output:5,total:8},
			{session:"same",id:"tomorrow",kind:"failed",time:to,origin:"child"},
			{session:"child",id:"parent",kind:"session",time:from-50,parent:"same"},
			{session:"child",id:"a",kind:"completed",time:from+5},
			{session:"child",id:"b",kind:"failed",time:from+5},
			{session:"child",id:"err",kind:"error",time:from+6,total:1234},
			{session:"child",id:"tool",kind:"tool_error",time:from+7},
			{session:"hidden",id:"old",kind:"usage",time:from-1,total:999},
		];
		db.appendBatch(stream,{from:0,to:1,events:batch});
		db.appendBatch({...stream,instance:"i2"},{from:0,to:1,events:[{session:"same",id:"x",kind:"usage",time:to-1,total:0,origin:"main",parent:"fork"}]});
		db.appendBatch({...stream,tool:"cursor"},{from:0,to:1,events:[{session:"s",id:"unknown",kind:"usage",time:from,total:null}]});
		for (const period of [{from,to},{from:to,to:to+1},{from:to+1,to:to+2}]) {
			const expected = summarize(snapshot,analyze(db.events(),period));
			const actual = summarize(snapshot,db.overview(period.from,period.to));
			expect(actual).toEqual(expected);
		}
	} finally { db.close(); }
});

test("history sync sends new rows once, reloads on cursor loss and replaces corrected values", () => {
	const db = openHistory(file());
	const key = {...stream,tool:"claude"};
	try {
		db.record(key,{from:0,to:1,events:[first]},"a","");
		const initial = db.sync();
		expect([...initial.rows]).toEqual(db.events());
		db.record(key,{from:1,to:2,events:[child]},"b","");
		const delta = db.sync(initial.cursor);
		expect(delta.append).toBe(true);
		expect([...delta.rows].map(row=>row.id)).toEqual([child.id]);
		const stale = db.sync(initial.cursor);
		expect(stale.append).toBe(false);
		expect([...stale.rows]).toEqual(db.events());
		db.record(key,{from:2,to:3,events:[{...child,total:22}]},"c","");
		const corrected = db.sync(stale.cursor);
		expect(corrected.append).toBe(false);
		expect([...corrected.rows].map(row=>row.total).sort()).toEqual([12,22]);
		expect(() => db.record(key,{from:3,to:4,events:[zero,{...first,kind:"failed"}]},"d","")).toThrow("conflict");
		const next = db.sync(corrected.cursor);
		expect([...next.rows]).toEqual(next.append ? [] : db.events());
		expect(db.summary().count).toBe(2);
	} finally { db.close(); }
});

test("a panel hidden during a large import reloads a complete snapshot", () => {
	const db = openHistory(file());
	try {
		db.appendBatch(stream,a);
		const initial = db.sync();
		expect([...initial.rows]).toHaveLength(2);
		const imported = Array.from({length:4097},(_,i)=>({...zero,id:`import-${i}`}));
		db.appendBatch(stream,{from:2,to:4099,events:imported});
		const result = db.sync(initial.cursor);
		expect(result.append).toBe(false);
		const all = [...result.rows];
		expect(all).toHaveLength(4099);
		expect(all.some(row=>row.id === first.id && row.total === 12)).toBe(true);
	} finally { db.close(); }
});

for (const version of [2, 3]) test(`v${version} upgrade retains usage and source offsets`, () => {
	const path = file();
	let db = openHistory(path);
	db.record(stream, a, "old", "hash");
	db.close();
	const previous = new Database(path);
	previous.exec(`DROP TABLE superseded_usage; ${version === 2 ? 'DROP TABLE omp_fallback;' : ''} PRAGMA user_version=${version}`);
	previous.close();
	db = openHistory(path);
	try {
		expect(db.summary()).toEqual({count:2,known:1,total:12});
		expect(db.checkpoint(stream)).toMatchObject({offset:2,anchor:"hash"});
	} finally { db.close(); }
});

for (const version of [0, 5]) test(`preserves existing data on migration failure v${version}`, () => {
	const path = file();
	let raw = new Database(path);
	raw.exec(`CREATE TABLE positions (n INTEGER); INSERT INTO positions VALUES (42); PRAGMA user_version=${version}`);
	raw.close();
	expect(() => openHistory(path)).toThrow();
	raw = new Database(path);
	expect(raw.query("pragma user_version").get()).toEqual({ user_version: version });
	expect(raw.query("select n from positions").get()).toEqual({ n: 42 });
	expect(raw.query("select name from sqlite_master where name='events'").get()).toBeNull();
	raw.close();
});
