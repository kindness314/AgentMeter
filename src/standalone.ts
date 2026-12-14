/**
 * Standalone preview server: same collector + UI as the extension, without a
 * live omp session. Useful for development and for a read-only wall display.
 *
 *   bun run src/standalone.ts [--port 7317]
 */

import path from "node:path";
import { resolvePaths, settingsSnapshot } from "./collector";
import { type ModelLite } from "./hub";
import { startServer, type DashboardAdapter } from "./server";
import { startStatsSync } from "./stats-sync";
import { superviseTranscript } from "./transcript-supervisor";

const paths = resolvePaths();
let collection: ReturnType<typeof superviseTranscript> | undefined;
const portArg = process.argv.indexOf("--port");
const preferredPort =
	portArg >= 0 && Number(process.argv[portArg + 1]) > 0 ? Number(process.argv[portArg + 1]) : undefined;

function defaultModel(): ModelLite | null {
	const settings = settingsSnapshot(paths);
	const roles = settings.values.modelRoles;
	if (!roles || typeof roles !== "object") return null;
	const selector = (roles as Record<string, unknown>).default;
	if (typeof selector !== "string") return null;
	const slash = selector.indexOf("/");
	if (slash <= 0) return null;
	return { provider: selector.slice(0, slash), id: selector.slice(slash + 1) };
}

const adapter: DashboardAdapter = {
	mode: "standalone",
	cwd: process.cwd(),
	snapshots: () => collection?.snapshot() ?? null,
	collectionStatus: () => collection?.status() ?? { lastSuccess: null, error: null, recovering: false },
	sessionFile: () => collection?.snapshot()?.latest?.file,
	currentModel: () => collection?.snapshot()?.latest?.model ?? defaultModel(),
	availableModels: () => [],
	contextUsage: () => null,
	async setModel() {
		return { ok: false, message: "Start omp with the extension to switch models from the dashboard" };
	},
};

const strictPort = process.argv.includes("--strict-port");
const server = await startServer(adapter, preferredPort, { strictPort });
collection = superviseTranscript(paths);
startStatsSync();
console.log(`AgentMeter: ${server.url}`);
console.log(`  login     : viewer / admin · ${path.join(paths.home, '.omp', 'dashboard', `${server.port}.json`)}`);
console.log(`  agent dir : ${paths.agentDir}`);
console.log(`  stats.db  : ${paths.statsDb}`);
console.log(`  models.yml: ${paths.modelsFile}`);

process.on("SIGINT", () => {
	server.stop();
	collection?.stop();
	process.exit(0);
});
process.on("SIGTERM", () => {
	server.stop();
	collection?.stop();
	process.exit(0);
});
