import { test, expect } from "bun:test";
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
	const service = startMonitor(path, [source]);
	try {
		await service.refresh();
		expect(service.snapshot()).toEqual({ status: "active", count: 2, known: 1, total: 12 });
		appendFileSync(file, "\n");
		const pending = service.refresh();
		await Promise.all([pending, service.stop(), service.stop()]);
		expect(readdirSync(dir).sort()).toEqual(["config.yml", "rows"]);
		expect(readFileSync(file, "utf8")).toBe("12\nnull\n0\n");
		expect(readFileSync(`${dir}/config.yml`, "utf8")).toBe("FORBIDDEN");
		expect(source.opened).toEqual(["rows", "rows"]);
		rmSync(dir, { recursive: true });
		const reopened = startMonitor(path, []);
		expect(reopened.snapshot()).toEqual({ status: "empty", count: 3, known: 2, total: 12 });
		await reopened.stop();
		const history = openHistory(path);
		expect(history.position(source.key)).toBe(3);
		history.close();
	} finally {
		await service.stop();
		rmSync(root, { recursive: true });
	}
});

test("rejects overlapping data roots before opening the database and reports source failures", async () => {
	const root = mkdtempSync(resolve(".tmp/service-"));
	const source = fixtureSource(root);
	expect(() => startMonitor(`${root}/db/history.db`, [source])).toThrow("overlap");
	expect(readdirSync(root)).toEqual([]);
	mkdirSync(`${root}/src`);
	const service = startMonitor(`${root}/db/history.db`, [fixtureSource(`${root}/src`)]);
	await service.refresh();
	expect(service.snapshot().status).toBe("failed");
	await service.stop();
	rmSync(root, { recursive: true });
});
