import { lstat, readdir, readFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import type { History } from './history';
import type { Report } from './indexer';
import { requiresOwner } from '../../web/analytics.js';
import type { SessionKey } from './occupancy';

type WaitingFile = {tool:string; instance:string; session:string; stream:string; time:number};
type Signal = {session:string; time:number; kind:string; file:string; sequence?:number};
const sessionId = /^[a-zA-Z0-9_-]{1,128}$/;

function processGone(pid:number) {
	try { process.kill(pid,0); return false; }
	catch (error) { return (error as NodeJS.ErrnoException).code === 'ESRCH' ? true : undefined; }
}

// A live file is a snapshot, not a transcript. Never retain the command, cwd or prompt.
type Observe = (root:string,ino:number) => void;
async function signals(home:string,tool:'claude'|'codex',observe?:Observe) {
	const dir = tool === 'claude' ? join(home,'.claude','sessions') : join(home,'.omp-see','codex');
	const rows = new Map<string,Signal>();
	let entries;
	try {
		const info = await lstat(dir);
		if (!info.isDirectory()) return;
		observe?.(dir,info.ino);
		entries = await readdir(dir,{withFileTypes:true});
	} catch (error) {
		return (error as NodeJS.ErrnoException).code === 'ENOENT' ? rows : undefined;
	}
	for (const entry of entries) {
		if (!entry.isFile() || !(tool === 'claude' ? /^\d+\.json$/ : /^session-[a-zA-Z0-9_-]+\.json$/).test(entry.name)) continue;
		const file = join(dir,entry.name);
		let data;
		try {
			const info = await lstat(file);
			if (!info.isFile() || info.size > 65536) continue;
			data = JSON.parse(await readFile(file,'utf8'));
		} catch { continue; } // A partial write must not hide other sessions.
		const session = data?.sessionId, time = data?.statusUpdatedAt;
		if (typeof session !== 'string' || !sessionId.test(session) || !Number.isSafeInteger(time) || time <= 0 || time > Date.now()) continue;
		let kind:string;
		if (tool === 'claude') {
			if (!Number.isSafeInteger(data.pid) || data.pid <= 0 || data.pid > 2147483647 || `${data.pid}.json` !== entry.name) continue;
			const gone = processGone(data.pid);
			if (gone === undefined) continue;
			if (gone) kind = 'exited';
			else if (data.status === 'waiting' && ['permission prompt','input needed'].includes(data.waitingFor)) kind = 'waiting';
			else if (data.status === 'busy') kind = 'active';
			else if (data.status === 'idle' || data.status === 'shell') kind = 'completed';
			else if (data.status === 'waiting' && data.waitingFor === 'dialog open') kind = 'unknown';
			else continue;
		} else {
			if (entry.name !== `session-${session}.json` || !['waiting','active','completed','exited'].includes(data.status)) continue;
			kind = data.status;
		}
		const sequence = tool === 'codex' && Number.isSafeInteger(data.sequence) && data.sequence >= 0 && data.sequence < 1000000 ? data.sequence : 0;
		const old = rows.get(session);
		if (!old || time > old.time || (time === old.time && old.kind === 'exited')) rows.set(session,{file,session,time,kind,sequence});
	}
	return rows;
}

function record(history:History,tool:string,{session,file,time,kind,sequence=0}:Signal) {
	const key = {tool,instance:'default',stream:file,generation:0};
	const previous = history.checkpoint(key);
	const id = `signal:${time}:${sequence}:${kind}`;
	const stamp = `${session}:${id}`;
	if (previous?.stamp === stamp) return false;
	key.generation = (previous?.generation ?? 0)+1;
	const stateOrder = 2**48 + sequence + Number(tool === 'claude' && kind === 'exited');
	return history.record(key,{from:0,to:1,events:[{id,session,time,kind,stateOrder}]},stamp,'');
}

export async function collectSignals(home:string,history:History,reports:Report[],prior:WaitingFile[],observe?:Observe) {
	let changed = false;
	const live = new Map<string,{tool:string;session:string}>();
	const claude:string[] = [];
	for (const tool of ['claude','codex'] as const) {
		const report = reports.find(r=>r.tool===tool && r.instance==='default');
		if (!report) continue;
		const current = await signals(home,tool,observe);
		if (!current) continue;
		for (const row of current.values()) {
			changed = record(history,tool,row) || changed;
			if (tool === 'claude' && row.kind !== 'exited') claude.push(row.session);
			if (row.kind === 'waiting') live.set(row.file,{tool,session:row.session});
		}
		if (tool !== 'claude') continue;
		const dir = join(home,'.claude','sessions');
		const exits = new Map<string,WaitingFile | null>();
		for (const row of prior) {
			if (row.tool !== tool || row.instance !== 'default' || current.has(row.session) || dirname(row.stream) !== dir) continue;
			if (exits.get(row.session) === null) continue;
			// One missing, dead PID cannot settle a wait with another unverified copy.
			let dead = false;
			try { await lstat(row.stream); }
			catch (error) {
				if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
					const pid = Number(row.stream.slice(dir.length+1,-5));
					dead = Number.isSafeInteger(pid) && pid > 0 && processGone(pid) === true;
				}
			}
			exits.set(row.session,dead ? row : null);
		}
		for (const row of exits.values()) {
			if (row) changed = record(history,tool,{session:row.session,file:row.stream,time:row.time,kind:'exited'}) || changed;
		}
	}
	function observed(row:WaitingFile) {
		const signal = live.get(row.stream);
		return row.instance === 'default' && signal?.tool === row.tool && signal.session === row.session;
	}
	return {changed,observed,claude};
}

export async function attentionHealth(files:WaitingFile[],reports:Report[],observed?: (row:WaitingFile)=>boolean, occupied?:SessionKey[]) {
	const sessions = new Map<string,[string,string,string] | null>();
	const now = Date.now();
	for (const row of files) {
		const {tool,instance,session,stream,time} = row;
		const key = JSON.stringify([tool,instance,session]);
		if (sessions.get(key) === null) continue;
		const report = reports.find(r=>r.tool===tool && r.instance===instance);
		// Only a live PID can reaffirm a long-running wait. Silence never proves exit.
		let valid = now-time < 86400000;
		if (tool === 'omp' && occupied && requiresOwner(row)) valid &&= occupied.some(([name,source,id])=>name===tool && source===instance && id===session);
		if ((tool === 'claude' || tool === 'codex') && stream.endsWith('.json')) {
			valid = !!observed?.(row) && (tool === 'claude' || valid);
		} else {
			valid &&= report?.status === 'active' && report.lastSuccess != null && now-report.lastSuccess <= 300000;
			if (valid) {
				try { valid = (await lstat(stream)).isFile(); } catch { valid = false; }
			}
		}
		sessions.set(key,valid ? null : [tool,instance,session]);
	}
	const uncertain: [string,string,string][] = [];
	for (const session of sessions.values()) if (session) uncertain.push(session);
	return uncertain;
}
