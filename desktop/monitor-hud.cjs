const path = require('node:path');
const { attachGlass } = require('./monitor-glass.cjs');
const { pathToFileURL } = require('node:url');
const tools = ['omp','codex','claude','opencode','gemini','cursor','antigravity','pi','dsh'];
const modes = [{width: 286,height: 134}, {width: 330,height: 318}, {width: 378,height: 476}];
const tab = {width: 56,height: 64};
const quickSize = {width: 374,height: 520};
const ratio = value => Math.max(0, Math.min(1, value));

function drop(work, size, point) {
	const dx = point.x - work.x;
	const span = Math.max(1, work.width - size.width);
	const side = dx <= 12 ? 'left' : span - dx <= 12 ? 'right' : null;
	return {side, x: side ? Number(side === 'right') : ratio(dx / span),
		y: ratio((point.y - work.y) / Math.max(1, work.height - size.height))};
}

function place(work, size, state) {
	const width = Math.min(work.width, size.width);
	const height = Math.min(work.height, size.height);
	return {width,height, x: work.x + Math.round((work.width - width) * state.x),
		y: work.y + Math.round((work.height - height) * state.y)};
}

function stats(group) {
	return {total: group?.total ?? null, sessions: group?.sessions ?? 0, children: group?.children ?? 0,
		unknown: group?.unknownSessions ?? 0, active: group?.active ?? 0, failed: group?.failed ?? 0,
		errors: group?.errorCount ?? 0, count: group?.count ?? 0, known: group?.known ?? 0,
		input: group?.input ?? null, output: group?.output ?? null};
}

const priority = {missing:0, empty:1, scanning:2, active:3, failed:4};
function summarize(snapshot, result, now = Date.now()) {
	const rows = new Map(result.groups.map(group => [group.key, {tool:group.key, ...stats(group), status:'missing'}]));
	for (const {tool,status,lastSuccess} of snapshot.sources) {
		if (status === 'missing' && !rows.has(tool)) continue;
		const row = rows.get(tool) ?? {tool,...stats(),status};
		if (priority[status] > priority[row.status]) row.status = status;
		if (lastSuccess) row.stale = (row.stale ?? true) && now - lastSuccess > 300000;
		rows.set(tool,row);
	}
	return {status:snapshot.status, ...stats(result.totals), tools:[...rows.values()]};
}

// Only the active currency and totals reach the HUD. Discard metering rows page by page.
function createBudgetReader(charges) {
	let config, cache;
	async function configure(policy, rules) {
		const budget = await import('../web/budget.js');
		const pricing = await import('../web/pricing.js');
		budget.validatePolicy(policy);
		config = policy.budgets.length ? { budgets: policy.budgets, book: pricing.priceBook(rules), budget, pricing } : null;
		cache = undefined;
	}
	async function read(revision, now = Date.now()) {
		if (!config) return;
		const active = config;
		const { range, decodePage } = await import('../web/analytics.js');
		const { budget, pricing, budgets, book } = active;
		const { from } = range('month', now);
		const prior = cache?.from === from && now >= cache.asOf ? cache : null;
		if (prior && prior.revision === revision && now < prior.nextAt) return prior.summary;
		const batch = budget.spending([]);
		const reply = await charges({ from, to: now + 1, cursor: prior?.cursor }, page => {
			const rows = decodePage(JSON.parse(page));
			if (book.size) pricing.applyPrices(rows, book);
			for (const row of rows) batch.add(row);
		});
		if (!reply || config !== active) return;
		const totals = reply.append ? prior.totals : budget.spending(budgets);
		totals.merge(batch.result(now));
		const { costs, unpriced } = totals.result(now);
		// Thresholds are shared by all currencies, so the highest usage fraction is the most urgent.
		const fraction = cost => cost.count ? cost.spent / cost.limit : -1;
		const top = costs.reduce((a,b) => fraction(b) > fraction(a) ? b : a);
		const summary = { currency: top.currency, remaining: top.remaining, spent: top.spent, limit: top.limit,
			status: top.status, label: budget.budgetStatus[top.status], warnings: costs.filter(budget.budgetWarning).length,
			unpriced, estimated: top.estimated };
		cache = { from, revision, asOf: now, cursor: reply.cursor, totals, summary,
			nextAt: Math.min(range('today', now).to, reply.nextAt ?? Infinity) };
		return summary;
	}
	return { configure, read };
}

function createTodayReader(snapshot, overview, notify, budget) {
	let cache, pending, queued = false;
	async function today() {
		const current = await snapshot();
		const {range} = await import('../web/analytics.js');
		const period = range('today');
		if (!cache || cache.revision !== current.revision || cache.from !== period.from || cache.to !== period.to) {
			const result = await overview(period);
			if (!result) return summarize({...current,status:'stopped'}, {groups:[]});
			cache = {revision:current.revision, ...period, totals:result.totals, groups:result.groups};
		}
		const summary = summarize(current,cache);
		if (budget && !current.progress && current.status !== 'stopped') summary.budget = await budget.read(current.revision);
		return summary;
	}
	return {
		read() {
			return pending ??= today().finally(() => {
				pending = null;
				if (queued) {
					queued = false;
					notify();
				}
			});
		},
		changed() {
			// A refresh sent during an old query would join it and miss the latest commit.
			if (pending) queued = true;
			else notify();
		},
	};
}

function createSurfaces({snapshot,overview,charges,open,settings,save,testDisplay}) {
	const {BrowserWindow,ipcMain,screen} = require('electron');
	const file = path.join(__dirname,'../web/monitor-hud.html');
	const url = pathToFileURL(file).href;
	let hud, quick, drag, lens;
	let mode = [0,1,2].includes(settings.hudMode) ? settings.hudMode : 1;
	let position = settings.hudPosition;
	if (!Number.isFinite(position?.x) || !Number.isFinite(position?.y)) position = {x:0.96,y:0.1,side:null};
	position = {...position,x:ratio(position.x),y:ratio(position.y)};
	const display = () => testDisplay ?? screen.getAllDisplays().find(d => d.id === position.display) ?? screen.getPrimaryDisplay();
	const bounds = () => place(display().workArea, position.side ? tab : modes[mode], position);
	function quickBounds() {
		if (testDisplay) return place(testDisplay.workArea,quickSize,{x:0.5,y:0.5});
		const cursor = screen.getCursorScreenPoint();
		const work = screen.getDisplayNearestPoint(cursor).workArea;
		return place(work,quickSize,drop(work,quickSize,{x:cursor.x-quickSize.width/2,y:cursor.y-quickSize.height-8}));
	}
	const budget = createBudgetReader(charges);
	const today = createTodayReader(snapshot, overview, () => {
		for (const win of [hud,quick]) {
			if (win && !win.isDestroyed() && win.isVisible()) win.webContents.send('surface:refresh');
		}
	}, budget);
	async function configureBudget(policy, rules) {
		await budget.configure(policy, rules);
		today.changed();
	}
	function make(rect) {
		const win = new BrowserWindow({...rect,frame:false,transparent:true,alwaysOnTop:true,skipTaskbar:true,
			resizable:false,maximizable:false,fullscreenable:false,show:false,hasShadow:false,
			webPreferences:{sandbox:true,contextIsolation:true,nodeIntegration:false,preload:path.join(__dirname,'monitor-hud-preload.cjs')}});
		win.webContents.setWindowOpenHandler(() => ({action:'deny'}));
		win.webContents.on('will-navigate', e => e.preventDefault());
		// Windows can show the native overlay while Chromium still suppresses paints and resizes.
		const sendVisibility = () => {
			const visible = win.isVisible() && !win.isMinimized();
			win.webContents.setBackgroundThrottling(!visible);
			win.webContents.send('surface:visibility', visible);
		};
		for (const event of ['show', 'hide', 'minimize', 'restore']) win.on(event, sendVisibility);
		win.webContents.on('did-finish-load', sendVisibility);
		win.on('close', e => {
			e.preventDefault();
			if (win === hud) toggleHud(); else win.hide();
		});
		win.loadFile(file);
		return win;
	}
	function showHud() {
		if (!hud) {
			hud = make(bounds());
			lens = attachGlass(hud,screen,() => !!drag);
			if (!lens && process.platform === 'win32') hud.setBackgroundMaterial('acrylic');
		}
		hud.setBounds(bounds());
		hud.showInactive();
		lens?.sync();
	}
	function toggleHud() {
		settings.hud = !settings.hud;
		drag = null;
		if (settings.hud) showHud(); else hud?.hide();
		save();
		return settings.hud;
	}
	function toggleQuick() {
		settings.quick = !settings.quick;
		if (!settings.quick) quick?.hide();
		save();
		return settings.quick;
	}
	function trayClick() {
		if (!settings.quick) return false;
		if (!quick) {
			quick = make(quickBounds());
			if (process.platform === 'win32') quick.setBackgroundMaterial('acrylic');
			quick.on('blur', () => quick?.hide());
		} else {
			quick.setBounds(quickBounds());
			quick.webContents.send('surface:overview');
		}
		quick.show();
		quick.focus();
		return true;
	}
	function sender(event) {
		if (event.senderFrame?.url !== url || event.senderFrame !== event.sender.mainFrame) return;
		return [hud,quick].find(win => win?.webContents === event.sender);
	}
	ipcMain.handle('surface:read', async event => {
		const win = sender(event);
		if (!win) return;
		return {...await today.read(),quick:win === quick,mode,docked:!!position.side,glass:win === hud ? lens?.state() : null};
	});
	function command(event,action,value) {
		const win = sender(event);
		if (!win?.isVisible()) return;
		if (action === 'open' && (value === '' || value === 'budget' || tools.includes(value))) {
			quick?.hide();
			open(value);
		} else if (action === 'hide') {
			if (win === hud) toggleHud(); else quick.hide();
		} else if (win === hud) {
			if (action === 'start') {
				const cursor = screen.getCursorScreenPoint();
				const rect = hud.getBounds();
				drag = {x:cursor.x-rect.x,y:cursor.y-rect.y};
				return;
			}
			if (drag && (action === 'move' || action === 'end')) {
				const cursor = screen.getCursorScreenPoint();
				const point = {x:cursor.x-drag.x,y:cursor.y-drag.y};
				if (action === 'move') return hud.setPosition(point.x,point.y);
				const target = screen.getDisplayNearestPoint(cursor);
				position = {...drop(target.workArea,modes[mode],point),display:target.id};
				drag = null;
			} else if (action === 'mode') settings.hudMode = mode = (mode+1)%3;
			else if (action === 'restore') position.side = null;
			else if (action === 'dock') {
				position.x = Math.round(position.x);
				position.side = position.x ? 'right' : 'left';
			} else return;
			settings.hudPosition = position;
			hud.setBounds(bounds());
			lens?.sync();
			hud.webContents.send('surface:refresh');
			save();
		}
	}
	ipcMain.on('surface:command',command);
	function reposition() {
		if (!drag && hud?.isVisible()) hud.setBounds(bounds());
		lens?.sync(true);
		if (quick?.isVisible()) quick.setBounds(quickBounds());
	}
	const changes = ['display-added','display-removed','display-metrics-changed'];
	for (const name of changes) screen.on(name,reposition);
	if (settings.hud) showHud();
	return {toggleHud,toggleQuick,trayClick,configureBudget,changed:today.changed,destroy() {
		for (const name of changes) screen.off(name,reposition);
		ipcMain.removeHandler('surface:read');
		ipcMain.off('surface:command',command);
		lens?.release();
		if (lens) require('@hicccc77/electron-liquid-glass').shutdown();
		hud?.destroy();
		quick?.destroy();
	}};
}
module.exports = {createSurfaces,createTodayReader,createBudgetReader,place,drop,summarize};
