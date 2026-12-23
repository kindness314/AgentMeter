const { existsSync, readFileSync, renameSync, unlinkSync, writeFileSync } = require("node:fs");
const { randomUUID } = require('node:crypto');
const { writeFile } = require("node:fs/promises");
const { createSurfaces, acceptsFrame } = require("./monitor-hud.cjs");
const { Worker } = require('node:worker_threads');
const path = require("node:path");
const { pathToFileURL } = require("node:url");
const { bindLifetime } = require("./monitor-lifetime.cjs");
const { createWatchHost } = require("./monitor-watch.cjs");
const { authorize, collectorCommand, settingsFrame } = require('./monitor-isolation.cjs');

const page = path.resolve(__dirname, "../web/monitor.html");
const worker = path.resolve(__dirname, "../.tmp/monitor-runtime.exe");

function startupGuard(fail, clock) {
	let timer = clock.setTimeout(fail, 10000);
	let extended = false;
	return {
		maintenance() {
			if (extended || timer === undefined) return;
			extended = true;
			clock.clearTimeout(timer);
			timer = clock.setTimeout(fail, 30 * 60 * 1000);
		},
		stop() {
			clock.clearTimeout(timer);
			timer = undefined;
		},
	};
}

// Bound the wait from the first change, even when a key is held down.
function themeBatch(settings, save, publish) {
	let pending;
	function flush() {
		if (!pending) return true;
		const {timer, next, resolve} = pending;
		clearTimeout(timer);
		pending = undefined;
		const {theme, hudTheme} = settings;
		if (next.theme !== theme || next.hudTheme !== hudTheme) {
			Object.assign(settings, next);
			try { save(); }
			catch {
				settings.theme = theme;
				settings.hudTheme = hudTheme;
				resolve(false);
				return false;
			}
			publish(theme, hudTheme);
		}
		resolve(true);
		return true;
	}
	return {flush, set(field, key) {
		if (!pending) {
			if (settings[field] === key) return true;
			pending = Promise.withResolvers();
			pending.next = {theme: settings.theme, hudTheme: settings.hudTheme};
			pending.timer = setTimeout(flush, 8);
		}
		pending.next[field] = key;
		return pending.promise;
	}};
}

function serialPreferences(save) {
	let confirmed, queued, tail = Promise.resolve();
	return (text, group) => {
		// Only pending date changes with otherwise identical settings can supersede each other.
		if (group !== undefined && queued?.group === group) {
			queued.text = text;
			return tail;
		}
		const item = queued = { text, group };
		async function apply() {
			if (queued === item) queued = undefined;
			const {text} = item;
			if (text === confirmed) return true;
			// A failed acknowledgement may still leave the new file on disk.
			confirmed = undefined;
			if (!await save(text)) return false;
			confirmed = text;
			return true;
		}
		tail = tail.then(apply, apply);
		return tail;
	};
}

function connect(command, notify) {
	// Windows can block spawn itself for seconds on the first launch of a new executable.
	const pipe = new Worker(path.join(__dirname, 'monitor-pipe.cjs'), {workerData: command});
	const child = { pid: undefined, exitCode: null, kill: () => pipe.postMessage({kill:true}) };
	const write = line => pipe.postMessage(line);
	const queue = [];
	let ready, failed = false, active, paged = false;
	function dispatch() {
		if (failed || active || !queue.length) return;
		active = queue[0];
		write(active.more ? '{"type":"more"}\n' : active.line);
	}
	const watches = createWatchHost(message => {
		if (failed) return;
		let line = JSON.stringify(message);
		// Oversized bursts request a source scan within the worker's existing line limit.
		if (line.length > 4096) line = JSON.stringify({type:'wake',id:message.id,files:null});
		write(line + '\n');
	});
	const startup = new Promise((resolve, reject) => { ready = { resolve, reject }; });
	const closed = new Promise(resolve => pipe.once('exit', resolve));
	function fail(stopping = false) {
		if (failed) return;
		failed = true;
		watches.close();
		ready.reject(new Error("Worker unavailable"));
		for (const item of queue.splice(0)) item.resolve(item.fallback);
		// A dead worker cannot send its own change notification. Wake visible readers immediately.
		if (!stopping) notify();
	}
	pipe.on('error', () => fail());
	pipe.on('exit', () => fail());
	let guard;
	pipe.on('message', line => {
		if (typeof line !== 'string') {
			if (line.pid) {
				child.pid = line.pid;
				if (!failed) guard = startupGuard(fail, globalThis);
			} else if ('exitCode' in line) child.exitCode = line.exitCode;
			else fail();
			return;
		}
		if (failed) return;
		// Forward full history pages unchanged. Consume the smaller billing projection as it arrives.
		const pending = active;
		if (line[0] === '[' && (pending?.type === 'events' || pending?.type === 'charges')) {
			if (pending.receive) pending.receive(line);
			else pending.pages.push(line);
			return;
		}
		let message;
		try { message = JSON.parse(line); } catch { fail(); return; }
		if (message.type === 'maintenance') return guard.maintenance();
		if (message.type === "ready") {
			paged = message.paged === true;
			return ready.resolve(message);
		}
		// Unsolicited changes do not consume a queued snapshot or event-page response.
		if (message.type === "changed") return notify();
		if (message.type === 'watch') return watches.watch(message.id,message.root);
		if (message.type === 'unwatch') return watches.unwatch(message.id);
		if (!pending) return;
		active = undefined;
		if (message.type === 'more') {
			pending.more = true;
			// Give waiting live reads one turn, then continue the same snapshot.
			const urgent = queue.filter(item => item.live);
			if (urgent.length) {
				const rest = queue.filter(item => !item.live);
				queue.length = 0;
				queue.push(...urgent, ...rest);
			}
			return dispatch();
		}
		queue.shift();
		dispatch();
		if (message.type === "summary" || message.type === "overview") pending.resolve(message);
		else if (message.type === 'end' && pending.receive) pending.resolve(message);
		else if (message.type === "end") pending.resolve({pages:pending.pages,append:message.append,cursor:message.cursor});
		else pending.resolve(message.ok ?? pending.fallback);
	});
	function request(type, fields = {}, receive) {
		const fallback = type === 'dashboard' ? { status: 'stopped', sources: [] } : false;
		if (failed) return Promise.resolve(fallback);
		const live = type === 'dashboard' || type === 'today';
		const current = live && queue.find(item => item.type === type);
		if (current) return current.promise;
		const stream = paged && (type === 'events' || type === 'charges');
		const line = JSON.stringify({ type, ...fields, paged: stream || undefined }) + '\n';
		const item = { ...Promise.withResolvers(), type, fallback, receive, live, line };
		if (type === "events" && !receive) item.pages = [];
		queue.push(item);
		dispatch();
		return item.promise;
	}
	async function stop() {
		guard?.stop();
		fail(true);
		pipe.postMessage({shutdown:true});
		const limit = setTimeout(() => child.kill(), 3000);
		await closed;
		clearTimeout(limit);
	}
	return { child, write, request, stop, startup: startup.finally(() => guard?.stop()) };
}

function trayImage(nativeImage) {
	const pixels = Buffer.alloc(16 * 16 * 4);
	const green = Buffer.from([151, 220, 61, 255]);
	for (const [x, height] of [[1, 6], [6, 13], [11, 9]]) {
		for (let y = 15 - height; y < 15; y++) pixels.fill(green, (y * 16 + x) * 4, (y * 16 + x + 4) * 4);
	}
	return nativeImage.createFromBitmap(pixels, { width: 16, height: 16 });
}

async function startDesktop(directory, command = file => [worker, file, '--desktop-watch'], enhanced = false) {
	const { app, BrowserWindow, clipboard, dialog, ipcMain, Menu, nativeImage, net, systemPreferences, Tray } = require("electron");
	const botHeartToken = process.env.OMP_SEE_BOTHEART_TOKEN;
	delete process.env.OMP_SEE_BOTHEART_TOKEN;
	let tray, win, lifetime, surfaces, botHeart;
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
	if (enhanced) require('node:fs').mkdirSync(directory, {recursive:true});
	const launch = enhanced ? collectorCommand(process.env.ProgramW6432 || process.env.ProgramFiles) : command(path.join(directory, 'history.db'));
	const connection = connect(launch, () => {
		if (win && !win.isDestroyed() && win.isVisible()) win.webContents.send("monitor:changed");
		surfaces?.changed();
	});
	const channels = [];
	const settingsPath = path.join(directory, "desktop.json");
	const preferences = path.join(directory, 'renderer.json');
	const restored = path.join(directory, 'renderer.restore.json');
	const settings = { hud: true, quick: false, theme: 'system', hudTheme: 'panel' };
	const themes = {
		system: ['跟随系统'],
		mint: ['薄荷', '#8de1bf', '#3ba7eb', '#ffb497'],
		sky: ['晴蓝', '#66b5ff', '#9582fa', '#63e7c5'],
		iris: ['鸢尾', '#aa92ff', '#e584ba', '#70dbe7'],
		rose: ['玫瑰', '#fc86ad', '#e99963', '#bda2ff'],
		apricot: ['杏橙', '#ff974f', '#45bdac', '#a5caff'],
		lemon: ['柠黄', '#e9cf48', '#94c759', '#75daeb'],
	};
	const validTheme = key => typeof key === 'string' && Object.hasOwn(themes,key);
	const floatingTheme = (theme,hudTheme) => hudTheme === 'panel' ? theme : hudTheme;
	function accent(quick) {
		const key = quick ? settings.theme : floatingTheme(settings.theme,settings.hudTheme);
		const [,seed,secondary,tertiary] = themes[key];
		return {key, seed, secondary, tertiary};
	}
	function sendTheme() {
		win.webContents.send('monitor:theme', settings.theme, themes, settings.hudTheme);
	}
	function accentChanged(_, rgba) {
		const seed = '#' + rgba.slice(0,6);
		if (themes.system[1] === seed) return;
		themes.system[1] = seed;
		win.webContents.send('monitor:accent', seed);
		surfaces.refreshAccent(settings.theme === 'system', floatingTheme(settings.theme,settings.hudTheme) === 'system');
	}
	let requireConsent;
	function sync(kind, text) {
		if (enhanced) connection.write(settingsFrame(kind,text));
	}
	function save() {
		const text = JSON.stringify(settings);
		writeFileSync(settingsPath + ".new", text);
		renameSync(settingsPath + ".new", settingsPath);
		sync('desktop', text);
	}
	const themeWrites = themeBatch(settings, save, (theme,hudTheme) => {
		if (stopping) return;
		sendTheme();
		surfaces.refreshAccent(theme !== settings.theme,
			floatingTheme(theme,hudTheme) !== floatingTheme(settings.theme,settings.hudTheme));
	});
	async function snapshot() {
		return { ...await connection.request('dashboard'), hud: settings.hud, quick: settings.quick };
	}
	function register(channel, handler) {
		ipcMain.handle(channel, handler);
		channels.push(channel);
	}
	function handle(name, action) {
		const owner = win.webContents, expected = pathToFileURL(page).href;
		register(`monitor:${name}`, async (event, ...args) => {
			const frame = event.senderFrame;
			const valid = () => !owner.isDestroyed() && !win.isDestroyed() && event.senderFrame === frame && acceptsFrame(event,owner,expected);
			if (enhanced && ['add','remove','chooseBackupCopy','disableBackupCopy'].includes(name)) throw Error('Unsupported collector action');
			await authorize(name, requireConsent, valid);
			if (!valid()) throw Error('MONITOR_CONSENT_DENIED');
			return action(...args);
		});
	}
	const initialized = Promise.withResolvers();
	let stopping = false;
	async function cleanup() {
		stopping = true;
		themeWrites.flush();
		systemPreferences.off('accent-color-changed', accentChanged);
		botHeart?.close();
		botHeart?.closeAllConnections();
		surfaces?.destroy();
		surfaces = undefined;
		tray?.destroy();
		win?.hide();
		await connection.stop();
		win?.destroy();
		// Keep the sender checks in place for queued HUD reads while the worker stops.
		for (const channel of channels) ipcMain.removeHandler(channel);
	}
	try {
		win = new BrowserWindow({ ...bounds, minWidth: 800, minHeight: 600, show: false,
			backgroundColor: "#0a0d11", webPreferences: { preload: path.join(__dirname, "monitor-preload.cjs"),
				contextIsolation: true, nodeIntegration: false, sandbox: true } });
		lifetime = bindLifetime(app, win, cleanup);
		requireConsent = require('./monitor-consent.cjs').createConsent(enhanced, win);
		// A quick restore on Windows can leave document.hidden stale after the native window is visible.
		function sendVisibility() {
			win.webContents.send('monitor:visibility', win.isVisible() && !win.isMinimized());
		}
		for (const event of ['show', 'hide', 'minimize', 'restore']) win.on(event, sendVisibility);
		win.webContents.on('did-finish-load', sendVisibility);
		win.removeMenu();
		win.webContents.setWindowOpenHandler(() => ({ action: "deny" }));
		win.webContents.on("will-navigate", event => event.preventDefault());
		// The renderer's first IPC waits until restored settings and all handlers are ready.
		handle('enhanced', () => initialized.promise);
		const [ready, { readCatalog, updateCatalog }] = await Promise.all([
			connection.startup, import('./monitor-prices.mjs'), win.loadFile(page).then(lifetime.show),
		]);
		if (stopping) return;
		if (enhanced) {
			if (ready.desktop) Object.assign(settings, JSON.parse(Buffer.from(ready.desktop,'base64').toString()));
			if (ready.restored) writeFileSync(restored, Buffer.from(ready.restored,'base64'));
			else if (existsSync(restored)) unlinkSync(restored);
		} else if (existsSync(settingsPath)) Object.assign(settings, JSON.parse(readFileSync(settingsPath, "utf8")));
		async function events(id, cursor, ranges) {
			if (arguments.length !== 3 || !Number.isSafeInteger(id) || id < 1 ||
				(cursor !== undefined && (!Number.isSafeInteger(cursor) || cursor < 1))) return false;
			if (ranges !== undefined) {
				if (!Array.isArray(ranges) || ranges.length < 1 || ranges.length > 2 || Object.keys(ranges).length !== ranges.length) return false;
				for (const range of ranges) {
					if (!range || typeof range !== "object" || Array.isArray(range) || Object.keys(range).length !== 2
						|| !Number.isSafeInteger(range.from) || !Number.isSafeInteger(range.to) || range.from >= range.to) return false;
				}
			}
			let count = 0;
			const end = await connection.request('events', { cursor, ranges }, line => {
				if (!win.isDestroyed()) win.webContents.send('monitor:page', id, count++, line);
			});
			// Send the final count on the same ordered channel as its pages. The invoke
			// reply alone does not establish that the renderer has consumed the stream.
			if (end && !win.isDestroyed()) win.webContents.send('monitor:page', id, count, null);
			return end && {append:end.append, cursor:end.cursor};
		}
		themes.system[1] = '#' + systemPreferences.getAccentColor().slice(0,6);
		if (!validTheme(settings.theme)) settings.theme = 'system';
		if (!validTheme(settings.hudTheme)) settings.hudTheme = 'panel';
		surfaces = createSurfaces({ register, accent, snapshot: () => connection.request('today'),
			charges: (period, receive) => connection.request('charges', period, receive), settings, save, testDisplay, open(tool) {
			lifetime.show();
			win.webContents.send("monitor:filter", tool);
		} });
		if (botHeartToken) {
			const { createBotHeartServer } = require('./monitor-botheart.cjs');
			const port = Number(process.env.OMP_SEE_BOTHEART_PORT ?? 7318);
			if (Number.isInteger(port) && port > 0 && port <= 65535) {
				botHeart = createBotHeartServer(surfaces.readToday,botHeartToken);
				botHeart?.on('error', error => console.warn('BotHeart 接口不可用',error.code));
				botHeart?.listen(port,'127.0.0.1');
			} else console.warn('BotHeart 接口端口无效');
		}
		handle("snapshot", snapshot);
		handle('theme', (key, field) => {
			if (field !== 'theme' && field !== 'hudTheme') return false;
			if (!validTheme(key) && !(field === 'hudTheme' && key === 'panel')) return false;
			return !stopping && themeWrites.set(field,key);
		});
		systemPreferences.on('accent-color-changed', accentChanged);
		win.webContents.on('did-finish-load', sendTheme);
		sendTheme();
		let catalog, downloading;
		try { catalog = readCatalog(directory); } catch { catalog = false; }
		if (enhanced && catalog) sync('prices', JSON.stringify(catalog));
		handle('catalog', () => catalog);
		handle('updateCatalog', async () => {
			if (!downloading) downloading = updateCatalog(directory,catalog || null,net.fetch).then(async next => {
				catalog = next;
				if (enhanced) sync('prices', JSON.stringify(catalog));
				const synced = await connection.request('preferences');
				surfaces?.changed();
				return {catalog,synced};
			}).catch(() => false).finally(() => { downloading = undefined; });
			return downloading;
		});
		handle('restored', () => existsSync(restored) ? JSON.parse(readFileSync(restored, 'utf8')) : null);
		const keys = ['monitorPeriod', 'monitorBudget', 'monitorPrices', 'monitorDashboard'];
		const savePreferences = serialPreferences(async text => {
			if (existsSync(restored)) {
				const value = JSON.parse(text);
				const expected = JSON.parse(readFileSync(restored, 'utf8'));
				if (keys.some(key => Object.hasOwn(expected,key) && expected[key] !== value[key])) return false;
			}
			const temp = `${preferences}.${randomUUID()}`;
			writeFileSync(temp, text, {flag:'wx'});
			renameSync(temp, preferences);
			sync('renderer', text);
			if (!await connection.request('preferences')) return false;
			if (existsSync(restored)) {
				if (enhanced) connection.write('!restored\n');
				unlinkSync(restored);
			}
			surfaces?.changed();
			return true;
		});
		handle('preferences', value => {
			if (!value || !keys.every(key => value[key] === null || typeof value[key] === 'string')) return false;
			return savePreferences(JSON.stringify(value, keys), JSON.stringify([value.monitorBudget,value.monitorPrices,value.monitorDashboard]));
		});
		handle('digests', () => connection.request('digests'));
		handle('backups', () => connection.request('backups'));
		handle('backup', () => themeWrites.flush() && connection.request('backup'));
		handle('chooseBackupCopy', async () => {
			const selected = await dialog.showOpenDialog(win,{title:'选择加密副本所在目录',properties:['openDirectory','dontAddToRecent']});
			if (selected.canceled || !selected.filePaths.length) return null;
			return connection.request('backupCopy',{root:selected.filePaths[0]});
		});
		handle('disableBackupCopy', () => connection.request('backupCopy',{root:null}));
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
		handle('budget', (policy,rules) => surfaces.configureBudget(policy,rules,catalog));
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
		tray = new Tray(trayImage(nativeImage));
		tray.setToolTip("AgentMeter");
		const openTab = name => { lifetime.show(); win.webContents.send('monitor:filter', name); };
		const menu = Menu.buildFromTemplate([{ label: '打开监控', click: lifetime.show },
			{ label: '实时用量', click: () => openTab('overview') }, { label: '本月预算', click: () => openTab('budget') },
			{ label: '显示或隐藏浮窗', click: () => { surfaces.toggleHud(); win.webContents.send('monitor:changed'); } },
			{ label: '数据源与备份', click: () => openTab('settings') },
			{ type: 'separator' }, { label: '退出', click: () => app.quit() }]);
		tray.setContextMenu(menu);
		tray.on("click", () => { if (!surfaces.trayClick()) lifetime.show(); });
		initialized.resolve(enhanced);
		return { win, tray, menu, child: connection.child, stop: lifetime.stop, snapshot };
	} catch (error) {
		if (stopping) return;
		await (lifetime ? lifetime.stop() : cleanup());
		throw error;
	}
}
module.exports = { startDesktop, startupGuard, serialPreferences, themeBatch, acceptsFrame };
