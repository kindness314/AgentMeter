const { createHmac, randomUUID, timingSafeEqual } = require('node:crypto');
const { lstatSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } = require('node:fs');
const { homedir } = require('node:os');
const { join } = require('node:path');

function proof(secret, nonce) {
	return createHmac('sha256', secret).update(`omp-dashboard:${nonce}`).digest('hex');
}

function location(port, home) {
	if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error('Invalid dashboard port');
	return join(home, '.omp', 'dashboard', `${port}.json`);
}

function readAccess(port, home = homedir()) {
	const file = location(port, home);
	const info = lstatSync(file);
	if (!info.isFile() || info.nlink !== 1 || info.size > 1024 || (process.platform !== 'win32' && (info.mode & 0o077))) {
		throw new Error('Invalid dashboard access file');
	}
	const value = JSON.parse(readFileSync(file, 'utf8'));
	if (!['admin', 'viewer', 'refresh', 'realm'].every(key => /^[a-f0-9-]{36}$/.test(value[key]))) throw new Error('Invalid dashboard credentials');
	return value;
}

// One user-private handoff per bound port, shared by this user's omp profiles. Rotate on every startup.
function issueAccess(port, home) {
	const folder = join(home, '.omp', 'dashboard');
	mkdirSync(folder, { recursive: true, mode: 0o700 });
	const dir = lstatSync(folder);
	if (!dir.isDirectory() || (process.platform !== 'win32' && (dir.mode & 0o077))) throw new Error('Dashboard directory must be private');
	const file = location(port, home);
	const keys = { admin: randomUUID(), viewer: randomUUID(), refresh: randomUUID(), realm: randomUUID() };
	const temp = `${file}.${randomUUID()}`;
	writeFileSync(temp, JSON.stringify(keys), { mode: 0o600, flag: 'wx' });
	try { renameSync(temp, file); } finally { rmSync(temp, { force: true }); }
	const basic = user => Buffer.from(`Basic ${Buffer.from(`${user}:${keys[user]}`).toString('base64')}`);
	const roles = [['admin', basic('admin')], ['viewer', basic('viewer')], ['refresh', Buffer.from(`Bearer ${keys.refresh}`)]];
	return {
		realm: keys.realm,
		proof: nonce => nonce ? proof(keys.refresh, nonce) : undefined,
		role(header) {
			if (!header) return;
			const bytes = Buffer.from(header);
			for (const [role, expected] of roles) if (bytes.length === expected.length && timingSafeEqual(bytes, expected)) return role;
		},
		close() {
			try {
				if (readAccess(port, home).realm === keys.realm) rmSync(file);
			} catch { /* Never delete another process's replacement. Credentials expire with this listener. */ }
		},
	};
}
module.exports = { issueAccess, readAccess, proof };
