import { browserPassword, dashboardPort } from './central';

const args = process.argv.slice(2);
if (!process.stdout.isTTY || !process.stdin.isTTY) {
	console.error('请在本地交互式终端查看密码，不支持管道或重定向。');
	process.exitCode = 1;
} else if (args[0] === 'admin') {
	console.error('无法取回管理员密码。请在可信终端运行 bun run src/standalone.ts --admin --port 7319 --strict-port，按启动提示登录。');
	process.exitCode = 1;
} else if (args.length < 1 || args.length > 2 || !['viewer', 'summary'].includes(args[0])) {
	console.error('用法：bun run src/dashboard-password.ts <viewer|summary> [port]');
	process.exitCode = 1;
} else {
	const port = args.length === 2 ? Number(args[1]) : dashboardPort();
	const password = await browserPassword(args[0], port);
	if (password) process.stdout.write(`${password}\n`);
	else {
		console.error('无法验证当前用户的面板服务，请检查端口并确认服务已启动。');
		process.exitCode = 1;
	}
}
