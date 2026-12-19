import { expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { existsSync } from 'node:fs';
import { readAccess } from './dashboard-access.cjs';
import { tmpdir } from "node:os";
import path from "node:path";
import { sessionsSnapshot, statsSnapshot } from "./collector";
import { startServer } from "./server";
import type { TranscriptWorkerSnapshot } from "./transcript-worker";

async function testDashboard(root: string, snapshots: () => TranscriptWorkerSnapshot | null, onAdminPassword?: (password: string) => void) {
	const paths = {
		home: root, ompRoot: root, agentDir: root, statsDb: path.join(root, 'stats.db'),
		modelsFile: path.join(root, 'models.yml'), configFile: path.join(root, 'config.yml'),
	};
	const server = await startServer({
		mode: 'standalone', cwd: root, snapshots,
		currentModel: () => null, availableModels: () => [], contextUsage: () => null,
		setModel: async () => ({ ok: false, message: 'standalone' }),
	}, 0, { strictPort: true, paths, onAdminPassword });
	return { paths, server };
}

test('default dashboard does not invite admin login or accept a handoff credential for writes', async () => {
	const root = await mkdtemp(path.join(tmpdir(), 'omp-viewer-'));
	const { paths, server } = await testDashboard(root, () => null);
	try {
		const keys = readAccess(server.port, root);
		const viewer = {authorization: `Basic ${Buffer.from(`viewer:${keys.viewer}`).toString('base64')}`};
		expect((await fetch(new URL('/hud.html', server.url), {headers:viewer})).status).toBe(200);
		const login = await fetch(new URL('/admin', server.url), {headers:viewer});
		expect(login.status).toBe(404);
		expect(login.headers.has('www-authenticate')).toBe(false);
		for (const key of Object.values(keys)) {
			const response = await fetch(new URL('/api/setting', server.url), {
				method: 'POST', body: JSON.stringify({key:'task.maxConcurrency', value:7}),
				headers: {authorization:`Basic ${Buffer.from(`admin:${key}`).toString('base64')}`, origin:new URL(server.url).origin, 'content-type':'application/json'},
			});
			expect(response.status).toBe(401);
		}
		expect(existsSync(paths.configFile)).toBe(false);
	} finally {
		server.stop();
		await rm(root, { recursive: true, force: true });
	}
}, 15_000);

test("keeps the same event stream until the first usage snapshot arrives", async () => {
	const root = await mkdtemp(path.join(tmpdir(), "omp-startup-"));
	let snapshot: TranscriptWorkerSnapshot | null = null;
	let admin = '';
	const { paths, server } = await testDashboard(root, () => snapshot, password => { admin = password; });
	const file = path.join(root, '.omp', 'dashboard', `${server.port}.json`);
	try {
		const signal = AbortSignal.timeout(5000);
		expect(admin).not.toBe('');
		const {viewer, refresh, summary} = readAccess(server.port, root);
		const summaryUrl = new URL('/api/summary', server.url);
		const limited = {authorization: `Basic ${Buffer.from(`summary:${summary}`).toString('base64')}`};
		expect((await fetch(summaryUrl, {signal})).status).toBe(401);
		expect((await fetch(summaryUrl, {signal, headers: {authorization:`Bearer ${refresh}`}})).status).toBe(403);
		expect((await fetch(summaryUrl, {signal, headers: limited})).status).toBe(503);
		for (const route of ['/', '/hud.html', '/api/health', '/api/events', '/api/live', '/api/config', '/api/state',
			'/api/open-sessions', '/api/session-tasks?file=test', '/api/agent-defs', '/api/session-refresh/events', '/api/unknown']) {
			expect((await fetch(new URL(route,server.url), {signal, headers:limited})).status).toBe(403);
		}
		for (const route of ['/api/summary', '/api/setting', '/api/session-refresh/result']) {
			expect((await fetch(new URL(route,server.url), {signal, method:'POST', headers:{...limited,
				origin:new URL(server.url).origin, 'content-type':'application/json'}})).status).toBe(403);
		}
		const headers = { authorization: `Basic ${Buffer.from(`viewer:${viewer}`).toString('base64')}` };
		const write = { authorization: `Basic ${Buffer.from(`admin:${admin}`).toString('base64')}`, origin: new URL(server.url).origin, 'content-type': 'application/json' };
		for (const route of ['/', '/hud.html', '/api/events', '/api/live', '/api/config', '/api/state', '/api/session-refresh/events']) {
			const response = await fetch(new URL(route, server.url), {signal});
			expect(response.status).toBe(401);
			expect(await response.text()).not.toContain(admin);
		}
		const login = new URL('/admin', server.url);
		const challenge = await fetch(login, {signal, headers});
		expect(challenge.status).toBe(401);
		expect(challenge.headers.get('www-authenticate')).toContain('Basic');
		expect((await fetch(login, {signal, headers:write})).status).toBe(200);
		expect((await fetch(new URL('/', server.url), {signal, headers})).status).toBe(200);
		const setting = new URL('/api/setting', server.url);
		expect((await fetch(setting,{method:'POST',signal})).status).toBe(401);
		const body = JSON.stringify({ key: 'task.maxConcurrency', value: 7 });
		const denied = await fetch(setting,{method:'POST',signal,headers:{...write,...headers},body});
		expect(denied.status).toBe(403);
		expect((await denied.json()).message).toContain('只读');
		expect((await fetch(setting,{method:'POST',signal,headers:{...write,origin:'https://example.org'}})).status).toBe(403);
		expect(existsSync(paths.configFile)).toBe(false);
		const saved = await fetch(setting, {method:'POST', signal, headers:write, body});
		expect(await saved.json()).toMatchObject({ok:true, changed:true});
		const config = await fetch(new URL('/api/config', server.url), {signal, headers});
		expect(await config.json()).toMatchObject({maxConcurrency:7});
		expect((await fetch(setting,{method:'POST',signal,headers:{authorization:`Bearer ${refresh}`}})).status).toBe(403);
		expect((await fetch(new URL('/api/live',server.url),{signal,headers:{authorization:`Bearer ${refresh}`}})).status).toBe(403);
		expect((await fetch(new URL('/api/session-refresh/result',server.url),{method:'POST',headers:write,signal})).status).toBe(403);
		const session = await fetch(new URL('/api/session-refresh/result',server.url),{method:'POST',headers:{authorization:`Bearer ${refresh}`},body:'{}',signal});
		expect(session.status).toBe(409);
		const stream = await fetch(new URL("/api/events", server.url), { signal, headers });
		const health = await fetch(new URL("/api/health", server.url), { signal });
		expect(await health.json()).toMatchObject({ service: "omp-dashboard", ready: false });
		expect(stream.status).toBe(200);
		expect(stream.headers.get("content-type")).toContain("text/event-stream");
		for (const [route, body] of [
			["/api/providers/upsert", { provider: { id: "fixture", auth: 123 } }],
			["/api/models/add", { provider: "fixture", model: { id: "one", api: {} } }],
		] as const) {
			const invalid = await fetch(new URL(route, server.url), { method: "POST", body: JSON.stringify(body), signal, headers:write });
			expect(invalid.status).toBe(400);
		}
		const reader = stream.body!.getReader();
		try {
			const pending = await fetch(new URL("/api/live", server.url), { signal, headers });
			expect(pending.status).toBe(503);
			const collectedAt = Date.now() - 100;
			snapshot = { collectedAt, latest: null, stats: statsSnapshot(paths), sessions: sessionsSnapshot(paths, undefined, []) };
			snapshot.stats = {...snapshot.stats, error: root, today: {...snapshot.stats.today, requests: 3, total: 42, cost: 0.125}};
			const failed = await fetch(summaryUrl, {signal, headers:limited});
			expect(failed.status).toBe(503);
			expect(await failed.text()).not.toContain(root);
			delete snapshot.stats.error;
			snapshot.stats.today.cost = Number.NaN;
			expect((await fetch(summaryUrl, {signal, headers:limited})).status).toBe(503);
			snapshot.stats.today.cost = 0.125;
			Object.assign(snapshot.stats.today, {file: root, provider: 'private', pid: process.pid});
			for (const auth of [limited, headers, write]) {
				const response = await fetch(summaryUrl, {signal, headers:auth});
				expect(response.headers.get('cache-control')).toBe('no-store');
				expect(await response.json()).toEqual({requests:3, sessions:0, tokens:42, cost:0.125, toolCalls:0, failed:0});
			}
			const decoder = new TextDecoder();
			let data = "";
			while (!data.includes("data: ") || !data.endsWith("\n\n")) {
				const { done, value } = await reader.read();
				if (done) throw new Error("Event stream closed before the first snapshot");
				data += decoder.decode(value, { stream: true });
			}
			const frame = JSON.parse(data.split("\n").find(line => line.startsWith("data: "))!.slice(6));
			expect(frame.type).toBe("live");
			const state = new URL('/api/state',server.url);
			expect(await (await fetch(state,{signal,headers})).json()).toMatchObject({readOnly:true,controls:false});
			expect(await (await fetch(state,{signal,headers:write})).json()).toMatchObject({readOnly:false});
			const ready = await fetch(new URL("/api/health", server.url), { signal });
			expect(await ready.json()).toMatchObject({ ready: true });
			expect(frame.data.aggregateAt).toBe(collectedAt);
			snapshot.collectedAt = Date.now() - 16_000;
			const stale = await fetch(new URL("/api/health", server.url), { signal });
			expect(await stale.json()).toMatchObject({ ready: false, collection: { ageMs: expect.any(Number) } });
			const lastGood = await fetch(new URL("/api/live", server.url), { signal, headers });
			expect(lastGood.status).toBe(200);
		} finally { await reader.cancel(); }
	} finally {
		server.stop();
		const removed = !existsSync(file);
		await rm(root, { recursive: true, force: true });
		expect(removed).toBe(true);
	}
}, 15_000);