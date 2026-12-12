import { existsSync, mkdirSync, realpathSync } from "node:fs";
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { openHistory } from "./history";
import type { Batch, StreamKey } from "./events";

interface Source {
	root: string;
	key: StreamKey;
	read(position: number): Promise<Batch | null>;
}

function canonical(path: string): string {
	if (existsSync(path)) return realpathSync.native(path);
	const parent = dirname(path);
	if (parent === path) throw new Error("Invalid root");
	return join(canonical(parent), basename(path));
}

function contains(root: string, path: string) {
	const part = relative(root, path);
	return !isAbsolute(part) && part !== ".." && !part.startsWith(".." + sep);
}

export function startMonitor(path: string, sources: Source[]) {
	const directory = canonical(dirname(resolve(path)));
	for (const source of sources) {
		const root = realpathSync.native(source.root);
		if (contains(root, directory) || contains(directory, root) || contains(root, canonical(resolve(path)))) {
			throw new Error("Storage overlap");
		}
	}
	mkdirSync(directory, { recursive: true });
	const history = openHistory(path);
	let status = sources.length ? "starting" : "empty";
	let pending: Promise<void> | undefined;
	let closing: Promise<void> | undefined;
	let summary = history.summary();
	async function collect() {
		let failed = false;
		let changed = false;
		for (const source of sources) {
			if (closing) break;
			try {
				const batch = await source.read(history.position(source.key));
				if (batch) {
					history.appendBatch(source.key, batch);
					changed = true;
				}
			} catch {
				failed = true;
			}
		}
		if (changed) summary = history.summary();
		status = failed ? "failed" : "active";
	}
	function refresh() {
		if (closing || !sources.length) return closing ?? Promise.resolve();
		return pending ??= collect().finally(() => { pending = undefined; });
	}
	const timer = sources.length ? setInterval(refresh, 1000) : undefined;
	return {
		refresh,
		snapshot: () => ({ status, ...summary }),
		stop() {
			clearInterval(timer);
			return closing ??= Promise.resolve(pending).finally(() => history.close());
		},
	};
}
