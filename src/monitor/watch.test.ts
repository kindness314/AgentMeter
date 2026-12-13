import { expect, spyOn, test } from "bun:test";
import fs from "node:fs";
import { resolve } from "node:path";
import { desktopWatches, watchSources } from "./watch";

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

test('desktop batches use current subscriptions only and keep unsafe hints out of targeted reads', () => {
	const requests: {type:string; id:number}[] = [];
	const desktop = desktopWatches(message => requests.push(message));
	const changes: [string,string?][] = [];
	const sources = watchSources((...args) => changes.push(args),desktop.listen);
	const root = resolve('.tmp','logs');
	sources.observe(root,1);
	const first = requests[0].id;
	expect(sources.listening(root)).toBe(true);
	expect(sources.covers(root,1)).toBe(true);
	expect(sources.covers(root,2)).toBe(false);
	desktop.receive({type:'wake',id:first,files:['project\\a.jsonl','b.jsonl']});
	sources.observe(root,2);
	const second = requests.at(-1)!.id;
	desktop.receive({type:'wake',id:first,files:['stale.jsonl']});
	desktop.receive({type:'wake',id:second,files:['../outside.jsonl']});
	desktop.receive({type:'wake',id:second,files:null});
	desktop.receive({type:'watchError',id:second});
	expect(sources.listening(root)).toBe(false);
	expect(sources.covers(root,2)).toBe(false);
	desktop.receive({type:'wake',id:second,files:['late.jsonl']});
	expect(changes).toEqual([[root,'project/a.jsonl'],[root,'b.jsonl'],[root],[root]]);
	sources.observe(root,3);
	const third = requests.at(-1)!.id;
	expect(sources.listening(root)).toBe(true);
	sources.close();
	expect(sources.listening(root)).toBe(false);
	desktop.receive({type:'wake',id:third,files:null});
	expect(sources.covers(root,3)).toBe(false);
	expect(changes).toHaveLength(4);
	expect(requests.at(-1)).toEqual({type:'unwatch',id:third});
});

test("only unambiguous JSONL changes include a relative path in the wake", () => {
	const root = fs.mkdtempSync(resolve(".tmp/watch-"));
	const wakes: [string, string?][] = [];
	const sources = watchSources((...args) => wakes.push(args));
	const watch = spyOn(fs, "watch");
	try {
		sources.observe(root, fs.statSync(root).ino);
		const watcher = watch.mock.results[0].value as fs.FSWatcher;
		watcher.emit("change", "change", "Session.JSONL");
		watcher.emit("change", "change", "项目 A\\Sub\\One.jsonl");
		watcher.emit("change", "change", "Nested/Two.jsonl");
		expect(wakes).toEqual([[root, "Session.JSONL"], [root, "项目 A/Sub/One.jsonl"], [root, "Nested/Two.jsonl"]]);
		watcher.emit("change", "rename", "One.jsonl");
		expect(wakes.pop()).toEqual([root]);
		for (const name of [
			null, undefined, "", "folder", "folder.jsonl/", "file.json", "file.jsonl.gz", "file.jsonl.zstd",
			"/x.jsonl", "\\x.jsonl", "C:x.jsonl", "C:\\x.jsonl", "\\\\server\\share\\x.jsonl", "\\\\?\\C:\\x.jsonl",
			"./x.jsonl", "a/../x.jsonl", "a\\.\\x.jsonl", "a//x.jsonl", "a\\\\x.jsonl", "a/\\x.jsonl",
			"a/b\\x.jsonl", "a/.jsonl", "x\uFFFD.jsonl",
			"a./x.jsonl", "a /x.jsonl", "x:stream.jsonl", "NUL.jsonl", "COM1/x.jsonl", "x\0.jsonl", "x?.jsonl",
		]) {
			watcher.emit("change", "change", name);
			expect(wakes.pop()).toEqual([root]);
		}
	} finally {
		watch.mockRestore();
		sources.close();
		fs.rmSync(root, { recursive: true, force: true });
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
