import { Database } from "bun:sqlite";
import { afterEach, expect, test } from "bun:test";
import { existsSync, linkSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, renameSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { createHash } from 'node:crypto';
import { backupStatus, extractOriginal, readBackupPreferences, setBackupCopy } from './backups';
import { join, resolve } from "node:path";
import { applyPendingRestore, createBackup, listBackups, protectBeforeUpgrade, scheduleRestore, verifyBackup } from "./backups";
import { openHistory } from "./history";

mkdirSync(".tmp", { recursive: true });
const dirs: string[] = [];
afterEach(() => { for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true }); });
const settings = JSON.stringify({ monitorPeriod: "week", monitorPrices: "{}", monitorBudget: null });
function fixture() {
	const dir = mkdtempSync(resolve(".tmp/backup-'"));
	dirs.push(dir);
	const db = join(dir, "history.db");
	openHistory(db).close();
	return { db, desktop: join(dir, "desktop.json"), root: join(dir, "backups") };
}
function readRoots(path: string) {
	const db = new Database(path, { readonly: true });
	try { return db.query("SELECT root FROM roots ORDER BY root").values().flat(); }
	finally { db.close(true); }
}

test('old plaintext archives remain readable without rewriting their content', () => {
	const {db,root} = fixture();
	const id = 'manual-1730000000000-12345678-1234-4321-9abc-123456789abc';
	const dir = join(root,id);
	mkdirSync(dir,{recursive:true});
	const bytes = readFileSync(db);
	writeFileSync(join(dir,'history.db'),bytes);
	writeFileSync(join(dir,'manifest.json'),JSON.stringify({id,format:1,kind:'manual',createdAt:1730000000000,
		count:0,size:bytes.length,hashes:{'history.db':createHash('sha256').update(bytes).digest('hex')}}));
	expect(verifyBackup(db,id).encrypted).toBe(false);
	scheduleRestore(db,id);
	applyPendingRestore(db);
	expect(readRoots(db)).toEqual([]);
	expect(readFileSync(join(dir,'history.db')).equals(bytes)).toBe(true);
});

test.if(process.platform === 'win32')('Windows archives encrypt all payloads and authenticate metadata and file membership', () => {
	const {db,root,desktop} = fixture();
	writeFileSync(desktop,'{"name":"private-directory"}');
	const {id,encrypted} = createBackup(db,settings);
	expect(encrypted).toBe(true);
	const file = (name:string) => join(root,id,name);
	expect(readFileSync(file('history.db')).includes('SQLite format')).toBe(false);
	expect(readFileSync(file('desktop.json')).includes('private-directory')).toBe(false);
	expect(readFileSync(file('renderer.json')).includes('monitorPeriod')).toBe(false);
	const info = JSON.parse(readFileSync(file('manifest.json'),'utf8'));
	const bytes = readFileSync(file('history.db'));
	bytes[40] ^= 1;
	writeFileSync(file('history.db'),bytes);
	info.hashes['history.db'] = createHash('sha256').update(bytes).digest('hex');
	writeFileSync(file('manifest.json'),JSON.stringify(info));
	expect(() => scheduleRestore(db,id)).toThrow();
	expect(existsSync(join(root,'pending.json'))).toBe(false);
	expect(readRoots(db)).toEqual([]);
});

test.if(process.platform === 'win32')('independent protected copy can restore after local loss and a disconnected drive', () => {
	const {db,root,desktop} = fixture();
	const drive = mkdtempSync(resolve('.tmp/backup-copy-'));
	dirs.push(drive);
	expect(() => setBackupCopy(db,join(db,'..'))).toThrow();
	const redirect = join(drive,'redirect');
	symlinkSync(join(db,'..'),redirect,'junction');
	expect(() => setBackupCopy(db,redirect)).toThrow();
	writeFileSync(desktop,'{"name":"local-secret"}');
	setBackupCopy(db,drive);
	const saved = createBackup(db,settings,'auto');
	const dest = join(drive,'AgentMeter Backups');
	expect(backupStatus(db).copyRoot).toBe(dest);
	expect(readFileSync(join(dest,saved.id,'desktop.json')).includes('local-secret')).toBe(false);
	expect(backupStatus(db).items.filter(b=>b.id===saved.id)).toHaveLength(1);
	rmSync(join(root,saved.id),{recursive:true});
	expect(backupStatus(db).items[0].external).toBe(true);
	scheduleRestore(db,saved.id,settings);
	renameSync(dest,join(drive,'detached'));
	writeFileSync(desktop,'{}');
	expect(applyPendingRestore(db)).toBe(settings);
	expect(readFileSync(desktop,'utf8')).toContain('local-secret');
	const raw = readdirSync(root).find(name=>name.startsWith('original-'))!;
	expect(readFileSync(join(root,raw,'history.db')).includes('SQLite format')).toBe(false);
	const recovered = join(drive,'recovered');
	expect(() => extractOriginal(join(root,raw),drive)).toThrow();
	extractOriginal(join(root,raw),recovered);
	expect(readFileSync(join(recovered,'desktop.json'),'utf8')).toBe('{}');
	expect(readRoots(join(recovered,'history.db'))).toEqual([]);
	expect(createBackup(db,settings).copyFailed).toBe(true);
	expect(backupStatus(db).copyFailed).toBe(true);
	setBackupCopy(db,null);
	expect(backupStatus(db).copyRoot).toBeNull();
	expect(existsSync(join(drive,'detached',saved.id))).toBe(true);
},20000);

test("online snapshot includes committed WAL only and recovery preserves newer history and both settings", () => {
	const { db, desktop } = fixture();
	writeFileSync(desktop, '{"x":1}');
	const live = new Database(db);
	let id: string;
	try {
		live.exec("PRAGMA journal_mode=WAL; PRAGMA wal_autocheckpoint=0; INSERT INTO roots VALUES ('a','a','first'); BEGIN; INSERT INTO roots VALUES ('b','b','later')");
		id = createBackup(db, settings).id;
		live.exec("COMMIT");
	} finally { live.close(true); }
	const current = settings.replace("week", "day");
	writeFileSync(desktop, '{"x":2}');
	scheduleRestore(db, id, current);
	if (process.platform === 'win32') expect(readFileSync(join(db,'..','backups','pending.json')).includes('monitorPeriod')).toBe(false);
	expect(readRoots(db)).toEqual(["first", "later"]);
	const beforeRestore: unknown[] = [];
	const starting = () => beforeRestore.push(readRoots(db));
	expect(applyPendingRestore(db, starting)).toBe(settings);
	expect(applyPendingRestore(db, starting)).toBeNull();
	expect(beforeRestore).toEqual([["first", "later"]]);
	expect(readRoots(db)).toEqual(["first"]);
	expect(JSON.parse(readFileSync(join(db, "..", "renderer.restore.json"), "utf8")).monitorPeriod).toBe("week");
	expect(verifyBackup(db, id).count).toBe(0);
	expect(readFileSync(desktop, "utf8")).toBe('{"x":1}');
	scheduleRestore(db, listBackups(db).find(b => b.kind === "restore")!.id);
	expect(applyPendingRestore(db)).toBe(current);
	expect(readRoots(db)).toEqual(["first", "later"]);
	expect(readFileSync(desktop, "utf8")).toBe('{"x":2}');
},30000);

for (const file of ["history.db", "desktop.json", "renderer.json", "manifest.json"]) test(`rejects damaged ${file} even after scheduling`, () => {
	const { db, desktop, root } = fixture();
	writeFileSync(desktop, "{}");
	const { id } = createBackup(db, settings);
	scheduleRestore(db, id);
	writeFileSync(desktop, '{"current":true}');
	writeFileSync(join(root, id, file), '{"changed":true}');
	expect(() => verifyBackup(db, id)).toThrow();
	expect(() => applyPendingRestore(db)).toThrow();
	expect(applyPendingRestore(db)).toBeNull();
	expect(readFileSync(desktop, "utf8")).toBe('{"current":true}');
	expect(readRoots(db)).toEqual([]);
});

test("rotation preserves manual, upgrade, and unknown content", () => {
	const { db, root } = fixture();
	const manual = createBackup(db, settings);
	let starts = 0;
	const starting = () => starts++;
	expect(protectBeforeUpgrade(db, "4", undefined, starting)).toBeNull();
	expect(starts).toBe(0);
	const old = new Database(db);
	old.exec("PRAGMA user_version=3");
	old.close(true);
	const upgrade = protectBeforeUpgrade(db, "4", undefined, starting)!;
	expect(starts).toBe(1);
	expect(protectBeforeUpgrade(db, "4")).toBeNull();
	const first = createBackup(db, settings, "auto");
	const extra = join(root, first.id, "mine.txt");
	writeFileSync(extra, "mine");
	for (let i = 0; i < 10; i++) createBackup(db, settings, "auto");
	expect(readFileSync(extra, "utf8")).toBe("mine");
	scheduleRestore(db, upgrade.id, settings);
	expect(applyPendingRestore(db)).toBeNull();
	expect(existsSync(join(root, "..", "renderer.restore.json"))).toBe(false);
	expect(verifyBackup(db, manual.id)).toEqual(manual);
	expect(verifyBackup(db, upgrade.id)).toEqual(upgrade);
	expect(listBackups(db).filter(b => b.kind === "auto").length).toBeLessThan(11);
},30000);

test('a v5 upgrade snapshot restores unknown write duration and its cursor, and v6 round-trips explicit zeros', () => {
	const {db} = fixture();
	const key = {tool:'claude',instance:'i',stream:'log',generation:1};
	const event = {session:'s',id:'a',kind:'usage',time:1,cacheWrite:5,total:12,amount:0.1,stateOrder:4};
	let history = openHistory(db);
	try { history.record(key,{from:0,to:1,events:[event]},'old','anchor'); }
	finally { history.close(); }
	const old = new Database(db);
	try { old.exec('ALTER TABLE events DROP COLUMN cacheWriteLong; PRAGMA user_version=5'); }
	finally { old.close(true); }
	const upgrade = protectBeforeUpgrade(db,'6')!;
	expect(verifyBackup(db,upgrade.id).count).toBe(1);
	history = openHistory(db);
	try {
		expect(history.event(key,'s','a')).toMatchObject({...event,cacheWriteLong:null});
		history.record(key,{from:1,to:2,events:[{...event,id:'b',cacheWriteLong:0}]},'next','anchor2');
	} finally { history.close(); }
	const current = createBackup(db,settings);
	for (const backup of [upgrade,current]) {
		scheduleRestore(db,backup.id);
		applyPendingRestore(db);
		history = openHistory(db);
		try {
			expect(history.event(key,'s','a')).toMatchObject({...event,cacheWriteLong:null});
			expect(history.checkpoint(key)?.offset).toBe(backup === upgrade ? 1 : 2);
			if (backup === current) expect(history.event(key,'s','b')).toMatchObject({...event,id:'b',cacheWriteLong:0});
			else expect(history.event(key,'s','b')).toBeNull();
		} finally { history.close(); }
	}
},30000);

test("preview counts persisted events and restore keeps their cursors", () => {
	const { db } = fixture();
	const history = openHistory(db);
	const key = { tool: "sample", instance: "i", stream: "s", generation: 1 };
	try {
		history.appendBatch(key, { from: 0, to: 1, events: [{ id: "e", session: "s", project: "p", time: 100, kind: "usage", total: 12 }] });
	} finally { history.close(); }
	const backup = createBackup(db, settings);
	expect(backup.count).toBe(1);
	scheduleRestore(db, backup.id);
	applyPendingRestore(db);
	const reopened = openHistory(db);
	try { expect(reopened.summary()).toEqual({ count: 1, known: 1, total: 12 }); }
	finally { reopened.close(); }
});
test('unacknowledged restore takes priority over stale settings across restarts and retains damaged nested JSON', () => {
	const {db,root} = fixture();
	const raw = JSON.stringify({monitorPeriod:'day',monitorBudget:'{',monitorPrices:'{}'});
	writeFileSync(join(root,'..','renderer.json'),settings);
	const saved = createBackup(db,raw);
	scheduleRestore(db,saved.id,settings);
	expect(applyPendingRestore(db)).toBe(raw);
	expect(applyPendingRestore(db)).toBeNull();
	expect(readBackupPreferences(db).text).toBe(raw);
	rmSync(join(root,'..','renderer.restore.json'));
	writeFileSync(join(root,'..','renderer.json'),JSON.stringify({...JSON.parse(settings),notes:'private'}));
	expect(() => readBackupPreferences(db)).toThrow();
});

test('dashboard preferences survive backup and unsupported renderer entries remain rejected', () => {
	const {db} = fixture();
	const prefs = JSON.stringify({...JSON.parse(settings),monitorDashboard:'["groups","summary"]'});
	const saved = createBackup(db,prefs);
	scheduleRestore(db,saved.id,settings);
	expect(applyPendingRestore(db)).toBe(prefs);
	expect(() => createBackup(db,JSON.stringify({...JSON.parse(settings),notes:'private'}))).toThrow();
});

test("rejects traversal, invalid renderer values, and hard links", () => {
	const { db, desktop } = fixture();
	expect(() => createBackup(db, settings.replace("null", "1"))).toThrow();
	const { id } = createBackup(db, settings);
	expect(() => scheduleRestore(db, `../backups/${id}`)).toThrow();
	linkSync(db, desktop);
	expect(() => createBackup(db, settings)).toThrow();
});

test("recovers interrupted file switch before retrying a restore without desktop settings", () => {
	const { db, root, desktop } = fixture();
	const { id } = createBackup(db, settings);
	writeFileSync(desktop, "{}");
	scheduleRestore(db, id);
	const active = join(root, "switching");
	mkdirSync(active);
	renameSync(db, join(active, "history.db"));
	expect(applyPendingRestore(db)).toBe(settings);
	expect(existsSync(desktop)).toBe(false);
	expect(readRoots(db)).toEqual([]);
});
