const { app, dialog } = require("electron");
const path = require("node:path");
const { startDesktop } = require("./monitor-app.cjs");

const home = app.commandLine.getSwitchValue("user-data-dir") || path.join(app.getPath("appData"), "omp-see-monitor");
app.setPath("userData", home);
app.setName("本地用量监控");
if (!app.requestSingleInstanceLock()) {
	app.quit();
} else {
	app.whenReady().then(() => startDesktop(path.join(home, "history"))).catch(error => {
		if (process.env.OMP_SEE_TEST_SECONDARY === '1') {
			console.error(error);
			return app.exit(1);
		}
		dialog.showErrorBox("无法启动监控", "请检查采集程序是否已构建，以及历史库目录是否可用。");
		app.quit();
	});
}
