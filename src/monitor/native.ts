import { CString, dlopen, type Pointer } from 'bun:ffi';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import type { Batch } from './events';
import type { Reader } from './discovery';

declare const AGENTMETER_NATIVE_SHA256: string;
type Source = Parameters<Reader['read']>[0];
type Result = Pick<Batch,'events'|'quotas'|'parentReplay'> & {next:number; anchor?:string};
export let native: ReturnType<typeof load> | undefined;

// The release bundle pins the post-signing digest. The source-only and
// non-Windows builds remain independent reference implementations.
export function startNative() {
	if (typeof AGENTMETER_NATIVE_SHA256 !== 'undefined') {
		useNative(dirname(process.execPath),AGENTMETER_NATIVE_SHA256);
	}
}
export function useNative(dir:string, digest:string) {
	if (!native) native = load(dir,digest);
}

function verified(file:string, digest:string) {
	const kernel = dlopen('kernel32.dll',{
		CreateFileW:{args:['buffer','u32','u32','ptr','u32','u32','ptr'],returns:'i64'},
		CloseHandle:{args:['i64'],returns:'i32'},
	});
	// Hold a read-only share through dlopen. No concurrent writes or replacement.
	const handle = kernel.symbols.CreateFileW(Buffer.from(file+'\0','utf16le'),0x80000000,1,null,3,0x200000,null);
	try {
		if (handle === -1n || createHash('sha256').update(readFileSync(file)).digest('hex') !== digest) throw Error('Invalid native library');
		return dlopen(file,{
			meter_call:{args:['u32','buffer','u64','i32','buffer'],returns:'i32'},
			meter_poll:{args:['ptr','buffer'],returns:'i32'},
			meter_query:{args:['ptr','buffer','u64','buffer'],returns:'i32'},
			meter_release:{args:['ptr','u64'],returns:'void'},
		});
	} finally {
		if (handle !== -1n) kernel.symbols.CloseHandle(handle);
		kernel.close();
	}
}

function load(dir:string, digest:string) {
	const library = verified(join(dir,'monitor-native.dll'),digest);
	const api = library.symbols;
	const pointer = (out:Buffer) => Number(out.readBigUInt64LE()) as Pointer;
	function take(status:number, out:Buffer) {
		if (status) throw Error(status===2?'unsupported':status===3?'locked':status===4?'large':'malformed');
		const length = out.readBigUInt64LE(8);
		if (!length) return '';
		const data = pointer(out);
		try { return String(new CString(data,0,Number(length))); }
		finally { api.meter_release(data,length); }
	}
	const path = Buffer.from(JSON.stringify(join(dir,'e_sqlcipher.dll'))), init = Buffer.alloc(16);
	take(api.meter_call(0,path,BigInt(path.length),0,init),init);
	async function call(kind:number, input:unknown, background:boolean) {
		const data = Buffer.from(JSON.stringify(input)), out = Buffer.alloc(16);
		let status = api.meter_call(kind,data,BigInt(data.length),Number(background),out);
		if (status === -1) {
			const job = pointer(out);
			do { await delay(2); status = api.meter_poll(job,out); } while (status === -1);
		}
		return JSON.parse(take(status,out));
	}
	return {
		async read(kind:number, input:Source & {walSize?:number}):Promise<Result> {
			const {ompCutoff,ompSessions,walSize=0,...source} = input;
			const background = input.size-input.offset+walSize >= 512*1024 || /\.(?:gz|zst|zstd)$/i.test(input.relative);
			if (!ompCutoff && !ompSessions) return call(kind,source,background);
			const mapped = ompSessions && Object.fromEntries(ompSessions);
			const bounds:Record<string,number> = Object.create(null);
			if (ompCutoff) {
				// The indexer also filters old, unindexed sessions after reconciliation.
				const ids:Iterable<string> = ompSessions ? new Set(ompSessions.values()) : await call(kind,{...source,listSessions:true},background);
				for (const id of ids) {
					const end = ompCutoff(id);
					if (Number.isFinite(end)) bounds[id] = end;
				}
			}
			return call(kind,{...source,ompSessions:mapped,ompCutoffs:bounds},background);
		},
		query(stmt:Pointer, options:Buffer) {
			const out = Buffer.alloc(16);
			return take(api.meter_query(stmt,options,BigInt(options.length),out),out);
		},
	};
}
