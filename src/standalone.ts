/**
 * Standalone preview server: same collector + UI as the extension, without a
 * live omp session. Useful for development and for a read-only wall display.
 *
 *   bun run src/standalone.ts [--port 7317] [--strict-port] [--admin]
 */

import { resolvePaths, settingsSnapshot } from "./collector";
import { type ModelLite } from "./hub";
import { startServer, type DashboardAdapter } from "./server";
import { startStatsSync } from "./stats-sync";
import { superviseTranscript } from "./transcript-supervisor";

const admin = process.argv.includes('--admin', 2);
if (admin && (!process.stdin.isTTY || !process.stdout.isTTY || !process.stderr.isTTY)) {
	console.error('管理模式仅可在本地交互式终端启动，不支持管道或重定向。');
	process.exit(1);
}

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
const server = await startServer(adapter, preferredPort, {
	strictPort,
	onAdminPassword: admin ? (password, port) => {
		process.stdout.write(`请在浏览器隐私窗口打开 http://127.0.0.1:${port}/admin，以 admin 登录。\n仅本次服务有效，请勿保存或分享。密码只显示一次：${password}\n`);
	} : undefined,
});
collection = superviseTranscript(paths);
startStatsSync();
console.log(`AgentMeter: ${server.url}`);
console.log(`  read only : bun run src/dashboard-password.ts <viewer|summary> ${server.port}`);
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
