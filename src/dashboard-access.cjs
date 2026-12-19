const { createHmac, randomUUID, timingSafeEqual } = require('node:crypto');
const { lstatSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } = require('node:fs');
const { homedir } = require('node:os');
const { dirname, join } = require('node:path');

function proof(secret, nonce) {
	return createHmac('sha256', secret).update(`omp-dashboard:${nonce}`).digest('hex');
}

function location(port, home) {
	if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error('Invalid dashboard port');
	return join(home, '.omp', 'dashboard', `${port}.json`);
}

function checkDirectory(folder) {
	const dir = lstatSync(folder);
	if (!dir.isDirectory() || (process.platform !== 'win32' && (dir.mode & 0o077))) throw new Error('Dashboard directory must be private');
}

function readStored(file) {
	checkDirectory(dirname(file));
	const info = lstatSync(file);
	if (!info.isFile() || info.nlink !== 1 || info.size > 16384 || (process.platform !== 'win32' && (info.mode & 0o077))) {
		throw new Error('Invalid dashboard access file');
	}
	return readFileSync(file);
}

function readAccess(port, home = homedir()) {
	const stored = readStored(location(port, home));
	let bytes;
	try {
		bytes = process.platform === 'win32' ? require('./user-protection.cjs').unprotect(stored) : stored;
		const { port: bound, ...value } = JSON.parse(bytes.toString('utf8'));
		const fields = ['viewer', 'summary', 'refresh', 'realm'];
		if (bound === port && Object.keys(value).length === fields.length &&
			fields.every(key => typeof value[key] === 'string' && /^[a-f0-9-]{36}$/.test(value[key]))) return value;
	} catch { /* Parse and decryption errors can include sensitive input. */ }
	finally { bytes?.fill(0); }
	throw new Error('Invalid dashboard credentials');
}

// One user-private handoff per bound port, shared by this user's omp profiles. Rotate on every startup.
function issueAccess(port, home, onAdminPassword) {
	const folder = join(home, '.omp', 'dashboard');
	mkdirSync(folder, { recursive: true, mode: 0o700 });
	checkDirectory(folder);
	const file = location(port, home);
	const keys = { viewer: randomUUID(), summary: randomUUID(), refresh: randomUUID(), realm: randomUUID() };
	const bytes = Buffer.from(JSON.stringify({port,...keys}));
	let stored = bytes;
	if (process.platform === 'win32') {
		try { stored = require('./user-protection.cjs').protect(bytes); }
		finally { bytes.fill(0); }
	}
	const temp = `${file}.${randomUUID()}`;
	try {
		writeFileSync(temp, stored, { mode: 0o600, flag: 'wx' });
		renameSync(temp, file);
	} finally { rmSync(temp, { force: true }); }
	const basic = (user, password) => Buffer.from(`Basic ${Buffer.from(`${user}:${password}`).toString('base64')}`);
	const roles = [['viewer', basic('viewer', keys.viewer)], ['summary', basic('summary', keys.summary)], ['refresh', Buffer.from(`Bearer ${keys.refresh}`)]];
	let closed = false;
	const access = {
		realm: keys.realm,
		proof: nonce => !closed && nonce ? proof(keys.refresh, nonce) : undefined,
		role(header) {
			if (closed || !header) return;
			const bytes = Buffer.from(header);
			for (const [role, expected] of roles) if (bytes.length === expected.length && timingSafeEqual(bytes, expected)) return role;
		},
		close() {
			if (closed) return;
			closed = true;
			for (const [, expected] of roles) expected.fill(0);
			roles.length = 0;
			try {
				if (readStored(file).equals(stored)) rmSync(file);
			} catch { /* Never delete another process's replacement. Credentials expire with this listener. */ }
			finally { stored.fill(0); }
		},
	};
	// Even the current user can decrypt the handoff. Only the foreground terminal gets this password.
	if (onAdminPassword) {
		const password = randomUUID();
		roles.push(['admin', basic('admin', password)]);
		try { onAdminPassword(password, port); }
		catch {
			access.close();
			throw new Error('Unable to display the dashboard admin password');
		}
	}
	return access;
}
module.exports = { issueAccess, readAccess, proof };
