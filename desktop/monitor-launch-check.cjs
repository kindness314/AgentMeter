const { app, BrowserWindow } = require("electron");
const path = require("node:path");
const assert = require("node:assert/strict");
const { spawn } = require("node:child_process");
const { once } = require("node:events");
const { setTimeout: delay } = require("node:timers/promises");
const name = process.argv[2];
assert.match(name, /^desktop-[a-zA-Z0-9]+$/);
app.setPath("appData", path.resolve(__dirname, "../.tmp", name));
require("./monitor.cjs");
async function inspect(win) {
	for (let i = 0; i < 60 && !win.isVisible(); i++) await delay(100);
	assert.equal(win.isVisible(), true);
	const read = () => win.webContents.executeJavaScript("document.body.innerText");
	for (let i = 0; i < 30 && !(await read()).includes("无可用来源"); i++) await delay(100);
	assert.match(await read(), /无可用来源/);
	win.close();
	assert.equal(win.isVisible(), false);
	const second = spawn(process.execPath, [__filename, name], { timeout: 5000 });
	const [code] = await once(second, "close");
	assert.equal(code, 0);
	assert.equal(win.isVisible(), true);
	assert.equal(BrowserWindow.getAllWindows().length, 1);
	console.log("Independent startup and single-instance restore verified");
	app.quit();
}
app.once("browser-window-created", (_, win) => inspect(win).catch(error => { console.error(error); app.exit(1); }));
