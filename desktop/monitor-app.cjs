const { app, BrowserWindow, ipcMain, Menu, nativeImage, Tray } = require("electron");
const { spawn } = require("node:child_process");
const { createInterface } = require("node:readline");
const path = require("node:path");
const { pathToFileURL } = require("node:url");
const { bindLifetime } = require("./monitor-lifetime.cjs");

const page = path.resolve(__dirname, "../web/monitor.html");
const worker = path.resolve(__dirname, "../.tmp/monitor-worker.exe");

function connect(command) {
	const [executable, ...args] = command;
	const child = spawn(executable, args, { windowsHide: true, stdio: ["pipe", "pipe", "ignore"] });
	let ready, pending, failed = false;
	const startup = new Promise((resolve, reject) => { ready = { resolve, reject }; });
	const closed = new Promise(resolve => child.once("close", resolve));
	function fail() {
		failed = true;
		ready.reject(new Error("Worker unavailable"));
		pending?.resolve({ status: "stopped" });
		pending = null;
	}
	child.on("error", fail);
	child.stdin.on("error", fail);
	child.on("close", fail);
	const timer = setTimeout(fail, 10000);
	const lines = createInterface({ input: child.stdout });
	lines.on("line", line => {
		let message;
		try { message = JSON.parse(line); } catch { fail(); return; }
		if (message.type === "ready") ready.resolve();
		if (message.type === "summary") {
			pending?.resolve(message);
			pending = null;
		}
	});
	function snapshot() {
		if (failed) return { status: "stopped" };
		if (!pending) {
			pending = Promise.withResolvers();
			child.stdin.write('{"type":"snapshot"}\n');
		}
		return pending.promise;
	}
	async function stop() {
		clearTimeout(timer);
		if (child.stdin.writable) child.stdin.end('{"type":"shutdown"}\n');
		const limit = setTimeout(() => child.kill(), 3000);
		await closed;
		clearTimeout(limit);
	}
	return { child, snapshot, stop, startup: startup.finally(() => clearTimeout(timer)) };
}

function trayImage() {
	const pixels = Buffer.alloc(16 * 16 * 4);
	const green = Buffer.from([151, 220, 61, 255]);
	for (const [x, height] of [[1, 6], [6, 13], [11, 9]]) {
		for (let y = 15 - height; y < 15; y++) pixels.fill(green, (y * 16 + x) * 4, (y * 16 + x + 4) * 4);
	}
	return nativeImage.createFromBitmap(pixels, { width: 16, height: 16 });
}

async function startDesktop(directory, command = file => [worker, file]) {
	const connection = connect(command(path.join(directory, "history.db")));
	let tray, win, lifetime;
	async function cleanup() {
		ipcMain.removeHandler("monitor:snapshot");
		tray?.destroy();
		await connection.stop();
		win?.destroy();
	}
	try {
		await connection.startup;
		win = new BrowserWindow({ width: 580, height: 420, minWidth: 430, minHeight: 360, show: false,
			backgroundColor: "#0a0d11", webPreferences: { preload: path.join(__dirname, "monitor-preload.cjs"),
				contextIsolation: true, nodeIntegration: false, sandbox: true } });
		lifetime = bindLifetime(app, win, cleanup);
		win.removeMenu();
		win.webContents.setWindowOpenHandler(() => ({ action: "deny" }));
		win.webContents.on("will-navigate", event => event.preventDefault());
		ipcMain.handle("monitor:snapshot", event => {
			const frame = event.senderFrame;
			if (event.sender !== win.webContents || !frame || frame !== win.webContents.mainFrame || frame.url !== pathToFileURL(page).href) {
				throw new Error("Unauthorized frame");
			}
			return connection.snapshot();
		});
		tray = new Tray(trayImage());
		tray.setToolTip("本地用量监控");
		const menu = Menu.buildFromTemplate([{ label: "打开监控", click: lifetime.show }, { label: "退出", click: () => app.quit() }]);
		tray.setContextMenu(menu);
		tray.on("click", lifetime.show);
		await win.loadFile(page);
		lifetime.show();
		return { win, tray, menu, child: connection.child, stop: lifetime.stop, snapshot: connection.snapshot };
	} catch (error) {
		await (lifetime ? lifetime.stop() : cleanup());
		throw error;
	}
}
module.exports = { startDesktop };
