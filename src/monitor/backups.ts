import { Database } from "bun:sqlite";
import { createHash, randomUUID } from "node:crypto";
import { closeSync, constants, copyFileSync, fsyncSync, lstatSync, mkdirSync, openSync, readdirSync, readFileSync, readSync, renameSync, rmdirSync, unlinkSync, writeFileSync } from "node:fs";
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { decryptFiles, encryptFiles } from './backup-cipher';
import { protect, unprotect } from '../user-protection.cjs';
import { historyVersion } from "./events";
import { readProtectedHistory } from './history';
import { legacyVersion, openPaged, paged, sealedVersion } from './history-store';

export type BackupInfo = {
	id: string;
	kind: "manual" | "auto" | "upgrade" | "restore";
	createdAt: number;
	size: number;
	count: number;
	encrypted: boolean;
	external?: boolean;
	copyFailed?: boolean;
};
const database = "history.db", desktop = "desktop.json", renderer = "renderer.json";
const notification = "renderer.restore.json", pending = "pending.json", manifest = "manifest.json";
const keyFile = `${database}.key`;
const payload = [database, keyFile, desktop, renderer];
const live = [database, keyFile, `${database}-wal`, `${database}-shm`, `${database}-journal`, desktop, notification];
const pattern = /^(manual|auto|upgrade|restore)-(\d{13})-[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/;

function check(ok: unknown): asserts ok {
	if (!ok) throw new Error("备份损坏、路径不安全或格式不兼容");
}
function exists(path: string, directory = false) {
	const stat = lstatSync(path, { throwIfNoEntry: false });
	if (!stat) return false;
	check(directory ? stat.isDirectory() : stat.isFile() && stat.nlink === 1);
	return true;
}
function location(path: string, create = false) {
	check(isAbsolute(path) && basename(path) === database);
	const dir = dirname(path), root = join(dir, "backups");
	if (exists(dir, true) && !exists(root, true) && create) mkdirSync(root);
	return root;
}
function validateSettings(text: string, ui: boolean) {
	check(typeof text === "string");
	const obj = JSON.parse(text);
	check(obj && typeof obj === "object" && !Array.isArray(obj));
	if (ui) {
		const keys = ['monitorPeriod', 'monitorPrices', 'monitorBudget'];
		if (Object.hasOwn(obj,'monitorDashboard')) keys.push('monitorDashboard');
		check(Object.keys(obj).length === keys.length && keys.every(k => obj[k] === null || typeof obj[k] === 'string'));
	}
	return obj;
}
export function readBackupPreferences(dbPath: string) {
	const dir = dirname(dbPath), restored = join(dir,notification);
	// The desktop mirror may still belong to the history replaced on startup.
	const file = exists(restored) ? restored : join(dir,renderer);
	if (file !== restored) check(exists(file));
	const text = readFileSync(file,'utf8');
	return { text, settings:validateSettings(text,true) };
}
function save(path: string, text: string) {
	writeFileSync(path, text, { flag: "wx", flush: true });
}
function digest(path: string) {
	const hash = createHash("sha256"), buffer = Buffer.allocUnsafe(128 * 1024);
	const fd = openSync(path, "r");
	try {
		let n;
		while ((n = readSync(fd, buffer, 0, buffer.length, null))) hash.update(buffer.subarray(0, n));
		return hash.digest("hex");
	} finally { closeSync(fd); }
}
function withDb<T>(path: string, fn: (db: Database) => T, readonly = true) {
	check(exists(path));
	for (const suffix of ["-wal", "-shm", "-journal"]) exists(path + suffix);
	const db = process.platform === 'win32' && paged(path) && exists(path+'.key') ? openPaged(path,readonly)
		: new Database(path, readonly ? { readonly: true } : { readwrite: true });
	try { return fn(db); } finally { db.close(true); }
}
function version(db: Database) {
	return db.query<{ user_version: number }, []>("PRAGMA user_version").get()!.user_version;
}
function inspectHistory(db:Database) {
	const v = version(db);
	check(v >= 1 && v <= historyVersion && db.query("PRAGMA integrity_check").values()[0]?.[0] === "ok");
	db.query("SELECT tool, instance, stream, generation, offset FROM positions LIMIT 0").get();
	return db.query<{ n: number }, []>("SELECT count(*) AS n FROM events").get()!.n;
}
function inspect(path: string) {
	return withDb(path, db => {
		if (version(db) !== legacyVersion) return inspectHistory(db);
		check(db.query('PRAGMA integrity_check').values()[0]?.[0] === 'ok');
		return readProtectedHistory(db,inspectHistory);
	});
}
function metadata(root: string, id: string) {
	check(typeof id === "string" && pattern.test(id));
	const dir = join(root, id), file = join(dir, manifest);
	check(exists(dir, true) && exists(file) && lstatSync(file).size <= 16384);
	const data = JSON.parse(readFileSync(file, "utf8"));
	const { kind, createdAt, count, size, hashes } = data;
	const parts = pattern.exec(id)!;
	const encrypted = data.format === 2;
	check((data.format === 1 || encrypted && typeof data.envelope === 'string') && data.id === id && kind === parts[1] && createdAt === Number(parts[2]) && Number.isSafeInteger(count) && count >= 0);
	const names = [];
	let bytes = 0;
	for (const name of payload) {
		const path = join(dir, name);
		if (!exists(path)) { check(name !== database && hashes[name] === undefined); continue; }
		bytes += lstatSync(path).size;
		check(typeof hashes[name] === 'string' && /^[a-f0-9]{64}$/.test(hashes[name]));
		names.push(name);
	}
	check(bytes === size);
	for (const suffix of ['-wal','-shm','-journal']) check(!exists(join(dir,database + suffix)));
	const info:BackupInfo = {id,kind,createdAt,count,size,encrypted};
	return {info,dir,names,hashes,envelope:data.envelope};
}

function verified<T>(dbPath:string, id:string, use:(dir:string,info:BackupInfo)=>T) {
	const local = location(dbPath,true);
	check(typeof id === 'string' && pattern.test(id));
	const external = !exists(join(local,id),true);
	const root = external ? copyLocation(dbPath) : local;
	check(root);
	const {info,dir,names,hashes,envelope} = metadata(root,id);
	check(!external || info.encrypted);
	const stage = join(dirname(dbPath),'.verify-'+randomUUID());
	mkdirSync(stage,{mode:0o700});
	try {
		if (info.encrypted) {
			for (const name of names) check(digest(join(dir,name)) === hashes[name]);
			decryptFiles(dir,stage,names,id,info.count,envelope);
		}
		else for (const name of names) {
			const target = join(stage,name);
			copyFileSync(join(dir,name),target,constants.COPYFILE_EXCL);
			check(digest(target) === hashes[name]);
		}
		check(!names.includes(keyFile) || info.encrypted && paged(join(stage,database)));
		for (const name of names) if (name === desktop || name === renderer) validateSettings(readFileSync(join(stage,name),'utf8'),name===renderer);
		check(inspect(join(stage,database)) === info.count);
		return use(stage,info);
	} finally { removeKnown(stage,[...payload,...live]); }
}
export function verifyBackup(dbPath: string, id: string) {
	return verified(dbPath,id,(_,info)=>info);
}
export function listBackups(dbPath: string): BackupInfo[] {
	return entries(location(dbPath));
}
function entries(root:string) {
	const result: BackupInfo[] = [];
	if (exists(root, true)) for (const id of readdirSync(root)) {
		if (!pattern.test(id)) continue;
		try { result.push(metadata(root,id).info); } catch { /* Ignore incomplete or foreign entries. */ }
	}
	return result.sort((a, b) => b.createdAt - a.createdAt);
}
function removeKnown(dir: string, names: string[]) {
	const files = readdirSync(dir);
	check(files.every(name => names.includes(name) && exists(join(dir, name))));
	for (const name of files) unlinkSync(join(dir, name));
	rmdirSync(dir);
}
function snapshot(dbPath: string, ui: string | undefined, kind: BackupInfo["kind"]) {
	const root = location(dbPath, true), createdAt = Date.now();
	const id = `${kind}-${createdAt}-${randomUUID()}`, stage = join(root, `.${id}`);
	const encrypted = process.platform === 'win32';
	const work = encrypted ? join(dirname(dbPath),'.snapshot-'+id) : stage;
	const target = join(work, database), config = join(dirname(dbPath), desktop);
	mkdirSync(stage,{mode:0o700});
	try {
		if (encrypted) mkdirSync(work,{mode:0o700});
		if (ui !== undefined) {
			validateSettings(ui,true);
			save(join(work,renderer),ui);
		}
		if (exists(config)) {
			const text = readFileSync(config,'utf8');
			validateSettings(text,false);
			save(join(work,desktop),text);
		}
		if (encrypted && paged(dbPath) && exists(dbPath+'.key')) {
			// Checkpoint before taking the writer lock. If another writer won the gap,
			// fail rather than copy a main file missing committed WAL frames.
			withDb(dbPath,db=>{
				check(db.query('PRAGMA wal_checkpoint(TRUNCATE)').values()[0][0] === 0);
				db.exec('BEGIN IMMEDIATE');
				try {
					check(!exists(dbPath+'-wal') || !lstatSync(dbPath+'-wal').size);
					copyFileSync(dbPath,target,constants.COPYFILE_EXCL);
					copyFileSync(dbPath+'.key',target+'.key',constants.COPYFILE_EXCL);
				} finally { db.exec('ROLLBACK'); }
			},false);
		} else withDb(dbPath, db => db.query("VACUUM INTO ?").run(target));
		withDb(target, db => db.exec("PRAGMA journal_mode=DELETE"), false);
		const count = inspect(target), hashes: Record<string, string> = {};
		const names = payload.filter(name=>exists(join(work,name)));
		const envelope = encrypted ? encryptFiles(work,stage,names,id,count) : undefined;
		let size = 0;
		for (const name of names) {
			const file = join(stage, name);
			size += lstatSync(file).size;
			hashes[name] = digest(file);
		}
		const info:BackupInfo = { id, kind, createdAt, count, size, encrypted };
		save(join(stage, manifest), JSON.stringify({ format: encrypted ? 2 : 1, ...info, hashes, envelope }));
		renameSync(stage, join(root, id));
		try {
			const dest = copyLocation(dbPath);
			if (dest) {
				transfer(root,dest,id);
				copyFailures.delete(dbPath);
			}
		} catch { info.copyFailed = true; copyFailures.add(dbPath); }
		return info;
	} catch (error) {
		removeKnown(stage, [...payload, manifest, ...live]);
		throw error;
	} finally {
		if (encrypted && exists(work,true)) removeKnown(work,[...payload,...live]);
	}
}
export function createBackup(dbPath: string, ui: string, kind: "manual" | "auto" = "manual") {
	check(kind === "manual" || kind === "auto");
	const info = snapshot(dbPath, ui, kind);
	const root = location(dbPath);
	if (kind === "auto" && !exists(join(root, pending))) {
		const older = listBackups(dbPath).filter(b => b.kind === "auto" && b.id !== info.id);
		for (const old of older.slice(6)) {
			try {
				verifyBackup(dbPath, old.id);
				removeKnown(join(root, old.id), [...payload, manifest]);
			} catch { /* Never prune damaged backups or directories containing other files. */ }
		}
	}
	return info;
}
export function protectBeforeUpgrade(dbPath: string, target: string, ui?: string, onMaintenance?: () => void) {
	location(dbPath);
	if (!exists(dbPath)) return null;
	if (process.platform === 'win32' && paged(dbPath)) return null;
	const v = withDb(dbPath, version);
	const next = target === String(sealedVersion) ? sealedVersion : Math.min(Number(target), historyVersion);
	if (v < 1 || v >= next) return null;
	onMaintenance?.();
	const root = location(dbPath, true), marker = join(root, `upgrade-${v}-${next}.json`);
	if (exists(marker)) {
		const previous = JSON.parse(readFileSync(marker, "utf8"));
		if (previous.hash === digest(dbPath) && previous.wal === walHash(dbPath)) {
			verifyBackup(dbPath, previous.id);
			return null;
		}
		unlinkSync(marker);
	}
	const info = snapshot(dbPath, ui, "upgrade");
	save(marker, JSON.stringify({ id: info.id, hash: digest(dbPath), wal: walHash(dbPath) }));
	return info;
}
function walHash(path: string) {
	return exists(path + "-wal") ? digest(path + "-wal") : null;
}
export function cancelRestore(dbPath: string) {
	const path = join(location(dbPath), pending);
	if (exists(path)) unlinkSync(path);
}

const copyFailures = new Set<string>();
const copyConfig = 'backup-copy.json', copyFolder = 'AgentMeter Backups';
function validateCopyPath(dbPath:string, parent:string) {
	check(process.platform === 'win32' && typeof parent === 'string' && /^[a-z]:\\/i.test(parent) && parent === resolve(parent));
	for (let path = parent;; path = dirname(path)) {
		check(exists(path,true));
		if (path === dirname(path)) break;
	}
	const dest = join(parent,copyFolder);
	for (const path of [relative(dirname(dbPath),dest),relative(dest,dirname(dbPath))]) {
		check(isAbsolute(path) || path === '..' || path.startsWith('..'+sep));
	}
	return dest;
}
function copyLocation(dbPath:string) {
	const config = join(dirname(dbPath),copyConfig);
	if (!exists(config)) return null;
	check(lstatSync(config).size <= 16384);
	const dest = validateCopyPath(dbPath,JSON.parse(readFileSync(config,'utf8')).parent);
	check(exists(dest,true));
	return dest;
}
export function setBackupCopy(dbPath:string, parent:string|null) {
	const config = join(dirname(dbPath),copyConfig);
	if (parent === null) {
		if (exists(config)) unlinkSync(config);
		copyFailures.delete(dbPath);
		return true;
	}
	const dest = validateCopyPath(dbPath,parent);
	if (!exists(dest,true)) mkdirSync(dest);
	const probe = join(dest,'.write-'+randomUUID());
	save(probe,'');
	unlinkSync(probe);
	exists(config);
	const tmp = config+'.'+randomUUID();
	save(tmp,JSON.stringify({parent}));
	try { renameSync(tmp,config); }
	catch (error) { unlinkSync(tmp); throw error; }
	copyFailures.delete(dbPath);
	return true;
}
// Only encrypted, known payloads cross volumes. Never rotate files in a user-selected directory.
function transfer(source:string, dest:string, id:string) {
	const {info,names,dir,hashes} = metadata(source,id);
	check(info.encrypted && !exists(join(dest,id),true));
	const tmp = join(dest,'.copy-'+randomUUID());
	mkdirSync(tmp);
	try {
		for (const name of [...names,manifest]) {
			const file = join(tmp,name);
			copyFileSync(join(dir,name),file,constants.COPYFILE_EXCL);
			check(digest(file) === (name === manifest ? digest(join(dir,name)) : hashes[name]));
		}
		renameSync(tmp,join(dest,id));
	} catch (error) { removeKnown(tmp,[...payload,manifest]); throw error; }
}
export function backupStatus(dbPath: string) {
	const root = location(dbPath);
	const size = [dbPath, dbPath + '-wal'].reduce((n, file) => n + (exists(file) ? lstatSync(file).size : 0), 0);
	const items = listBackups(dbPath);
	let copyRoot:string|null = null, copyFailed = copyFailures.has(dbPath);
	try {
		copyRoot = copyLocation(dbPath);
		if (copyRoot) {
			const known = new Set(items.map(item=>item.id));
			for (const item of entries(copyRoot)) {
				if (item.encrypted && !known.has(item.id)) items.push({...item,external:true});
			}
			items.sort((a,b)=>b.createdAt-a.createdAt);
		}
	} catch { copyFailed = true; }
	return { items, size, root, copyRoot, copyFailed };
}

export function scheduleRestore(dbPath: string, id: string, ui?: string) {
	const root = location(dbPath,true), temp = join(root, randomUUID());
	check(typeof id === 'string' && pattern.test(id));
	if (!exists(join(root,id),true)) {
		const external = copyLocation(dbPath);
		check(external);
		verifyBackup(dbPath,id);
		transfer(external,root,id);
	}
	verifyBackup(dbPath,id);
	if (ui !== undefined) validateSettings(ui, true);
	check(!exists(join(root, "switching"), true));
	exists(join(root, pending));
	const request = JSON.stringify({id,ui});
	save(temp,process.platform === 'win32' ? JSON.stringify({sealed:protect(Buffer.from(request)).toString('base64')}) : request);
	renameSync(temp, join(root, pending));
}

// Before the commit rename, the original of every replaced file is either still live
// or in switching/. Reverse renames are themselves resumable after an interruption.
function rollback(dir: string, active: string) {
	for (const name of live) {
		const old = join(active, name), dest = join(dir, name);
		if (exists(old)) {
			if (exists(dest)) renameSync(dest, join(active, `new-${name}`));
			renameSync(old, dest);
		} else if (exists(join(active, `absent-${name}`)) && exists(dest)) {
			renameSync(dest, join(active, `new-${name}`));
		}
	}
	removeKnown(active, live.flatMap(name => [`absent-${name}`, `new-${name}`]));
}
// After the commit, seal the old files (including raw journals) before removing
// any plaintext. The pending marker stays in switching/ until cleanup completes.
function archiveOriginal(root:string, active:string) {
	if (process.platform !== 'win32') {
		renameSync(active,join(root,'original-'+randomUUID()));
		return;
	}
	const marker = join(active,pending);
	const id = 'original-'+randomUUID(), stage = join(root,'.'+id);
	const names = live.filter(name=>exists(join(active,name)));
	if (names.length) {
		mkdirSync(stage);
		try {
			const envelope = encryptFiles(active,stage,names,id,0);
			save(join(stage,manifest),JSON.stringify({format:2,id,names,envelope}));
			renameSync(stage,join(root,id));
		} catch (error) { removeKnown(stage,[...live,manifest]); throw error; }
	}
	for (const name of [...names,...live.map(name=>'absent-'+name)]) {
		const file = join(active,name);
		if (exists(file)) unlinkSync(file);
	}
	unlinkSync(marker);
	rmdirSync(active);
}
// Emergency extraction never writes into the live history or an existing directory.
export function extractOriginal(source:string, destination:string) {
	check(isAbsolute(source) && isAbsolute(destination) && exists(source,true));
	const file = join(source,manifest);
	check(exists(file) && lstatSync(file).size <= 16384);
	const {format,id,names,envelope} = JSON.parse(readFileSync(file,'utf8'));
	check(format === 2 && id === basename(source) && /^original-[a-f0-9-]{36}$/.test(id));
	check(Array.isArray(names) && names.length > 0 && names.length <= live.length && names.every(name=>live.includes(name) && exists(join(source,name))));
	mkdirSync(destination,{mode:0o700});
	try { decryptFiles(source,destination,names,id,0,envelope); }
	catch (error) { removeKnown(destination,live); throw error; }
}

export function applyPendingRestore(dbPath: string, onMaintenance?: () => void): string | null {
	const root = location(dbPath), dir = dirname(dbPath);
	const request = join(root, pending), active = join(root, "switching");
	if (!exists(request)) {
		if (exists(active,true)) {
			if (exists(join(active,pending))) archiveOriginal(root,active);
			else if (!readdirSync(active).length) rmdirSync(active);
		}
		return null;
	}
	onMaintenance?.();
	if (exists(active, true)) rollback(dir, active);
	let validated = false;
	try {
		const stored = JSON.parse(readFileSync(request,'utf8'));
		const {id,ui} = stored.sealed === undefined ? stored : JSON.parse(unprotect(Buffer.from(stored.sealed,'base64')).toString('utf8'));
		if (ui !== undefined) validateSettings(ui,true);
		return verified(dbPath,id,source=>{
			validated = true;
			return switchHistory(dbPath,root,dir,request,active,source,ui);
		});
	} catch (error) {
		if (!validated) renameSync(request,join(root,'failed-'+randomUUID()+'.json'));
		throw error;
	}
}
function switchHistory(dbPath:string,root:string,dir:string,request:string,active:string,source:string,ui?:string) {
	const config = join(source,renderer);
	const restored = exists(config) ? readFileSync(config, "utf8") : null;
	for (const name of live) exists(join(dir, name));
	if (exists(dbPath)) {
		try { snapshot(dbPath, ui, "restore"); }
		catch (error) {
			// An unreadable database cannot be vacuumed. Preserve the entire raw
			// file set in original-* below, including the journal and WAL.
			const code = error instanceof Error && "code" in error ? error.code : null;
			if (code !== "SQLITE_CORRUPT" && code !== "SQLITE_NOTADB") throw error;
		}
	}
	mkdirSync(active);
	try {
		const next = join(active, `new-${database}`);
		renameSync(join(source,database),next);
		if (exists(join(source,keyFile))) renameSync(join(source,keyFile),join(active,`new-${keyFile}`));
		const fd = openSync(next, "r+");
		try { fsyncSync(fd); } finally { closeSync(fd); }
		if (exists(join(source, desktop))) save(join(active, `new-${desktop}`), readFileSync(join(source, desktop), "utf8"));
		if (restored !== null) save(join(active, `new-${notification}`), restored);
		for (const name of live) {
			if (name === notification && restored === null) continue;
			const path = join(dir, name);
			if (exists(path)) renameSync(path, join(active, name));
			else save(join(active, `absent-${name}`), "");
		}
		for (const name of [keyFile, database, desktop, notification]) {
			const file = join(active, `new-${name}`);
			if (exists(file)) renameSync(file, join(dir, name));
		}
		renameSync(request, join(active, pending));
	} catch (error) {
		rollback(dir, active);
		throw error;
	}
	archiveOriginal(root,active);
	return restored;
}
