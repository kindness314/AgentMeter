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
	const evaluate = script => desktop.win.webContents.executeJavaScript(script);
	assert.equal(await evaluate('typeof require + ":" + typeof window.monitor.invoke'), "undefined:undefined");
	assert.equal(await evaluate('document.querySelectorAll("[data-tab]").length'), 7);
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
	console.log("Restored", await evaluate('document.querySelector("#coverage").textContent'));
	const click = selector => evaluate(`document.querySelector(${JSON.stringify(selector)}).click()`);
	for (const tab of ["sessions", "stats", "errors", "evaluation", "reports", "settings"]) {
		await click(`[data-tab="${tab}"]`);
		assert.equal(await evaluate('document.body.dataset.page'), tab);
		if (tab === "reports") assert.equal(await evaluate('document.querySelector("#format").options.length'), 3);
	}
	async function surface(kind) {
		for (let i = 0; i < 50; i++) {
			const win = BrowserWindow.getAllWindows().find(w => w !== desktop.win && w.isVisible() && !w.webContents.isLoading());
			if (win && await win.webContents.executeJavaScript(`document.body.classList.contains('${kind}') && !!document.querySelector('#tool-codex')`)) return win;
			await delay(100);
		}
		throw new Error(`No visible ${kind} window`);
	}
	await click('#toggle-hud');
	const hud = await surface('standard');
	assert.match(await hud.webContents.executeJavaScript('document.body.innerText'), /12 Token/);
	await hud.webContents.executeJavaScript('document.querySelector("#dock").click()');
	const docked = () => hud.webContents.executeJavaScript('!document.querySelector("#restore").hidden && document.querySelector("main").hidden');
	for (let i = 0; i < 30 && !await docked(); i++) await delay(50);
	assert.ok(await docked() && hud.getBounds().width < 70);
	await hud.webContents.executeJavaScript('document.querySelector("#restore").click()');
	for (let i = 0; i < 30 && await docked(); i++) await delay(50);
	assert.ok(!await docked() && hud.getBounds().width > 250);
	await click('#toggle-hud');
	for (let i = 0; i < 30 && await evaluate('document.getElementById("toggle-quick").disabled'); i++) await delay(50);
	await click('#toggle-quick');
	for (let i = 0; i < 30 && !(await desktop.snapshot()).quick; i++) await delay(100);
	desktop.tray.emit("click");
	const quick = await surface('quick');
	await quick.webContents.executeJavaScript('document.querySelector("#unit").click()');
	assert.match(await quick.webContents.executeJavaScript('document.body.innerText'), /100%/);
	await quick.webContents.executeJavaScript('document.querySelector("#tool-codex").click();document.querySelector("#back").click()');
	assert.equal(await quick.webContents.executeJavaScript('document.querySelector("#tool-codex").getAttribute("aria-pressed")'), 'true');
	await quick.webContents.executeJavaScript('document.querySelector("#tool-codex").click();document.querySelector("#all").click()');
	for (let i = 0; i < 30 && await evaluate('document.body.dataset.page') !== 'stats'; i++) await delay(100);
	assert.equal(await evaluate('document.querySelector("#filter-tool").value'), 'codex');
	assert.equal(await evaluate('document.querySelector("#preset").value'), 'today');
	await click('[data-tab="settings"]');
	await click('#toggle-quick');
	console.log('Seven tabs, report formats, docking, restore, percentages and filtered navigation passed');
	await desktop.stop();
	assert.equal(desktop.tray.isDestroyed(), true);
	assert.equal(desktop.child.exitCode, 0);
	fs.rmSync(source, { recursive: true });
	desktop = await startDesktop(data);
	await shown(/无可用来源/);
	await shown(/2 \/ 3/);
	assert.match(await read(), /12/);
	console.log("Reopened", await evaluate('document.querySelector("#coverage").textContent'));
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
