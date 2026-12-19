import { expect, test } from "bun:test";
import { browserPassword, dashboardHealthy, ensureCentral } from "./central";
import { issueAccess, readAccess } from './dashboard-access.cjs';
import { protect, unprotect } from './user-protection.cjs';
import { tmpdir } from 'node:os';
import { copyFileSync, existsSync, mkdtempSync, readFileSync, renameSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

test('admin is opt-in, never enters the decrypted handoff and expires with the listener', () => {
	const home = mkdtempSync(join(tmpdir(), 'agentmeter-admin-'));
	const file = join(home, '.omp', 'dashboard', '7317.json');
	const header = (password: string) => `Basic ${Buffer.from(`admin:${password}`).toString('base64')}`;
	try {
		const displayed: string[] = [];
		const access = issueAccess(7317, home, (password: string) => displayed.push(password));
		expect(displayed).toHaveLength(1);
		const admin = header(displayed[0]);
		expect(access.role(admin)).toBe('admin');
		const stored = readFileSync(file);
		const bytes = process.platform === 'win32' ? unprotect(stored) : stored;
		const keys = JSON.parse(bytes.toString('utf8'));
		expect(Object.keys(keys).sort()).toEqual(['port', 'realm', 'refresh', 'summary', 'viewer']);
		expect(keys.port).toBe(7317);
		expect(bytes.includes(displayed[0])).toBe(false);
		for (const key of Object.values<string>(keys)) expect(access.role(header(key))).toBeUndefined();
		access.close();
		expect(access.role(admin)).toBeUndefined();
		const next = issueAccess(7317, home);
		expect(next.role(admin)).toBeUndefined();
		expect(next.role(header('undefined'))).toBeUndefined();
		expect(readAccess(7317, home).admin).toBeUndefined();
		next.close();
		const legacy = Buffer.from(JSON.stringify({ ...keys, admin: keys.viewer }));
		writeFileSync(file, process.platform === 'win32' ? protect(legacy) : legacy, { mode: 0o600 });
		expect(() => readAccess(7317, home)).toThrow();
	} finally { rmSync(home, { recursive: true, force: true }); }
}, 15_000);

test('handoffs are bound to the port and reject a replaced dashboard directory on read and cleanup', () => {
	const home = mkdtempSync(join(tmpdir(),'agentmeter-handoff-'));
	const folder = join(home,'.omp','dashboard'), original = join(home,'.omp','original');
	const access = issueAccess(63321,home);
	try {
		copyFileSync(join(folder,'63321.json'),join(folder,'63322.json'));
		expect(()=>readAccess(63322,home)).toThrow();
		renameSync(folder,original);
		symlinkSync(original,folder,process.platform === 'win32' ? 'junction' : 'dir');
		expect(()=>readAccess(63321,home)).toThrow();
		access.close();
		expect(existsSync(join(original,'63321.json'))).toBe(true);
	} finally { access.close(); rmSync(home,{recursive:true,force:true}); }
},15000);

test('redirected standalone admin startup fails before opening the dashboard', async () => {
	const occupied = Bun.serve({ hostname: '127.0.0.1', port: 0, fetch: () => new Response(null, { status: 403 }) });
	try {
		const child = Bun.spawn([process.execPath, 'run', join(import.meta.dir, 'standalone.ts'), '--admin', '--port', String(occupied.port), '--strict-port'], {
			stdin: 'ignore', stdout: 'pipe', stderr: 'pipe',
		});
		const [code, stdout, stderr] = await Promise.all([child.exited, new Response(child.stdout).text(), new Response(child.stderr).text()]);
		expect(code).toBe(1);
		expect(stdout).toBe('');
		expect(stderr).toContain('交互式终端');
	} finally { occupied.stop(true); }
});

test('rejects corrupt handoffs and Windows plaintext even when the keys are valid', () => {
	const home = mkdtempSync(join(tmpdir(), 'agentmeter-storage-'));
	try {
		const access = issueAccess(7317, home);
		const file = join(home,'.omp','dashboard','7317.json');
		const keys = readAccess(7317,home);
		if (process.platform === 'win32') {
			const data = readFileSync(file);
			const root = process.env.SystemRoot!;
			try {
				process.env.SystemRoot = '';
				expect(() => issueAccess(7317,home)).toThrow();
				expect(() => readAccess(7317,home)).toThrow();
			} finally { process.env.SystemRoot = root; }
			expect(readFileSync(file).equals(data)).toBe(true);
			for (const secret of Object.values(keys)) expect(data.includes(String(secret))).toBe(false);
			writeFileSync(file, JSON.stringify(keys));
			expect(() => readAccess(7317,home)).toThrow();
		}
		writeFileSync(file,'invalid');
		expect(() => readAccess(7317,home)).toThrow();
		access.close();
	} finally { rmSync(home,{recursive:true,force:true}); }
}, 15_000);

test("distinguishes starting, ready, and unrelated services on the same port", async () => {
	let service: string | undefined = "omp-dashboard";
	let ready = false;
	const server = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch(_request, bound) {
		return Response.json({ ok: true, service, port: bound.port, pid: process.pid, ready, proof: access?.proof(_request.headers.get('x-omp-challenge')) });
	} });
	let access: ReturnType<typeof issueAccess> | undefined;
	const envKey = "OMP_DASHBOARD_PORT";
	const previous = process.env[envKey];
	const home = mkdtempSync(join(tmpdir(),'agentmeter-central-'));
	try {
		process.env[envKey] = String(server.port);
		expect((await ensureCentral(home)).ok).toBe(false);
		access = issueAccess(server.port!, home);
		const keys = readAccess(server.port!, home);
		for (const role of ['viewer','summary']) expect(await browserPassword(role,server.port!,home)).toBe(keys[role]);
		for (const role of ['', 'admin','refresh','realm','admin viewer','constructor']) expect(await browserPassword(role,server.port!,home)).toBeUndefined();
		const pending = await ensureCentral(home);
		expect(pending.ok).toBe(true);
		expect(pending.warning).toBeDefined();
		expect(await dashboardHealthy(server.port, home)).toBe(false);
		ready = true;
		expect(await dashboardHealthy(server.port, home)).toBe(true);
		expect((await ensureCentral(home)).warning).toBeUndefined();
		const old = access;
		const replacement = issueAccess(server.port!, home);
		expect(await browserPassword('summary',server.port!,home)).toBeUndefined();
		access = replacement;
		old.close();
		const header = `Basic ${Buffer.from(`summary:${keys.summary}`).toString('base64')}`;
		expect(access.role(header)).toBeUndefined();
		expect(old.role(header)).toBeUndefined();
		expect(await browserPassword('summary',server.port!,home)).toBe(readAccess(server.port!,home).summary);
		access.close();
		expect(existsSync(join(home,'.omp','dashboard',`${server.port}.json`))).toBe(false);
		expect(await browserPassword('admin',server.port!,home)).toBeUndefined();
		service = "another-service";
		access = issueAccess(server.port!, home);
		expect(await browserPassword('viewer',server.port!,home)).toBeUndefined();
		expect(await dashboardHealthy(server.port, home)).toBe(false);
		expect(await ensureCentral(home)).toMatchObject({ ok: false, error: expect.stringContaining("different HTTP endpoint") });
	} finally {
		server.stop(true);
		access?.close();
		rmSync(home,{recursive:true,force:true});
		if (previous === undefined) delete process.env[envKey];
		else process.env[envKey] = previous;
	}
}, 30_000);
