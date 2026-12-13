const { app, BrowserWindow, clipboard, dialog, ipcMain, Menu, nativeImage, Tray } = require("electron");
const { existsSync, readFileSync, renameSync, unlinkSync, writeFileSync } = require("node:fs");
const { randomUUID } = require('node:crypto');
const { writeFile } = require("node:fs/promises");
const { createSurfaces } = require("./monitor-hud.cjs");
const { spawn } = require("node:child_process");
const { createInterface } = require("node:readline");
const path = require("node:path");
const { pathToFileURL } = require("node:url");
const { bindLifetime } = require("./monitor-lifetime.cjs");
const { createWatchHost } = require("./monitor-watch.cjs");

const page = path.resolve(__dirname, "../web/monitor.html");
const worker = path.resolve(__dirname, "../.tmp/monitor-worker.exe");

function connect(command, notify) {
	const [executable, ...args] = command;
	const { USERPROFILE, HOME, PATH, SystemRoot, TEMP, TMP } = process.env;
	const child = spawn(executable, args, { windowsHide: true, stdio: ["pipe", "pipe", "ignore"],
		env: { USERPROFILE, HOME, PATH, SystemRoot, TEMP, TMP } });
	const queue = [];
	let ready, failed = false;
	const watches = createWatchHost(message => {
		if (failed || !child.stdin.writable) return;
		let line = JSON.stringify(message);
		// Oversized bursts request a source scan within the worker's existing line limit.
		if (line.length > 4096) line = JSON.stringify({type:'wake',id:message.id,files:null});
		child.stdin.write(line + '\n');
	});
	const startup = new Promise((resolve, reject) => { ready = { resolve, reject }; });
	const closed = new Promise(resolve => child.once("close", resolve));
	function fail(stopping = false) {
		if (failed) return;
		failed = true;
		watches.close();
		ready.reject(new Error("Worker unavailable"));
		for (const item of queue.splice(0)) item.resolve(item.fallback);
		// A dead worker cannot send its own change notification. Wake visible readers immediately.
		if (!stopping) notify();
	}
	child.on('error', () => fail());
	child.stdin.on('error', () => fail());
	child.on('close', () => fail());
	const timer = setTimeout(fail, 10000);
	const lines = createInterface({ input: child.stdout });
	lines.on("line", line => {
		if (failed) return;
		// Forward full history pages unchanged. Consume the smaller billing projection as it arrives.
		const pending = queue[0];
		if (line[0] === '[' && (pending?.type === 'events' || pending?.type === 'charges')) {
			if (pending.type === 'events') pending.pages.push(line);
			else pending.receive(line);
			return;
		}
		let message;
		try { message = JSON.parse(line); } catch { fail(); return; }
		if (message.type === "ready") return ready.resolve();
		// Unsolicited changes do not consume a queued snapshot or event-page response.
		if (message.type === "changed") return notify();
		if (message.type === 'watch') return watches.watch(message.id,message.root);
		if (message.type === 'unwatch') return watches.unwatch(message.id);
		if (!pending) return;
		queue.shift();
		if (message.type === "summary" || message.type === "overview") pending.resolve(message);
		else if (message.type === 'end' && pending.type === 'charges') pending.resolve(message);
		else if (message.type === "end") pending.resolve({pages:pending.pages,append:message.append,cursor:message.cursor});
		else pending.resolve(message.ok ?? pending.fallback);
	});
	function request(type, fields = {}, receive) {
		const fallback = type === 'dashboard' ? { status: 'stopped', sources: [] } : false;
		if (failed) return Promise.resolve(fallback);
		const current = type === 'dashboard' && queue.find(item => item.type === type);
		if (current) return current.promise;
		const item = { ...Promise.withResolvers(), type, fallback, receive };
		if (type === "events") item.pages = [];
		queue.push(item);
		child.stdin.write(JSON.stringify({ type, ...fields }) + "\n");
		return item.promise;
	}
	async function stop() {
		clearTimeout(timer);
		fail(true);
		if (child.stdin.writable) child.stdin.end('{"type":"shutdown"}\n');
		const limit = setTimeout(() => child.kill(), 3000);
		await closed;
		clearTimeout(limit);
	}
	return { child, request, stop, startup: startup.finally(() => clearTimeout(timer)) };
}

function trayImage() {
	const pixels = Buffer.alloc(16 * 16 * 4);
	const green = Buffer.from([151, 220, 61, 255]);
	for (const [x, height] of [[1, 6], [6, 13], [11, 9]]) {
		for (let y = 15 - height; y < 15; y++) pixels.fill(green, (y * 16 + x) * 4, (y * 16 + x + 4) * 4);
	}
	return nativeImage.createFromBitmap(pixels, { width: 16, height: 16 });
}

async function startDesktop(directory, command = file => [worker, file, '--desktop-watch']) {
	let tray, win, lifetime, surfaces;
	let testDisplay, bounds = { width: 1180, height: 820 };
	if (process.env.OMP_SEE_TEST_SECONDARY === '1') {
		const {screen} = require('electron');
		const primary = screen.getPrimaryDisplay().id;
		testDisplay = screen.getAllDisplays().find(d => d.id !== primary && d.workArea.width >= 800 && d.workArea.height >= 600);
		if (!testDisplay) throw new Error('Desktop tests require a secondary display of at least 800 × 600');
		const area = testDisplay.workArea;
		const width = Math.min(bounds.width, area.width), height = Math.min(bounds.height, area.height);
		bounds = {width, height, x: area.x + Math.floor((area.width-width)/2), y: area.y + Math.floor((area.height-height)/2)};
	}
	const connection = connect(command(path.join(directory, "history.db")), () => {
		if (win && !win.isDestroyed() && win.isVisible()) win.webContents.send("monitor:changed");
		surfaces?.changed();
	});
	const channels = [];
	const settingsPath = path.join(directory, "desktop.json");
	const preferences = path.join(directory, 'renderer.json');
	const restored = path.join(directory, 'renderer.restore.json');
	let previousPreferences;
	const settings = { hud: false, quick: false };
	function save() {
		writeFileSync(settingsPath + ".new", JSON.stringify(settings));
		renameSync(settingsPath + ".new", settingsPath);
	}
	async function snapshot() {
		return { ...await connection.request('dashboard'), hud: settings.hud, quick: settings.quick };
	}
	function handle(name, action) {
		const channel = `monitor:${name}`;
		channels.push(channel);
		const owner = win.webContents;
		ipcMain.handle(channel, (event, ...args) => {
			// app.exit can destroy the window while a renderer invocation is queued.
			if (owner.isDestroyed() || win.isDestroyed()) return;
			const frame = event.senderFrame;
			if (event.sender !== owner || !frame || frame !== owner.mainFrame || frame.url !== pathToFileURL(page).href) {
				throw new Error("Unauthorized frame");
			}
			return action(...args);
		});
	}
	async function cleanup() {
		surfaces?.destroy();
		surfaces = undefined;
		tray?.destroy();
		win?.hide();
		await connection.stop();
		win?.destroy();
		for (const channel of channels) ipcMain.removeHandler(channel);
	}
	try {
		await connection.startup;
		if (existsSync(settingsPath)) Object.assign(settings, JSON.parse(readFileSync(settingsPath, "utf8")));
		win = new BrowserWindow({ ...bounds, minWidth: 800, minHeight: 600, show: false,
			backgroundColor: "#0a0d11", webPreferences: { preload: path.join(__dirname, "monitor-preload.cjs"),
				contextIsolation: true, nodeIntegration: false, sandbox: true } });
		lifetime = bindLifetime(app, win, cleanup);
		// A quick restore on Windows can leave document.hidden stale after the native window is visible.
		function sendVisibility() {
			win.webContents.send('monitor:visibility', win.isVisible() && !win.isMinimized());
		}
		for (const event of ['show', 'hide', 'minimize', 'restore']) win.on(event, sendVisibility);
		win.webContents.on('did-finish-load', sendVisibility);
		win.removeMenu();
		win.webContents.setWindowOpenHandler(() => ({ action: "deny" }));
		win.webContents.on("will-navigate", event => event.preventDefault());
		function events(cursor, ranges) {
			if (arguments.length > 2 || (cursor !== undefined && (!Number.isSafeInteger(cursor) || cursor < 1))) return false;
			if (ranges !== undefined) {
				if (!Array.isArray(ranges) || ranges.length < 1 || ranges.length > 2 || Object.keys(ranges).length !== ranges.length) return false;
				for (const range of ranges) {
					if (!range || typeof range !== "object" || Array.isArray(range) || Object.keys(range).length !== 2
						|| !Number.isSafeInteger(range.from) || !Number.isSafeInteger(range.to) || range.from >= range.to) return false;
				}
			}
			return connection.request("events", { cursor, ranges });
		}
		surfaces = createSurfaces({ snapshot, overview: period => connection.request('overview', period),
			charges: (period, receive) => connection.request('charges', period, receive), settings, save, testDisplay, open(tool) {
			lifetime.show();
			win.webContents.send("monitor:filter", tool);
		} });
		handle("snapshot", snapshot);
		handle('restored', () => existsSync(restored) ? JSON.parse(readFileSync(restored, 'utf8')) : null);
		handle('preferences', async value => {
			const keys = ['monitorPeriod', 'monitorBudget', 'monitorPrices', 'monitorDashboard'];
			if (!value || !keys.every(key => value[key] === null || typeof value[key] === 'string')) return false;
			const text = JSON.stringify(value, keys);
			if (existsSync(restored)) {
				const expected = JSON.parse(readFileSync(restored, 'utf8'));
				if (keys.some(key => Object.hasOwn(expected,key) && expected[key] !== value[key])) return false;
			}
			if (text === previousPreferences) return true;
			const temp = `${preferences}.${randomUUID()}`;
			writeFileSync(temp, text, {flag:'wx'});
			renameSync(temp, preferences);
			if (!await connection.request('preferences')) return false;
			previousPreferences = text;
			if (existsSync(restored)) unlinkSync(restored);
			surfaces?.changed();
			return true;
		});
		handle('digests', () => connection.request('digests'));
		handle('backups', () => connection.request('backups'));
		handle('backup', () => connection.request('backup'));
		handle('cancelRestore', () => connection.request('cancelRestore'));
		for (const action of ['restore','verify']) handle(action, id => typeof id === 'string' && id.length < 128 && connection.request(action, {id}));
		handle('layout', () => surfaces.layout());
		handle('configureLayout', value => surfaces.configureLayout(value));
		handle('rescan', (tool, instance) => typeof tool === 'string' && typeof instance === 'string' && connection.request('rescan', {tool,instance}));
		handle("events", events);
		handle("session", (...session) => {
			if (session.length !== 3 || !session.every(value => typeof value === 'string')) return false;
			return connection.request('events', { session });
		});
		handle('budget', surfaces.configureBudget);
		handle("hud", surfaces.toggleHud);
		handle("quick", surfaces.toggleQuick);
		handle("rebuild", () => connection.request("rebuild"));
		handle("remove", (tool, instance) => connection.request("remove", { tool, instance }));
		handle("add", async tool => {
			const selected = await dialog.showOpenDialog(win, { title: "选择会话数据目录", properties: ["openDirectory"] });
			if (selected.canceled || !selected.filePaths.length) return false;
			return connection.request("add", { tool, root: selected.filePaths[0] });
		});
		handle("copy", async text => {
			if (typeof text !== "string") return false;
			await clipboard.writeText(text);
			return true;
		});
		handle("save", async (format, text) => {
			if (!["md", "csv", "json"].includes(format) || typeof text !== "string") return false;
			const name = `本地用量报告.${format}`;
			const result = await dialog.showSaveDialog(win, { defaultPath: testDisplay ? path.join(process.env.USERPROFILE, 'Documents', name) : name,
				properties: testDisplay ? ['dontAddToRecent'] : [],
				filters: [{ name: format.toUpperCase(), extensions: [format] }] });
			if (result.canceled || path.extname(result.filePath).toLowerCase() !== `.${format}`) return false;
			await writeFile(result.filePath, text, { encoding: "utf8", flag: "wx" });
			return true;
		});
		tray = new Tray(trayImage());
		tray.setToolTip("本地用量监控");
		const openTab = name => { lifetime.show(); win.webContents.send('monitor:filter', name); };
		const menu = Menu.buildFromTemplate([{ label: '打开监控', click: lifetime.show },
			{ label: '实时用量', click: () => openTab('overview') }, { label: '本月预算', click: () => openTab('budget') },
			{ label: '显示或隐藏浮窗', click: () => { surfaces.toggleHud(); win.webContents.send('monitor:changed'); } },
			{ label: '数据源与备份', click: () => openTab('settings') },
			{ type: 'separator' }, { label: '退出', click: () => app.quit() }]);
		tray.setContextMenu(menu);
		tray.on("click", () => { if (!surfaces.trayClick()) lifetime.show(); });
		await win.loadFile(page);
		lifetime.show();
		return { win, tray, menu, child: connection.child, stop: lifetime.stop, snapshot };
	} catch (error) {
		await (lifetime ? lifetime.stop() : cleanup());
		throw error;
	}
}
module.exports = { startDesktop };
