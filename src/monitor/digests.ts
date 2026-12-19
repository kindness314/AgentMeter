import { Database } from 'bun:sqlite';
import { createHash, randomUUID } from 'node:crypto';
import { closeSync, fsyncSync, lstatSync, openSync, readFileSync, renameSync, unlinkSync, writeFileSync } from 'node:fs';
import { basename, dirname, isAbsolute, join, resolve } from 'node:path';
import { Amount } from '../../web/amount.js';
import { range } from '../../web/analytics.js';
import { applyPrices, type priceBook, supportsRates } from '../../web/pricing.js';
import type { HistoryRow } from './history';
import { attempts, failedUsage } from './attempts';

export type DigestCost = { currency: string; amountType: 'actual' | 'estimated' | 'local' | 'subscription'; amount: number };
export type DigestStats = {
	count: number; known: number; total: number | null; requests: number; errorCount: number; unpriced: number;
	costs: DigestCost[];
};
export type Digest = DigestStats & {
	kind: 'day' | 'week' | 'month'; from: number; to: number; generatedAt: number;
	tools: (DigestStats & { tool: string })[];
};

type Book = ReturnType<typeof priceBook>;
type Row = Pick<HistoryRow, 'failedUsage' | 'time' | 'kind' | 'tool' | 'total' | 'model' | 'provider' | 'input' | 'output' |
	'cacheRead' | 'cacheWrite' | 'cacheWriteLong' | 'amount' | 'amountType' | 'currency'>;
type Target = { source: string; file: string; size: number | undefined; stamp: string | undefined };
type Version = { revision: number; count: number };
type Tail = { tail: number; latest: number | null };
type Archive = Version & Tail & {
	format: 1 | 2 | 3 | 4; source: string; prices: string; day: number; reports: Digest[];
};
const periods = [ ['day', 'yesterday', 31], ['week', 'lastWeek', 8], ['month', 'lastMonth', 3] ] as const;
const maxBytes = 4 * 1024 * 1024;

function safeFile(path: string) {
	const stat = lstatSync(path, { throwIfNoEntry: false });
	if (stat && (!stat.isFile() || stat.nlink !== 1)) throw new Error('报告文件路径不安全');
	return stat;
}

function archiveFile(file: string) {
	const stat = safeFile(file);
	return { file, size: stat?.size, stamp: stat && `${stat.ino}/${stat.size}/${stat.mtimeMs}/${stat.ctimeMs}` };
}

function location(path: string): Target {
	if (!isAbsolute(path) || resolve(path) !== path || basename(path) !== 'history.db') throw new Error('历史库路径无效');
	const dir = dirname(path), folder = lstatSync(dir);
	if (!folder.isDirectory()) throw new Error('历史库目录不安全');
	const db = safeFile(path);
	if (!db) throw new Error('历史库不存在');
	// Restore swaps in a different file. Neither paths nor the original database's reports follow it.
	const source = createHash('sha256').update(`${folder.ino}/${db.ino}`).digest('hex');
	return { source, ...archiveFile(join(dir, 'digests.json')) };
}

function validCost(cost: Pick<Row, 'amount' | 'amountType' | 'currency'>): cost is DigestCost {
	return typeof cost.currency === 'string' && /^[A-Z]{3}$/.test(cost.currency) && Number.isFinite(cost.amount)
		&& (cost.amountType === 'actual' || cost.amountType === 'estimated' || cost.amountType === 'local' || cost.amountType === 'subscription');
}

function validStats(row: DigestStats, fields: number) {
	return row && Object.keys(row).length === fields && [row.count, row.known, row.requests, row.errorCount, row.unpriced]
		.every(n => Number.isSafeInteger(n) && n >= 0) && row.known <= row.count && row.unpriced <= row.count
		&& row.requests >= row.errorCount && row.requests <= row.count + row.errorCount && (row.known ? Number.isFinite(row.total) : row.total === null)
		&& Array.isArray(row.costs) && row.costs.every(c => c && Object.keys(c).length === 3 && validCost(c));
}

function load({ file, size, source }: Target): Archive | undefined {
	if (!size || size > maxBytes) return;
	let data: Archive;
	try { data = JSON.parse(readFileSync(file, 'utf8')); }
	catch (error) {
		if (error instanceof SyntaxError) return;
		throw error;
	}
	// An archive is rebuildable. Never pass arbitrary disk fields through to the renderer.
	if (![1,2,3,4].includes(data?.format) || data.source !== source || typeof data.prices !== 'string' || !/^[a-f0-9]{64}$/.test(data.prices)
		|| ![data.count, data.revision, data.tail, data.day].every(Number.isSafeInteger)
		|| !(data.latest === null || Number.isSafeInteger(data.latest)) || !Array.isArray(data.reports)) return;
	for (const [kind, , limit] of periods) {
		const count = data.reports.filter(report => report?.kind === kind).length;
		if (!count || count > limit) return;
	}
	for (const report of data.reports) {
		if (!validStats(report, 12) || !periods.some(([kind]) => kind === report.kind)
			|| ![report.from, report.to, report.generatedAt].every(Number.isSafeInteger) || report.from >= report.to
			|| !Array.isArray(report.tools) || !report.tools.every(t => validStats(t, 8)
				&& (supportsRates(t.tool) || t.tool === 'cursor' || t.tool === 'unknown'))) return;
	}
	return data;
}

function save(file: string, data: Archive) {
	const text = JSON.stringify(data);
	if (text.length > maxBytes) throw new Error('报告归档过大');
	const temp = join(dirname(file), `.${randomUUID()}.tmp`);
	const fd = openSync(temp, 'wx');
	try {
		try { writeFileSync(fd, text); fsyncSync(fd); }
		finally { closeSync(fd); }
		renameSync(temp, file);
	} catch (error) {
		unlinkSync(temp);
		throw error;
	}
}

// Each insert advances both counters by one. Updates and deletes break that equality.
// For pure inserts, prove that every arrival is newer than the archived cutoff, normally
// by reading only the new index tail. Ties and out-of-order batches need today's count.
function changes(db: Database, day: number, prior?: Archive) {
	const version = db.query<Version, []>('SELECT revision, count FROM usage_summary WHERE id=1').get()!;
	const since = db.query<Tail, [number]>(`SELECT count(*) AS tail, max(time) AS latest
		FROM events INDEXED BY events_by_time WHERE time>=?`);
	let late = true;
	if (prior && day >= prior.day) {
		const delta = version.count - prior.count;
		if (delta >= 0 && version.revision - prior.revision === delta) {
			let tail: Tail = prior;
			if (delta) {
				const added = since.get(prior.latest === null ? prior.day : prior.latest + 1)!;
				tail = added.tail === delta ? { tail: prior.tail + delta, latest: added.latest } : since.get(prior.day)!;
			}
			late = tail.tail !== prior.tail + delta;
			if (day === prior.day) return { ...version, tail: tail.tail, latest: tail.latest, late };
		}
	}
	return { ...version, ...since.get(day)!, late };
}

function stats(): DigestStats {
	return { count: 0, known: 0, total: null, requests: 0, errorCount: 0, unpriced: 0, costs: [] };
}

function add(target: DigestStats, row: Row, charge: DigestCost | null, sums: Map<DigestCost, Amount>) {
	if (!row.failedUsage) target.requests++;
	if (row.kind === 'error') { target.errorCount++; return; }
	target.count++;
	if (row.total != null) {
		target.known++;
		target.total = (target.total ?? 0) + row.total;
	}
	if (!charge) { target.unpriced++; return; }
	const { currency, amountType, amount } = charge;
	let cost = target.costs.find(c => c.currency === currency && c.amountType === amountType);
	if (!cost) {
		target.costs.push(cost = { currency, amountType, amount: 0 });
		sums.set(cost, new Amount());
	}
	sums.get(cost)!.add(amount);
}

function aggregate(db: Database, dirty: Digest[], book: Book) {
	const rows = db.query<Row, [number, number]>(`SELECT time, kind, tool, total, model, provider, input, output,
		cacheRead, cacheWrite, cacheWriteLong, amount, amountType, currency, ${failedUsage} AS failedUsage FROM events INDEXED BY events_by_time
		WHERE time>=? AND time<? AND kind IN ('usage','error') ORDER BY time`);
	// Split overlapping reports at their calendar boundaries. Each event is read and priced once.
	const edges = [...new Set(dirty.flatMap(r => [r.from, r.to]))].sort((a, b) => a - b);
	const batch: Row[] = [];
	const sums = new Map<DigestCost, Amount>();
	for (let i = 1; i < edges.length; i++) {
		const from = edges[i - 1], to = edges[i];
		const active = dirty.filter(r => r.from <= from && r.to >= to);
		if (!active.length) continue;
		for (let row of attempts(rows.iterate(from, to))) {
			if (row.kind === 'usage' && (row.amountType === 'local' || (book.size && row.amount == null && !row.amountType && !row.currency))) {
				batch[0] = row;
				applyPrices(batch, book);
				row = batch[0];
			}
			const tool = supportsRates(row.tool) || row.tool === 'cursor' ? row.tool : 'unknown';
			const charge = validCost(row) ? row : null;
			for (const report of active) {
				let group = report.tools.find(t => t.tool === tool);
				if (!group) report.tools.push(group = { tool, ...stats() });
				add(report, row, charge, sums);
				add(group, row, charge, sums);
			}
		}
	}
	for (const [cost, sum] of sums) cost.amount = sum.number();
}

function collect(db: Database, now: number, book: Book, prices: string, source: string, prior?: Archive) {
	const day = range('today', now).from;
	const { late, ...version } = changes(db, day, prior);
	// Reprice retained days that previously excluded the counters on failed responses.
	const refresh = late || prior?.format !== 4 || prices !== prior.prices;
	if (prior && !refresh && day === prior.day) return { archive: { ...prior, ...version }, write: false };
	const reports: Digest[] = [], dirty: Digest[] = [];
	for (const [kind, preset, limit] of periods) {
		const previous = prior?.reports.filter(r => r.kind === kind) ?? [];
		const oldest = previous.at(-1)?.from ?? day;
		let end = now;
		for (let i = 0; i < limit; i++) {
			const { from, to } = range(preset, end);
			const old = previous.find(r => r.from === from && r.to === to);
			if (old && !refresh) reports.push(old);
			else {
				const report = { kind, from, to, generatedAt: old?.generatedAt ?? now, ...stats(), tools: [] };
				reports.push(report);
				dirty.push(report);
			}
			if (from <= oldest) break;
			end = from;
		}
	}
	aggregate(db, dirty, book);
	for (const report of dirty) {
		if (report.generatedAt === now) continue;
		const old = prior?.reports.find(r => r.kind === report.kind && r.from === report.from && r.to === report.to);
		if (JSON.stringify(old) !== JSON.stringify(report)) report.generatedAt = now;
	}
	reports.sort((a, b) => b.to - a.to || b.from - a.from);
	const archive: Archive = { format: 4, source, prices, day, ...version, reports };
	return { archive, write: true };
}

export function createDigests(dbPath: string, live?:Database) {
	let db: Database | undefined, cached: Archive | undefined, stamp: string | undefined;
	function close() {
		if (!live) db?.close(true);
		db = undefined;
		cached = undefined;
	}
	return {
		update(now: number, book: Book): void {
			const target = location(dbPath);
			if (db && cached?.source !== target.source) close();
			if (!db) {
				for (const suffix of ['-wal', '-shm', '-journal']) safeFile(dbPath + suffix);
				db = live ?? new Database(dbPath, { readonly: true });
			}
			const prior = cached && stamp === target.stamp ? cached : load(target);
			const prices = createHash('sha256').update(JSON.stringify(book, (_, v) => v instanceof Map ? [...v] : v)).digest('hex');
			const { archive, write } = db.transaction(collect)(db, now, book, prices, target.source, prior);
			if (write) save(target.file, archive);
			stamp = write ? archiveFile(target.file).stamp : target.stamp;
			cached = archive;
		},
		list(): Digest[] { return load(location(dbPath))?.reports ?? []; },
		close,
	};
}
