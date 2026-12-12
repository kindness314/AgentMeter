import { Database } from "bun:sqlite";
import { afterEach, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { openHistory } from "./history";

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

for (const version of [0, 2]) test(`preserves existing data on migration failure v${version}`, () => {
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
