import { Database } from "bun:sqlite";
import { createHash, randomUUID } from "node:crypto";
import { closeSync, constants, copyFileSync, fsyncSync, lstatSync, mkdirSync, openSync, readdirSync, readFileSync, readSync, renameSync, rmdirSync, unlinkSync, writeFileSync } from "node:fs";
import { basename, dirname, isAbsolute, join } from "node:path";
import { historyVersion } from "./events";

export type BackupInfo = {
	id: string;
	kind: "manual" | "auto" | "upgrade" | "restore";
	createdAt: number;
	size: number;
	count: number;
};
const database = "history.db", desktop = "desktop.json", renderer = "renderer.json";
const notification = "renderer.restore.json", pending = "pending.json", manifest = "manifest.json";
const payload = [database, desktop, renderer];
const live = [database, `${database}-wal`, `${database}-shm`, `${database}-journal`, desktop, notification];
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
	return text;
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
	const db = new Database(path, readonly ? { readonly: true } : { readwrite: true });
	try { return fn(db); } finally { db.close(true); }
}
function version(db: Database) {
	return db.query<{ user_version: number }, []>("PRAGMA user_version").get()!.user_version;
}
function inspect(path: string) {
	return withDb(path, db => {
		const v = version(db);
		check(v >= 1 && v <= historyVersion && db.query("PRAGMA integrity_check").values()[0]?.[0] === "ok");
		db.query("SELECT tool, instance, stream, generation, offset FROM positions LIMIT 0").get();
		return db.query<{ n: number }, []>("SELECT count(*) AS n FROM events").get()!.n;
	});
}
function metadata(root: string, id: string, verify: boolean) {
	check(typeof id === "string" && pattern.test(id));
	const dir = join(root, id), file = join(dir, manifest);
	check(exists(dir, true) && exists(file));
	const data = JSON.parse(readFileSync(file, "utf8"));
	const { kind, createdAt, count, size, hashes } = data;
	const parts = pattern.exec(id)!;
	check(data.format === 1 && data.id === id && kind === parts[1] && createdAt === Number(parts[2]) && Number.isSafeInteger(count) && count >= 0);
	let bytes = 0;
	for (const name of payload) {
		const path = join(dir, name);
		if (!exists(path)) { check(name !== database && hashes[name] === undefined); continue; }
		bytes += lstatSync(path).size;
		check(typeof hashes[name] === "string");
		if (verify) {
			check(digest(path) === hashes[name]);
			if (name !== database) validateSettings(readFileSync(path, "utf8"), name === renderer);
		}
	}
	check(bytes === size);
	if (verify) {
		for (const suffix of ["-wal", "-shm", "-journal"]) check(!exists(join(dir, database + suffix)));
		check(inspect(join(dir, database)) === count);
	}
	return { id, kind, createdAt, count, size } as BackupInfo;
}
export function verifyBackup(dbPath: string, id: string) {
	return metadata(location(dbPath), id, true);
}
export function listBackups(dbPath: string): BackupInfo[] {
	const root = location(dbPath), result: BackupInfo[] = [];
	if (exists(root, true)) for (const id of readdirSync(root)) {
		if (!pattern.test(id)) continue;
		try { result.push(metadata(root, id, false)); } catch { /* Ignore incomplete or foreign entries. */ }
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
	const target = join(stage, database), config = join(dirname(dbPath), desktop);
	mkdirSync(stage);
	try {
		if (ui !== undefined) save(join(stage, renderer), validateSettings(ui, true));
		if (exists(config)) save(join(stage, desktop), validateSettings(readFileSync(config, "utf8"), false));
		// SQLite takes a consistent read transaction, including committed WAL frames.
		withDb(dbPath, db => db.query("VACUUM INTO ?").run(target));
		withDb(target, db => db.exec("PRAGMA journal_mode=DELETE"), false);
		const count = inspect(target), hashes: Record<string, string> = {};
		let size = 0;
		for (const name of payload) {
			const file = join(stage, name);
			if (!exists(file)) continue;
			size += lstatSync(file).size;
			hashes[name] = digest(file);
		}
		const info = { id, kind, createdAt, count, size };
		save(join(stage, manifest), JSON.stringify({ format: 1, ...info, hashes }));
		renameSync(stage, join(root, id));
		return info;
	} catch (error) {
		removeKnown(stage, [...payload, manifest, ...live]);
		throw error;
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
	const v = withDb(dbPath, version);
	const next = Math.min(Number(target), historyVersion);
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

export function backupStatus(dbPath: string) {
	const root = location(dbPath);
	const size = [dbPath, dbPath + '-wal'].reduce((n, file) => n + (exists(file) ? lstatSync(file).size : 0), 0);
	return { items: listBackups(dbPath), size, root };
}

export function scheduleRestore(dbPath: string, id: string, ui?: string) {
	verifyBackup(dbPath, id);
	if (ui !== undefined) validateSettings(ui, true);
	const root = location(dbPath), temp = join(root, randomUUID());
	check(!exists(join(root, "switching"), true));
	exists(join(root, pending));
	save(temp, JSON.stringify({ id, ui }));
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
export function applyPendingRestore(dbPath: string, onMaintenance?: () => void): string | null {
	const root = location(dbPath), dir = dirname(dbPath);
	const request = join(root, pending), active = join(root, "switching");
	if (!exists(request)) {
		if (exists(active, true) && exists(join(active, pending))) renameSync(active, join(root, `original-${randomUUID()}`));
		return null;
	}
	onMaintenance?.();
	if (exists(active, true)) rollback(dir, active);
	let id: string, ui: string | undefined;
	try {
		({ id, ui } = JSON.parse(readFileSync(request, "utf8")));
		if (ui !== undefined) validateSettings(ui, true);
		verifyBackup(dbPath, id);
	} catch (error) {
		// A damaged request must not block every subsequent launch.
		renameSync(request, join(root, `failed-${randomUUID()}.json`));
		throw error;
	}
	const source = join(root, id), config = join(source, renderer);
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
		copyFileSync(join(source, database), next, constants.COPYFILE_EXCL);
		const fd = openSync(next, "r+");
		try { fsyncSync(fd); } finally { closeSync(fd); }
		check(digest(next) === JSON.parse(readFileSync(join(source, manifest), "utf8")).hashes[database]);
		if (exists(join(source, desktop))) save(join(active, `new-${desktop}`), readFileSync(join(source, desktop), "utf8"));
		if (restored !== null) save(join(active, `new-${notification}`), restored);
		for (const name of live) {
			if (name === notification && restored === null) continue;
			const path = join(dir, name);
			if (exists(path)) renameSync(path, join(active, name));
			else save(join(active, `absent-${name}`), "");
		}
		for (const name of [database, desktop, notification]) {
			const file = join(active, `new-${name}`);
			if (exists(file)) renameSync(file, join(dir, name));
		}
		renameSync(request, join(active, pending));
	} catch (error) {
		rollback(dir, active);
		throw error;
	}
	renameSync(active, join(root, `original-${randomUUID()}`));
	return restored;
}
