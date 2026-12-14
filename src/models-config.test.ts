import { expect, spyOn, test } from "bun:test";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { parseDocument } from "yaml";
import { catalogSnapshot, invalidateCatalog, modelsConfigSnapshot, refreshCatalog, resolvePaths, settingsSnapshot } from "./collector";
import { addProviderModel, upsertModelOverride, upsertProvider } from "./models-config";
import * as proc from "./proc";

test("adding an existing model preserves unspecified override fields", async () => {
	const dir = await mkdtemp(path.join(os.tmpdir(), "omp-models-"));
	const file = path.join(dir, "models.yml");
	const paths = { home: dir, ompRoot: dir, agentDir: dir, statsDb: "", modelsFile: file, configFile: "" };
	try {
		await writeFile(file, "providers:\n  test:\n    baseUrl: https://test.invalid/v1\n    auth: none\n    models:\n      - id: example\n        api: openai-completions\n    modelOverrides:\n      example:\n        contextWindow: 10000\n        reasoning: true\n");
		expect((await addProviderModel("test", { id: "example", maxTokens: 1000 }, paths)).ok).toBe(true);
		const config = parseDocument(await readFile(file, "utf8"));
		expect(config.getIn(["providers", "test", "modelOverrides", "example"], true)?.toJSON()).toEqual({ contextWindow: 10000, reasoning: true, maxTokens: 1000 });
	} finally {
		await rm(dir, { recursive: true, force: true });
	}
});

test("overlapping provider and override edits both persist", async () => {
	const root = await mkdtemp(path.join(os.tmpdir(), "omp-model-edits-"));
	const file = path.join(root, "models.yml");
	const paths = { home: root, ompRoot: root, agentDir: root, statsDb: "", modelsFile: file, configFile: "" };
	try {
		await writeFile(file, "providers:\n  test:\n    baseUrl: http://localhost/v1\n    modelOverrides:\n      example:\n        name: Custom\n");
		const results = await Promise.all([
			upsertProvider({ id: "test", baseUrl: "http://127.0.0.1/v1" }, paths),
			upsertModelOverride("test", "example", { name: null }, paths),
		]);
		expect(results.map(result => result.ok)).toEqual([true, true]);
		const config = parseDocument(await readFile(file, "utf8"));
		expect(config.getIn(["providers", "test", "baseUrl"])).toBe("http://127.0.0.1/v1");
		expect(config.hasIn(["providers", "test", "modelOverrides", "example"])).toBe(false);
	} finally {
		await rm(root, { recursive: true, force: true });
	}
});

test("endpoint changes cannot silently carry provider credentials to another destination", async () => {
	const root = await mkdtemp(path.join(os.tmpdir(), "omp-provider-auth-"));
	const file = path.join(root, "models.yml");
	const paths = { home: root, ompRoot: root, agentDir: root, statsDb: "", modelsFile: file, configFile: "" };
	const baseUrl = "https://other.invalid/v1?token=private-query";
	const id = "test";
	try {
		for (const [fields, change] of [
			["apiKey: private-key", {}],
			["apiKey: OLD_ENV", { auth: "none" }],
			["apiKey: '!private-command'", { baseUrl: "https://test.invalid/v2" }],
			["apiKey: private-key", { apiKey: " private-key " }],
			["auth: oauth", { apiKey: "NEW_ENV" }],
			["auth: oauth", { auth: "none" }],
			["auth: apiKey", { auth: "none" }],
			["auth: apiKey", {}],
			["headers: { Authorization: private-header }", { apiKey: "NEW_ENV" }],
			["apiKey: private-key", { baseUrl: "https://test.invalid/v1?token=private-query" }],
		] as const) {
			const original = `providers:\n  test:\n    baseUrl: https://test.invalid/v1\n    ${fields}\n`;
			await writeFile(file, original);
			const result = await upsertProvider({ id, ...change, baseUrl: "baseUrl" in change ? change.baseUrl : baseUrl }, paths);
			expect(result.ok).toBe(false);
			expect(result.message).toContain("baseUrl");
			expect(result.message).not.toContain("private-");
			expect(await readFile(file, "utf8")).toBe(original);
		}
		await writeFile(file, "providers:\n  test:\n    apiKey: [private-malformed\n");
		const malformed = await upsertProvider({ id, baseUrl }, paths);
		expect(malformed.ok).toBe(false);
		expect(malformed.message).not.toContain("private-malformed");
		await writeFile(file, "providers:\n  test:\n    apiKey: OLD_ENV\n");
		expect((await upsertProvider({ id, baseUrl }, paths)).ok).toBe(false);
		expect((await upsertProvider({ id, baseUrl: "https://test.invalid/v1", apiKey: "NEW_ENV" }, paths)).ok).toBe(true);
		expect((await upsertProvider({ id, baseUrl: "https://TEST.invalid:443/v1/" }, paths)).ok).toBe(true);
		expect((await upsertProvider({ id, api: "openai-responses" }, paths)).ok).toBe(true);
		expect(parseDocument(await readFile(file, "utf8")).getIn(["providers", id, "apiKey"])).toBe("NEW_ENV");
		await writeFile(file, "providers:\n  test:\n    auth: none\n");
		expect((await upsertProvider({ id, baseUrl }, paths)).ok).toBe(true);
	} finally {
		await rm(root, { recursive: true, force: true });
	}
});

test("rejects invalid model and provider enum fields before saving", async () => {
	const root = await mkdtemp(path.join(os.tmpdir(), "omp-model-enums-"));
	const file = path.join(root, "models.yml");
	const paths = { home: root, ompRoot: root, agentDir: root, statsDb: "", modelsFile: file, configFile: "" };
	const original = "providers:\n  test:\n    baseUrl: https://test.invalid/v1\n    api: openai-completions\n    auth: none\n    models: [{ id: example }]\n";
	try {
		await writeFile(file, original);
		const results = await Promise.all([
			upsertProvider({ id: "test", auth: "oath" }, paths),
			upsertProvider({ id: "test", api: "openai-typo" }, paths),
			upsertProvider({ id: "test", discovery: "unknown" }, paths),
			addProviderModel("test", { id: "another", api: "unknown" }, paths),
			upsertModelOverride("test", "example", { api: "unknown" }, paths),
			upsertProvider({ id: "test", auth: "apiKey" }, paths),
		]);
		expect(results.map(result => result.ok)).toEqual([false, false, false, false, false, false]);
		expect(results.map(result => result.message)).toEqual([
			expect.stringContaining("auth"), expect.stringContaining("api"), expect.stringContaining("discovery"),
			expect.stringContaining("api"), expect.stringContaining("api"), expect.stringContaining("apiKey"),
		]);
		expect(await readFile(file, "utf8")).toBe(original);
	} finally {
		await rm(root, { recursive: true, force: true });
	}
});

test("file-backed catalog rows include model overrides and their declared kinds", async () => {
	const root = await mkdtemp(path.join(os.tmpdir(), "omp-model-catalog-"));
	const file = path.join(root, "models.yml");
	const paths = { home: root, ompRoot: root, agentDir: root, statsDb: "", modelsFile: file, configFile: "" };
	try {
		await writeFile(file, "providers:\n  test:\n    baseUrl: https://test.invalid/v1\n    auth: none\n    models:\n      - { id: vector, api: openai-embeddings }\n      - { id: chat, api: openai-responses, name: Default, contextWindow: 10000, reasoning: true }\n    modelOverrides:\n      chat: { name: Custom, contextWindow: 20000, reasoning: false }\n");
		const rows = (await refreshCatalog(paths)).models;
		expect(rows).toMatchObject([
			{ id: "vector", kind: "embedding" },
			{ id: "chat", kind: "chat", name: "Custom", contextWindow: 20000, reasoning: false },
		]);
	} finally {
		await rm(root, { recursive: true, force: true });
	}
});

test("provider previews expose only origins and never echo credentials or invalid YAML", async () => {
	const root = await mkdtemp(path.join(os.tmpdir(), "omp-private-"));
	const file = path.join(root, "models.yml");
	const paths = { home: root, ompRoot: root, agentDir: root, statsDb: "", modelsFile: file, configFile: file };
	try {
		await writeFile(file, `providers:
  fixture:
    baseUrl: https://PRIVATE:PRIVATE@provider.invalid:8443/PRIVATE?key=PRIVATE#PRIVATE
    apiKey: PRIVATE_VALUE
  invalid:
    baseUrl: PRIVATE
`);
		const config = modelsConfigSnapshot(paths);
		expect(config.providers[0].baseUrl).toBe("https://provider.invalid:8443");
		expect(JSON.stringify(config)).not.toContain("PRIVATE");
		await writeFile(file, "providers:\n  fixture: [PRIVATE\n");
		for (const snapshot of [modelsConfigSnapshot(paths), settingsSnapshot(paths)]) {
			expect(snapshot.error).toBeTruthy();
			expect(snapshot.error).not.toContain("PRIVATE");
		}
	} finally { await rm(root, { recursive: true, force: true }); }
});

test("automatic catalog errors preserve last-good rows, surface CLI validation, and retry early", async () => {
	const root = await mkdtemp(path.join(os.tmpdir(), "omp-catalog-refresh-"));
	const previousAgentDir = process.env.PI_CODING_AGENT_DIR;
	process.env.PI_CODING_AGENT_DIR = root;
	const previousModelsFile = process.env.OMP_DASHBOARD_MODELS_FILE;
	delete process.env.OMP_DASHBOARD_MODELS_FILE;
	const fixturePaths = resolvePaths();
	const model = { id: "vector-v1", provider: "fixture", kind: "embedding", selector: "fixture/vector-v1", name: "Vector" };
	const success = { code: 0, timedOut: false, stderr: "", stdout: JSON.stringify({ models: [{ ...model, headers: { authorization: 'PRIVATE' }, baseUrl: 'PRIVATE' }] }) };
	const message = "Warning: models.yml validation failed — custom providers disabled\nproviders.fixture.auth must be apiKey, none, or oauth\n";
	const calls = spyOn(proc, "runOmp")
		.mockResolvedValueOnce(success)
		.mockResolvedValueOnce({ ...success, stderr: message, stdout: '{"models":[]}' })
		.mockResolvedValueOnce(success)
		.mockResolvedValueOnce({ ...success, stderr: "Warning: fixture model discovery failed (fetch): endpoint unavailable\n", stdout: '{"models":[]}' })
		.mockResolvedValue(success);
	let now = Date.now();
	const clock = spyOn(Date, "now").mockImplementation(() => now);
	invalidateCatalog();
	try {
		expect((await refreshCatalog(fixturePaths)).models).toEqual([model]);
		now += 301_000;
		catalogSnapshot(fixturePaths);
		const failed = await refreshCatalog(fixturePaths);
		expect(failed.error).toContain("models.yml");
		expect(failed.error).not.toContain("providers.fixture.auth");
		expect(catalogSnapshot(fixturePaths)).toMatchObject({ models: [model], error: failed.error });
		expect(calls).toHaveBeenCalledTimes(2);
		now += 20_000;
		catalogSnapshot(fixturePaths);
		expect(calls).toHaveBeenCalledTimes(3);
		expect((await refreshCatalog(fixturePaths)).error).toBeUndefined();
		const discovery = await refreshCatalog(fixturePaths, "refresh");
		expect(discovery.error).toContain("模型发现");
		expect(discovery.error).not.toContain("endpoint unavailable");
		expect(discovery.models).toEqual([model]);
		expect(calls.mock.calls.map(([args]) => args)).toEqual([
			["models", "--json", "--no-extensions", "--kind", "all"],
			["models", "--json", "--no-extensions", "--kind", "all"],
			["models", "--json", "--no-extensions", "--kind", "all"],
			["models", "refresh", "--json", "--no-extensions", "--kind", "all"],
		]);
	} finally {
		calls.mockRestore();
		clock.mockRestore();
		invalidateCatalog();
		if (previousModelsFile !== undefined) process.env.OMP_DASHBOARD_MODELS_FILE = previousModelsFile;
		if (previousAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
		else process.env.PI_CODING_AGENT_DIR = previousAgentDir;
		await rm(root, { recursive: true, force: true });
	}
});
