const path = require('node:path');
const { attachGlass } = require('./monitor-glass.cjs');
const { pathToFileURL } = require('node:url');
const tools = ['omp','codex','claude','opencode','gemini','cursor','antigravity','pi','dsh'];
const hoverMode = 4, taskbarMode = 5;
const modes = [{width: 286,height: 134}, {width: 330,height: 248}, {width: 378,height: 368}, {width: 248,height: 44}, {width:330,height:44}];
const validMode = mode => Number.isInteger(mode) && mode >= 0 && mode <= taskbarMode;
// Windows enforces a minimum frame larger than the icon. Keep the margin click-through.
const tab = {width:40,height:40};
const iconShape = [{x:6,y:6,width:28,height:28}];
const taskbarWidth = 136;
const quickSize = {width: 374,height: 520};
const ratio = value => Math.max(0, Math.min(1, value));
const defaults = {metrics:['total','health','rate','alerts','budget','tools'],fontSize:13,opacity:100,locked:false};

function acceptsFrame(event,owner,url) {
	const frame = event.senderFrame;
	return event.sender === owner && !!frame && !frame.detached && frame === owner.mainFrame && frame.url === url;
}

function validateLayout(value, displays) {
	const {metrics,fontSize,opacity,locked,display,mode,taskbarX} = value ?? {};
	if (!Array.isArray(metrics) || !metrics.length || metrics.length > defaults.metrics.length ||
		new Set(metrics).size !== metrics.length || metrics.includes(undefined) || !metrics.every(key => defaults.metrics.includes(key)) ||
		!Number.isInteger(fontSize) || fontSize < 11 || fontSize > 16 || !Number.isInteger(opacity) || opacity < 50 || opacity > 100 ||
		(taskbarX !== undefined && (!Number.isFinite(taskbarX) || taskbarX < 0 || taskbarX > 1)) ||
		(mode !== undefined && !validMode(mode)) || typeof locked !== 'boolean' || !displays.some(d => d.id === display)) throw new Error('浮窗布局无效或显示器已断开');
	return {metrics:[...metrics],fontSize,opacity,locked,display,...(mode === undefined ? {} : {mode}),
		...(mode === taskbarMode && taskbarX !== undefined ? {taskbarX} : {})};
}

function displayState(settings, displays, preferred = settings.hudPosition?.display) {
	const display = (displays.find(d => d.id === preferred) ?? displays[0])?.id;
	if (display == null) return null;
	const old = settings.hudPosition;
	const saved = settings.hudPositions?.[display] ?? (old?.display == null || old.display === display ? old : null);
	if (!Number.isFinite(saved?.x) || !Number.isFinite(saved?.y)) return {display,x:0.96,y:0.1,side:null};
	const side = ['left','right'].includes(saved.side) ? saved.side : null;
	return {display,x:side ? Number(side === 'right') : ratio(saved.x),y:ratio(saved.y),side};
}

function confinedPoint(work, size, point) {
	return {x:Math.max(work.x,Math.min(work.x+work.width-size.width,point.x)),
		y:Math.max(work.y,Math.min(work.y+work.height-size.height,point.y))};
}

function drop(work, size, point) {
	const dx = point.x - work.x;
	const span = Math.max(1, work.width - size.width);
	const side = dx <= 12 ? 'left' : span - dx <= 12 ? 'right' : null;
	return {side, x: side ? Number(side === 'right') : ratio(dx / span),
		y: ratio((point.y - work.y) / Math.max(1, work.height - size.height))};
}

function hudDrop(displays, target, size, point, cursorY, docked) {
	const state = drop(target.workArea,size,point);
	if (docked) {
		state.x = Math.round(state.x);
		state.side = state.x ? 'right' : 'left';
	} else if (state.side) {
		// A screen seam is a passage. Only collapse at an exposed part of the desktop edge.
		const left = state.side === 'left';
		const edge = target.bounds.x + (left ? 0 : target.bounds.width);
		if (displays.some(({id,bounds}) => id !== target.id && cursorY >= bounds.y && cursorY < bounds.y + bounds.height &&
			Math.abs(edge - (bounds.x + (left ? bounds.width : 0))) <= 1)) state.side = null;
	}
	return {...state,display:target.id};
}

function place(work, size, state) {
	const width = Math.min(work.width, size.width);
	const height = Math.min(work.height, size.height);
	return {width,height, x: work.x + Math.round((work.width - width) * state.x),
		y: work.y + Math.round((work.height - height) * state.y)};
}

function dropdownBounds(work, bar) {
	const height = Math.min(work.height,modes[2].height);
	const bottom = work.y + work.height;
	const y = bar.y + height <= bottom ? bar.y : Math.max(work.y,bar.y + bar.height - height);
	return {...bar,y,height};
}

// The trigger and the drawer have separate hit areas. The rest of the taskbar stays clickable.
function taskbarBounds({bounds,workArea:work}, x) {
	const bottom = work.y + work.height;
	const inset = bounds.y + bounds.height - bottom;
	const height = inset >= 32 ? Math.min(inset,40) : 40;
	const width = Math.min(taskbarWidth,work.width);
	const bar = {x:work.x+Math.round((work.width-width)*ratio(x)),
		y:inset >= 32 ? bottom+Math.floor((inset-height)/2) : bottom-height-2,width,height};
	const top = Math.min(bottom,bar.y)-4;
	const size = {width:Math.min(work.width,modes[2].width),height:Math.min(440,top-work.y)};
	const point = confinedPoint(work,size,{x:bar.x+Math.round((width-size.width)/2),y:top-size.height});
	return {bar,drawer:{...point,...size}};
}

function stats(group) {
	const sessions = (group?.sessions ?? 0) - (group?.exitedMain ?? 0);
	const children = (group?.children ?? 0) - (group?.exitedChildren ?? 0);
	const unknown = (group?.unknownSessions ?? 0) - (group?.exited ?? 0) + (group?.exitedMain ?? 0) + (group?.exitedChildren ?? 0);
	return {total: group?.total ?? null, sessions, children, unknown, sessionCount:sessions+children+unknown,
		occupied:group?.occupied ?? 0, occupiedChildren:group?.occupiedChildren ?? 0,
		active: group?.active ?? 0, waiting: group?.waiting ?? 0, unverified:0, failed: group?.failed ?? 0,
		errors: group?.errorCount ?? 0, count: group?.count ?? 0, known: group?.known ?? 0,
		requests: group?.requests ?? 0,
		input: group?.input ?? null, output: group?.output ?? null,
		cacheRead: group?.cacheRead ?? null, cacheWrite: group?.cacheWrite ?? null};
}

const priority = {missing:0, empty:1, scanning:2, failed:3, active:4};
function summarize(snapshot, result, now = Date.now()) {
	const rows = new Map();
	for (const group of result.groups) {
		const row = stats(group);
		if (row.active || row.waiting || row.sessionCount || row.count || row.errors || row.total > 0) rows.set(group.key,{tool:group.key,...row,status:'missing'});
	}
	for (const {tool,status,lastSuccess} of snapshot.sources) {
		const row = rows.get(tool);
		if (!row) continue;
		if (priority[status] > priority[row.status]) row.status = status;
		if (lastSuccess) row.stale = (row.stale ?? true) && now - lastSuccess > 300000;
	}
	const summary = {status:snapshot.status, ...stats(result.totals), tools:[...rows.values()]};
	summary.carried = result.carried?.length ?? 0;
	if (snapshot.uncertain?.length && result.pending?.length) {
		const offline = new Set(snapshot.uncertain.map(key=>JSON.stringify(key)));
		for (const index of result.carried ?? []) if (offline.has(JSON.stringify(result.pending[index]))) summary.carried--;
		for (const key of result.pending) {
			if (!offline.has(JSON.stringify(key))) continue;
			const row = rows.get(key[0]);
			row.waiting--; row.unverified++;
			summary.waiting--; summary.unverified++;
		}
	}
	if (snapshot.live) {
		const {five,fiveOutput,hour,day,speed,perMinute,alerts,top,known,count,costs} = snapshot.live;
		summary.live = {five,fiveOutput,hour,day,speed,perMinute,alerts,top:tools.includes(top) ? top : null,known,count,
			costs:costs.map(({currency,amount}) => ({currency,amount}))};
	}
	if (snapshot.periods) Object.defineProperty(summary,'periods',{value:snapshot.periods});
	return summary;
}

// A single pricing cursor serves both today's spend and the optional monthly limit.
function createBudgetReader(charges) {
	let config, cache;
	async function configure(policy, rules, catalog) {
		const budget = await import('../web/budget.js');
		const pricing = await import('../web/pricing.js');
		budget.validatePolicy(policy);
		config = { budgets: policy.budgets, book: pricing.priceBook(rules,catalog), budget, pricing };
		cache = undefined;
	}
	async function read(revision, now = Date.now()) {
		if (!config) return;
		const active = config;
		const { range, decodePage } = await import('../web/analytics.js');
		const { budget, pricing, budgets, book } = active;
		const day = range('today',now);
		const from = budgets.length ? range('month',now).from : day.from;
		const prior = cache?.from === from && now >= cache.asOf ? cache : null;
		if (prior && prior.revision === revision && now < prior.nextAt) return prior.summary;
		const batch = budgets.length ? budget.spending([]) : null;
		const today = budget.spending([]);
		const reply = await charges({ from, to: now + 1, cursor: prior?.cursor }, page => {
			const rows = decodePage(JSON.parse(page));
			if (book.size) pricing.applyPrices(rows, book);
			for (const row of rows) {
				batch?.add(row);
				if (row.time >= day.from) today.add(row);
			}
		});
		if (!reply || config !== active) return;
		const daily = reply.append && prior.day === day.from ? prior.daily : today;
		if (daily !== today) daily.merge(today.result(now));
		const {costs,unpriced,subscriptions} = daily.result(now);
		const summary = {daily:{unpriced,subscriptions,costs:costs.map(({currency,spent,estimated,hasEstimate})=>({currency,spent,estimated,hasEstimate}))}};
		let totals;
		if (batch) {
			totals = reply.append ? prior.totals : budget.spending(budgets);
			totals.merge(batch.result(now));
			summary.budget = limitSummary(totals.result(now),budget);
		}
		cache = { from, day:day.from, revision, asOf:now, cursor:reply.cursor, totals, daily, summary,
			nextAt:Math.min(day.to,reply.nextAt ?? Infinity) };
		return summary;
	}
	function limitSummary(watch,budget) {
		const {costs,unpriced} = watch;
		// Thresholds are shared by all currencies, so the highest usage fraction is the most urgent.
		const fraction = cost => cost.count ? cost.spent / cost.limit : -1;
		const top = costs.reduce((a,b) => fraction(b) > fraction(a) ? b : a);
		const status = budget.visibleBudgetStatus(top,watch);
		let warnings = 0;
		for (const cost of costs) if (budget.budgetWarning({status:budget.visibleBudgetStatus(cost,watch)})) warnings++;
		return { currency: top.currency, remaining: top.remaining, spent: top.spent, limit: top.limit,
			status, label: budget.budgetStatus[status], warnings,
			unpriced, estimated: top.estimated, hasEstimate: top.hasEstimate };
	}
	return { configure, read };
}

function createTodayReader(snapshot, notify, budget) {
	let pending, queued = false;
	async function today() {
		const current = await snapshot();
		if (!current) return summarize({status:'stopped',sources:[]},{groups:[]});
		const {overview,generatedAt} = current;
		const summary = summarize(current,overview,generatedAt);
		summary.from = overview.from;
		summary.to = overview.to;
		// HTTP uses the measurement time. Identical HUD reads must not invalidate the renderer.
		Object.defineProperty(summary,'generatedAt',{value:generatedAt});
		if (budget && !current.progress && current.status !== 'stopped') Object.assign(summary,await budget.read(overview.revision,generatedAt));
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

function createSurfaces({register,snapshot,charges,open,settings,save,testDisplay,accent}) {
	const {BrowserWindow,ipcMain,screen,powerMonitor} = require('electron');
	const file = path.join(__dirname,'../web/monitor-hud.html');
	const url = pathToFileURL(file).href;
	let hud, quick, pin, drag, lens, drawerTimer, hoveredWindow;
	let mode = validMode(settings.hudMode) ? settings.hudMode : hoverMode;
	let dropdown = false;
	function available() {
		const all = screen.getAllDisplays();
		if (testDisplay) return all.filter(d => d.id === testDisplay.id && (d.bounds.x !== 0 || d.bounds.y !== 0));
		const primary = screen.getPrimaryDisplay().id;
		return all.sort((a,b) => Number(b.id === primary) - Number(a.id === primary));
	}
	let displays = available();
	let position = displayState(settings,displays);
	let style = defaults;
	if (settings.hudLayout && position) {
		try { style = validateLayout({...settings.hudLayout,display:position.display},displays); }
		catch { style = defaults; }
	}
	const display = () => displays.find(d => d.id === position?.display);
	const dragTarget = cursor => testDisplay ? display() : screen.getDisplayNearestPoint(cursor);
	function taskbarX(id) {
		const x = settings.taskbarPositions?.[id];
		return Number.isFinite(x) ? ratio(x) : 0.14;
	}
	const taskbar = () => taskbarBounds(display(),taskbarX(position.display));
	const bounds = () => mode === taskbarMode ? taskbar().drawer : place(display().workArea,position.side ? tab : modes[mode],position);
	function hideDrawer() {
		clearTimeout(drawerTimer);
		hoveredWindow = null;
		if (mode === taskbarMode && hud?.isVisible()) {
			hud.webContents.send('surface:dropdown','');
			hud.hide();
		}
	}
	function showDrawer() {
		clearTimeout(drawerTimer);
		if (!pin?.isVisible() || drag || hud.isVisible()) return;
		hud.setBounds(bounds());
		hud.webContents.send('surface:layout',surfaceLayout(hud));
		present(hud);
		lens?.sync();
	}
	// Only the bar is persisted. Hover never changes the saved display, position or mode.
	function setDropdown(expand) {
		if (dropdown === expand) return;
		dropdown = expand;
		const bar = bounds();
		const rect = expand ? dropdownBounds(display().workArea,bar) : bar;
		hud.setBounds(rect);
		hud.webContents.send('surface:dropdown',expand ? (rect.y < bar.y ? 'up' : 'down') : '');
	}
	function remember(next) {
		const positions = settings.hudPositions ??= {};
		const old = settings.hudPosition;
		if (Number.isInteger(old?.display)) positions[old.display] ??= old;
		if (position) positions[position.display] = position;
		positions[next.display] = next;
		settings.hudPosition = position = next;
	}
	function layout() {
		return {...style,mode,metrics:[...style.metrics],display:position?.display ?? null,
			displays:displays.map(({id,label,workArea},i) => ({id,taskbarX:taskbarX(id),label:`${i+1} · ${label || '显示器'} (${workArea.width}×${workArea.height})`}))};
	}
	function configureLayout(value) {
		const {mode:nextMode = mode,taskbarX:x,...next} = validateLayout(value,displays);
		setDropdown(false);
		hideDrawer();
		if (x !== undefined) (settings.taskbarPositions ??= {})[next.display] = x;
		settings.hudMode = mode = nextMode;
		drag = null;
		remember(displayState(settings,displays,next.display));
		style = settings.hudLayout = next;
		save();
		refreshHud();
		return layout();
	}
	function quickBounds() {
		if (testDisplay) return place(display().workArea,quickSize,{x:0.5,y:0.5});
		const cursor = screen.getCursorScreenPoint();
		const work = screen.getDisplayNearestPoint(cursor).workArea;
		return place(work,quickSize,drop(work,quickSize,{x:cursor.x-quickSize.width/2,y:cursor.y-quickSize.height-8}));
	}
	const budget = createBudgetReader(charges);
	const today = createTodayReader(snapshot, () => {
		for (const win of [hud,quick,pin]) {
			if (win && !win.isDestroyed() && win.isVisible()) win.webContents.send('surface:refresh');
		}
	}, budget);
	async function configureBudget(policy, rules, catalog) {
		await budget.configure(policy, rules, catalog);
		today.changed();
	}
	function sendAccent(win) {
		win.webContents.send('surface:accent',accent(win === quick));
	}
	function refreshAccent(updateQuick, updateHud) {
		if (updateQuick && quick) sendAccent(quick);
		if (updateHud && hud) sendAccent(hud);
		if (updateHud && pin) sendAccent(pin);
	}
	// Only the bar (or the free HUD) is persistent. A closed drawer and tray preview stay hidden.
	function present(win) {
		// On Windows the default floating level can remain below the taskbar even after a re-show.
		if (win === pin || !win.isAlwaysOnTop()) win.setAlwaysOnTop(true,'pop-up-menu');
		if (win.isMinimized()) win.restore();
		if (!win.isVisible()) win.showInactive();
		if (win === pin) win.moveTop();
	}
	function recoverVisibility(win) {
		// Let mode switches, explicit hides and shutdown finish before checking ownership.
		setImmediate(() => {
			if (win.isDestroyed() || !position || !settings.hud) return;
			if (win !== (mode === taskbarMode ? pin : hud) && !(win === hud && win.isVisible())) return;
			present(win);
			if (win === hud) lens?.sync();
		});
	}
	function make(rect) {
		const win = new BrowserWindow({...rect,frame:false,transparent:true,alwaysOnTop:true,skipTaskbar:true,
			useContentSize:true,backgroundColor:'#00000000',
			resizable:false,minimizable:false,maximizable:false,fullscreenable:false,show:false,hasShadow:false,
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
		for (const event of ['hide','minimize']) win.on(event, () => recoverVisibility(win));
		win.on('always-on-top-changed', (_,top) => { if (top === false) recoverVisibility(win); });
		let lastRecovery = -Infinity;
		win.webContents.on('render-process-gone', () => {
			if (win === hud || win === pin) {
				drag = null;
				clearTimeout(drawerTimer);
				hoveredWindow = null;
				if (win === hud && dropdown) {
					dropdown = false;
					if (position) hud.setBounds(bounds());
				}
			}
			// Avoid a restart loop if the page itself repeatedly crashes.
			const now = performance.now();
			if (now - lastRecovery < 30000) return;
			lastRecovery = now;
			win.reload();
		});
		win.webContents.on('did-finish-load', () => {
			sendAccent(win);
			sendVisibility();
		});
		win.on('close', e => {
			e.preventDefault();
			if (win === hud || win === pin) toggleHud(); else win.hide();
		});
		win.loadFile(file);
		return win;
	}
	function refreshHud(reset = false) {
		if (!position || !settings.hud) return;
		if (!hud) {
			hud = make(bounds());
			const glassScreen = testDisplay ? {getAllDisplays:available,dipToScreenRect:(win,rect) => screen.dipToScreenRect(win,rect)} : screen;
			lens = attachGlass(hud,glassScreen,() => !!drag,() => mode === 3 || (mode !== taskbarMode && !!position?.side));
		}
		if (process.platform === 'win32') hud.setShape(mode !== taskbarMode && position.side ? iconShape : []);
		if (mode === taskbarMode) {
			hideDrawer();
			const {bar} = taskbar();
			if (!pin) pin = make(bar);
			pin.setBounds(bar);
			present(pin);
			pin.webContents.send('surface:layout',surfaceLayout(pin));
		} else {
			pin?.hide();
			hud.setBounds(bounds());
			present(hud);
		}
		lens?.sync(reset);
		hud.webContents.send('surface:layout',surfaceLayout(hud));
	}
	function toggleHud() {
		setDropdown(false);
		settings.hud = !settings.hud;
		drag = null;
		if (settings.hud) {
			if (hud?.webContents.isCrashed()) hud.reload();
			refreshHud();
		} else {
			hideDrawer();
			pin?.destroy();
			pin = undefined;
			hud?.hide();
		}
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
		if (!position) return true;
		if (!quick) {
			quick = make(quickBounds());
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
		return [hud,quick,pin].find(win => win && !win.isDestroyed() && acceptsFrame(event,win.webContents,url));
	}
	function surfaceLayout(win) {
		return {mode,trigger:win === pin,docked:mode !== taskbarMode && !!position?.side,
			layout:win === quick ? defaults : style,glass:win === hud ? lens?.state() : null};
	}
	register('surface:read', async event => {
		const win = sender(event);
		if (!win) return;
		return {...await today.read(),quick:win === quick,...surfaceLayout(win)};
	});
	function command(event,action,value) {
		const win = sender(event);
		if (!position || !win?.isVisible()) return;
		if (mode === taskbarMode && win !== quick) {
			if (action === 'over' && typeof value === 'boolean') {
				// A delayed leave from the other renderer must not cancel a newer entry.
				if (!value && hoveredWindow && hoveredWindow !== win) return;
				hoveredWindow = value ? win : null;
				clearTimeout(drawerTimer);
				if (!drag && value !== hud.isVisible()) drawerTimer = setTimeout(value ? showDrawer : hideDrawer,value ? 160 : 320);
				return;
			}
			if (action === 'dropdown') return value === true ? showDrawer() : hideDrawer();
			if (win === pin) {
				if (action === 'hide') return toggleHud();
				if (action === 'start') {
					clearTimeout(drawerTimer);
					if (!style.locked) drag = {x:screen.getCursorScreenPoint().x-pin.getBounds().x};
				} else if (drag && (action === 'move' || action === 'end')) {
					if (action === 'end' && !drag.moved) { drag = null; return; }
					hideDrawer();
					const cursor = screen.getCursorScreenPoint();
					const target = dragTarget(cursor), work = target.workArea;
					const fraction = ratio((cursor.x-drag.x-work.x)/Math.max(1,work.width-taskbarWidth));
					pin.setBounds(taskbarBounds(target,fraction).bar);
					if (action === 'move') { drag.moved = true; return; }
					drag = null;
					if (target.id !== position.display) remember(displayState(settings,displays,target.id));
					(settings.taskbarPositions ??= {})[target.id] = fraction;
					save();
				}
				return;
			}
			if (action !== 'mode' && action !== 'open' && action !== 'hide') return;
		}
		if (action === 'open' && typeof value === 'string' && (['','budget','active','24h','waiting','unverified','failed'].includes(value) || tools.includes(value)
			|| (/^(waiting|unverified|active|failed):[^:]+$/.test(value) && tools.includes(value.split(':')[1])))) {
			quick?.hide();
			setDropdown(false);
			hideDrawer();
			open(value);
		} else if (action === 'hide') {
			if (win === hud) toggleHud(); else quick.hide();
		} else if (win === hud) {
			if (action === 'dropdown') {
				if (!drag && mode === hoverMode && !position.side && typeof value === 'boolean') setDropdown(value);
				return;
			}
			if (action === 'start') {
				if (style.locked) return;
				const cursor = screen.getCursorScreenPoint();
				const rect = hud.getBounds();
				drag = {x:cursor.x-rect.x,y:cursor.y-rect.y,moved:false,barOffset:dropdown ? bounds().y-rect.y : 0,
					size:position.side ? tab : dropdown ? {width:modes[mode].width,height:Math.min(display().workArea.height,modes[2].height)} : modes[mode]};
				return;
			}
			if (drag && (action === 'move' || action === 'end')) {
				if (action === 'end' && !drag.moved) {
					drag = null;
					return;
				}
				const cursor = screen.getCursorScreenPoint();
				const raw = {x:cursor.x-drag.x,y:cursor.y-drag.y};
				const {size} = drag;
				const point = testDisplay ? confinedPoint(display().workArea,size,raw) : raw;
				if (action === 'move') {
					drag.moved = true;
					// At fractional DPI, reusing the rounded frame size can add a DIP on every move.
					return hud.setBounds({...point,...size});
				}
				remember(hudDrop(displays,dragTarget(cursor),position.side ? tab : modes[mode],
					{x:point.x,y:point.y+drag.barOffset},cursor.y,!!position.side));
				drag = null;
			} else if (action === 'mode' && validMode(value) && mode !== value) {
				setDropdown(false);
				clearTimeout(drawerTimer);
				hoveredWindow = null;
				drag = null;
				settings.hudMode = mode = value;
			}
			else if (action === 'restore') remember({...position,side:null});
			else if (action === 'dock') {
				const x = Math.round(position.x);
				remember({...position,x,side:x ? 'right' : 'left'});
			} else return;
			setDropdown(false);
			refreshHud();
			save();
		}
	}
	ipcMain.on('surface:command',command);
	function reposition() {
		setDropdown(false);
		hideDrawer();
		drag = null;
		displays = available();
		position = displayState(settings,displays);
		if (!position) {
			hud?.hide();
			pin?.hide();
			quick?.hide();
			lens?.sync(true);
			return;
		}
		refreshHud(true);
		if (quick?.isVisible()) quick.setBounds(quickBounds());
	}
	const changes = ['display-added','display-removed','display-metrics-changed'];
	for (const name of changes) screen.on(name,reposition);
	powerMonitor.on('resume',reposition);
	powerMonitor.on('unlock-screen',reposition);
	refreshHud();
	return {toggleHud,toggleQuick,trayClick,refreshAccent,configureBudget,layout,configureLayout,readToday:today.read,changed:today.changed,destroy() {
		for (const name of changes) screen.off(name,reposition);
		powerMonitor.off('resume',reposition);
		powerMonitor.off('unlock-screen',reposition);
		ipcMain.off('surface:command',command);
		lens?.release();
		if (lens) require('@hicccc77/electron-liquid-glass').shutdown();
		clearTimeout(drawerTimer);
		pin?.destroy();
		hud?.destroy();
		quick?.destroy();
	}};
}
module.exports = {acceptsFrame,createSurfaces,createTodayReader,createBudgetReader,place,drop,hudDrop,dropdownBounds,taskbarBounds,summarize,validateLayout,displayState,confinedPoint,tools};
