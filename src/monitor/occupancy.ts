import { dlopen } from 'bun:ffi';
import { basename } from 'node:path';
import { setImmediate } from 'node:timers/promises';
import { runOmp } from '../proc';
import type { Report } from './indexer';
import type { LeaseHistory } from './history';

export type SessionKey = [string,string,string];
const uuid = /^[\da-f]{8}-(?:[\da-f]{4}-){3}[\da-f]{12}$/i;

// Windows x64. Open existing files for attributes only, sharing reads, writes and deletes.
// Read the owner list from the file system, never the agent's memory or command line.
function windowsOwners() {
	const kernel = dlopen('kernel32.dll', {
		CreateFileW:{args:['buffer','u32','u32','ptr','u32','u32','ptr'],returns:'i64'},
		OpenProcess:{args:['u32','i32','u32'],returns:'i64'},
		QueryFullProcessImageNameW:{args:['i64','u32','buffer','buffer'],returns:'i32'},
		CloseHandle:{args:['i64'],returns:'i32'},
	});
	const nt = dlopen('ntdll.dll', {
		NtQueryInformationFile:{args:['i64','buffer','buffer','u32','u32'],returns:'i32'},
	});
	const status = new Uint32Array(4), owners = new Uint32Array(512);
	const image = Buffer.alloc(4096), size = new Uint32Array(1);
	return (path:string, executable:string) => {
		const file = kernel.symbols.CreateFileW(Buffer.from(path+'\0','utf16le'),0x80,7,null,3,0x200000,null);
		if (file === -1n) return false;
		try {
			// FileProcessIdsUsingFileInformation = 47. The count precedes pointer-aligned PIDs.
			if (nt.symbols.NtQueryInformationFile(file,status,owners,owners.byteLength,47) !== 0) return false;
			for (let i=1; i<=owners[0] && i*2<owners.length; i++) {
				const pid = owners[i*2];
				if (!pid || pid === process.pid) continue;
				const owner = kernel.symbols.OpenProcess(0x1000,0,pid); // PROCESS_QUERY_LIMITED_INFORMATION
				if (!owner) continue;
				try {
					size[0] = image.length/2;
					if (kernel.symbols.QueryFullProcessImageNameW(owner,0,image,size) &&
						basename(image.toString('utf16le',0,size[0]*2)).toLowerCase() === executable) return true;
				} finally { kernel.symbols.CloseHandle(owner); }
			}
			return false;
		} finally { kernel.symbols.CloseHandle(file); }
	};
}

type LogFile = {file:string; session:string; priority:number; walSize?:number};

export class FileOwners {
	private readonly held = new Map<string,{session:string; at:number}>();
	private readonly checked = new Map<string,number>();

	order(files:LogFile[], now:number) {
		// Antigravity can keep dozens of browsed databases open with empty WALs.
		// Require room for a WAL header, frame header and at least one minimum-size page.
		const present = new Set<string>();
		let kept = 0;
		for (const row of files) {
			if (row.walSize !== undefined && row.walSize < 32+24+512) continue;
			files[kept++] = row;
			present.add(row.file);
		}
		files.length = kept;
		for (const [path,last] of this.held) if (!present.has(path) || now-last.at>20000) this.held.delete(path);
		for (const path of this.checked.keys()) if (!present.has(path)) this.checked.delete(path);
		files.sort((a,b)=>{
			const x = this.held.get(a.file), y = this.held.get(b.file);
			if (x && y) return x.at-y.at;
			if (x || y) return x ? -1 : 1;
			return b.priority-a.priority;
		});
		// Reserve a slot for the least recently checked log, including resumed old sessions.
		if (files.length > 3) {
			let oldest = 2;
			for (let i=3;i<files.length;i++) {
				if ((this.checked.get(files[i].file) ?? -1) < (this.checked.get(files[oldest].file) ?? -1)) oldest = i;
			}
			if (oldest !== 2) [files[2],files[oldest]] = [files[oldest],files[2]];
		}
		return files;
	}

	record({file,session}:LogFile, owned:boolean, now:number) {
		this.checked.set(file,now);
		if (owned) this.held.set(file,{session,at:now});
		else this.held.delete(file);
	}

	// Watch notifications and deferred sweeps can publish without calling order().
	refresh(now:number, owns:(file:string)=>boolean) {
		const deadline = performance.now()+360;
		for (const [file,row] of this.held) {
			if (now-row.at < 10000) continue;
			if (performance.now() >= deadline) {
				if (now-row.at > 20000) this.held.delete(file);
				continue;
			}
			if (owns(file)) row.at = now;
			else this.held.delete(file);
		}
	}

	sessions() {
		const ids = new Set<string>();
		for (const row of this.held.values()) ids.add(row.session);
		return ids;
	}
}

export function createOccupancy() {
	const files = new Map<string,FileOwners>();
	let owner: ((file:string,executable:string)=>boolean) | undefined;
	async function inspect(report:Report, candidates:ReadonlyArray<{file:string; modified?:number; walSize?:number}>, stopped:()=>boolean) {
		const {tool,instance} = report;
		if (instance !== 'default' || (tool !== 'codex' && tool !== 'antigravity') || process.platform !== 'win32' || process.arch !== 'x64') return;
		const held = files.get(tool) ?? new FileOwners();
		files.set(tool,held);
		const logs:LogFile[] = [];
		for (const {file,modified,walSize} of candidates) {
			const match = tool === 'codex' ? /[\\/]sessions[\\/].*[\\/]rollout-[^\\/]+-([\da-f-]{36})\.jsonl$/i.exec(file)
				: /[\\/]antigravity-cli[\\/]conversations[\\/]([\da-f-]{36})\.db$/i.exec(file);
			if (!match || !uuid.test(match[1])) continue;
			logs.push({file,session:match[1],priority:modified ?? 0,walSize:tool === 'antigravity' ? walSize ?? 0 : undefined});
		}
		// A single file-system owner query can take tens of milliseconds. Yield to
		// dashboard requests between queries and limit each tool's share of a sweep.
		const start = performance.now();
		for (const log of held.order(logs,start)) {
			if (stopped() || performance.now()-start >= 360) break;
			owner ??= windowsOwners();
			held.record(log,owner(log.file,tool === 'codex' ? 'codex.exe' : 'agy.exe'),performance.now());
			await setImmediate();
		}
	}
	let leases:string[] = [], next = 0, cursor = 0;
	async function read(history:LeaseHistory, reports:Report[], claude:string[]): Promise<SessionKey[]> {
		const active = new Set(reports.filter(r=>r.instance==='default' && (r.status==='active' || r.filesRead || r.filesSkipped)).map(r=>r.tool));
		if (!active.has('omp')) { leases = []; next = 0; }
		else if (performance.now() >= next) {
			// One bounded CLI probe per sweep. Keep current leases and recent activity first,
			// rotating through older transcripts so a resumed idle session can also be found.
			const ids = history.ompIds().filter(id=>uuid.test(id));
			const batch = new Set(leases);
			leases = [];
			if (ids.length) {
				if (ids.length > 700) {
					const known = new Set(ids);
					for (const {session} of history.recentOmp(Date.now()-86400000)) {
						if (batch.size >= 350) break;
						if (known.has(session)) batch.add(session);
					}
				}
				for (let i=0; i<ids.length && batch.size<700; i++) {
					cursor %= ids.length;
					batch.add(ids[cursor++]);
				}
				const reply = await runOmp(['session','lease','--json','--',...batch],3000);
				if (reply.code === 0) {
					let data;
					try { data = JSON.parse(reply.stdout); } catch { /* No verifiable lease report. */ }
					if (Array.isArray(data?.held) && Array.isArray(data.unknown)) {
						const held = new Set(data.held);
						leases = Array.from(batch).filter(id=>held.has(id) && !data.unknown.includes(id));
					}
				}
			}
			next = performance.now()+10000;
		}
		const result:SessionKey[] = [];
		for (const session of leases) result.push(['omp','default',session]);
		for (const session of claude) result.push(['claude','default',session]);
		for (const [tool,owners] of files) {
			if (!active.has(tool)) { files.delete(tool); continue; }
			if (owner) owners.refresh(performance.now(),file=>owner!(file,tool === 'codex' ? 'codex.exe' : 'agy.exe'));
			for (const session of owners.sessions()) result.push([tool,'default',session]);
		}
		return result.sort(([a,,x],[b,,y]) => a.localeCompare(b) || x.localeCompare(y));
	}
	return {inspect, read};
}
