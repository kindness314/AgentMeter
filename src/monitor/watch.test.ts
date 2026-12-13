import { expect, spyOn, test } from "bun:test";
import fs from "node:fs";
import { resolve } from "node:path";
import { watchSources } from "./watch";

fs.mkdirSync(".tmp", { recursive: true });

test("nested writes wake the root even after directory replacement", async () => {
	const dir = fs.mkdtempSync(resolve(".tmp/watch-"));
	const root = resolve(dir, "source");
	let next = Promise.withResolvers<string>();
	const sources = watchSources(root => next.resolve(root));
	try {
		// Allocate both directories before deleting either so inode reuse cannot mask replacement.
		fs.mkdirSync(`${dir}/first/nested`, { recursive: true });
		fs.mkdirSync(`${dir}/second/nested`, { recursive: true });
		for (const name of ["first", "second"]) {
			fs.renameSync(`${dir}/${name}`, root);
			sources.observe(root, fs.statSync(root).ino);
			next = Promise.withResolvers<string>();
			fs.writeFileSync(`${root}/nested/${name}`, "data");
			expect(await next.promise).toBe(root);
			fs.rmSync(root, { recursive: true });
		}
	} finally {
		sources.close();
		fs.rmSync(dir, { recursive: true, force: true });
	}
});

test("reuses subscriptions, ignores late events and releases pruned and stopped roots", () => {
	const root = fs.mkdtempSync(resolve(".tmp/watch-"));
	const wakes: string[] = [];
	const sources = watchSources(path => wakes.push(path));
	const watch = spyOn(fs, "watch");
	try {
		const ino = fs.statSync(root).ino;
		sources.observe(root, ino);
		sources.observe(root, ino);
		expect(watch).toHaveBeenCalledTimes(1);
		const first = watch.mock.results[0].value as fs.FSWatcher;
		const release = spyOn(first, "close");
		sources.prune(new Set([root]));
		first.emit("change", "rename", null);
		sources.prune(new Set());
		expect(release).toHaveBeenCalledTimes(1);
		sources.observe(root, ino);
		const second = watch.mock.results[1].value as fs.FSWatcher;
		const stop = spyOn(second, "close");
		first.emit("change", "change", "old");
		second.emit("change", "change", "new");
		sources.close();
		sources.close();
		sources.observe(root, ino);
		second.emit("change", "change", "late");
		expect(stop).toHaveBeenCalledTimes(1);
		expect(watch).toHaveBeenCalledTimes(2);
		expect(wakes).toEqual([root, root]);
		release.mockRestore();
		stop.mockRestore();
	} finally {
		watch.mockRestore();
		sources.close();
		fs.rmSync(root, { recursive: true, force: true });
	}
});

test("watch failures release the handle and defer retries for the same directory", () => {
	const root = fs.mkdtempSync(resolve(".tmp/watch-"));
	const wakes: string[] = [];
	const sources = watchSources(path => wakes.push(path));
	const watch = spyOn(fs, "watch");
	try {
		const missing = resolve(root, "missing");
		sources.observe(missing, 1);
		sources.observe(missing, 1);
		expect(watch).toHaveBeenCalledTimes(1);
		const ino = fs.statSync(root).ino;
		sources.observe(root, ino);
		const watcher = watch.mock.results[1].value as fs.FSWatcher;
		const release = spyOn(watcher, "close");
		watcher.emit("error", new Error("watch failed"));
		watcher.emit("change", "change", "late");
		sources.observe(root, ino);
		expect(release).toHaveBeenCalledTimes(1);
		expect(watch).toHaveBeenCalledTimes(2);
		expect(wakes).toEqual([]);
		release.mockRestore();
	} finally {
		watch.mockRestore();
		sources.close();
		fs.rmSync(root, { recursive: true, force: true });
	}
});
