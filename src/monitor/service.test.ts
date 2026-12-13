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

test("rejects overlapping data roots and reports source failures", async () => {
	const root = mkdtempSync(resolve(".tmp/service-"));
	const service = startMonitor(`${root}/db/history.db`, fixtureSource(root));
	await service.refresh();
	expect(service.snapshot().status).toBe("failed");
	await service.stop();
	rmSync(root, { recursive: true });
});
