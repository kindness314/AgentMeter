const { app, BrowserWindow } = require("electron");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const { setTimeout: delay } = require("node:timers/promises");
const { startDesktop } = require("./monitor-app.cjs");
const root = process.argv[2];
assert.match(root, /^desktop-[a-zA-Z0-9]+$/);
const workspace = path.resolve(__dirname, "../.tmp", root);
const source = path.join(workspace, "input");
const data = path.join(workspace, "data");
app.setPath("userData", path.join(workspace, "profile"));
app.on("window-all-closed", () => {});
async function run() {
	await app.whenReady();
	if (process.argv[3] === "parent-loss") {
		const desktop = await startDesktop(data);
		fs.writeFileSync(path.join(workspace, "worker.pid"), String(desktop.child.pid));
		app.exit(0);
		return;
	}
	fs.mkdirSync(source);
	fs.writeFileSync(path.join(source, "rows"), "12\nnull\n");
	const fixture = path.resolve(__dirname, "../src/monitor/testing/worker.ts");
	let desktop = await startDesktop(data, file => ["bun", fixture, file, source]);
	const read = () => desktop.win.webContents.executeJavaScript('document.body.innerText');
	async function shown(pattern) {
		for (let i = 0; i < 60; i++) {
			if (pattern.test(await read())) return;
			await delay(100);
		}
		assert.match(await read(), pattern);
	}
	await shown(/1 \/ 2/);
	assert.equal(await desktop.win.webContents.executeJavaScript('typeof require + ":" + Object.keys(window.monitor).join()'), "undefined:snapshot");
	const foreign = new BrowserWindow({ show: false, webPreferences: { preload: path.join(__dirname, "monitor-preload.cjs") } });
	try {
		await foreign.loadFile(path.resolve(__dirname, "../web/monitor.html"));
		await assert.rejects(foreign.webContents.executeJavaScript("window.monitor.snapshot()"), /Unauthorized frame/);
	} finally { foreign.destroy(); }
	desktop.win.close();
	assert.equal(desktop.win.isVisible(), false);
	fs.appendFileSync(path.join(source, "rows"), "0\n");
	for (let i = 0; i < 40 && (await desktop.snapshot()).count !== 3; i++) await delay(100);
	assert.equal((await desktop.snapshot()).count, 3);
	desktop.tray.emit("click");
	await shown(/2 \/ 3/);
	assert.equal(desktop.win.isVisible(), true);
	console.log("Restored", await read());
	await desktop.stop();
	assert.equal(desktop.tray.isDestroyed(), true);
	assert.equal(desktop.child.exitCode, 0);
	fs.rmSync(source, { recursive: true });
	desktop = await startDesktop(data);
	await shown(/无可用来源/);
	await shown(/2 \/ 3/);
	assert.match(await read(), /12/);
	console.log("Reopened", await read());
	fs.writeFileSync(path.resolve(__dirname, "../.tmp/monitor.png"), (await desktop.win.webContents.capturePage()).toPNG());
	desktop.child.kill();
	await shown(/采集已停止/);
	await desktop.stop();
	await assert.rejects(startDesktop(data, () => [path.join(workspace, "missing.exe")]), /Worker unavailable/);
	const final = await startDesktop(data);
	app.once("will-quit", () => {
		assert.equal(final.child.exitCode, 0);
		assert.equal(final.tray.isDestroyed(), true);
		console.log("Worker exited and tray destroyed");
	});
	const exit = final.menu.items.find(item => item.label === "退出");
	exit.click();
}
run().catch(error => { console.error(error); app.exit(1); });
