import { dirname, isAbsolute, join } from "node:path";
import { mkdirSync, statSync } from 'node:fs';
import { Database } from 'bun:sqlite';
import { applyPendingRestore, backupStatus, cancelRestore, createBackup, listBackups, protectBeforeUpgrade, readBackupPreferences, scheduleRestore, setBackupCopy, verifyBackup } from './backups';
import { defaults, validatePolicy } from '../../web/budget.js';
import { priceBook } from '../../web/pricing.js';
import { readCatalog } from '../../desktop/monitor-prices.mjs';
import { createDigests } from './digests';
import { discover, type Catalog } from "./discovery";
import { startMonitor } from "./service";
import { desktopWatches } from "./watch";
import { dimensions, historyVersion, measures } from "./events";
import { openProtectedHistory, type HistoryRow } from "./history";
import { openPaged, sealedVersion } from './history-store';
import { startNative } from './native';

const fields = ['tool','instance','session','id','time','kind', ...dimensions, ...measures, 'failedUsage'] as const;
const rangeFields = [...fields, 'partial'] as const;
const evidence = dimensions.filter(key => key !== 'request');
type PageRow = Partial<HistoryRow> & { time: number; partial?: 1 };
type Period = { from:number; to:number };
const lineLimit = 4096;

// Full range reads arrive in primary-key order, not time order. Keep the earliest
// event per session on each page for startTime, plus the first evidence in ID order
// for each period. Only usage outside every requested period is eligible for omission.
function compactPage(rows: PageRow[], ranges: Period[]) {
	// A usage after an exit or a blocked dsh turn proves recovery at that cutoff.
	const latestUsage = new Array<number>(ranges.length);
	let kept = 0;
	for (let start = 0; start < rows.length;) {
		const {tool,instance,session} = rows[start];
		let end = start, earliest = start;
		latestUsage.fill(-1);
		while (end < rows.length) {
			const row = rows[end];
			if (row.tool !== tool || row.instance !== instance || row.session !== session) break;
			if (row.time < rows[earliest].time) earliest = end;
			if (row.kind === 'usage') for (let r = 0; r < ranges.length; r++) {
				const last = latestUsage[r];
				if (row.time < ranges[r].to && (last < 0 || row.time > rows[last].time)) latestUsage[r] = end;
			}
			end++;
		}
		let anchor: PageRow | undefined, canExpand: boolean | undefined;
		for (let i = start; i < end; i++) {
			const row = rows[i];
			if (row.kind === 'usage' && !ranges.some(({from,to}) => row.time >= from && row.time < to)) {
				const prior = anchor;
				if (i !== earliest && !latestUsage.includes(i) && prior && ranges.every(({to}) => prior.time < to || row.time >= to)
					&& evidence.every(key => prior[key] === row[key])) {
					// A session key that cannot fit in a follow-up command must stay local.
					canExpand ??= JSON.stringify({type:'events',session:[tool,instance,session],paged:true}).length <= lineLimit;
					if (canExpand) {
						prior.partial = 1;
						continue;
					}
				}
				anchor = row;
			}
			rows[kept++] = row;
		}
		start = end;
	}
	rows.length = kept;
}

// Constant columns stay scalar. Use [length, value] for runs that save space in JSON.
function encodePage(rows: PageRow[], ranges?: Period[]) {
	if (ranges) compactPage(rows,ranges);
	const columns: Record<string, unknown> = {};
	let timeBase: number | undefined;
	for (const key of ranges ? rangeFields : fields) {
		let column: unknown[] | undefined;
		for (let start = 0; start < rows.length;) {
			const value = rows[start][key];
			let end = start + 1;
			while (end < rows.length && rows[end][key] === value) end++;
			const length = end - start;
			if (length === rows.length) {
				if (value != null) columns[key] = value;
				break;
			}
			column ??= [];
			if (length >= 4 || (length >= 2 && (value == null || typeof value === 'string' && value.length >= 2))) {
				column.push([length, value]);
			} else {
				for (let i = start; i < end; i++) column.push(value);
			}
			start = end;
		}
		// Dense timestamps often share most digits. Keep runs and distant dates unchanged.
		// Three fewer digits per offset leave room for a sign and the shared base.
		if (key === 'time' && column?.length === rows.length && rows.length >= 16) {
			const base = rows[0].time;
			const limit = Math.abs(base) / 1000;
			if (rows.every(row => Math.abs(row.time - base) < limit)) {
				timeBase = base;
				for (let i = 0; i < rows.length; i++) column[i] = rows[i].time - base;
			}
		}
		if (column) columns[key] = column;
	}
	const line = JSON.stringify(timeBase === undefined ? [rows.length,columns] : [rows.length,columns,timeBase]);
	rows.length = 0;
	return line;
}

function parse(line: string, desktop: boolean) {
	let input;
	try { input = JSON.parse(line); } catch { return; }
	if (!input || typeof input !== "object" || Array.isArray(input)) return;
	let count = Object.keys(input).length;
	if (count === 1 && input.type === 'more') return input;
	if (input.paged === true && (input.type === 'events' || input.type === 'charges')) count--;
	if (desktop && Number.isSafeInteger(input.id) && input.id > 0) {
		if (count === 2 && input.type === 'watchError') return input;
		if (count === 3 && input.type === 'wake' && (input.files === null ||
			(Array.isArray(input.files) && input.files.length > 0 && input.files.length <= 64 &&
			input.files.every((file:unknown) => typeof file === 'string')))) return input;
	}
	if (count === 1 && ['snapshot', 'dashboard', 'today', 'shutdown', 'rebuild', 'preferences', 'backups', 'backup', 'cancelRestore', 'digests'].includes(input.type)) return input;
	if (count === 2 && ['restore', 'verify'].includes(input.type) && typeof input.id === 'string') return input;
	if (desktop && count === 2 && input.type === 'backupCopy' && (input.root === null || typeof input.root === 'string' && isAbsolute(input.root))) return input;
	if (input.type === "events") {
		if (input.session !== undefined) {
			if (count === 2 && Array.isArray(input.session) && input.session.length === 3 &&
				input.session.every((value:unknown) => typeof value === 'string')) return input;
			return;
		}
		const { cursor, ranges } = input;
		if (count !== 1 + Number(cursor !== undefined) + Number(ranges !== undefined)) return;
		if (cursor !== undefined && (!Number.isSafeInteger(cursor) || cursor < 1)) return;
		if (ranges !== undefined) {
			if (!Array.isArray(ranges) || ranges.length < 1 || ranges.length > 2) return;
			for (const range of ranges) {
				if (!range || typeof range !== "object" || Array.isArray(range) || Object.keys(range).length !== 2
					|| !Number.isSafeInteger(range.from) || !Number.isSafeInteger(range.to) || range.from >= range.to) return;
			}
		}
		return input;
	}
	if (Number.isSafeInteger(input.from) && Number.isSafeInteger(input.to) && input.from >= 0 && input.to > input.from) {
		if (count === 3 && input.type === 'overview') return input;
		if (input.type === 'charges' && count === 3 + Number(input.cursor !== undefined)
			&& (input.cursor === undefined || (Number.isSafeInteger(input.cursor) && input.cursor > 0))) return input;
	}
	if (count !== 3 || typeof input.tool !== "string") return;
	if (input.type === "add" && typeof input.root === "string" && !input.root.includes("\0")) return input;
	if ((input.type === 'remove' || input.type === 'rescan') && typeof input.instance === 'string') return input;
}

export async function serve(path: string, catalog: Catalog, useDesktopWatch = false) {
	if (!path || !isAbsolute(path)) throw new Error("Invalid storage path");
	const maintenance = useDesktopWatch ? () => console.log('{"type":"maintenance"}') : undefined;
	applyPendingRestore(path, maintenance);
	protectBeforeUpgrade(path, String(process.platform === 'win32' ? sealedVersion : historyVersion), undefined, maintenance);
	const importing = Promise.withResolvers<void>();
	const desktop = useDesktopWatch ? desktopWatches(message => console.log(JSON.stringify(message))) : undefined;
	mkdirSync(dirname(path),{recursive:true});
	const protectedHistory = process.platform === 'win32' ? openProtectedHistory(path) : undefined;
	const digests = createDigests(path,protectedHistory?.db);
	let midnight: ReturnType<typeof setTimeout> | undefined, delayed: ReturnType<typeof setTimeout> | undefined;
	function updateDigests() {
		clearTimeout(delayed);
		delayed = undefined;
		if (!renderer) return false;
		try { digests.update(Date.now(),config.book); return true; }
		catch { return false; }
	}
	function scheduleDay() {
		const now = new Date();
		const end = new Date(now.getFullYear(), now.getMonth(), now.getDate() + 1);
		midnight = setTimeout(() => { updateDigests(); scheduleDay(); }, Math.max(1,end.getTime() - now.getTime()));
	}
	function changed() {
		console.log('{"type":"changed"}');
		if (midnight && !delayed) delayed = setTimeout(updateDigests,3000);
	}
	const monitor = startMonitor(path, catalog, importing.resolve, changed, desktop?.listen,protectedHistory?.history);
	let renderer: string | undefined, scheduled: string | undefined;
	let config = { ...defaults, book: priceBook([]) };
	let budgetInvalid = false, pricesInvalid = false;
	let applied: {budget:string|null; prices:string|null; catalog:string} | undefined;
	// A separate WAL reader holds one snapshot across turns. The writer can keep
	// importing while the desktop handles pages and asks for live statistics.
	let reader: Database | undefined;
	let stream: Generator<void> | undefined;
	// Only complete, unfiltered streams are reusable. Pin the database revision
	// on the reader before yielding so an import cannot relabel an older page.
	let full: {revision:number; lines:string[]} | undefined;
	function* encoded(rows:Iterable<PageRow>, ranges?:Period[], revision?:number, pages?:Iterable<string>) {
		if (revision !== undefined && full?.revision === revision) {
			yield* full.lines;
			return;
		}
		if (revision !== undefined) full = undefined;
		let retained: string[] | undefined = revision === undefined ? undefined : [];
		let remaining = 8 * 1024 * 1024;
		const page:PageRow[] = [];
		function retain(line:string) {
			if (retained) {
				remaining -= line.length * 2;
				if (remaining < 0) retained = undefined;
				else retained.push(line);
			}
			return line;
		}
		if (pages) {
			for (const line of pages) yield retain(line);
		} else {
			for (const row of rows) {
				page.push(row);
				if (page.length === 512) yield retain(encodePage(page,ranges));
			}
			if (page.length) yield retain(encodePage(page,ranges));
		}
		if (retained && revision !== undefined) full = {revision,lines:retained};
	}
	function* pages(request: ReturnType<typeof parse>) {
		let connection: Database | undefined;
		if (request.paged) {
			connection = reader ??= protectedHistory ? openPaged(path) : new Database(path,{readonly:true});
			connection.exec('BEGIN');
		}
		try {
			const key = request.session;
			const response = request.type === 'charges' ? monitor.charges(request.from, request.to, request.cursor, connection)
				: key ? {rows:monitor.sessionEvents(key[0],key[1],key[2],connection), append:false, cursor:undefined}
				: monitor.sync(request.cursor, request.ranges, connection);
			const ranges = response.append ? undefined : request.ranges;
			const revision = connection && request.type === 'events' && !key && !ranges && !response.append
				? connection.query<{revision:number},[]>('SELECT revision FROM usage_summary WHERE id=1').get()!.revision : undefined;
			let sent = 0;
			for (const line of encoded(response.rows,ranges,revision,'pages' in response ? response.pages : undefined)) {
				console.log(line);
				if (connection && ++sent % 4 === 0) yield;
			}
			console.log(JSON.stringify({type:'end', append:response.append, cursor:response.cursor,
				nextAt:'nextAt' in response ? response.nextAt : undefined}));
		} finally { connection?.exec('ROLLBACK'); }
	}
	let autoFailed = false, autoTimer: ReturnType<typeof setInterval> | undefined;
	let startupWork: ReturnType<typeof setTimeout> | undefined;
	function finishStartupWork() {
		if (!startupWork) return;
		clearTimeout(startupWork);
		startupWork = undefined;
		updateDigests();
		automatic();
	}
	function runWhenIdle() {
		if (stream) startupWork = setTimeout(runWhenIdle,250);
		else finishStartupWork();
	}
	function automatic() {
		if (!renderer || scheduled || !monitor.snapshot().count) return;
		try {
			const last = listBackups(path).find(item => item.kind === 'auto');
			if (!last || Date.now() - last.createdAt >= 86400000) createBackup(path, renderer, 'auto');
			autoFailed = false;
		} catch { autoFailed = true; }
	}
	try {
		const initial = monitor.refresh();
		const readable = Promise.race([initial, importing.promise]);
		console.log(useDesktopWatch ? '{"type":"ready","paged":true}' : '{"type":"ready"}');
		let line = "";
		let first = true;
		process.stdin.setEncoding("utf8");
		for await (const chunk of process.stdin) {
			for (const char of chunk) {
				// .NET Framework may write a UTF-8 preamble when redirecting StandardInput.
				if (first) {
					first = false;
					if (char === '\uFEFF') continue;
				}
				if (char !== "\n") {
					if (line.length <= lineLimit) line += char;
					continue;
				}
				const request = line.length <= lineLimit && parse(line, useDesktopWatch);
				if (catalog.restricted && request && ['add','remove','backupCopy'].includes(request.type)) {
					line = '';
					console.log('{"type":"result","ok":false}');
					continue;
				}
				line = "";
				if (!request) { console.log('{"type":"invalid"}'); continue; }
				if (request.type === "shutdown") return;
				if (desktop && (request.type === 'wake' || request.type === 'watchError')) {
					desktop.receive(request);
					continue;
				}
				await readable;
				if (request.type === 'today') {
					const summary = monitor.snapshot();
					const {occupied,...snapshot} = summary;
					console.log(JSON.stringify({ type:'summary', ...snapshot, ...monitor.today(Date.now(),config,!!summary.progress,occupied) }));
				} else if (request.type === 'snapshot' || request.type === 'dashboard') {
					const summary = monitor.snapshot();
					const dashboard = request.type === 'dashboard' && !summary.progress;
					const now = Date.now();
					const live = dashboard ? {...monitor.live(now, config), blocks:monitor.blocks(now, config)} : undefined;
					console.log(JSON.stringify({ type: 'summary', ...summary, live, quotas:dashboard ? monitor.quotas(now) : undefined }));
				} else if (request.type === 'preferences') {
					let ok = false;
					try {
						const {text,settings} = readBackupPreferences(path);
						const {monitorBudget:budget,monitorPrices:prices} = settings;
						const file = statSync(join(dirname(path),'model-prices.json'),{throwIfNoEntry:false});
						const catalog = file ? `${file.ino}/${file.size}/${file.mtimeMs}/${file.ctimeMs}` : '';
						const reprice = !applied || applied.prices !== prices || applied.catalog !== catalog;
						const changed = reprice || applied?.budget !== budget;
						if (changed) {
							// Preserve the raw strings for restore even when one runtime value is unusable.
							let policy = defaults;
							try {
								const parsed = budget === null ? defaults : JSON.parse(budget);
								validatePolicy(parsed);
								policy = parsed;
								budgetInvalid = false;
							} catch { budgetInvalid = true; }
							let book = config.book;
							if (reprice) {
								let downloaded;
								try { downloaded = readCatalog(dirname(path)); } catch { /* The panel reports damaged downloads. */ }
								try {
									book = priceBook(JSON.parse(prices ?? '[]'),downloaded);
									pricesInvalid = false;
								} catch {
									book = priceBook([],downloaded);
									pricesInvalid = true;
								}
							}
							config = { ...policy, book };
							applied = {budget,prices,catalog};
						}
						renderer = text;
						if (scheduled) scheduleRestore(path, scheduled, renderer);
						if (!autoTimer) {
							autoTimer = setInterval(automatic, 3600000);
							void initial.then(() => {
								if (!autoTimer) return;
								scheduleDay();
								// The desktop needs the first history pages before background
								// reports and backups. A hidden panel may never request a page.
								if (desktop) startupWork = setTimeout(runWhenIdle,1500);
								else {
									updateDigests();
									automatic();
								}
							});
						} else if (changed && midnight && !delayed) delayed = setTimeout(updateDigests,3000);
						ok = true;
					} catch { renderer = undefined; }
					console.log(JSON.stringify({type:'result', ok}));
				} else if (request.type === "overview") {
					console.log(JSON.stringify({type:"overview", ...monitor.overview(request.from, request.to)}));
				} else if (request.type === 'events' || request.type === 'charges' || request.type === 'more') {
					if ((request.type === 'more') !== !!stream) { console.log('{"type":"invalid"}'); continue; }
					stream ??= pages(request);
					if (stream.next().done) stream = undefined;
					else console.log('{"type":"more"}');
				} else {
					await initial;
					finishStartupWork();
					let ok: unknown = false;
					try {
						if (request.type === 'add') ok = await monitor.add(request.tool, request.root);
						else if (request.type === 'remove') ok = await monitor.remove(request.tool, request.instance);
						else if (request.type === 'rescan') ok = await monitor.rescan(request.tool, request.instance);
						else if (request.type === 'rebuild') ok = await monitor.rebuild();
						else if (request.type === 'digests' && updateDigests()) ok = digests.list();
						else if (request.type === 'backups') ok = { ...backupStatus(path), scheduled, autoFailed, settingsInvalid:budgetInvalid || pricesInvalid };
						else if (request.type === 'backupCopy') ok = setBackupCopy(path,request.root);
						else if (request.type === 'backup' && renderer) ok = createBackup(path, renderer);
						else if (request.type === 'verify') ok = verifyBackup(path, request.id);
						else if (request.type === 'restore' && renderer) {
							scheduleRestore(path, request.id, renderer);
							scheduled = request.id;
							ok = true;
						} else if (request.type === 'cancelRestore') {
							cancelRestore(path);
							scheduled = undefined;
							ok = true;
						}
					} catch { /* A selected directory can disappear before the scan. Never return a raw path error. */ }
					console.log(JSON.stringify({ type: "result", ok }));
				}
			}
		}
	} finally {
		stream?.return(undefined);
		reader?.close(true);
		finishStartupWork();
		clearInterval(autoTimer);
		autoTimer = undefined;
		clearTimeout(midnight);
		midnight = undefined;
		clearTimeout(delayed);
		digests.close();
		await monitor.stop();
		console.log('{"type":"stopped"}');
	}
}

if (import.meta.main) {
	try {
		const isolated = process.argv[3] === '--isolated';
		const home = isolated ? process.env.AGENTMETER_SOURCE_HOME : process.env.USERPROFILE || process.env.HOME;
		if (!home || !isAbsolute(home)) throw new Error("Home unavailable");
		const roots = isolated ? JSON.parse(process.env.AGENTMETER_ROOTS ?? 'null') : undefined;
		startNative();
		await serve(process.argv[2], discover(home,roots), process.argv[3] === '--desktop-watch');
	} catch {
		console.error("Monitor unavailable");
		process.exitCode = 1;
	}
}
