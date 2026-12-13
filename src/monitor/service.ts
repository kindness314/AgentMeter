import { createHash } from "node:crypto";
import { existsSync, mkdirSync, realpathSync } from "node:fs";
import { realpath, stat } from "node:fs/promises";
import { dirname, isAbsolute, resolve } from "node:path";
import { openHistory, type Registration } from "./history";
import { contains, scan, type Report } from "./indexer";
import type { Catalog } from "./discovery";

const capabilities: Record<string, string[]> = {
	omp: ["会话", "用量", "模型", "费用", "错误"], pi: ["会话", "用量", "模型", "费用", "错误"],
	codex: ["会话", "用量", "缓存", "模型"], claude: ["会话", "用量", "缓存", "模型"],
	gemini: ["会话", "用量", "模型"], cursor: ["会话线索"], antigravity: ["会话元数据", "部分版本用量"],
	opencode: ["会话", "用量", "模型", "费用"], dsh: ["会话", "用量", "模型"],
};

export function startMonitor(path: string, catalog: Catalog, onImport?: () => void, onChange?: () => void) {
	mkdirSync(dirname(path), { recursive: true });
	const directory = realpathSync.native(dirname(resolve(path)));
	if (existsSync(path) && !contains(directory, realpathSync.native(path))) throw new Error("Storage overlap");
	const history = openHistory(path);
	let pending: Promise<void> | undefined;
	let closing: Promise<void> | undefined;
	history.reconcileOmp();
	let summary = history.summary();
	let reports: Report[] = [];
	let progress: {tool:string; done:number; total:number} | undefined;
	let revision = 0;
	let timer: ReturnType<typeof setTimeout>;
	const stopped = () => closing !== undefined;

	async function collect(force: boolean) {
		const groups = new Map<string, Registration[]>();
		const defaults = await catalog.defaults();
		const custom = history.registrations();
		for (const source of [...defaults, ...custom]) {
			const id = `${source.tool}/${source.instance}`;
			const entries = groups.get(id);
			if (entries) entries.push(source);
			else groups.set(id, [source]);
		}
		const seen = new Set<string>();
		const next: Report[] = [];
		let changed = false;
		const initial = !reports.length;
		const cold = initial && summary.count === 0;
		for (const entries of groups.values()) {
			if (stopped()) break;
			const item = entries[0];
			const report: Report = { ...item, custom: custom.includes(item), status: "scanning", error: null,
				lastSuccess: history.lastSuccess(item), capabilities: capabilities[item.tool] ?? [] };
			next.push(report);
			const publish = cold ? (done:number,total:number) => {
				if (!total) return;
				progress = {tool:item.tool,done,total};
				reports = next;
				if (total > 16 && onImport) {
					onImport();
					onImport = undefined;
				}
			} : undefined;
			if (await scan(history, catalog, directory, report, entries, seen, force, stopped, publish)) {
				if (item.tool === 'omp') history.reconcileOmp();
				changed = true;
			}
		}
		if (changed) {
			summary = history.summary();
			revision++;
		}
		reports = next;
		if (changed && !initial && !stopped()) onChange?.();
	}
	function refresh(force = false): Promise<void> {
		if (closing) return closing;
		if (pending) return force ? pending.then(() => refresh(true)) : pending;
		clearTimeout(timer);
		pending = collect(force).finally(() => {
			progress = undefined;
			pending = undefined;
			if (!closing) timer = setTimeout(() => void refresh(), 3000);
		});
		return pending;
	}
	async function add(tool: string, path: string) {
		if (closing || !Object.hasOwn(capabilities, tool) || !isAbsolute(path)) return false;
		const root = await realpath(path);
		if (!(await stat(root)).isDirectory() || contains(root, directory) || contains(directory, root)) return false;
		const defaults = await catalog.defaults();
		if (closing) return false;
		for (const entry of [...defaults, ...history.registrations()]) {
			const other = existsSync(entry.root) ? realpathSync.native(entry.root) : entry.root;
			if (contains(root, other) || contains(other, root)) return false;
		}
		const identity = process.platform === "win32" ? root.toLowerCase() : root;
		const instance = createHash("sha256").update(identity).digest("hex").slice(0, 16);
		history.register({ tool, instance, root });
		await refresh(true);
		return true;
	}
	async function remove(tool: string, instance: string) {
		if (closing) return false;
		const entry = history.registrations().find(item => item.tool === tool && item.instance === instance);
		if (!entry) return false;
		history.unregister(entry);
		await refresh(true);
		return true;
	}
	return {
		refresh, add, remove, events: history.events, sync: history.sync, overview: history.overview,
		async rebuild() { await refresh(true); return !reports.some(r => r.status === "failed"); },
		snapshot() {
			const status = reports.some(r => r.status === "failed") ? "failed" : reports.some(r => r.status === "active") ? "active" : "empty";
			if (progress) {
				const current = history.summary();
				return { status:'scanning', ...current, progress, sources:reports, revision:`scan-${current.count}-${current.total}` };
			}
			return { status, ...summary, progress:undefined, sources: reports, revision: String(revision) };
		},
		stop() {
			clearTimeout(timer);
			return closing ??= Promise.resolve(pending).finally(() => history.close());
		},
	};
}
