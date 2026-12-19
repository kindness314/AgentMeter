const { app, dialog } = require("electron");
const path = require("node:path");
const { startDesktop } = require("./monitor-app.cjs");

const home = app.commandLine.getSwitchValue("user-data-dir") || path.join(app.getPath("appData"), "omp-see-monitor");
const enhanced = app.commandLine.hasSwitch('monitor-isolated');
const profile = enhanced ? path.join(home, 'isolated') : home;
app.setPath("userData", profile);
app.setName("AgentMeter");
if (!app.requestSingleInstanceLock()) {
	app.quit();
} else {
	const source = process.defaultApp && app.commandLine.hasSwitch('monitor-source');
	const command = source ? file => ['bun.exe', path.resolve(__dirname, '../src/monitor/worker.ts'), file, '--desktop-watch'] : undefined;
	app.whenReady().then(() => startDesktop(path.join(profile, enhanced ? 'settings' : 'history'), command, enhanced)).catch(error => {
		if (process.env.OMP_SEE_TEST_SECONDARY === '1') {
			console.error(error);
			return app.exit(1);
		}
		dialog.showErrorBox("无法启动 AgentMeter", enhanced ? "请检查独立采集服务是否已安装并运行，以及当前账户是否已获授权。" : "请检查采集程序是否已构建，以及历史库目录是否可用。");
		app.quit();
	});
}
