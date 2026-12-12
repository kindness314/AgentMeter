import { Database } from "bun:sqlite";
import { afterEach, expect, test } from "bun:test";
import { appendFileSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { startMonitor } from "./service";
import { discover } from "./discovery";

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
		INSERT INTO messages VALUES ('current.jsonl','index-id',${timestamp},3,2,5), ('old.jsonl','2',${timestamp},6,4,10)`);
	db.close();
	const service = startMonitor(path, discover(home));
	try {
		await service.refresh();
		expect(service.snapshot()).toMatchObject({ known: 2, total: 15 });
		await service.rebuild();
		expect(service.snapshot()).toMatchObject({ known: 2, total: 15 });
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
