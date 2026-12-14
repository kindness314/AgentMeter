import { expect, test } from "bun:test";
import { dashboardHealthy, ensureCentral } from "./central";
import { issueAccess } from './dashboard-access.cjs';
import { tmpdir } from 'node:os';
import { mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';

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
		const pending = await ensureCentral(home);
		expect(pending.ok).toBe(true);
		expect(pending.warning).toBeDefined();
		expect(await dashboardHealthy(server.port, home)).toBe(false);
		ready = true;
		expect(await dashboardHealthy(server.port, home)).toBe(true);
		expect((await ensureCentral(home)).warning).toBeUndefined();
		service = "another-service";
		expect(await dashboardHealthy(server.port, home)).toBe(false);
		expect(await ensureCentral(home)).toMatchObject({ ok: false, error: expect.stringContaining("different HTTP endpoint") });
	} finally {
		server.stop(true);
		access?.close();
		rmSync(home,{recursive:true,force:true});
		if (previous === undefined) delete process.env[envKey];
		else process.env[envKey] = previous;
	}
});
