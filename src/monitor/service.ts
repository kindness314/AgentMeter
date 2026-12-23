import { createHash } from "node:crypto";
import { existsSync, mkdirSync, realpathSync, type Stats } from "node:fs";
import { realpath, stat } from "node:fs/promises";
import { dirname, isAbsolute, resolve } from "node:path";
import { openHistory, type Registration } from "./history";
import { contains, scan, unchangedOmpIndex, type Report } from "./indexer";
import type { Catalog } from "./discovery";
import { watchSources, type WatchDirectory } from "./watch";
import { attentionHealth, collectSignals } from './signals';
import { createOccupancy, type SessionKey } from './occupancy';

interface SourceGroup {
	entries: Registration[];
	custom: boolean;
	directories: Set<string>;
	index?: string;
	quiet: number;
}

const idleAfter = 2;
const skipSweeps = 3;
const transcriptTools = new Set(['omp','codex','claude','pi']);
function canDefer(group: SourceGroup) {
	return group.quiet >= idleAfter && group.quiet < idleAfter + skipSweeps;
}

// A null entry requests a directory scan, overriding any individual filenames in the batch.
type Changes = Map<string, Set<string> | null>;
type ResolvedRoots = ReadonlyMap<Registration, PromiseSettledResult<string>>;

// An overlapping root must participate in the same scan so the first source still owns each file.
function affected(directories: Set<string>, changes: Changes) {
	for (const dir of directories) {
		if (changes.has(dir)) return true;
		for (const root of changes.keys()) if (contains(dir,root) || contains(root,dir)) return true;
	}
	return false;
}

const capabilities: Record<string, string[]> = {
	omp: ["会话", "用量", "模型", "费用", "错误", "上下文压缩"], pi: ["会话", "用量", "模型", "费用", "错误", "上下文压缩"],
	codex: ["会话", "用量", "缓存", "模型", "上下文压缩"], claude: ["会话", "用量", "缓存", "模型", "部分版本费用估算", "上下文压缩"],
	gemini: ["会话", "用量", "模型"], cursor: ["会话线索"], antigravity: ["会话元数据", "部分版本用量"],
	opencode: ["会话", "用量", "模型", "费用", "上下文压缩"], dsh: ["会话", "用量", "模型", "上下文压缩"],
};

export function startMonitor(path: string, catalog: Catalog, onImport?: () => void, onChange?: () => void, listen?: WatchDirectory, connection?: ReturnType<typeof openHistory>) {
	mkdirSync(dirname(path), { recursive: true });
	const directory = realpathSync.native(dirname(resolve(path)));
	if (existsSync(path) && !contains(directory, realpathSync.native(path))) throw new Error("Storage overlap");
	const history = connection ?? openHistory(path);
	let pending: Promise<void> | undefined;
	let closing: Promise<void> | undefined;
	history.reconcileOmp();
	let summary = history.summary();
	// The desktop can show committed history while its first directory scan runs.
	let reopening = !!listen && !!onImport && summary.count > 0;
	let reports: Report[] = [];
	let progress: {tool:string; done:number; total:number} | undefined;
	let catchup: {tool:string; done:number; total:number} | undefined;
	let revision = 0;
	let waiting = history.waitingFiles();
	let uncertain: [string,string,string][] = [];
	const occupancy = catalog.home ? createOccupancy() : undefined;
	let occupied:SessionKey[] = [];
	let timer: ReturnType<typeof setTimeout>;
	const stopped = () => closing !== undefined;
	let groups: SourceGroup[] = [];
	let dirty: Changes = new Map();
	let fullDue = 0, partial = false;
	const watchers = watchSources((root, relative) => {
		if (stopped()) return;
		const files = dirty.get(root);
		if (files === null) return;
		// Windows standalone notifications can omit sibling filenames in a burst.
		// Reconcile the affected root using checkpoints. Desktop batches retain their hints.
		if (!relative || (!listen && process.platform === 'win32')) dirty.set(root,null);
		else if (!files) dirty.set(root,new Set([relative]));
		else if (files.add(relative).size > 64) dirty.set(root,null);
		if (!pending && !files && dirty.size === 1) schedule();
	}, listen);

	async function discoverGroups() {
		const byId = new Map<string, SourceGroup>();
		const defaults = await catalog.defaults();
		const custom = catalog.restricted ? [] : history.registrations();
		for (const source of [...defaults, ...custom]) {
			const id = `${source.tool}/${source.instance}`;
			const group = byId.get(id);
			if (group) group.entries.push(source);
			else byId.set(id, {entries:[source],custom:custom.includes(source),directories:new Set(),quiet:0});
		}
		return [...byId.values()];
	}

	// Re-resolve every registration. Only the path comparisons survive an unchanged layout,
	// never the inode, watch health, index stamp or a failed lookup.
	const layout: (string | undefined)[] = [];
	const isolated = new Set<string>();
	async function resolveRoots(sources: SourceGroup[]): Promise<ResolvedRoots> {
		const entries = sources.flatMap(group => group.entries);
		const paths = await Promise.allSettled(entries.map(entry => realpath(entry.root)));
		const resolved = new Map<Registration, PromiseSettledResult<string>>();
		let changed = layout.length !== paths.length;
		for (let i = 0; i < paths.length; i++) {
			const path = paths[i];
			resolved.set(entries[i],path);
			const root = path.status === 'fulfilled' ? path.value : undefined;
			if (layout[i] !== root) {
				layout[i] = root;
				changed = true;
			}
		}
		if (changed) {
			layout.length = paths.length;
			isolated.clear();
		}
		return resolved;
	}
	async function covered(group: SourceGroup, previous: SourceGroup, paths: ResolvedRoots) {
		// Check cheap reasons for a full scan first. In particular, an index alone can't
		// defer a sweep, so leave its checkpoint and WAL reads to the scanner.
		if (!previous.directories.size) return false;
		let present = 0;
		for (const entry of group.entries) {
			const path = paths.get(entry)!;
			if (path.status === 'rejected') {
				if (path.reason.code !== 'ENOENT') return false;
				continue;
			}
			const root = path.value;
			if (root !== previous.index && (!previous.directories.has(root) || !watchers.listening(root))) return false;
			if (!isolated.has(root)) {
				if (contains(directory,root) || contains(root,directory)) return false;
				// Count registrations, including repeated references to the same entry.
				let matches = 0;
				for (const other of layout) {
					if (other === undefined) continue;
					if (other === root) matches++;
					else if (contains(root,other) || contains(other,root)) return false;
				}
				if (matches !== 1) return false;
				isolated.add(root);
			}
			present++;
		}
		if (present !== previous.directories.size + Number(!!previous.index)) return false;
		for (const entry of group.entries) {
			const path = paths.get(entry)!;
			if (path.status === 'rejected') continue;
			const root = path.value;
			try {
				const info = await stat(root);
				if (root === previous.index) {
					if (!await unchangedOmpIndex(history,entry,root,info)) return false;
				} else if (!info.isDirectory() || !watchers.covers(root,info.ino)) return false;
			} catch { return false; }
		}
		return true;
	}

	function newReport({entries,custom}: SourceGroup, previous?: Report): Report {
		const item = entries[0];
		const lastSuccess = previous?.tool === item.tool && previous.instance === item.instance
			? previous.lastSuccess : history.lastSuccess(item);
		return { ...item, custom, status: 'scanning', error: null, lastSuccess, capabilities: capabilities[item.tool] ?? [] };
	}

	async function publishReports(next: Report[], changed: boolean, initial: boolean, active?:Set<string>) {
		const signals = catalog.home && !stopped() ? await collectSignals(catalog.home,history,next,waiting,(root,ino)=>{
			active?.add(root);
			watchers.observe(root,ino);
		}) : undefined;
		if (active) watchers.prune(active);
		changed ||= !!signals?.changed;
		if (initial || changed) waiting = history.waitingFiles();
		const current = occupancy && signals ? await occupancy.read(history,next,signals.claude) : [];
		const unavailable = await attentionHealth(waiting,next,signals?.observed,current);
		if (signals) for (const report of next) {
			if (report.instance !== 'default' || (report.tool !== 'claude' && report.tool !== 'codex')) continue;
			if ((report.status === 'missing' || report.status === 'empty') && waiting.some(row=>row.tool===report.tool && signals.observed(row))) {
				report.status = 'active';
				report.lastSuccess = Date.now();
			}
		}
		const ownersChanged = JSON.stringify(current) !== JSON.stringify(occupied);
		if (ownersChanged) occupied = current;
		const healthChanged = ownersChanged || JSON.stringify(unavailable) !== JSON.stringify(uncertain);
		uncertain = unavailable;
		if (changed) summary = history.summary();
		if (changed || ownersChanged) revision++;
		reports = next;
		if ((changed || healthChanged) && !initial && !stopped()) onChange?.();
	}

	async function rescan(tool: string, instance: string): Promise<boolean> {
		if (stopped()) return false;
		if (pending) return pending.then(() => rescan(tool,instance));
		clearTimeout(timer);
		partial = true;
		let success = false;
		async function check() {
			const sources = await discoverGroups();
			const target = sources.findIndex(({entries:[item]}) => item.tool === tool && item.instance === instance);
			if (target < 0 || stopped()) return;
			// Only earlier registrations can own a target file. Include their dependencies too,
			// resolving aliases afresh even when a directory was missing at the last sweep.
			sources.length = target + 1;
			const paths = await resolveRoots(sources);
			const roots = new Set<string>();
			const selected = new Set<SourceGroup>();
			for (let i = target; i >= 0; i--) {
				const group = sources[i];
				const current = group.entries.flatMap(entry => {
					const path = paths.get(entry)!;
					return path.status === 'fulfilled' ? [path.value] : [];
				});
				if (i !== target && !current.some(path => {
					for (const root of roots) if (contains(root,path) || contains(path,root)) return true;
					return false;
				})) continue;
				selected.add(group);
				for (const root of current) roots.add(root);
			}
			const seen = new Set<string>();
			const next = reports.slice();
			let changed = false;
			for (const group of sources) {
				if (!selected.has(group) || stopped()) continue;
				const item = group.entries[0];
				const index = next.findIndex(r => r.tool === item.tool && r.instance === item.instance);
				const report = newReport(group,next[index]);
				const force = group === sources[target];
				if (await scan(history,catalog,directory,report,group.entries,seen,force,stopped,undefined,undefined,undefined,paths,occupancy?.inspect)) {
					if (item.tool === 'omp') history.reconcileOmp();
					changed = true;
				}
				if (index >= 0 && groups[index]) groups[index].quiet = 0;
				next[index < 0 ? next.length : index] = report;
				if (force) success = report.status !== 'failed';
			}
			await publishReports(next,changed,!reports.length);
		}
		pending = check().finally(() => {
			pending = undefined;
			if (!stopped()) schedule();
		});
		await pending;
		return success && !stopped();
	}

	async function collect(force: boolean, changedRoots?: Changes, periodic?: Changes) {
		if (reopening) {
			onImport?.();
			onImport = undefined;
		}
		const prior = groups;
		if (!changedRoots) groups = await discoverGroups();
		const paths = periodic || reopening ? await resolveRoots(groups) : undefined;
		const selected = changedRoots && groups.filter(group => affected(group.directories, changedRoots));
		const active = changedRoots ? undefined : new Set<string>();
		const seen = new Set<string>();
		const next: Report[] = [];
		let changed = false;
		const initial = !reports.length;
		const cold = initial && summary.count === 0;
		// Keep registration order for aliases and nested roots: the first owner wins.
		let order = groups;
		if (reopening && paths) {
			const roots = layout.filter((root):root is string => root !== undefined);
			const independent = roots.every((root,i)=>!roots.some((other,j)=>j<i && (contains(root,other) || contains(other,root))));
			if (independent) {
				const last = new Map(groups.map(g=>[g,history.lastSuccess(g.entries[0]) ?? 0]));
				order = groups.slice().sort((a,b)=>last.get(a)!-last.get(b)!);
			}
		}
		for (const group of order) {
			if (stopped()) break;
			const {entries,custom,directories} = group;
			const previous = reports[next.length];
			if (selected && !selected.includes(group)) {
				next.push(previous);
				continue;
			}
			const item = entries[0];
			const old = prior[next.length];
			// A notification, explicit refresh, read failure or registration change resets the interval.
			const quiet = periodic && !custom && transcriptTools.has(item.tool)
				&& previous?.status === 'active' && previous.tool === item.tool && previous.instance === item.instance
				&& old?.entries.length === entries.length && entries.every((entry,i) => entry.root === old.entries[i].root)
				&& !affected(old.directories,periodic);
			if (quiet && paths && canDefer(old) && await covered(group,old,paths)) {
				group.directories = old.directories;
				group.index = old.index;
				group.quiet = old.quiet + 1;
				for (const root of group.directories) active!.add(root);
				next.push(previous);
				continue;
			}
			group.quiet = 0;
			const report = newReport(group,previous);
			next.push(report);
			// The parallel root checks already established absence. Avoid a second pass
			// through the scanner for tools that are not installed.
			if (paths && entries.every(entry => {
				const path = paths.get(entry)!;
				return path.status === 'rejected' && path.reason.code === 'ENOENT';
			})) {
				report.status = 'missing';
				report.scope = 'full';
				report.checkedAt = Date.now();
				report.filesRead = report.filesSkipped = report.filesFailed = report.duplicateFiles = 0;
				continue;
			}
			const publish = reopening ? (done:number,total:number) => {
				catchup = {tool:item.tool,done,total};
			} : cold ? (done:number,total:number) => {
				if (!total) return;
				progress = {tool:item.tool,done,total};
				reports = next;
				if ((listen || total > 16) && onImport) {
					onImport();
					onImport = undefined;
				}
			} : undefined;
			const observe = active ? (root: string, info: Stats) => {
				if (!info.isDirectory()) {
					if (item.tool === 'omp' && info.isFile()) group.index = root;
					return;
				}
				directories.add(root);
				active.add(root);
				watchers.observe(root, info.ino);
			} : undefined;
			const hints = selected?.length === 1 && previous.status === 'active' ? changedRoots : undefined;
			if (await scan(history, catalog, directory, report, entries, seen, force, stopped, publish, observe, hints, paths, occupancy?.inspect)) {
				if (item.tool === 'omp') history.reconcileOmp();
				if (reopening) {
					summary = history.summary();
					revision++;
				}
				changed = true;
			} else if (quiet && report.status === 'active') {
				group.quiet = Math.min(idleAfter,old.quiet + 1);
			}
		}
		if (order !== groups && !stopped()) {
			const byGroup = new Map(order.map((group,i)=>[group,next[i]]));
			for (let i=0;i<groups.length;i++) next[i]=byGroup.get(groups[i])!;
		}
		if (!active) for (let i = groups.length; i < reports.length; i++) next.push(reports[i]);
		await publishReports(next,changed,initial,active);
	}
	// Batch notifications from the first write. Never postpone reconciliation of unwatched roots.
	function schedule() {
		clearTimeout(timer);
		const remaining = fullDue - performance.now();
		const early = dirty.size > 0 && remaining > 150;
		timer = setTimeout(() => void run(false, early && performance.now() < fullDue, true), early ? 150 : Math.max(0,remaining));
	}
	function run(force: boolean, early: boolean, automatic = false) {
		clearTimeout(timer);
		const adaptive = automatic && !early && !!listen;
		partial = early || adaptive;
		const changes = dirty;
		dirty = new Map();
		pending = collect(force, early ? changes : undefined, adaptive ? changes : undefined).finally(() => {
			progress = undefined;
			pending = undefined;
			if (reopening) {
				reopening = false;
				catchup = undefined;
				if (!closing) onChange?.();
			}
			if (!early) fullDue = performance.now() + 3000;
			if (!closing) schedule();
		});
		return pending;
	}
	function refresh(force = false): Promise<void> {
		if (closing) return closing;
		if (pending) return force || partial ? pending.then(() => refresh(force)) : pending;
		return run(force,false);
	}
	async function add(tool: string, path: string) {
		if (closing || catalog.restricted || !Object.hasOwn(capabilities, tool) || !isAbsolute(path)) return false;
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
		if (closing || catalog.restricted) return false;
		const entry = history.registrations().find(item => item.tool === tool && item.instance === instance);
		if (!entry) return false;
		history.unregister(entry);
		await refresh(true);
		return true;
	}
	return {
		refresh, rescan, add, remove, events: history.events, live: history.live, overview: history.overview, today: history.today,
		quotas: history.quotas, blocks: history.blocks,
		sync(cursor?:number,ranges?:Parameters<typeof history.sync>[1],reader?:Parameters<typeof history.sync>[3]) {
			const span = ranges?.[0], now = Date.now();
			return history.sync(cursor,ranges,span && span.from <= now && now < span.to ? occupied : undefined,reader);
		},
		sessionEvents: history.sessionEvents, charges: history.charges,
		async rebuild() { await refresh(true); return !reports.some(r => r.status === "failed"); },
		snapshot() {
			const status = reports.some(r => r.status === "failed") ? "failed" : reports.some(r => r.status === "active") ? "active" : "empty";
			if (progress) {
				const current = history.summary();
				return { status:'scanning', ...current, progress, sources:reports, revision:`scan-${current.count}-${current.total}` };
			}
			return { status: reopening ? 'scanning' : status, ...summary, progress:undefined, catchup, sources: reports, uncertain, occupied, revision: String(revision) };
		},
		stop() {
			clearTimeout(timer);
			watchers.close();
			return closing ??= Promise.resolve(pending).finally(() => history.close());
		},
	};
}
