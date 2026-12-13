import { expect, spyOn, test } from "bun:test";
import fs from "node:fs";
import { resolve } from "node:path";
import { setImmediate as nextTurn } from "node:timers/promises";
import { createWatchHost } from "./monitor-watch.cjs";

fs.mkdirSync(".tmp", { recursive: true });

test("changes batch per id and ambiguous or oversized batches wake the whole source", async () => {
	const root = fs.mkdtempSync(resolve(".tmp/host-watch-"));
	const messages: unknown[] = [];
	const host = createWatchHost((message: unknown) => messages.push(message));
	const watch = spyOn(fs, "watch");
	try {
		const nested = resolve(root, "nested");
		fs.mkdirSync(nested);
		host.watch(1, root);
		host.watch(2, nested);
		const first = watch.mock.results[0].value as fs.FSWatcher;
		const second = watch.mock.results[1].value as fs.FSWatcher;
		const names = Array.from({ length: 64 }, (_, i) => `nested\\${i}.jsonl`);
		for (const name of names) first.emit("change", "change", name);
		second.emit("change", "change", "a.jsonl");
		first.emit("change", "change", names[0]);
		second.emit("change", "rename", "b.jsonl");
		second.emit("change", "change", "c.jsonl");
		await nextTurn();
		expect(messages).toEqual([
			{ type: "wake", id: 1, files: names },
			{ type: "wake", id: 2, files: null },
		]);
		messages.length = 0;
		for (const name of names) first.emit("change", "change", name);
		first.emit("change", "change", "extra.jsonl");
		second.emit("change", "change", null);
		await nextTurn();
		second.emit("change", "change", "again.jsonl");
		await nextTurn();
		expect(messages).toEqual([
			{ type: "wake", id: 1, files: null },
			{ type: "wake", id: 2, files: null },
			{ type: "wake", id: 2, files: ["again.jsonl"] },
		]);
	} finally {
		watch.mockRestore();
		host.close();
		fs.rmSync(root, { recursive: true, force: true });
	}
});

test("failure, unwatch and exit release handles and discard queued and late events", async () => {
	const root = fs.mkdtempSync(resolve(".tmp/host-watch-"));
	const messages: unknown[] = [];
	const host = createWatchHost((message: unknown) => messages.push(message));
	const watch = spyOn(fs, "watch");
	try {
		for (const id of [1, 2, 3]) host.watch(id, root);
		const watchers = watch.mock.results.map(result => result.value as fs.FSWatcher);
		const releases = watchers.map(watcher => spyOn(watcher, "close"));
		const [failed, cancelled, remaining] = watchers;
		failed.emit("change", "change", "queued.jsonl");
		cancelled.emit("change", "change", "queued.jsonl");
		failed.emit("error", new Error("watch failed"));
		host.unwatch(2);
		await nextTurn();
		remaining.emit("change", "change", "queued.jsonl");
		host.watch(4, resolve(root, "missing"));
		host.close();
		host.close();
		host.watch(5, root);
		for (const watcher of watchers) {
			watcher.emit("change", "change", "late.jsonl");
			watcher.emit("error", new Error("late error"));
		}
		await nextTurn();
		for (const release of releases) {
			expect(release).toHaveBeenCalledTimes(1);
			release.mockRestore();
		}
		expect(watch).toHaveBeenCalledTimes(4);
		expect(messages).toEqual([{ type: "watchError", id: 1 }, { type: "watchError", id: 4 }]);
	} finally {
		watch.mockRestore();
		host.close();
		fs.rmSync(root, { recursive: true, force: true });
	}
});
