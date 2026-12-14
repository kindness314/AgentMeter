import { Database } from 'bun:sqlite';
import { afterEach, expect, test } from 'bun:test';
import { existsSync, linkSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { priceBook } from '../../web/pricing.js';
import { createDigests } from './digests';
import { openHistory } from './history';
import type { UsageEvent } from './events';

mkdirSync('.tmp', { recursive: true });
const cleanup: (() => void)[] = [];
afterEach(() => { while (cleanup.length) cleanup.pop()!(); });
const at = (month: number, day: number) => new Date(2024, month - 1, day).getTime();
const april = at(4, 1); // Monday
const rate = { tool: 'codex', model: 'private-model', provider: 'private-provider', currency: 'CNY',
	input: 2, output: 4, cacheRead: 1, cacheWrite: 0 };
const empty = priceBook([]);

function fixture() {
	const dir = mkdtempSync(resolve('.tmp/digest-'));
	const db = join(dir, 'history.db'), file = join(dir, 'digests.json');
	cleanup.push(() => rmSync(dir, { recursive: true }));
	const reports = createDigests(db);
	expect(existsSync(file)).toBe(false);
	expect(existsSync(db)).toBe(false);
	const history = openHistory(db);
	let closed = false;
	function close() {
		if (closed) return;
		reports.close();
		history.close();
		closed = true;
	}
	cleanup.push(close);
	function add(tool: string, ...events: (Partial<UsageEvent> & { time: number })[]) {
		const key = { tool, instance: 'private-instance', stream: 'private-stream', generation: 1 };
		const from = history.position(key);
		history.appendBatch(key, { from, to: from + events.length, events: events.map((event, i) => ({
			kind: 'usage', session: 'private-session', project: 'private-project', id: `private-${from + i}`, ...event,
		})) });
		return key;
	}
	return { db, file, history, reports, add, close };
}

test('reports reprice a failed OpenCode call without treating it as a successful retry', () => {
	const {reports,add} = fixture();
	add('opencode',{kind:'error',time:april-1,input:5,output:2,cacheRead:1,cacheWrite:1,total:9,model:rate.model,provider:rate.provider});
	reports.update(april,priceBook([{...rate,tool:'opencode',cacheWrite:3}]));
	expect(reports.list()[0]).toMatchObject({requests:1,errorCount:1,count:1,total:9,costs:[{amount:0.000022}]});
});

test('a dsh failure after midnight corrects the archived request without moving billed usage', () => {
	const {reports,add,history} = fixture();
	const identity = {request:'1:2',attempt:1};
	add('dsh',{...identity,id:'usage:1',time:april-1,total:5});
	reports.update(april,empty);
	expect(reports.list()[0].requests).toBe(1);
	add('dsh',{...identity,id:'error:2',time:april+1,kind:'error'});
	reports.update(april+2,empty);
	expect(reports.list()[0]).toMatchObject({requests:0,errorCount:0,total:5});
	expect(history.overview(april,april+2).totals).toMatchObject({requests:1,errorCount:1,total:null});
});

test('dsh bills failed usage but counts each attempt once, including retained reports', () => {
	const {reports,add,history,file} = fixture();
	const row = {time:april-100,request:'1:1',attempt:1};
	add('dsh',{...row,id:'usage:1',total:5,amount:1,amountType:'actual',currency:'USD'},
		{...row,id:'error:1',kind:'error'}, {...row,id:'usage:4',attempt:2,total:26});
	expect(history.overview(april-100,april).totals).toMatchObject({count:2,total:31,requests:2,errorCount:1});
	expect(history.live(april,{book:empty,perMinute:3,spike:2}).alerts).toEqual([]);
	reports.update(april,empty);
	expect(reports.list()[0]).toMatchObject({requests:2,errorCount:1,total:31,costs:[{amount:1}]});
	reports.close();
	const archive = JSON.parse(readFileSync(file,'utf8'));
	archive.format = 2;
	archive.reports[0].requests = 3;
	writeFileSync(file,JSON.stringify(archive));
	reports.update(april+1,empty);
	expect(reports.list()[0].requests).toBe(2);
});

test('last complete local periods exclude midnight and keep unknown tokens distinct from zero', () => {
	const { reports, history, add } = fixture();
	const key = add('omp', { time: at(3, 1) - 1, total: 90 }, { time: at(3, 1), total: 5 },
		{ time: at(3, 25), total: 0 }, { time: at(3, 31), total: null }, { time: april - 1, kind: 'error' },
		{ time: april - 1, kind: 'tool_error' }, { time: april, total: 100 });
	reports.update(april, empty);
	const [day, week, month] = reports.list();
	expect(day).toMatchObject({ kind: 'day', from: at(3, 31), to: april, generatedAt: april,
		count: 1, known: 0, total: null, requests: 2, errorCount: 1, unpriced: 1, costs: [],
		tools: [{ tool: 'omp', count: 1, total: null, errorCount: 1 }] });
	expect(week).toMatchObject({ kind: 'week', from: at(3, 25), to: april, count: 2, known: 1, total: 0 });
	expect(month).toMatchObject({ kind: 'month', from: at(3, 1), to: april, count: 3, known: 2, total: 5 });
	expect(history.position(key)).toBe(7);
});

test('decimal totals are rebuilt for all retained dates when upgrading old archives', () => {
	const { reports, file, add } = fixture();
	add('omp', ...Array.from({ length: 10 }, (_, i) => ({ time: april - 10 + i, amount: 0.01, currency: 'USD', amountType: 'actual' as const })));
	reports.update(april, empty);
	reports.update(at(4, 2), empty);
	const archive = JSON.parse(readFileSync(file, 'utf8'));
	archive.format = 1;
	for (const report of archive.reports) {
		if (!report.count) continue;
		report.costs[0].amount = report.tools[0].costs[0].amount = 0.09999999999999999;
	}
	reports.close();
	writeFileSync(file, JSON.stringify(archive));
	reports.update(at(4, 2) + 1, empty);
	const retained = reports.list().filter(report => report.to === april);
	expect(retained).toHaveLength(3);
	for (const report of retained) {
		expect(report.costs[0].amount).toBe(0.1);
		expect(report.tools[0].costs[0].amount).toBe(0.1);
	}
});

test('per-tool prices preserve source zero, subscription and currency, and rerate previously closed periods', () => {
	const { reports, file, add, history } = fixture();
	const row = { time: april - 1, input: 100, cacheRead: 40, output: 10, model: rate.model, provider: rate.provider };
	const key = add('codex', row, { ...row, amount: 0, currency: 'CNY', amountType: 'estimated' },
		{ ...row, amount: 3, currency: 'USD', amountType: 'actual' }, { ...row, cacheRead: null });
	add('claude', { time: april - 2, amount: 5, currency: 'USD', amountType: 'subscription' },
		{ time: april - 2, amount: 2, currency: 'CNY', amountType: 'actual' });
	const book = priceBook([rate, { ...rate, effectiveFrom: '2024-04-01', input: 9 }]);
	reports.update(april, book);
	const [day] = reports.list();
	expect(day.unpriced).toBe(1);
	expect(day.costs).toHaveLength(5);
	expect(day.costs).toContainEqual({ amount: 5, currency: 'USD', amountType: 'subscription' });
	expect(day.costs).toContainEqual({ amount: 2, currency: 'CNY', amountType: 'actual' });
	const codex = day.tools.find(t => t.tool === 'codex')!;
	expect(codex.costs).toContainEqual({ amount: 0, currency: 'CNY', amountType: 'estimated' });
	expect(codex.costs).toContainEqual({ amount: 3, currency: 'USD', amountType: 'actual' });
	expect(codex.costs).toContainEqual({ amount: 0.0002, currency: 'CNY', amountType: 'local' });
	expect(readFileSync(file, 'utf8')).not.toContain('private-');
	expect(history.event(key, 'private-session', 'private-0')!.amount).toBeNull();
	reports.update(april + 1, priceBook([{ ...rate, input: 3 }]));
	for (const report of reports.list()) {
		expect(report.costs).toContainEqual({ amount: 0.00026, currency: 'CNY', amountType: 'local' });
		expect(report.generatedAt).toBe(april + 1);
	}
	reports.update(april + 2, empty);
	expect(reports.list()[0].unpriced).toBe(2);
});

test('current arrivals leave archives unchanged, mixed late arrivals and in-place corrections refresh affected periods', () => {
	const { reports, add, db, file } = fixture();
	add('pi', { time: april - 1, total: 1 }, { time: april + 10, total: 8 });
	reports.update(april + 11, empty);
	const original = readFileSync(file, 'utf8');
	add('pi', { time: april + 5, total: 40 }, { time: april + 10, total: 0 });
	reports.update(april + 12, priceBook([]));
	expect(readFileSync(file, 'utf8')).toBe(original);
	add('pi', { time: april + 15, total: 60 }, { time: at(3, 10), total: 7 });
	reports.update(april + 16, empty);
	expect(reports.list().map(r => [r.total, r.generatedAt])).toEqual([[1, april + 11], [1, april + 11], [8, april + 16]]);
	const writer = new Database(db);
	try { writer.query('UPDATE events SET total=2 WHERE time=?').run(april - 1); }
	finally { writer.close(true); }
	reports.update(april + 17, empty);
	expect(reports.list().map(r => r.total)).toEqual([2, 2, 9]);
});

test('offline catch-up spans leap day and empty dates, bounds long gaps and reopens archived totals', () => {
	const { reports, add, db } = fixture();
	reports.update(at(2, 28), empty);
	const initial = reports.list();
	reports.close();
	add('pi', { time: at(2, 29), total: 0 }, { time: at(3, 1), total: 12 });
	const next = createDigests(db);
	cleanup.push(() => next.close());
	expect(next.list()).toEqual(initial);
	next.update(at(3, 4), empty);
	const rows = next.list();
	expect(rows.filter(r => r.kind === 'day').map(r => r.total)).toEqual([null, null, 12, 0, null, null]);
	expect(rows.find(r => r.kind === 'week')).toMatchObject({ from: at(2, 26), to: at(3, 4), total: 12 });
	expect(rows.find(r => r.kind === 'month')).toMatchObject({ from: at(2, 1), to: at(3, 1), total: 0 });
	next.update(at(12, 1), empty);
	const limited = next.list();
	expect(limited.filter(r => r.kind === 'day')).toHaveLength(31);
	expect(limited.filter(r => r.kind === 'week')).toHaveLength(8);
	expect(limited.filter(r => r.kind === 'month')).toHaveLength(3);
	expect(limited.every(r => r.count === 0 && r.total === null && !r.tools.length)).toBe(true);
});

test('a replaced history never inherits reports from the previous file, even with the same revision and count', () => {
	const { db, reports, close, add } = fixture();
	add('pi', { time: april - 1, total: 99 });
	reports.update(april, empty);
	close();
	renameSync(db, db + '.original');
	const restored = openHistory(db);
	cleanup.push(() => restored.close());
	restored.appendBatch({ tool: 'pi', instance: 'i', stream: 's', generation: 1 }, { from: 0, to: 1,
		events: [{ kind: 'usage', session: 's', id: '1', time: april - 1, total: 4 }] });
	const next = createDigests(db);
	cleanup.push(() => next.close());
	expect(next.list()).toEqual([]);
	next.update(april, empty);
	expect(next.list().map(r => r.total)).toEqual([4, 4, 4]);
});

test('untrusted labels and unexpected disk fields cannot escape into a report', () => {
	const { file, reports, add } = fixture();
	add('private-tool', { time: april - 1, total: 12, amount: 1, currency: 'private-currency', amountType: 'actual' });
	reports.update(april, empty);
	const text = readFileSync(file, 'utf8');
	expect(text).not.toContain('private-');
	expect(reports.list()[0]).toMatchObject({ total: 12, unpriced: 1, tools: [{ tool: 'unknown' }] });
	const data = JSON.parse(text);
	data.reports[0].tools[0].session = 'private-injection';
	writeFileSync(file, JSON.stringify(data));
	expect(reports.list()).toEqual([]);
	reports.update(april + 1, empty);
	expect(reports.list()[0].total).toBe(12);
	expect(readFileSync(file, 'utf8')).not.toContain('private-');
});

test('linked archives cannot redirect writes or expose unrelated data', () => {
	const { file, reports } = fixture();
	const other = file + '.other';
	writeFileSync(other, 'private-content');
	linkSync(other, file);
	expect(() => reports.update(april, empty)).toThrow();
	expect(() => reports.list()).toThrow();
	expect(readFileSync(other, 'utf8')).toBe('private-content');
});
