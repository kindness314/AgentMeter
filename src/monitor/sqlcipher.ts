import type { Database } from 'bun:sqlite';
import { CString, dlopen, toArrayBuffer, type Pointer } from 'bun:ffi';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { native } from './native';

// Keep statement pointers inside this module. The Rust reader borrows a bound
// statement for one synchronous call, and never resets or finalizes it.
type NativeStatement = {
	pages(args:unknown[],ranges?:{from:number;to:number}[]): Generator<string>;
	periods(times:number[]): string;
};
export function nativeStatement(db:Database, sql:string) {
	return db.query(sql) as unknown as NativeStatement;
}

// Windows Bun statically links SQLite. Only the history connection uses this DLL.
function load() {
	const path = join(process.execPath.toLowerCase().endsWith('\\bun.exe') ? resolve(import.meta.dir,'../../.tmp') : dirname(process.execPath),'e_sqlcipher.dll');
	if (createHash('sha256').update(readFileSync(path)).digest('hex') !== '895c0f5203352446f159d7780021b69b280dec6347c434c7a643ad6b7d0d883b') throw Error('Invalid SQLCipher runtime');
	return dlopen(path, {
		sqlite3_open_v2:{args:['buffer','buffer','i32','ptr'],returns:'i32'},
		sqlite3_close_v2:{args:['ptr'],returns:'i32'},
		sqlite3_key:{args:['ptr','buffer','i32'],returns:'i32'},
		sqlite3_exec:{args:['ptr','buffer','ptr','ptr','ptr'],returns:'i32'},
		sqlite3_prepare_v2:{args:['ptr','buffer','i32','buffer','ptr'],returns:'i32'},
		sqlite3_bind_parameter_count:{args:['ptr'],returns:'i32'},
		sqlite3_bind_null:{args:['ptr','i32'],returns:'i32'},
		sqlite3_bind_double:{args:['ptr','i32','f64'],returns:'i32'},
		sqlite3_bind_int64:{args:['ptr','i32','i64'],returns:'i32'},
		sqlite3_bind_text:{args:['ptr','i32','buffer','i32','i64'],returns:'i32'},
		sqlite3_step:{args:['ptr'],returns:'i32'},
		sqlite3_reset:{args:['ptr'],returns:'i32'},
		sqlite3_finalize:{args:['ptr'],returns:'i32'},
		sqlite3_changes:{args:['ptr'],returns:'i32'},
		sqlite3_column_count:{args:['ptr'],returns:'i32'},
		sqlite3_column_name:{args:['ptr','i32'],returns:'cstring'},
		sqlite3_column_type:{args:['ptr','i32'],returns:'i32'},
		sqlite3_column_double:{args:['ptr','i32'],returns:'f64'},
		sqlite3_column_text:{args:['ptr','i32'],returns:'ptr'},
		sqlite3_column_blob:{args:['ptr','i32'],returns:'ptr'},
		sqlite3_column_bytes:{args:['ptr','i32'],returns:'i32'},
		sqlite3_deserialize:{args:['ptr','buffer','buffer','i64','i64','u32'],returns:'i32'},
	});
}
let library: ReturnType<typeof load> | undefined;
function check(code:number) {
	if (code !== 0) throw Object.assign(Error(`History SQL error ${code}`),{code:code===26?'SQLITE_NOTADB':code===11?'SQLITE_CORRUPT':code});
}
const cstr = (text:string) => Buffer.from(text+'\0');
const pointer = (out:Buffer) => Number(out.readBigUInt64LE()) as Pointer;

// The key is 256 random bits, supplied in SQLCipher's raw-key format, never as SQL.
export function connectCipher(path:string, key:Buffer | null, mode:'read'|'write'|'create', image?:Buffer) {
	const api = (library ??= load()).symbols;
	const out = Buffer.alloc(8);
	const status = api.sqlite3_open_v2(cstr(path),out,mode === 'read' ? 1 : mode === 'write' ? 2 : 6,null);
	const db = pointer(out);
	const cache = new Map<string,ReturnType<typeof prepare>>();
	const statements = new Set<Pointer>();
	let closed = false, depth = 0;
	function close() {
		if (closed) return;
		closed = true;
		for (const stmt of statements) api.sqlite3_finalize(stmt);
		statements.clear(); cache.clear();
		if (db) check(api.sqlite3_close_v2(db));
	}
	function exec(sql:string) {
		if (closed) throw Error('Closed history');
		check(api.sqlite3_exec(db,cstr(sql),null,null,null));
	}
	function prepare(sql:string) {
		if (closed) throw Error('Closed history');
		check(api.sqlite3_prepare_v2(db,cstr(sql),-1,out,null));
		const stmt = pointer(out);
		if (!stmt) throw Error('Empty history query');
		statements.add(stmt);
		const names = Array.from({length:api.sqlite3_column_count(stmt)},(_,i)=>String(api.sqlite3_column_name(stmt,i)));
		const count = api.sqlite3_bind_parameter_count(stmt);
		let active = false, finalized = false;
		function bind(args:unknown[]) {
			if (closed || finalized || active || args.length !== count) throw Error('Invalid history statement');
			for (let i=0;i<count;i++) {
				const value = args[i], n = i+1;
				if (value == null) check(api.sqlite3_bind_null(stmt,n));
				else if (typeof value === 'number') check(Number.isSafeInteger(value) ? api.sqlite3_bind_int64(stmt,n,BigInt(value)) : api.sqlite3_bind_double(stmt,n,value));
				else if (typeof value === 'string') {
					const bytes = cstr(value);
					check(api.sqlite3_bind_text(stmt,n,bytes,bytes.length-1,-1n)); // SQLITE_TRANSIENT
				} else throw Error('Unsupported history parameter');
			}
			active = true;
		}
		function step() {
			const rc = api.sqlite3_step(stmt);
			if (rc === 100) return true;
			if (rc !== 101) check(rc);
			return false;
		}
		function row() {
			const result:Record<string,unknown> = {};
			for (let i=0;i<names.length;i++) {
				const name = names[i], type = api.sqlite3_column_type(stmt,i);
				if (type === 5) result[name] = null;
				else if (type === 3) {
					const text = api.sqlite3_column_text(stmt,i), size = api.sqlite3_column_bytes(stmt,i);
					result[name] = size ? String(new CString(text!,0,size)) : '';
				} else if (type === 4) {
					const data = api.sqlite3_column_blob(stmt,i), size = api.sqlite3_column_bytes(stmt,i);
					result[name] = size ? new Uint8Array(toArrayBuffer(data!,0,size)).slice() : new Uint8Array();
				} else result[name] = api.sqlite3_column_double(stmt,i);
			}
			return result;
		}
		function reset() { active = false; if (!closed && !finalized) api.sqlite3_reset(stmt); }
		function* iterate(...args:unknown[]) {
			bind(args);
			try { while (!closed && !finalized && step()) yield row(); } finally { reset(); }
		}
		return {
			*pages(args:unknown[],ranges?:{from:number;to:number}[]) {
				const options = Buffer.from(JSON.stringify({ranges}));
				let resume = false;
				bind(args);
				try {
					while (!closed && !finalized) {
						const data = native!.query(stmt,resume ? Buffer.from(JSON.stringify({ranges,resume})) : options);
						if (data.length > 1) yield data.slice(1);
						if (data[0] === '.') return;
						resume = data[0] === '!';
					}
				} finally { reset(); }
			},
			periods(times:number[]) {
				bind([]);
				try { return native!.query(stmt,Buffer.from(JSON.stringify({periods:times}))); }
				finally { reset(); }
			},
			iterate, all:(...args:unknown[])=>Array.from(iterate(...args)),
			values:(...args:unknown[])=>Array.from(iterate(...args),Object.values),
			get(...args:unknown[]) { bind(args); try { return step() ? row() : null; } finally { reset(); } },
			run(...args:unknown[]) { bind(args); try { while (step()) {} return {changes:api.sqlite3_changes(db)}; } finally { reset(); } },
			finalize() { if (!finalized && statements.delete(stmt)) api.sqlite3_finalize(stmt); finalized = true; },
		};
	}
	function query(sql:string) {
		let stmt = cache.get(sql);
		if (!stmt) cache.set(sql,stmt = prepare(sql));
		return stmt;
	}
	function transaction<T extends unknown[],R>(work:(...args:T)=>R) {
		return (...args:T) => {
			const nested = depth > 0, point = `nested_${depth}`;
			exec(nested ? `SAVEPOINT ${point}` : 'BEGIN');
			depth++;
			try {
				const result = work(...args);
				exec(nested ? `RELEASE ${point}` : 'COMMIT');
				return result;
			} catch (error) {
				exec(nested ? `ROLLBACK TO ${point}; RELEASE ${point}` : 'ROLLBACK');
				throw error;
			} finally { depth--; }
		};
	}
	try {
		check(status);
		if (key) check(api.sqlite3_key(db,key,key.length));
		if (image) {
			const length = BigInt(image.length);
			check(api.sqlite3_deserialize(db,cstr('main'),image,length,length,4)); // read-only, caller owns buffer
		}
		exec('PRAGMA trusted_schema=OFF; PRAGMA temp_store=MEMORY; PRAGMA cache_size=-8192; PRAGMA mmap_size=0; PRAGMA busy_timeout=3000');
		if (!query('PRAGMA cipher_version').get()) throw Error('Missing SQLCipher codec');
		// Limit the adapter to the synchronous SQLite operations used by the history reader.
		return {prepare,query,exec,transaction,close,run:(sql:string,args:unknown[])=>query(sql).run(...args)} as unknown as Database;
	} catch (error) { close(); throw error; }
}
