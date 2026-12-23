import { createHash } from "node:crypto";
import type { Stats } from "node:fs";
import { lstat, open, readdir, realpath, stat } from "node:fs/promises";
import { basename, isAbsolute, join, relative, sep } from "node:path";
import { restrictedPath, type Catalog, type Reader } from "./discovery";
import type { Checkpoint, History, Registration } from "./history";
import type { StreamKey } from "./events";

type Candidate = { reader: Reader; file: string; relative: string; metadata?: Stats; checkpoint?: Checkpoint; modified?:number; walSize?:number };
export interface Report extends Registration {
	custom: boolean;
	status: "active" | "failed" | "missing" | "empty" | "scanning";
	error: string | null;
	lastSuccess: number | null;
	capabilities: string[];
	checkedAt?: number;
	scope?: 'full' | 'watch' | 'forced';
	filesRead?: number;
	filesSkipped?: number;
	filesFailed?: number;
	duplicateFiles?: number;
}

export function contains(root: string, path: string) {
	const part = relative(root, path);
	return !isAbsolute(part) && part !== ".." && !part.startsWith(".." + sep);
}

const forbidden = /^(?:\.git|node_modules|credentials?|\.credentials|auth|tokens?|secrets?|cookies?|accounts?|\.env|config|settings|models|keys?|passwords?)(?:[._-]|$)/i;
const knownErrors: Record<string, string> = {
	malformed: "记录格式不完整或已损坏", unsupported: "暂不支持此数据格式", locked: "数据库正忙",
	"Event conflict": "同一事件标识存在不同内容", overlap: "来源与历史库目录重叠",
};

function skipDirectory(readers: Reader[], tool: string, rel: string) {
	return (tool === 'omp' && rel === 'profiles') || readers.some(r => r.exclude?.(tool, rel));
}

// A watch event is only a hint. Reuse an exact saved stream and never traverse a replaced link.
async function knownLogs(history: History, readers: Reader[], {tool,instance}: Report, root: string, paths: Set<string>) {
	const files: Candidate[] = [];
	for (const relative of paths) {
		const parts = relative.split('/');
		if (parts.some(part => forbidden.test(part))) return;
		const reader = readers.find(r => r.matches(tool, relative));
		if (!reader?.incremental) return;
		const file = join(root,relative);
		const checkpoint = history.checkpoint({tool,instance,stream:file,generation:0});
		if (!checkpoint) return;
		let dir = '';
		for (let i = 0; i < parts.length - 1; i++) {
			dir = dir ? `${dir}/${parts[i]}` : parts[i];
			if (skipDirectory(readers,tool,dir) || !(await lstat(join(root,dir))).isDirectory()) return;
		}
		const metadata = await lstat(file);
		if (!metadata.isFile()) return;
		files.push({reader,file,relative,metadata,checkpoint});
	}
	return files;
}

async function list(root: string, readers: Reader[], tool: string, files: Candidate[], stopped: () => boolean,
	observe?: (root: string, info: Stats) => void, restricted = false) {
	const info = restricted ? await restrictedPath(root) : await stat(root);
	function push(file: string, relative: string) {
		const reader = readers.find(r => r.matches(tool, relative));
		if (reader) files.push({ file, relative, reader });
	}
	if (!stopped()) observe?.(root, info);
	if (info.isFile()) {
		if (!forbidden.test(basename(root))) push(root, basename(root));
		return;
	}
	const pending = [""];
	while (pending.length && !stopped()) {
		const dir = pending.pop()!;
		if (dir && restricted) await restrictedPath(join(root,dir));
		for (const entry of await readdir(join(root, dir), { withFileTypes: true })) {
			if (entry.isSymbolicLink() || forbidden.test(entry.name)) continue;
			const rel = dir ? `${dir}/${entry.name}` : entry.name;
			if (entry.isDirectory()) {
				if (!skipDirectory(readers,tool,rel)) pending.push(rel);
			} else if (entry.isFile()) push(join(root, rel), rel);
		}
	}
}

// Detect truncation followed by regrowth even when the new file is longer than the saved cursor.
async function anchor(file: string, end: number, info: Stats) {
	const handle = await open(file, "r");
	try {
		const length = Math.min(end, 4096);
		const buffer = Buffer.allocUnsafe(length);
		const { bytesRead } = await handle.read(buffer, 0, length, end - length);
		if (bytesRead !== length || fileStamp(await handle.stat()) !== fileStamp(info)) throw new Error("malformed");
		return createHash("sha256").update(buffer).digest("hex");
	} finally { await handle.close(); }
}

async function walStamp(file: string, item?: Candidate) {
	const handle = await open(file, "r");
	try {
		const { ino, size, mtimeMs } = await handle.stat();
		if (item) { item.walSize = size; item.modified = mtimeMs; }
		// Read the 32-byte header and final 4 KiB together when the two samples touch.
		const buffer = Buffer.allocUnsafe(Math.min(size, 32 + 4096));
		const prefix = size > buffer.length ? 32 : 0;
		if (prefix) {
			const { bytesRead } = await handle.read(buffer, 0, prefix, 0);
			if (bytesRead !== prefix) throw new Error("malformed");
		}
		if (size) {
			const length = buffer.length - prefix;
			const { bytesRead } = await handle.read(buffer, prefix, length, size - length);
			if (bytesRead !== length) throw new Error("malformed");
		}
		const tail = createHash("sha256").update(size > 4096 ? buffer.subarray(-4096) : buffer).digest("hex");
		const header = size <= 32 ? tail : createHash("sha256").update(buffer.subarray(0, 32)).digest("hex");
		return `/${ino}/${size}/${mtimeMs}/${header}/${tail}`;
	} finally { await handle.close(); }
}

function fileStamp(info: Stats) {
	return `${info.ino}/${info.size}/${info.mtimeMs}/${info.ctimeMs}`;
}

async function databaseStamp(file: string, base: string, item?: Candidate) {
	try { return base + await walStamp(file + "-wal",item); }
	catch (error) {
		if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
		return base;
	}
}

// A changed index needs the normal transcript-first scan before any historical backfill.
const ompVersion = 'v7/';
export async function unchangedOmpIndex(history: History, entry: Registration, file: string, info: Stats) {
	if (entry.tool !== 'omp' || !info.isFile() || basename(file).toLowerCase() !== 'stats.db') return false;
	const previous = history.checkpoint({tool:entry.tool, instance:entry.instance, stream:file, generation:0});
	const base = ompVersion + fileStamp(info);
	if (!previous?.stamp.startsWith(base)) return false;
	return previous.stamp === await databaseStamp(file,base);
}

function sessionCutoffs(history: History, key: StreamKey) {
	const cutoffs = new Map<string,number>();
	return (session: string) => {
		let cutoff = cutoffs.get(session);
		if (cutoff === undefined) {
			cutoff = history.event(key,session,'session') ? history.firstUsage(key,session) ?? Infinity : Infinity;
			cutoffs.set(session,cutoff);
		}
		return cutoff;
	};
}

type PendingFile = Parameters<History['record']>;
async function ingest(history: History, source: Report, item: Candidate, force: boolean, metadata?: Stats): Promise<PendingFile | undefined | null> {
	const { reader, file, relative } = item;
	const { tool, instance } = source;
	const info = metadata ?? await stat(file);
	const key = { tool, instance, stream: file, generation: 0 };
	const previous = item.checkpoint ?? history.checkpoint(key);
	const incremental = reader.incremental && /\.jsonl$/i.test(relative);
	// Revisit old checkpoints once when the decoding rules change.
	// Reuse the existing walk. Keep the new stamp once upgraded, even if the log grows or ages out.
	const quotaReplay = tool === 'codex' && incremental && (previous?.stamp.startsWith('v11q/') ||
		(info.size <= 16*1024*1024 && info.mtimeMs >= Date.now()-7*86400000));
	// Backfill explicit compaction markers in transcripts, leaving the OMP usage index alone.
	const version = tool === 'claude' ? 'v11/' : tool === 'opencode' ? 'v4/' :
		quotaReplay ? 'v11q/' : tool === 'codex' ? 'v11/' : tool === 'pi' ? 'v6/' :
		tool === 'dsh' ? 'v9/' :
		tool === 'antigravity' && /\.db$/i.test(file) ? 'v6/' :
		tool === 'gemini' && relative.endsWith('.jsonl') ? 'v4/' :
		tool === 'omp' ? (basename(file).toLowerCase() === 'stats.db' ? ompVersion : 'v8/') :
		tool === 'gemini' ? 'v3/' :
		incremental ? 'v2/' : '';
	let stamp = version + fileStamp(info);
	if (tool === 'codex') item.modified = info.mtimeMs;
	if (/\.(?:sqlite3?|db)$/i.test(file)) stamp = await databaseStamp(file,stamp,item);
	if (!force && previous?.stamp === stamp) return null;
	let offset = 0;
	if (previous) {
		key.generation = previous.generation + 1;
		if (!force && incremental && previous.stamp.startsWith(`${version}${info.ino}/`) && info.size > previous.offset && previous.anchor === await anchor(file, previous.offset, info)) {
			offset = previous.offset;
			key.generation = previous.generation;
		}
	}
	const ompIndex = tool === 'omp' && /stats\.db$/i.test(file);
	const ompCutoff = ompIndex ? sessionCutoffs(history,key) : undefined;
	const input = { tool, file, relative, offset, size: info.size, modified: info.mtimeMs, walSize: item.walSize,
		logInfo: incremental ? info : undefined, previousAnchor: offset ? previous?.anchor : undefined,
		checkParentReplay: tool === 'codex' && previous?.stamp.startsWith('v9/'),
		ompSessions: ompIndex ? history.ompSessions(instance) : undefined, ompCutoff };
	const batch = await reader.read(input);
	const next = batch.next;
	let events = batch.events;
	// A remaining live transcript does not imply the index contains no older sessions.
	if (ompCutoff) {
		events = events.filter(event => {
			const cutoff = ompCutoff(event.session);
			return event.time < cutoff && (cutoff === Infinity || !history.event(key, event.session, event.id));
		});
	} else if (tool === 'antigravity' && file.endsWith('.json')) {
		events = events.filter(event => !history.event(key,event.session,'session'));
	}
	if (next === offset && events.length === 0) return;
	const mark = !incremental ? "" : 'anchor' in batch && typeof batch.anchor === 'string' ? batch.anchor : await anchor(file, next, info);
	return [key, { from: offset, to: next, events, parentReplay:batch.parentReplay, quotas:batch.quotas }, stamp, mark];
}

export async function scan(history: History, catalog: Catalog, directory: string, report: Report, roots: Registration[],
	seen: Set<string>, force: boolean, stopped: () => boolean, progress?: (done:number,total:number) => void,
	observe?: (root: string, info: Stats) => void, hints?: ReadonlyMap<string, Set<string> | null>,
	resolved?: ReadonlyMap<Registration, PromiseSettledResult<string>>,
	inspect?: (report:Report,files:Candidate[],stopped:()=>boolean)=>Promise<void>) {
	let changed = false, present = false;
	const files: Candidate[] = [];
	const fail = (error: unknown) => {
		const code = (error as Error).message;
		report.error = Object.hasOwn(knownErrors, code) ? knownErrors[code] : "无法读取来源，请检查权限或文件格式";
	};
	report.error = null;
	for (const entry of roots) {
		try {
			const path = resolved?.get(entry);
			if (path?.status === 'rejected') throw path.reason;
			const root = path?.value ?? await realpath(entry.root);
			if (catalog.restricted && relative(entry.root,root) !== '') throw Error('Unsafe collector root');
			if (contains(directory, root) || contains(root, directory)) throw new Error("overlap");
			const paths = hints?.get(root);
			let logs;
			if (paths) {
				try { logs = await knownLogs(history, catalog.readers, report, root, paths); }
				catch (error) {
					// Rotation can remove a path between notification and inspection.
					if (!['ENOENT','ENOTDIR'].includes((error as NodeJS.ErrnoException).code ?? '')) throw error;
				}
			}
			if (logs) files.push(...logs);
			else await list(root, catalog.readers, report.tool, files, stopped, observe,catalog.restricted);
			present = true;
		} catch (error) {
			const {code,syscall} = error as NodeJS.ErrnoException;
			if (code === 'ENOENT') continue;
			fail(error);
			if (catalog.restricted) {
				const operation = ['realpath','lstat','stat','scandir','readdir','open'].includes(syscall ?? '') ? syscall : 'scan';
				const reason = code && /^(EACCES|EPERM|EINVAL|EIO|ENOTDIR|ELOOP|UNKNOWN)$/.test(code) ? code : 'path';
				report.error += ` (${operation}/${reason})`;
			}
		}
	}
	if (report.tool === "omp" || report.tool === "antigravity") {
		const fallback = (file: Candidate) => report.tool === "omp" ? /stats\.db$/i.test(file.file) : file.file.endsWith(".json");
		files.sort((a, b) => Number(fallback(a)) - Number(fallback(b)));
	}
	let read = 0, unchanged = 0, duplicates = 0, failures = 0, queued = 0, done = 0;
	const pending: PendingFile[] = [];
	function flush() {
		if (!pending.length) return;
		let failed = 0;
		try {
			changed = (pending.length === 1 ? history.record(...pending[0]) : history.recordMany(pending, error => {
				failed++;
				fail(error);
			})) || changed;
			read += pending.length - failed;
			failures += failed;
		} catch (error) {
			failures += pending.length;
			fail(error);
		}
		pending.length = queued = 0;
		progress?.(done,files.length);
	}
	if (files.length) progress?.(0,files.length);
	const isTranscript = /\.jsonl(?:\.gz|\.zstd?)?$/i;
	async function consume(item: Candidate, transcript: boolean, result: PromiseSettledResult<Stats | null>) {
		try {
			if (result.status === 'rejected') throw result.reason;
			if (!result.value) { duplicates++; done++; return; }
			let file: PendingFile | undefined | null;
			try {
				file = await ingest(history, report, item, force, result.value);
			} catch (error) {
				if (report.tool !== 'antigravity' || !/\.db$/i.test(item.file) || (error as Error).message !== 'locked' || stopped()) throw error;
				// Recompute the checkpoint and file size from the new snapshot as well.
				file = await ingest(history, report, item, force);
			}
			if (file) {
				const count = file[1].events.length;
				if (queued + count > 4096) flush();
				pending.push(file);
				queued += count;
			} else if (file === null) unchanged++;
			else read++;
		} catch (error) {
			// An unreadable CLI snapshot cannot confirm that its last step is still running.
			if (report.tool === 'antigravity') item.walSize = undefined;
			failures++;
			fail(error);
		}
		done++;
		if (!pending.length) progress?.(done,files.length);
		else if (!transcript || pending.length >= 16 || queued >= 4096) flush();
	}
	const requests: (Promise<Stats> | Stats | null)[] = [];
	while (done < files.length && !stopped()) {
		// Database backfill needs committed transcripts. Never prefetch across that boundary.
		const transcript = isTranscript.test(files[done].file);
		if (!transcript) flush();
		requests.length = 0;
		const end = transcript ? Math.min(done + 16, files.length) : done + 1;
		for (let i = done; i < end; i++) {
			const path = files[i].file;
			if (i !== done && !isTranscript.test(path)) break;
			const identity = process.platform === 'win32' ? path.toLowerCase() : path;
			if (seen.has(identity)) requests.push(null);
			else {
				seen.add(identity);
				requests.push(catalog.restricted ? restrictedPath(path) : files[i].metadata ?? stat(path));
			}
		}
		for (const result of await Promise.allSettled(requests)) {
			if (stopped()) break;
			await consume(files[done], transcript, result);
		}
	}
	flush();
	progress?.(done,files.length);
	// Reuse the timestamps collected above. A partial watch batch cannot establish all owners.
	if (!hints && !stopped()) await inspect?.(report,files,stopped);
	const time = Date.now();
	report.checkedAt = time;
	report.scope = force ? 'forced' : hints ? 'watch' : 'full';
	report.filesRead = read;
	report.filesSkipped = unchanged + duplicates;
	report.filesFailed = failures;
	report.duplicateFiles = duplicates;
	const accepted = read + unchanged;
	report.status = report.error ? "failed" : accepted ? "active" : present ? "empty" : "missing";
	// A committed batch is resumable, but it does not certify the entire source.
	if (accepted && !stopped() && !report.error && !hints) {
		if (changed || !report.lastSuccess || time - report.lastSuccess >= 60000) {
			history.markSuccess(report, time);
			report.lastSuccess = time;
		}
	}
	return changed;
}
