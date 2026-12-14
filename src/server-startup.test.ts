import { expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { existsSync, readFileSync } from 'node:fs';
import { tmpdir } from "node:os";
import path from "node:path";
import { sessionsSnapshot, statsSnapshot } from "./collector";
import { startServer } from "./server";
import type { TranscriptWorkerSnapshot } from "./transcript-worker";

test("keeps the same event stream until the first usage snapshot arrives", async () => {
	const root = await mkdtemp(path.join(tmpdir(), "omp-startup-"));
	const paths = { home: root, ompRoot: root, agentDir: root, statsDb: path.join(root, "stats.db"), modelsFile: "", configFile: "" };
	let snapshot: TranscriptWorkerSnapshot | null = null;
	const server = await startServer({
		mode: "standalone", cwd: root, snapshots: () => snapshot,
		currentModel: () => null, availableModels: () => [], contextUsage: () => null,
		setModel: async () => ({ ok: false, message: "standalone" }),
	}, 0, { strictPort: true, paths });
	const file = path.join(root, '.omp', 'dashboard', `${server.port}.json`);
	try {
		const signal = AbortSignal.timeout(5000);
		const {admin, viewer, refresh} = JSON.parse(readFileSync(file, 'utf8'));
		const headers = { authorization: `Basic ${Buffer.from(`viewer:${viewer}`).toString('base64')}` };
		const write = { authorization: `Basic ${Buffer.from(`admin:${admin}`).toString('base64')}`, origin: new URL(server.url).origin, 'content-type': 'application/json' };
		for (const route of ['/', '/hud.html', '/api/events', '/api/live', '/api/config', '/api/state', '/api/session-refresh/events']) {
			const response = await fetch(new URL(route, server.url), {signal});
			expect(response.status).toBe(401);
			expect(await response.text()).not.toContain(admin);
		}
		const setting = new URL('/api/setting', server.url);
		expect((await fetch(setting,{method:'POST',signal})).status).toBe(401);
		const denied = await fetch(setting,{method:'POST',signal,headers:{...write,...headers}});
		expect(denied.status).toBe(403);
		expect((await denied.json()).message).toContain('只读');
		expect((await fetch(setting,{method:'POST',signal,headers:{...write,origin:'https://example.org'}})).status).toBe(403);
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
});