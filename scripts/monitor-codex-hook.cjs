// Optional Codex command hook. Never decide, print, or persist tool inputs.
const fs = require('node:fs');
const path = require('node:path');

function observe(event,home) {
	const {session_id:sessionId,hook_event_name:name,turn_id:turn,tool_name:tool} = event;
	if (typeof sessionId !== 'string' || !/^[a-zA-Z0-9_-]{1,128}$/.test(sessionId)) return;
	if (!['PermissionRequest','PostToolUse','Stop','Interrupt','SessionEnd'].includes(name)) return;
	const dir = path.join(home,'.omp-see','codex');
	const file = path.join(dir,`session-${sessionId}.json`);
	if (name !== 'PermissionRequest' && !fs.existsSync(file)) return;
	fs.mkdirSync(dir,{recursive:true});
	// Parallel permission requests may run in different Node processes.
	const lock = file+'.lock';
	const deadline = Date.now()+400;
	for (;;) {
		try { fs.mkdirSync(lock); break; }
		catch (error) {
			if (error.code !== 'EEXIST' || Date.now() >= deadline) return;
			const stat = fs.statSync(lock,{throwIfNoEntry:false});
			if (stat && Date.now()-stat.mtimeMs > 30000) {
				try { fs.rmdirSync(lock); } catch (error) { if (error.code !== 'ENOENT') throw error; }
			} else Atomics.wait(new Int32Array(new SharedArrayBuffer(4)),0,0,10);
		}
	}
	try { update(file,sessionId,name,turn,tool,event); }
	finally { fs.rmdirSync(lock); }
}

function digest(value) {
	return require('node:crypto').createHash('sha256').update(value).digest('hex');
}

function update(file,sessionId,name,turn,tool,event) {
	let previous;
	try { previous = JSON.parse(fs.readFileSync(file,'utf8')); }
	catch (error) { if (error.code !== 'ENOENT') throw error; }
	if (name !== 'PermissionRequest' && !previous) return;
	if (name !== 'SessionEnd' && (typeof turn !== 'string' || !/^[a-zA-Z0-9_-]{1,128}$/.test(turn))) return;
	const calls = previous?.turn === turn && Array.isArray(previous?.calls) ? previous.calls : [];
	let status;
	if (name === 'PermissionRequest' || name === 'PostToolUse') {
		if (typeof tool !== 'string' || !tool) return;
		const id = [event.tool_use_id,event.call_id,event.tool_call_id,event.toolUseId,event.callId,event.toolCallId]
			.find(value => typeof value === 'string' && value.length);
		const toolHash = digest(tool);
		// Legacy snapshots and hooks without a call ID use just the tool hash.
		const key = id ? `${toolHash}:${digest(id)}` : toolHash;
		const i = calls.indexOf(key);
		if (name === 'PermissionRequest') {
			if (id && i >= 0) return;
			calls.push(key);
		} else {
			if (i < 0) return;
			// Repeated anonymous results cannot distinguish concurrent calls. Wait for a turn boundary.
			if (!id && calls.some((call,index) => index !== i && call.startsWith(toolHash))) return;
			calls.splice(i,1);
		}
		status = calls.length ? 'waiting' : 'active';
	} else {
		if (name !== 'SessionEnd' && previous.turn !== turn) return;
		calls.length = 0;
		status = name === 'Stop' ? 'completed' : 'exited';
	}
	const temp = `${file}.${process.pid}.tmp`;
	const statusUpdatedAt = Date.now();
	const sequence = previous?.statusUpdatedAt === statusUpdatedAt ? (previous.sequence ?? 0)+1 : 0;
	fs.writeFileSync(temp,JSON.stringify({sessionId,turn,calls,status,statusUpdatedAt,sequence}),{mode:0o600});
	fs.renameSync(temp,file);
}
if (require.main === module) observe(JSON.parse(fs.readFileSync(0,'utf8')),process.env.USERPROFILE || process.env.HOME);
module.exports = {observe};
