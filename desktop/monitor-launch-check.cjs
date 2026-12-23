const { app, BrowserWindow } = require("electron");
const path = require("node:path");
const fs = require("node:fs");
const assert = require("node:assert/strict");
const { spawn } = require("node:child_process");
const { once } = require("node:events");
const { setTimeout: delay } = require("node:timers/promises");
const name = process.argv[2];
assert.match(name, /^desktop-[a-zA-Z0-9]+$/);
assert.equal(process.env.OMP_SEE_TEST_SECONDARY,'1');
assert.equal(process.env.USERPROFILE,path.resolve(__dirname,'../.tmp',name));
app.setPath("appData", path.resolve(__dirname, "../.tmp", name));
require("./monitor.cjs");
async function inspect(win) {
	win.on('page-title-updated', event => event.preventDefault());
	win.setTitle('AgentMeter · 自动测试中，稍后自行关闭');
	for (let i = 0; i < 60 && !win.isVisible(); i++) await delay(100);
	assert.equal(win.isVisible(), true);
	if (process.env.OMP_SEE_TEST_SECONDARY === '1') {
		const {screen} = require('electron');
		assert.notEqual(screen.getDisplayMatching(win.getBounds()).id,screen.getPrimaryDisplay().id);
		console.log('Secondary display verified',win.getBounds());
	}
	const read = () => win.webContents.executeJavaScript("document.body.innerText");
	for (let i = 0; i < 30 && !(await read()).includes("无可用来源"); i++) await delay(100);
	assert.match(await read(), /无可用来源/);
	assert.equal(await win.webContents.executeJavaScript(`document.querySelector('#filter-tool').options.length`),1);
	win.close();
	assert.equal(win.isVisible(), false);
	const second = spawn(process.execPath, [__filename, name], { timeout: 5000 });
	const [code] = await once(second, "close");
	assert.equal(code, 0);
	assert.equal(win.isVisible(), true);
	const floating = BrowserWindow.getAllWindows().filter(other => other !== win);
	assert.equal(floating.length, 1);
	assert.ok(floating[0].isVisible() && floating[0].isAlwaysOnTop());
	assert.notEqual(require('electron').screen.getDisplayMatching(floating[0].getBounds()).id, require('electron').screen.getPrimaryDisplay().id);
	console.log("Independent startup and single-instance restore verified");
	const root = path.resolve(__dirname, "../.tmp", name);
	assert.equal(process.env.USERPROFILE, root);
	const evaluate = script => win.webContents.executeJavaScript(script);
	const click = selector => evaluate(`document.querySelector(${JSON.stringify(selector)}).click()`);
	const autoEnabled = () => evaluate(`document.querySelector('#auto-prices').checked`);
	assert.equal(await autoEnabled(),true);
	if (process.env.OMP_SEE_TEST_PRICES === '1') {
		for (let i=0;i<260 && !await evaluate('window.monitor.catalog().then(Boolean)');i++) await delay(100);
		assert.ok(await evaluate('window.monitor.catalog().then(c=>c?.count>0)'), 'fresh profile automatically downloads public prices');
	}
	await click('#auto-prices');
	assert.equal(await autoEnabled(),false);
	async function checkCalendar(empty) {
		await click('[data-tab="activity"]');
		for (let i=0;i<60 && !await evaluate(`!!document.querySelector('.hour-map')`);i++) await delay(50);
		const year = Number(await evaluate(`document.querySelector('#activity-year').value`));
		const count = selector => evaluate(`document.querySelectorAll(${JSON.stringify(selector)}).length`);
		assert.equal(await count('.heatmap .heat-cell'),new Date(year,1,29).getMonth() === 1 ? 366 : 365);
		assert.equal(await count('.hour-map .heat-cell'),168);
		if (empty) {
			assert.equal(await count('.heatmap button, .hour-map button'),0);
			assert.equal(await count('.hour-map .heat-empty'),168);
			assert.equal(await count('.hour-map[tabindex="0"], .heatmap[tabindex="0"]'),2);
		} else {
			assert.ok(await count('.heatmap .heat-outside') > 350);
			assert.ok(await count('.heatmap button') > 0);
			assert.ok(await count('.hour-map .heat-outside') >= 143);
			assert.ok(await count('.hour-map button') > 0);
			for (const grid of ['.hour-map','.heatmap']) assert.equal(await count(`${grid} button[tabindex="0"]`),1);
		}
		await evaluate('new Promise(resolve=>requestAnimationFrame(()=>requestAnimationFrame(()=>resolve(true))))');
		fs.writeFileSync(path.resolve(__dirname,`../.tmp/monitor-heatmap-${empty?'empty':'partial'}.png`),(await win.webContents.capturePage()).toPNG());
		await click('[data-tab="overview"]');
	}
	assert.ok(await evaluate(`!!document.querySelector('#source-start') && !document.querySelector('#total')`));
	await click('#source-start');
	assert.equal(await evaluate('document.activeElement.id'),'source-tool');
	await checkCalendar(true);
	const now = Date.now();
	for (const [tool, factor] of [["omp", 2], ["pi", 1]]) {
		const dir = path.join(root, `.${tool}`, "agent", "sessions");
		fs.mkdirSync(dir, { recursive: true });
		for (let i = 0; i < 7; i++) {
			const timestamp = new Date(now - (6 - i) * 86400000).toISOString();
			const started = i === 6 ? new Date(now - 2 * 86400000).toISOString() : timestamp;
			const rows = [{ type: "session", id: `session-${i}`, timestamp: started, cwd: "D:/example" },
				{ type: "message", timestamp, id: "answer", message: { role: "assistant", model: "sample", provider: "fixture", stopReason: "stop",
					content: "DO_NOT_FORWARD", durationMs: 2000, usage: { input: (i + 1) * factor * 100, output: 50, cacheRead: 20, cacheWrite: 5,
						cost:tool === 'pi' ? {total:0.125} : undefined } } }];
			fs.writeFileSync(path.join(dir, `${i}.jsonl`), rows.map(row => JSON.stringify(row)).join("\n") + "\n");
		}
	}
	for (let i = 0; i < 80 && !/14 \/ 14/.test(await read()); i++) await delay(100);
	assert.match(await read(), /14 \/ 14/);
	assert.equal(await evaluate('document.querySelector("#total [title]").title'), '9,450');
	assert.equal(await evaluate('document.querySelector("#total").textContent'), '9.5K');
	assert.deepEqual(await evaluate(`Array.from(document.querySelector('#filter-tool').options,o=>o.value)`),['','omp','pi']);
	assert.equal(await evaluate(`(async () => {
		let count = 0, leaked = false;
		const result = await window.monitor.events(undefined, undefined, page => {
			count += JSON.parse(page)[0];
			leaked ||= page.includes('DO_NOT_FORWARD');
		});
		return result && count > 0 && !leaked;
	})()`), true);
	assert.match(await evaluate('document.querySelector("#live").innerText'),/全部工具/);
	assert.equal(await evaluate('document.querySelector("#average-speed").textContent'),'25');
	assert.equal(await evaluate('document.querySelector("#live-speed").textContent'),'25');
	assert.equal(await evaluate('document.querySelector("#live-output").textContent'),'100');
	assert.equal(await evaluate('document.querySelector("#interval-output").textContent'),'700');
	assert.match(await evaluate('document.querySelector(".range-title").innerText'),/全部历史/);
	const selectedPeriod = `document.querySelector('.periods [aria-pressed=true]')?.dataset.period`;
	assert.equal(await evaluate(selectedPeriod),'all');
	assert.equal(await evaluate('document.querySelector("#hud-switch").getAttribute("aria-checked")'), 'true');
	const hudTotal = () => floating[0].webContents.executeJavaScript(`document.querySelector('#total').textContent`);
	for (let i=0; i<80 && await hudTotal() !== '2.3K Token'; i++) await delay(50);
	assert.equal(await hudTotal(), '2.3K Token');
	assert.match(await floating[0].webContents.executeJavaScript(`document.querySelector('#total').title`), /2,250/);
	const hud = floating[0], surface = script => hud.webContents.executeJavaScript(script);
	assert.match(await surface(`document.getElementById('rate').title`),/输出 25 Token\/秒/);
	const checkCorners = async () => {
		const shot = await hud.webContents.capturePage();
		const pixels = shot.toBitmap(), {width,height} = shot.getSize();
		assert.equal(pixels.length,4*width*height);
		const alpha = (x,y) => pixels[4*(y*width+x)+3];
		for (const x of [0,width-1]) for (const y of [0,height-1]) {
			assert.equal(alpha(x,y),0,`Opaque corner at ${x},${y}`);
			assert.equal(alpha(Math.abs(x-2),Math.abs(y-2)),0);
		}
		assert.ok(alpha(Math.floor(width/2),Math.floor(height/2))>0);
		return shot;
	};
	const hoverAt = (x,y) => hud.webContents.sendInputEvent({type:'mouseMove',x,y});
	const leaveHud = () => hud.webContents.sendInputEvent({type:'mouseLeave',x:-1,y:-1});
	async function waitHudClass(name) {
		for (let i=0;i<60 && !await surface(`document.body.classList.contains('${name}') && innerHeight===${hud.getBounds().height}`);i++) await delay(40);
		assert.ok(await surface(`document.body.classList.contains('${name}')`),`expected ${name}, got ${await surface('document.body.className')}`);
	}
	async function checkIcons(selector,expected) {
		const labels = await surface(`Array.from(document.querySelectorAll('${selector}'),button=>{
			const r=button.getBoundingClientRect(), icon=button.querySelector('svg');
			if (r.width<24 || r.height<24 || !icon || icon.getBoundingClientRect().width<16 || !button.title || button.innerText.trim() ||
				document.elementFromPoint(r.x+r.width/2,r.y+r.height/2)?.closest('button')!==button) return null;
			return button.getAttribute('aria-label');
		})`);
		assert.deepEqual(labels,expected);
	}
	assert.equal((await evaluate('window.monitor.layout()')).mode,4);
	await waitHudClass('strip');
	const bar = hud.getBounds();
	assert.ok(bar.height<50 && !hud.isFocused());
	assert.equal(await surface(`document.querySelector('#strip').textContent`),'今日 2.3K Token');
	await checkIcons('header .hud-icon:not([hidden])',['切换浮窗模式，当前为悬停展开','停靠到屏幕边缘','隐藏浮窗']);
	fs.writeFileSync(path.resolve(__dirname,'../.tmp/monitor-hover-bar.png'),(await checkCorners()).toPNG());
	hoverAt(32,18);
	leaveHud();
	await delay(300);
	assert.deepEqual(hud.getBounds(),bar,'passing across the bar does not expand it');
	hoverAt(45,18);
	await waitHudClass('expanded');
	const down = hud.getBounds();
	assert.ok(down.height>bar.height && down.y===bar.y && down.x===bar.x && !hud.isFocused(),'hover opens below without stealing focus');
	hoverAt(50,150);
	leaveHud();
	await delay(80);
	hoverAt(60,170);
	await delay(400);
	assert.deepEqual(hud.getBounds(),down,'moving back into the dropdown cancels dismissal');
	assert.ok(await surface(`!!document.body.dataset.glass && document.querySelector('#tool-pi').offsetHeight>0`));
	fs.writeFileSync(path.resolve(__dirname,'../.tmp/monitor-hover-open.png'),(await checkCorners()).toPNG());
	leaveHud();
	await waitHudClass('strip');
	assert.deepEqual(hud.getBounds(),bar);
	hud.focus();
	await surface(`document.getElementById('strip').click()`);
	await waitHudClass('expanded');
	hud.webContents.sendInputEvent({type:'keyDown',keyCode:'Escape'});
	hud.webContents.sendInputEvent({type:'keyUp',keyCode:'Escape'});
	await waitHudClass('strip');
	assert.ok(hud.isVisible());
	const {screen:desktopScreen} = require('electron');
	const work = desktopScreen.getDisplayMatching(bar).workArea;
	async function dragBar(y) {
		const original = desktopScreen.getCursorScreenPoint;
		const rect = hud.getBounds();
		let cursor = {x:rect.x+18,y:rect.y+20};
		const send = (type,dy=0) => hud.webContents.sendInputEvent({type,button:'left',clickCount:1,
			x:18,y:20+dy,globalX:cursor.x,globalY:cursor.y,modifiers:dy ? ['leftButtonDown'] : []});
		try {
			desktopScreen.getCursorScreenPoint = () => cursor;
			send('mouseMove');
			send('mouseDown');
			await delay(250);
			assert.deepEqual(hud.getBounds(),rect,'holding the drag grip suppresses hover');
			cursor = {...cursor,y:y+20};
			send('mouseMove',y-rect.y);
			for (let i=0;i<40 && Math.abs(hud.getBounds().y-y)>1;i++) await delay(25);
			send('mouseUp');
			await delay(100);
			assert.ok(Math.abs(hud.getBounds().y-y)<=1,'bar drag reached its new position');
		} finally { desktopScreen.getCursorScreenPoint = original; }
		leaveHud();
	}
	await dragBar(work.y+work.height-bar.height-8);
	const lower = hud.getBounds();
	hoverAt(42,20);
	await waitHudClass('expanded');
	const upward = hud.getBounds();
	assert.equal(upward.y+upward.height,lower.y+lower.height);
	assert.ok(await surface(`document.querySelector('header').getBoundingClientRect().top > innerHeight-50`));
	leaveHud();
	await waitHudClass('strip');
	assert.deepEqual(hud.getBounds(),lower);
	await dragBar(bar.y);
	await surface(`document.getElementById('mode').click();document.getElementById('mode-1').click()`);
	await waitHudClass('standard');
	const initial = hud.getBounds();
	assert.ok(await surface(`['bright','dark'].includes(document.body.dataset.glass)`));
	assert.equal(await surface(`document.body.scrollWidth <= innerWidth && document.querySelector('#rows').clientHeight > 0`),true);
	console.log('Default hover bar, dropdown, re-entry, glass, focus and Escape verified');
	assert.match(await evaluate(`document.querySelector('#interval-cost').textContent`),/部分.*USD 0\.875/);
	assert.match(await evaluate(`document.querySelector('.summary-cost').textContent`),/已计价 7 \/ 14 条/);
	assert.match(await evaluate(`document.querySelector('#live .live-priced').textContent`),/已计价 1 \/ 2 条/);
	assert.match(await surface(`document.querySelector('#daily').textContent`),/部分.*USD 0\.125/);
	const running = () => surface(`document.querySelector('#sessions b').textContent`);
	assert.match(await surface(`document.querySelector('#health').innerText`),/2 次请求/);
	assert.equal(await running(),'运行中 0');
	assert.ok(await surface(`document.querySelector('#queue').hidden && document.querySelector('#failed').hidden && !document.body.innerText.includes('占用')`));
	assert.equal(await evaluate(`document.querySelector('#session-count').textContent`),'0');
	assert.deepEqual(await surface(`Array.from(document.querySelectorAll('.share'),n=>n.textContent)`),['66%','34%']);
	assert.ok(await surface(`document.querySelector('#daily').scrollWidth <= document.querySelector('#daily').clientWidth && document.querySelector('#tool-pi').getBoundingClientRect().bottom <= innerHeight`));
	fs.writeFileSync(path.resolve(__dirname,'../.tmp/monitor-glass.png'),(await checkCorners()).toPNG());
	const press = async (id, hold) => {
		const point = await surface(`(() => { const r=document.getElementById('${id}').getBoundingClientRect(); return {x:Math.floor(r.x+8),y:Math.floor(r.y+8)} })()`);
		const {screen} = require('electron');
		const original = screen.getCursorScreenPoint, rect = hud.getBounds();
		const cursor = {x:rect.x+point.x,y:rect.y+point.y};
		const send = type => hud.webContents.sendInputEvent({...point,type,button:'left',clickCount:1,globalX:cursor.x,globalY:cursor.y});
		try {
			screen.getCursorScreenPoint = () => cursor;
			send('mouseMove');
			send('mouseDown');
			if (hold) {
				await delay(720);
				assert.deepEqual(hud.getBounds(),initial);
			}
			send('mouseUp');
			await delay(100);
		} finally { screen.getCursorScreenPoint = original; }
	};
	// Drive the actual pointer and window handlers without moving the user's system cursor.
	async function dragHeld() {
		const {screen} = require('electron');
		const original = screen.getCursorScreenPoint;
		const rect = hud.getBounds();
		const viewport = () => surface('[innerWidth,innerHeight]');
		const size = await viewport();
		const point = await surface(`(() => {const r=document.getElementById('handle').getBoundingClientRect();return {x:Math.floor(r.x+10),y:Math.floor(r.y+10)}})()`);
		let cursor = {x:rect.x+point.x,y:rect.y+point.y};
		const send = (type,dx=0,dy=0) => hud.webContents.sendInputEvent({type,button:'left',clickCount:1,
			x:point.x+dx,y:point.y+dy,globalX:cursor.x,globalY:cursor.y,modifiers:dx ? ['leftButtonDown'] : []});
		try {
			screen.getCursorScreenPoint = () => cursor;
			send('mouseMove');
			send('mouseDown');
			await delay(750);
			for (let i=1;i<=32;i++) {
				cursor = {x:cursor.x-5,y:cursor.y+3};
				send('mouseMove',-5,3);
				await delay(35);
				const moved = hud.getBounds();
				assert.ok(Math.abs(moved.width-rect.width)<=1 && Math.abs(moved.height-rect.height)<=1,`Frame grew at step ${i}`);
				assert.deepEqual(await viewport(),size,`Content resized at step ${i}`);
			}
			// The last renderer move crosses IPC before the native window catches up.
			const reached = () => hud.getBounds().x <= rect.x-150 && hud.getBounds().y >= rect.y+90;
			for (let i=0;i<20 && !reached();i++) await delay(25);
			assert.ok(reached(),`Held drag from ${JSON.stringify(rect)} reached ${JSON.stringify(hud.getBounds())}`);
			send('mouseUp');
			await delay(120);
			assert.deepEqual(await viewport(),size);
			await checkCorners();
			console.log('Held drag maintained viewport',size,'across 32 moves');
		} finally { screen.getCursorScreenPoint = original; }
	}
	for (const id of ['handle','total','mode','dock']) {
		await press(id,true);
		assert.deepEqual(hud.getBounds(), initial);
		assert.ok(hud.isVisible());
	}
	for (const id of ['handle','rate']) {
		await press(id,false);
		assert.deepEqual(hud.getBounds(),initial);
	}
	await dragHeld();
	for (const [index,mode] of [[2,'expanded'],[3,'strip'],[0,'tiny'],[1,'standard']]) {
		const before = hud.getBounds();
		await press('mode',false);
		assert.deepEqual(hud.getBounds(),before);
		assert.equal(await surface(`document.getElementById('modes').hidden`),false);
		await checkIcons('#modes button',['紧凑','简洁','详细','极简','悬停展开','任务栏抽屉']);
		if (mode==='tiny') fs.writeFileSync(path.resolve(__dirname,'../.tmp/monitor-mode-icons.png'),(await checkCorners()).toPNG());
		await press(`mode-${index}`,false);
		for (let i=0; i<40 && await surface('document.body.className') !== mode; i++) await delay(50);
		assert.equal(await surface('document.body.className'),mode);
		assert.ok(await surface('document.body.scrollWidth <= innerWidth && document.body.scrollHeight <= innerHeight'));
		assert.equal(await surface('!!document.body.dataset.glass'),mode !== 'strip');
		await checkCorners();
	}
	await surface(`document.getElementById('dock').click()`);
	for (let i=0;i<40 && await surface(`document.getElementById('restore').hidden`);i++) await delay(50);
	assert.ok(await surface(`(() => {
		const button = document.getElementById('restore');
		const {width,height} = button.getBoundingClientRect();
		return !button.innerText.trim() && !!button.querySelector('svg') && button.title.includes('展开浮窗') &&
			button.getAttribute('aria-label').includes('展开浮窗') && width >= 24 && width <= 32 && height === width;
	})()`));
	await checkCorners();
	await surface(`document.getElementById('restore').click()`);
	for (let i=0;i<40 && !await surface(`document.body.dataset.glass`);i++) await delay(50);
	assert.ok(await surface(`document.body.dataset.glass`));
	await checkCorners();
	console.log('Stationary holds, short clicks, four HUD sizes and native glass verified');
	const freeBounds = hud.getBounds();
	await surface(`document.getElementById('mode').click();document.getElementById('mode-5').click()`);
	async function until(check, message) {
		for (let i=0;i<100;i++) { if (await check()) return; await delay(30); }
		assert.fail(message);
	}
	const trigger = () => BrowserWindow.getAllWindows().find(w=>w!==hud && w!==win && w.isVisible());
	await until(()=>trigger() && !hud.isVisible(),'taskbar trigger visible alone');
	let pin = trigger();
	const pinUI = script=>pin.webContents.executeJavaScript(script);
	const display = desktopScreen.getDisplayMatching(freeBounds);
	const bottom = work.y+work.height;
	const reserved = display.bounds.y+display.bounds.height-bottom;
	const startPin = pin.getBounds();
	assert.equal(desktopScreen.getDisplayMatching(startPin).id,display.id);
	assert.ok(pin.isAlwaysOnTop() && !pin.isFocused());
	if (reserved>=32) assert.ok(startPin.y>=bottom-1 && startPin.y+startPin.height<=bottom+reserved+1,JSON.stringify(startPin));
	await until(()=>pinUI(`document.getElementById('taskbar').innerText.includes('2.3K')`),'taskbar usage populated');
	const pinState = () => pinUI(`['taskbar-label','taskbar-count'].map(id=>document.getElementById(id).textContent).join(' ')`);
	assert.equal(await pinState(),'运行中 0');
	assert.ok(await pinUI(`document.getElementById('taskbar').scrollWidth<=innerWidth && document.body.scrollHeight<=innerHeight`));
	fs.writeFileSync(path.resolve(__dirname,'../.tmp/monitor-taskbar.png'),(await pin.webContents.capturePage()).toPNG());
	const movePin = () => pin.webContents.sendInputEvent({type:'mouseMove',x:30,y:18});
	const leavePin = () => pin.webContents.sendInputEvent({type:'mouseLeave',x:-1,y:-1});
	movePin(); leavePin(); await delay(280);
	assert.ok(!hud.isVisible(),'crossing the taskbar does not pop the drawer');
	movePin();
	await until(()=>hud.isVisible(),'hover opens taskbar drawer');
	await waitHudClass('expanded');
	assert.ok(hud.isAlwaysOnTop() && !hud.isFocused() && hud.getBounds().y+hud.getBounds().height<=startPin.y+1);
	assert.deepEqual(pin.getBounds(),startPin);
	leavePin(); await delay(80); hoverAt(80,200); await delay(400);
	assert.ok(hud.isVisible(),'crossing between windows keeps the drawer open');
	assert.ok(await surface(`!!document.body.dataset.glass && document.getElementById('dock').hidden && !!document.getElementById('tool-pi')`));
	fs.writeFileSync(path.resolve(__dirname,'../.tmp/monitor-taskbar-drawer.png'),(await checkCorners()).toPNG());
	// The windows have independent event queues, so the next enter can arrive before the old leave.
	movePin(); leaveHud(); await delay(400);
	assert.ok(hud.isVisible(),'returning to the trigger keeps the drawer open');
	hoverAt(80,200); leavePin(); await delay(400);
	assert.ok(hud.isVisible(),'late leave from the trigger does not close the drawer');
	leaveHud(); await until(()=>!hud.isVisible(),'drawer hides when leaving both windows');
	const savedCursor = desktopScreen.getCursorScreenPoint;
	try {
		let cursor = {x:startPin.x+30,y:startPin.y+18};
		desktopScreen.getCursorScreenPoint = () => cursor;
		const sendPin = (type,dx=0)=>pin.webContents.sendInputEvent({type,x:30+dx,y:18,button:'left',clickCount:1,globalX:cursor.x,globalY:cursor.y,modifiers:dx?['leftButtonDown']:[]});
		movePin(); sendPin('mouseDown'); await delay(240);
		assert.ok(!hud.isVisible(),'holding the trigger inhibits hover');
		cursor = {x:cursor.x+62,y:cursor.y-96};
		sendPin('mouseMove',62);
		await until(()=>Math.abs(pin.getBounds().x-startPin.x-62)<=1,'horizontal drag follows the pointer');
		sendPin('mouseUp'); leavePin(); await delay(100);
		assert.equal(pin.getBounds().y,startPin.y);
		assert.equal(pin.getBounds().width,startPin.width);
		assert.ok(!hud.isVisible());
	} finally { desktopScreen.getCursorScreenPoint = savedCursor; }
	const dragged = pin.getBounds();
	const savedPin = JSON.parse(fs.readFileSync(path.join(root,'omp-see-monitor','history','desktop.json'),'utf8'));
	assert.equal(savedPin.hudMode,5);
	assert.ok(Math.abs(work.x+savedPin.taskbarPositions[display.id]*(work.width-dragged.width)-dragged.x)<2);
	pin.setAlwaysOnTop(false);
	await until(()=>pin.isAlwaysOnTop(),'taskbar recovers lost topmost state');
	pin.hide();
	await until(()=>pin.isVisible() && !pin.isFocused(),'unexpected hide restores the trigger without focus');
	const gone = once(pin.webContents,'render-process-gone');
	pin.webContents.forcefullyCrashRenderer();
	await gone;
	await until(async()=>!pin.webContents.isCrashed() && !pin.webContents.isLoading() && await pinState()==='运行中 0','taskbar redraws after renderer loss');
	for (const visible of [false,true]) {
		await click('#hud-switch');
		await until(()=>!!trigger() === visible && evaluate(`['hud-switch','toggle-hud'].every(id=>{
			const control=document.getElementById(id);
			return !control.disabled && control.getAttribute('aria-checked')==='${visible}';
		})`),`both HUD switches ready after setting visibility to ${visible}`);
		if (!visible) {
			require('electron').powerMonitor.emit('resume');
			await delay(100);
			assert.ok(!trigger() && !hud.isVisible(),'resume respects explicit disable');
		}
	}
	pin = trigger();
	await until(async()=>!pin.webContents.isLoading() && await pinState()==='运行中 0','re-enabled trigger shows live state');
	assert.ok(pin.isAlwaysOnTop() && !pin.isFocused());
	assert.deepEqual(pin.getBounds(),dragged);
	await click('[data-tab="settings"]'); await click('#edit-layout');
	await until(()=>evaluate(`document.getElementById('layout-dialog').open`),'layout opens');
	assert.ok(await evaluate(`document.getElementById('hud-mode').value==='5' && document.getElementById('taskbar-position').offsetWidth>0`));
	await evaluate(`document.getElementById('taskbar-position').value='250';document.getElementById('taskbar-position').dispatchEvent(new Event('input'))`);
	assert.equal(await evaluate(`document.getElementById('taskbar-percent').value`),'25%');
	fs.writeFileSync(path.resolve(__dirname,'../.tmp/monitor-taskbar-settings.png'),(await win.webContents.capturePage()).toPNG());
	await click('#save-layout');
	await until(()=>Math.abs(pin.getBounds().x-work.x-(work.width-startPin.width)*0.25)<2,'position slider applied');
	await pinUI(`document.getElementById('taskbar').click()`);
	await until(()=>hud.isVisible(),'click also opens taskbar drawer');
	hud.focus(); hud.webContents.sendInputEvent({type:'keyDown',keyCode:'Escape'}); hud.webContents.sendInputEvent({type:'keyUp',keyCode:'Escape'});
	await until(()=>!hud.isVisible() && pin.isVisible(),'Escape leaves the trigger visible');
	await pinUI(`document.getElementById('taskbar').click()`); await until(()=>hud.isVisible(),'reopen drawer');
	await surface(`document.getElementById('mode').click();document.getElementById('mode-1').click()`);
	await waitHudClass('standard');
	assert.deepEqual(hud.getBounds(),freeBounds,'free-floating position survives taskbar mode');
	assert.ok(!pin.isVisible());
	hud.setAlwaysOnTop(false);
	await until(()=>hud.isAlwaysOnTop(),'free HUD recovers lost topmost state');
	hud.hide();
	await until(()=>hud.isVisible() && !pin.isVisible(),'only the free HUD returns after a native hide');
	assert.deepEqual(hud.getBounds(),freeBounds);
	console.log('Taskbar anchoring, pointer crossing, drag, slider, Escape, original position and HUD recovery verified');
	await click('[data-tab="settings"]');
	await click('#add-rate');
	await evaluate(`document.querySelector('#rate-model').value='draft-model'`);
	await surface(`document.getElementById('daily').click()`);
	for (let i=0;i<40 && !await evaluate(`!!document.querySelector('#rate-dialog .pending-link')`);i++) await delay(50);
	assert.ok(await evaluate(`document.querySelector('#rate-dialog').open && document.querySelector('#rate-model').value==='draft-model'`));
	await click('.pending-link button');
	await click('#cancel-rate');
	await evaluate('new Promise(resolve=>requestAnimationFrame(()=>resolve(true)))');
	assert.equal(await evaluate('document.body.dataset.page'),'settings');
	await click('#edit-budget');
	await surface(`document.getElementById('sessions').click()`);
	for (let i=0;i<40 && !await evaluate(`!!document.querySelector('#budget-dialog .pending-link')`);i++) await delay(50);
	await click('#cancel-budget');
	for (let i=0;i<40 && await evaluate('document.body.dataset.page')!=='sessions';i++) await delay(50);
	assert.equal(await evaluate('document.body.dataset.page'),'sessions');
	for (const [id,page,period] of [['sessions','sessions','today'],['daily','stats','today'],['rolling','overview','24h']]) {
		await surface(`document.getElementById('${id}').click()`);
		const reached = () => evaluate(`document.body.dataset.page==='${page}' && ${selectedPeriod}==='${period}' && document.querySelector('#content').getAttribute('aria-busy')==='false'`);
		for (let i=0;i<80 && !await reached();i++) await delay(50);
		assert.ok(await reached(),id);
	}
	await click('#reset');
	for(let i=0;i<80 && !await evaluate(`!!document.querySelector('#interval-cost')`);i++) await delay(50);
	await click('#interval-cost');
	assert.ok(await evaluate(`document.body.dataset.page==='stats' && ${selectedPeriod}==='all'`));
	await click('#unpriced-models summary');
	const unpricedRows = () => evaluate(`document.querySelector('#unpriced-models[open] tbody')?.innerText`);
	await until(unpricedRows, 'unpriced models expand');
	const missingPrices = await unpricedRows();
	await click('#unpriced');
	assert.equal(await unpricedRows(), missingPrices);
	await click('#remove-filter-pricing');
	assert.equal(await unpricedRows(), missingPrices);
	await click('[data-tab="overview"]');
	console.log('HUD daily cost, share, usage and session shortcuts verified');
	await click('#hud-switch');
	for (let i=0; i<40 && floating[0].isVisible(); i++) await delay(50);
	assert.equal(floating[0].isVisible(), false);
	assert.equal(await evaluate('window.monitor.snapshot().then(s => s.hud)'), false);
	const settingsPath = path.join(root, 'omp-see-monitor', 'history', 'desktop.json');
	assert.equal(JSON.parse(fs.readFileSync(settingsPath, 'utf8')).hud, false);
	assert.match(await floating[0].webContents.executeJavaScript(`document.querySelector('#rate').title`), /近24小时 2,250/);
	assert.equal(await evaluate(`document.querySelector('#live [data-period="24h"] [title]').title`), '2,250');
	const checkPeriod = async (selector, expected, sum) => {
		await click(selector);
		for (let i=0; i<80 && await evaluate(`document.querySelector('#total')?.textContent`) !== sum; i++) await delay(50);
		assert.equal(await evaluate(`${selectedPeriod}`),expected);
		assert.equal(await evaluate(`document.querySelector('#total')?.textContent`),sum);
	};
	await checkPeriod('.periods [data-period="5h"]','5h','2.3K');
	assert.match(await evaluate("document.querySelector('.range-title').innerText"),/近 5 小时/);
	assert.match(await evaluate("document.querySelector('#live').innerText"),/450 Token\/分/);
	assert.equal(await evaluate("document.querySelector('#bucket').value"),'hour');
	await click('#model-trend summary');
	await until(()=>evaluate(`document.querySelectorAll('#model-trend tbody tr').length === 2`),'hourly model and source split');
	assert.deepEqual(await evaluate(`Array.from(document.querySelectorAll('#model-trend tbody tr'),r=>[r.cells[1].textContent,r.cells[2].textContent,r.cells[4].querySelector('[title]').title])`),[['sample','omp','1,475'],['sample','Pi','775']]);
	await evaluate("document.querySelector('#model-trend').scrollIntoView({block:'center'})");
	await evaluate('new Promise(resolve=>requestAnimationFrame(()=>requestAnimationFrame(()=>resolve(true))))');
	assert.ok(await evaluate(`(() => { const cell = document.querySelectorAll('#model-trend tbody tr')[1].cells[5];
		const rect = cell.getBoundingClientRect(); return cell.textContent.includes('USD 0.125') && rect.bottom <= innerHeight && rect.right <= innerWidth; })()`));
	fs.writeFileSync(path.resolve(__dirname,'../.tmp/monitor-models.png'),(await win.webContents.capturePage()).toPNG());
	await click('#model-trend summary');
	await until(()=>evaluate("!document.querySelector('#model-trend').open"),'model report collapses');
	await evaluate('document.querySelector("#query").scrollIntoView()');
	await checkPeriod('#live [data-period="24h"]','24h','2.3K');
	assert.equal(await evaluate(`document.querySelector('#bucket').value`),'hour');
	assert.match(await evaluate(`document.querySelector('.range-title').innerText`),/近 24 小时/);
	const checkNavigation = async () => assert.ok(await evaluate(`document.documentElement.scrollWidth <= innerWidth && [...document.querySelectorAll('[data-tab]')].every(tab=>tab.offsetWidth && tab.scrollWidth<=tab.clientWidth && tab.getBoundingClientRect().bottom<=innerHeight)`));
	await checkNavigation();
	fs.writeFileSync(path.resolve(__dirname,'../.tmp/monitor-day.png'),(await win.webContents.capturePage()).toPNG());
	await checkCalendar(false);
	for (let i=0;i<60 && !await evaluate(`!!document.querySelector('#total')`);i++) await delay(50);
	await checkPeriod('.periods [data-period="all"]','all','9.5K');
	const trend = key => evaluate(`(() => {
		const plot=document.querySelector('.trend-plot');
		plot.dispatchEvent(new KeyboardEvent('keydown',{key:${JSON.stringify(key)}}));
		return [plot.getAttribute('aria-valuetext'),[...plot.querySelectorAll('rect')].indexOf(plot.querySelector('.current'))];
	})()`);
	const [oldest, firstIndex] = await trend('Home');
	assert.match(oldest,/已知 Token 450/);
	assert.equal(firstIndex,0);
	assert.match((await trend('ArrowRight'))[0],/已知 Token 750/);
	assert.match((await trend('End'))[0],/已知 Token 2,250/);
	assert.match(await evaluate('document.querySelector(".trend-plot").closest(".timeline").querySelector(".readout").textContent'), /已知 Token 2\.3K/);
	fs.writeFileSync(path.resolve(__dirname, "../.tmp/monitor-overview.png"), (await win.webContents.capturePage()).toPNG());
	const capture = async name => {
		await evaluate('new Promise(resolve=>requestAnimationFrame(()=>requestAnimationFrame(()=>resolve(true))))');
		assert.ok(await evaluate('document.documentElement.scrollWidth <= innerWidth'));
		fs.writeFileSync(path.resolve(__dirname,`../.tmp/monitor-${name}.png`),(await win.webContents.capturePage()).toPNG());
	};
	await click('[data-tab="activity"]');
	assert.ok(await evaluate(`document.querySelectorAll('.hour-map button').length > 0`));
	await capture('heatmap');
	const heatKey = key => evaluate(`document.activeElement.dispatchEvent(new KeyboardEvent('keydown',{key:'${key}',bubbles:true}))`);
	await click('#activity-zoom');
	assert.ok(await evaluate(`document.querySelector('.heatmap button').offsetWidth >= 32 && document.querySelector('.hour-map button').offsetHeight >= 32 && document.documentElement.scrollWidth <= innerWidth`));
	await click('#activity-zoom');
	await evaluate(`document.querySelector('.hour-map button').focus()`);
	await heatKey('ArrowRight');
	assert.ok(await evaluate(`document.activeElement === document.querySelectorAll('.hour-map button')[1] || document.querySelectorAll('.hour-map button').length === 1`));
	await heatKey('End');
	assert.ok(await evaluate(`document.activeElement === Array.from(document.querySelectorAll('.hour-map button')).at(-1)`));
	await heatKey('Home');
	assert.ok(await evaluate(`document.activeElement === document.querySelector('.hour-map button')`));
	assert.ok(await evaluate(`(() => {
		const readout = document.querySelector('.hour-heatmap .readout');
		const original = readout.textContent;
		document.querySelector('.hour-map span.heat-cell').dispatchEvent(new PointerEvent('pointerenter'));
		const preview = readout.textContent;
		document.querySelector('.hour-map').dispatchEvent(new PointerEvent('pointerleave'));
		return preview !== original && readout.textContent === original && readout.title === document.activeElement.title;
	})()`));
	await evaluate('document.activeElement.click()');
	assert.ok(await evaluate(`document.querySelector('#day-dialog[open] [data-event]') !== null`));
	await evaluate(`new Promise(resolve => {
		document.querySelector('#day-dialog').addEventListener('close',()=>resolve(true),{once:true});
		document.querySelector('#close-day').click();
		document.querySelector('.heatmap button').click();
	})`);
	assert.ok(await evaluate(`document.querySelector('#day-dialog[open] [data-event]') !== null`));
	await click('#close-day');
	await evaluate(`document.querySelector('.heatmap button').focus()`);
	await heatKey('End');
	assert.ok(await evaluate(`document.activeElement === Array.from(document.querySelectorAll('.heatmap button')).at(-1) && document.querySelectorAll('.heatmap button[tabindex="0"]').length===1`));
	await heatKey('ArrowUp');
	assert.ok(await evaluate(`document.activeElement === (Array.from(document.querySelectorAll('.heatmap button')).at(-2) ?? document.querySelector('.heatmap button'))`));
	await click('[data-tab="overview"]');
	await click('#edit-dashboard');
	await capture('dashboard-layout');
	await click('#dashboard-items input[value="live"]');
	await click('#dashboard-items input[value="costs"]');
	await click('#dashboard-items [aria-label="上移分组明细"]');
	await click('#save-dashboard');
	assert.equal(await evaluate('document.querySelector("#live")?.offsetHeight || 0'),0);
	assert.ok(await evaluate(`!!document.querySelector('table[aria-label="费用明细"]') && document.querySelector('#groupBy').compareDocumentPosition(document.querySelector('#bucket'))===Node.DOCUMENT_POSITION_FOLLOWING`));
	await capture('custom-overview');
	await click('[data-group="omp"]');
	await capture('sessions');
	await click('[data-session]');
	await capture('session-dialog');
	await click('#session-dialog [data-event]');
	await capture('event-dialog');
	assert.equal(await evaluate('document.querySelector("#event-dialog").open'), true);
	await evaluate('document.querySelector("#event-dialog").close();document.querySelector("#session-dialog").close()');
	assert.equal(await evaluate('document.querySelector("#filter-tool").value'), 'omp');
	win.setSize(800, 600);
	await click('[data-tab="stats"]');
	await evaluate('new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(() => resolve(true))))');
	assert.equal(await evaluate('document.documentElement.scrollWidth <= innerWidth'), true);
	await checkNavigation();
	assert.equal(await evaluate(`document.querySelector('nav [aria-current="page"]').dataset.tab`),'stats');
	fs.writeFileSync(path.resolve(__dirname, "../.tmp/monitor-small.png"), (await win.webContents.capturePage()).toPNG());
	console.log("Native samples, usage coverage, total, privacy, event drilldown and compact layout verified");
	assert.match(await evaluate(`document.querySelector('#equivalent-coverage').textContent`),/0 \/ 7 条/);
	await evaluate(`document.querySelector('#equivalent-mode').value='latest';document.querySelector('#equivalent-mode').dispatchEvent(new Event('change'))`);
	assert.equal(await evaluate(`document.querySelector('#equivalent-mode').value`),'latest');
	assert.equal(await evaluate(`document.querySelector('#equivalent-total').textContent`),'—');
	await evaluate(`document.querySelector('.equivalent-costs').scrollIntoView({block:'center'})`);
	await capture('equivalent');
	await click('#toggle-scenarios');
	const input = (id,value) => evaluate(`(() => { const field=document.getElementById(${JSON.stringify(id)});field.value=${JSON.stringify(value)};field.dispatchEvent(new Event(field.tagName==='SELECT'?'change':'input',{bubbles:true})); })()`);
	for (const key of ['input','cacheRead','cacheWrite','output']) await input(`scenario-${key}`,'1000');
	assert.match(await read(), /模拟总额 USD 6\.13/);
	assert.equal(await evaluate(`document.querySelector('#scenario-result p:nth-child(2) span').title`),'USD 6.125');
	await input('subscription-price','3.0625');
	assert.match(await read(), /没有符合条件的用量/);
	await input('subscription-mode','simulated');
	assert.match(await read(), /回本倍数 2 倍/);
	await input('subscription-currency','CNY');
	assert.equal(await evaluate('document.querySelector("#subscription-price").value'),'');
	await input('subscription-price','12');
	await input('subscription-currency','usd');
	assert.equal(await evaluate('document.querySelector("#subscription-price").value'),'3.0625');
	assert.match(await read(), /回本倍数 2 倍/);
	await capture('scenarios');
	await evaluate('document.querySelector("#subscription-result").scrollIntoView({block:"center"})');
	await capture('return');
	await click('#scenario-result summary');
	for(let i=0;i<30 && !await evaluate('!!document.querySelector("#scenario-result [data-event]")');i++) await delay(50);
	await click('#scenario-result [data-event]');
	assert.ok(await evaluate('document.querySelector("#event-dialog").open'));
	await click('#close-event');
	await click('[data-tab="reports"]');
	await click('.periods [data-period="week"]');
	assert.equal(await evaluate('localStorage.getItem("monitorPeriod")'),'week');
	await click('.periods [data-period="all"]');
	for (let i=0;i<80 && !await evaluate(`!!document.querySelector('#open-digests')`);i++) await delay(50);
	await click('#open-digests');
	for (let i=0;i<60 && !await evaluate('!!document.querySelector("#digest-kind")');i++) await delay(50);
	const digestTotal = () => evaluate('document.querySelector("#digest-total").innerText');
	assert.equal(await digestTotal(),'2K');
	await capture('digests');
	const archive = await evaluate('window.monitor.digests()');
	assert.doesNotMatch(JSON.stringify(archive),/DO_NOT_FORWARD|example|session-|fixture|private|model/i);
	for (const kind of ['week','month','day']) {
		await input('digest-kind',kind);
		const expected = archive.find(row=>row.kind===kind);
		const exact = await evaluate('document.querySelector("#digest-total [title]")?.title');
		assert.equal(exact ?? await digestTotal(), expected.total?.toLocaleString('zh-CN') ?? '—');
	}
	await input('digest-kind','week');
	await input('digest-format','csv');
	const reportChoice = () => evaluate(`Array.from(document.querySelectorAll('#digest-content select'),s=>s.selectedOptions[0].text)`);
	const weekly = await reportChoice();
	await click('#close-digests');
	await click('#open-digests');
	for (let i=0;i<60 && !await evaluate('!!document.querySelector("#digest-kind")');i++) await delay(50);
	assert.deepEqual(await reportChoice(),weekly);
	await click('#refresh-digests');
	for (let i=0;i<60 && !await evaluate('document.querySelector("#digest-message").innerText === "已刷新"');i++) await delay(50);
	assert.equal(await evaluate('document.querySelector("#digest-message").innerText'),'已刷新');
	assert.deepEqual(await reportChoice(),weekly);
	await click('#close-digests');
	await click('[data-tab="settings"]');
	await capture('settings');
	const checkDialog = async (id,name=id) => {
		const check = `(() => { const dialog=document.getElementById('${id}'); return dialog.open && dialog.scrollWidth<=dialog.clientWidth &&
			[...dialog.querySelectorAll('select,input,button')].every(e=>!e.offsetWidth || (e.getBoundingClientRect().right<=dialog.getBoundingClientRect().right+1 && e.getBoundingClientRect().left>=dialog.getBoundingClientRect().left-1)); })()`;
		for (let i=0;i<40 && !await evaluate(check);i++) await delay(50);
		assert.ok(await evaluate(check),id);
		await capture(name);
	};
	await click('#edit-layout');
	await checkDialog('layout-dialog');
	await click('#cancel-layout');
	await click('#edit-budget');
	await checkDialog('budget-dialog');
	await input('spike','1');
	await input('perMinute','1');
	await click('#save-budget');
	assert.equal(await evaluate('document.activeElement.id'), 'spike');
	await input('spike','2');
	assert.ok(await evaluate(`document.activeElement.id==='spike' && document.querySelector('#perMinute[aria-invalid="true"]')?.getAttribute('aria-describedby')==='budget-error'`));
	await click('#budget-fix');
	assert.equal(await evaluate('document.activeElement.id'), 'perMinute');
	await input('perMinute','20');
	assert.ok(await evaluate(`document.querySelector('#budget-fix').hidden && !document.querySelector('#budget-error').textContent`));
	await click('#cancel-budget');
	await click('#add-rate');
	await checkDialog('rate-dialog');
	await click('#cancel-rate');
	for (const page of ['errors','evaluation','budget','reports']) {
		await click(`[data-tab="${page}"]`);
		await capture(page);
	}
	await click('[data-tab="stats"]');
	console.log('Dashboard ordering, cost simulation, subscription return and automatic reports verified');
	await click('#reset');
	const sessions = path.join(root,'.pi','agent','sessions');
	const append = (id, session = 6, time = Date.now()) => fs.appendFileSync(path.join(sessions,`${session}.jsonl`),
		JSON.stringify({type:'message',id,timestamp:new Date(time).toISOString(),message:{role:'assistant',usage:{input:4,output:6}}})+'\n');
	async function total(expected) {
		const value = () => evaluate('document.querySelector("#total [title]")?.title');
		for (let i=0; i<80 && await value() !== expected; i++) await delay(100);
		assert.equal(await value(),expected);
	}
	const notices = evaluate(`(() => {
		const {promise,resolve} = Promise.withResolvers();
		let changes = 0;
		window.monitor.onChange(() => { if (++changes === 2) resolve(changes); });
		return promise;
	})()`);
	append('added-after-cursor-loss');
	await total('9,460');
	await click('[data-tab="activity"]');
	const focusedHour = await evaluate(`(() => {
		const buttons = document.querySelectorAll('.hour-map button');
		const cell = buttons[buttons.length-1];
		cell.focus();
		return cell.id;
	})()`);
	const replaced = evaluate(`new Promise((resolve,reject)=>{
		const cell=document.activeElement;
		const timeout=setTimeout(()=>reject(new Error('No heatmap update')),8000);
		const observer=new MutationObserver(()=>{
			if (cell.isConnected) return;
			observer.disconnect(); clearTimeout(timeout);
			resolve([document.activeElement.id,document.querySelectorAll('.hour-map button[tabindex="0"]').length]);
		});
		observer.observe(document.getElementById('content'),{childList:true});
	})`);
	append('added-incrementally');
	assert.deepEqual(await replaced,[focusedHour,1]);
	await heatKey('Home');
	assert.ok(await evaluate(`document.activeElement === document.querySelector('.hour-map button') && document.querySelectorAll('.hour-map button[tabindex="0"]').length === 1`));
	await click('[data-tab="stats"]');
	await total('9,470');
	assert.equal(await notices, 2);
	async function search(text, expected) {
		await evaluate(`(() => { const input = document.querySelector('#search'); input.value = ${JSON.stringify(text)};
			input.dispatchEvent(new KeyboardEvent('keydown',{key:'Enter'})); })()`);
		await total(expected);
	}
	await search('added-','20');
	await search('ADDED-INCREMENTALLY','10');
	await search('added-','20');
	await search('added-after','10');
	const restoredSearch = await evaluate(`(() => {
		const field = document.getElementById('search');
		field.value = 'session-6';
		field.dispatchEvent(new Event('input'));
		document.querySelector('[data-group="pi"]').click();
		document.getElementById('return-group').click();
		return [field.value, document.querySelector('#total [title]').title];
	})()`);
	assert.deepEqual(restoredSearch,['session-6','2,270']);
	await evaluate(`document.dispatchEvent(new KeyboardEvent('keydown',{key:'f',ctrlKey:true}))`);
	assert.ok(await evaluate(`document.activeElement.id==='search' && document.activeElement.selectionEnd===9`));
	await evaluate(`document.activeElement.dispatchEvent(new KeyboardEvent('keydown',{key:'Escape'}))`);
	await total('9,470');
	const loaded = once(win.webContents,'did-finish-load');
	win.reload();
	await loaded;
	await total('9,470');
	assert.equal(await autoEnabled(),false);
	await click('#auto-prices');
	console.log('Cursor recovery and live incremental totals verified');
	const minimized = once(win,'minimize');
	win.minimize();
	await minimized;
	append('while-minimized');
	for (let i=0; i<60 && await evaluate('window.monitor.snapshot().then(s=>s.total)') !== 9480; i++) await delay(100);
	assert.equal(await evaluate('window.monitor.snapshot().then(s=>s.total)'),9480);
	assert.equal(await evaluate('document.querySelector("#total [title]").title'),'9,470');
	win.restore();
	await total('9,480');
	console.log('Minimized collection and restored totals verified');
	assert.ok(win.isVisible() && !win.isMinimized());
	const choose = (id,value) => evaluate(`(() => {
		const select = document.getElementById(${JSON.stringify(id)});
		select.value = ${JSON.stringify(value)};
		select.dispatchEvent(new Event('change'));
	})()`);
	assert.equal(await evaluate('window.monitor.events(undefined, [], () => {})'),false);
	assert.equal(await evaluate('window.monitor.session("pi", "default", 1)'),false);
	assert.equal(await evaluate('window.monitor.events(1, [{from:0,to:1,extra:true}], () => {})'),false);
	await choose('preset','lastMonth');
	assert.equal(await evaluate('localStorage.getItem("monitorPeriod")'),'lastMonth');
	assert.equal(await evaluate(selectedPeriod),undefined);
	await click('.periods [data-period="custom"]');
	assert.ok(await evaluate(`document.querySelector('#from').getClientRects().length && document.querySelector('#to').getClientRects().length && document.querySelector('.periods [aria-pressed="true"]').dataset.period === 'custom'`));
	await choose('from','2000-01-02');
	await choose('to','2000-01-01');
	assert.match(await read(), /结束日期不能早于开始日期/);
	const dates = () => evaluate(`['from','to'].map(id=>document.getElementById(id).value)`);
	await click('.periods [data-period="custom"]');
	assert.deepEqual(await dates(),['2000-01-02','2000-01-01']);
	assert.equal(await evaluate('document.activeElement.id'),'to');
	await click('#swap-dates');
	assert.deepEqual(await dates(),['2000-01-01','2000-01-02']);
	await choose('to','2000-01-01');
	for (let i=0;i<40 && !(await read()).includes('没有符合条件的事件');i++) await delay(50);
	assert.match(await read(),/没有符合条件的事件/);
	await choose('from','');
	await click('.periods [data-period="custom"]');
	assert.deepEqual(await dates(),['','2000-01-01']);
	assert.equal(await evaluate('document.activeElement.id'),'from');
	await click('.periods [data-period="today"]');
	await click('.periods [data-period="custom"]');
	assert.deepEqual(await dates(),['2000-01-01','2000-01-01']);
	// Both older uses belong to today's session. Its full view must recover the deferred one.
	for (const id of ['prior-a','prior-b']) fs.appendFileSync(path.join(sessions,'6.jsonl'),
		JSON.stringify({type:'message',id,timestamp:new Date(now - 2*86400000 + 1000).toISOString(),
			message:{role:'assistant',usage:{input:0,output:0}}})+'\n');
	const knownCount = () => evaluate('window.monitor.snapshot().then(s => s.known)');
	for (let i=0;i<60 && await knownCount()!==19;i++) await delay(100);
	assert.equal(await knownCount(),19);
	await click('.periods [data-period="today"]');
	assert.ok(await evaluate(`document.querySelector('#dates').hidden`));
	await total('2,280');
	await choose('compare','previous');
	await total('2,280');
	assert.match(await read(),/上一周期[\s\S]*2K/);
	await click('[data-tab="stats"]');
	await choose('change-unit','');
	assert.equal(await evaluate(`document.querySelector('#change-unit').closest('section').querySelector('dd').innerText`), '+330');
	await click('table[aria-label="消耗变化归因"] tbody button');
	assert.ok(await evaluate('document.querySelector("#day-dialog").open && !!document.querySelector("#day-body [data-event]")'));
	assert.ok(await evaluate(`document.querySelector('#day-body h2').innerText.includes('已知 Token') && document.querySelector('#day-body th:nth-child(2)').innerText.includes('Token')`));
	await click('#day-body .period-links button:last-child');
	assert.ok(await evaluate(`document.activeElement.matches('#day-body h2') && document.activeElement.innerText.includes('对比期')`));
	await click('#close-day');
	await click('.periods [data-period="yesterday"]');
	await click('.periods [data-period="30d"]');
	assert.equal(await evaluate(`${selectedPeriod}`),'30d');
	await click('.periods [data-period="7d"]');
	await click('.periods [data-period="today"]');
	await total('2,280');
	const restored = once(win.webContents,'did-finish-load');
	win.reload();
	await restored;
	await total('2,280');
	assert.equal(await autoEnabled(),true);
	console.log('Automatic public price defaults and saved off/on choices verified');
	assert.equal(await evaluate(selectedPeriod),'today');
	assert.ok(await evaluate(`!!document.querySelector('table[aria-label="费用明细"]') && !document.querySelector('#live')`));
	await click('#edit-dashboard');
	await click('#default-dashboard');
	await click('#save-dashboard');
	assert.ok(await evaluate(`!!document.querySelector('#live') && !document.querySelector('table[aria-label="费用明细"]')`));
	await capture('compact-overview');
	assert.ok(await evaluate(`(() => {
		const live = document.querySelector('#live').getBoundingClientRect();
		const summary = document.querySelector('.usage-summary').getBoundingClientRect();
		if (live.left < summary.right && live.top < summary.bottom) return false;
		const ticks = [...document.querySelectorAll('.trend-chart .scale span')].map(t => t.getBoundingClientRect());
		return ticks.every((tick,i) => tick.right <= innerWidth && (!i || ticks[i-1].right <= tick.left));
	})()`));
	const outsideToday = evaluate(`new Promise((resolve, reject) => {
		const total = document.querySelector('#total');
		const group = document.querySelector('[data-group="pi"]');
		const timeout = setTimeout(() => reject(new Error('No update for the older session')), 8000);
		let done = false;
		window.monitor.onChange(async () => {
			if (done || (await window.monitor.snapshot()).total !== 9490) return;
			done = true;
			// The page subscribed first. Queue a second snapshot behind its events request.
			await window.monitor.snapshot();
			clearTimeout(timeout);
			resolve(total?.isConnected && group?.isConnected);
		});
	})`);
	assert.equal(await evaluate('document.querySelector("#total [title]").title'),'2,280');
	append('outside-today', 0, now - 6 * 86400000);
	assert.equal(await outsideToday, true, 'An unrelated session replaced the current statistics');
	assert.equal(await evaluate('document.querySelector("#total [title]").title'),'2,280');
	append('inside-today');
	await total('2,290');
	await click('[data-group="pi"]');
	await click('[data-session="session-6"]');
	const ids = () => evaluate('Array.from(document.querySelectorAll("#session-body [data-event]"),node=>node.dataset.event)');
	const todayIds = await ids();
	assert.ok(todayIds.includes('inside-today') && !todayIds.includes('session'));
	await click('#session-scope');
	for (let i=0;i<60 && !(await ids()).includes('prior-b');i++) await delay(50);
	assert.deepEqual(await ids(),['session','prior-a','prior-b',...todayIds]);
	await evaluate('document.querySelector(".session-flow").scrollIntoView({block:"center"})');
	assert.ok(await evaluate('document.querySelectorAll(".flow-slot input:checked").length===1 && document.querySelector(".flow-details").innerText.includes("已知 Token")'));
	await click('.flow-slot input');
	await click('.flow-open');
	assert.ok(await evaluate('document.querySelector("#event-dialog").open'));
	await click('#close-event');
	await capture('session-flow');
	const interval = () => evaluate('document.querySelector(".flow-details").innerText');
	const selectedInterval = await interval();
	await click('#session-scope');
	assert.deepEqual(await ids(),todayIds);
	await click('#session-scope');
	for (let i=0;i<60 && !(await ids()).includes('prior-b');i++) await delay(50);
	assert.deepEqual(await ids(),['session','prior-a','prior-b',...todayIds]);
	assert.equal(await interval(),selectedInterval);
	await click('#close-session');
	await click('[data-tab="overview"]');
	await click('#reset');
	await total('9,500');
	assert.equal(await evaluate(selectedPeriod),'all');
	console.log('Period restore, comparison, quick changes, live update and reset verified');

	const logs = Array.from({length:65}, (_, i) => `burst-${i}`);
	for (const id of logs) {
		fs.writeFileSync(path.join(sessions, `${id}.jsonl`),
			JSON.stringify({type:'session', id, timestamp:new Date(now).toISOString(), cwd:'D:/example'}) + '\n');
		append(`seed-${id}`, id);
	}
	await total('10,150');
	// A pending render can advance the DOM while a snapshot is in flight. Read the
	// display first so a completed round is always checked against a subsequent snapshot.
	const state = () => evaluate(`(async () => {
		const displayed = document.querySelector('#total [title]').title;
		const {status, known, total} = await window.monitor.snapshot();
		return {status, known, total, displayed};
	})()`);
	const seeded = {status:'active', known:86, total:10150, displayed:'10,150'};
	assert.deepEqual(await state(), seeded);
	await ensurePanelVisible();
	// Drain creation notifications, then anchor both rounds to a fresh three-second sweep interval.
	await delay(350);
	await evaluate(`document.querySelector('#check-history').click()`);
	await until(()=>evaluate(`document.querySelector('#notice').textContent.includes('已核对所有可读取的历史记录')`),'manual history check finished');
	assert.deepEqual(await state(),seeded);
	const deadline = performance.now() + 2500;
	await delay(350);
	assert.deepEqual(await state(), seeded);
	for (const [size, known, tokens, displayed] of [[64,150,10790,'10,790'], [65,215,11440,'11,440']]) {
		for (let i = 0; i < size; i++) append(`round-${size}-${i}`, logs[i]);
		let current = await state();
		while (current.displayed !== displayed && performance.now() < deadline) {
			if (win.isMinimized()) await ensurePanelVisible();
			await delay(50);
			current = await state();
		}
		assert.ok(win.isVisible() && !win.isMinimized(), 'Live updates require a visible desktop window');
		assert.deepEqual(current, {status:'active', known, total:tokens, displayed},
			`${size} concurrent appends, expected ${known} records and ${tokens} tokens, observed ${JSON.stringify(current)}`);
		assert.ok(performance.now() < deadline, `Late desktop update for ${size} concurrent appends`);
	}
	console.log('Live desktop totals and known usage verified for 64 and 65 concurrent appends');
	await click('[data-tab="budget"]');
	for (let i=0; i<60 && !await evaluate('!!document.querySelector("#content .budget-edit")'); i++) await delay(50);
	assert.ok(await evaluate('!!document.querySelector("#content .budget-edit")'), 'Budget range did not finish loading');
	await click('#content .budget-edit');
	await evaluate('document.querySelector("#perMinute").value=2');
	await click('#save-budget');
	await click('[data-tab="overview"]');
	for (let i=0; i<50 && !/单会话 60 秒内/.test(await read()); i++) await delay(100);
	assert.match(await read(), /单会话 60 秒内/);
	assert.equal(await evaluate('document.querySelector("#live").hidden'), false);
	console.log('Live session alert and updated policy verified');
	await click('#reset');
	await total('11,440');
	await click('#session-count button');
	assert.equal(await evaluate(`document.querySelectorAll('#content [data-session]').length`),0);
	await click('#toggle-records');
	const sessionPager = '.session-list .pager';
	assert.ok(await evaluate(`(() => {
		const list = document.querySelector('.session-list .list');
		const grid = list.querySelector('.scroll');
		window.scrollBy(0, list.getBoundingClientRect().top - innerHeight + 80);
		grid.dispatchEvent(new WheelEvent('wheel', {deltaY:120, bubbles:true, cancelable:true}));
		if (grid.scrollTop || list.getBoundingClientRect().bottom > innerHeight + 1) return false;
		grid.scrollTop = grid.scrollHeight / 2;
		const header = grid.querySelector('thead').getBoundingClientRect();
		return grid.scrollTop > 0 && Math.abs(header.top - grid.getBoundingClientRect().top) < 1
			&& list.querySelector('.pager').getBoundingClientRect().bottom <= innerHeight;
	})()`),'long session table keeps its column names and page controls in view');
	await click(`${sessionPager} [data-page="last"]`);
	await click('.periods [data-period="all"]');
	assert.equal(await evaluate(`document.querySelector('.session-list .scroll').scrollTop`),0);
	assert.ok(await evaluate(`document.querySelector('${sessionPager} [data-page="next"]').disabled`));
	assert.match(await evaluate(`document.querySelector('${sessionPager}').textContent`), /–([\d,]+) 条，共 \1 条/);
	await click(`${sessionPager} [data-page="first"]`);
	assert.ok(await evaluate(`document.querySelector('${sessionPager} [data-page="previous"]').disabled && document.activeElement.matches('.session-list .scroll')`));
	// Only the most recently updated page is visible. Appends can share a timestamp.
	// Use a two-digit suffix so searching for this ID matches only one session.
	const visibleBurst = await evaluate(`Array.from(document.querySelectorAll('#content [data-session^="burst-"]'),node=>node.dataset.session).find(id=>id.length===8)`);
	assert.ok(logs.includes(visibleBurst));
	const matchingSessions = () => evaluate(`document.querySelectorAll('#content [data-session="${visibleBurst}"]').length`);
	assert.equal(await matchingSessions(),1);
	const sessionFile = path.join(sessions,`${visibleBurst}.jsonl`);
	const marker = (id,type) => fs.appendFileSync(sessionFile,JSON.stringify({type,id,timestamp:new Date().toISOString(),message:{role:'user'}})+'\n');
	const filterSessions = text => evaluate(`(() => {
		const field = document.getElementById('search');
		field.value = ${JSON.stringify(text)};
		field.dispatchEvent(new KeyboardEvent('keydown',{key:'Enter'}));
	})()`);
	await filterSessions('no-such-burst-session');
	assert.ok(await evaluate(`!!document.querySelector('#empty-search') && !document.querySelector('#content .list')`));
	await filterSessions(visibleBurst);
	await evaluate(`document.querySelector('#content [data-session="${visibleBurst}"]').focus()`);
	await click(`#content [data-session="${visibleBurst}"]`);
	marker('closed-session','session_shutdown');
	for (let i=0;i<80 && await matchingSessions();i++) await delay(100);
	assert.equal(await matchingSessions(),0);
	await click('#close-session');
	await until(()=>evaluate(`document.activeElement.id==='toggle-exited'`),'return to hidden session control');
	assert.match(await evaluate(`document.querySelector('.session-list').innerText`),/均已退出/);
	await click('#toggle-exited');
	assert.equal(await matchingSessions(),1);
	await click('#toggle-exited');
	assert.equal(await matchingSessions(),0);
	marker('reopened-session','message');
	for (let i=0;i<80 && !await matchingSessions();i++) await delay(100);
	assert.equal(await matchingSessions(),1);
	assert.equal(await evaluate('document.activeElement.dataset.session'),visibleBurst);
	await filterSessions('');
	await click('[data-tab="overview"]');
	await total('11,440');
	console.log('Exit, historical visibility and resume verified');
	const prompts = [['omp','review-a',new Date(now).setHours(0,0,0,0)-1],['omp','review-b',now],['pi','review-c',now]];
	const promptPath = (tool,id) => path.join(root,`.${tool}`,'agent','sessions',`${id}.jsonl`);
	for (const [tool,id,timestamp] of prompts) {
		const question = {type:'message',id:'question',timestamp,message:{role:'assistant',stopReason:'toolUse',
			content:[{type:'toolCall',name:'ask',id:'q1'},{type:'toolCall',name:'ask',id:'q2'}]}};
		fs.writeFileSync(promptPath(tool,id),[{type:'session',id,timestamp},question].map(row=>JSON.stringify(row)+'\n').join(''));
	}
	await click('#hud-switch');
	for (let i=0;i<60 && !hud.isVisible();i++) await delay(50);
	assert.ok(hud.isVisible());
	assert.notEqual(require('electron').screen.getDisplayMatching(hud.getBounds()).id,require('electron').screen.getPrimaryDisplay().id);
	async function waitForCounts(omp,pi) {
		const counts = () => surface(`Array.from(document.querySelectorAll('#queue-omp,#queue-pi,#waiting:not([hidden])'),e=>e.textContent).sort().join('/')`);
		const target = [omp && `omp ${omp}`,pi && `Pi ${pi}`,omp+pi && `待处理会话 ${omp+pi}`].filter(Boolean).sort().join('/');
		for (let i=0;i<90 && await counts()!==target;i++) await delay(100);
		assert.equal(await counts(),target);
	}
	async function ensurePanelVisible() {
		if (win.isMinimized()) {
			const restored = once(win,'restore');
			win.restore();
			await restored;
		}
		const {screen} = require('electron');
		assert.notEqual(screen.getDisplayMatching(win.getBounds()).id,screen.getPrimaryDisplay().id);
		assert.ok(win.isVisible() && !win.isMinimized());
	}
	async function checkPending(tool,expected,status='待处理') {
		const matching = () => evaluate(`document.body.dataset.page==='sessions' && ${selectedPeriod}==='all' &&
			document.querySelector('#filter-tool').value==='${tool}' && document.querySelector('#selection').textContent.includes('${status}') &&
			document.querySelector('#content').getAttribute('aria-busy')==='false' && Array.from(document.querySelectorAll('#content [data-session]'),e=>e.dataset.session).sort().join(',')`);
		// Unwatched PID and Hook files go through a 3 s sweep and a separate 2 s panel poll.
		for (let i=0;i<160 && await matching()!==expected;i++) {
			if (win.isMinimized()) await ensurePanelVisible();
			await delay(50);
		}
		const actual = await matching();
		if (actual !== expected) console.error('Pending view',tool,status,win.isVisible(),win.isMinimized(),await evaluate(`window.monitor.snapshot().then(s=>[s.status,s.revision,s.uncertain,document.visibilityState,document.body.dataset.state,document.querySelector('#content h2')?.textContent,document.querySelector('#filter-tool').options.length])`),await surface(`document.getElementById('waiting').textContent`));
		assert.equal(actual,expected);
	}
	const checkColumns = async () => {
		const positions = await surface(`Array.from(document.querySelectorAll('#rows .tool'),row=>Array.from(row.querySelectorAll(':scope > span,:scope > strong'),cell=>cell.getBoundingClientRect().right))`);
		assert.ok(positions.length>=2 && positions[0].length>=2);
		for (const row of positions) assert.deepEqual(row,positions[0],'tool columns share the same right edges');
		return positions[0];
	};
	await waitForCounts(2,1);
	await checkColumns();
	const queueOrder = () => surface(`Array.from(document.querySelectorAll('#queue button:enabled'),e=>e.id)`);
	assert.deepEqual(await queueOrder(),['queue-omp','queue-pi']);
	assert.ok(await surface(`Array.from(document.querySelectorAll('#queue button,.tool,#waiting')).every(e=>e.scrollWidth<=e.clientWidth && e.getBoundingClientRect().bottom<=innerHeight)`));
	const metricPositions = () => surface(`['today','health','rate','rows'].map(id=>document.getElementById(id).getBoundingClientRect().top)`);
	const twoToolPositions = await metricPositions();
	assert.ok(await surface(`document.getElementById('usage-title').innerText==='今日用量占比' && document.getElementById('usage-title').offsetWidth>0`));
	assert.ok(await surface(`document.getElementById('rolling').getBoundingClientRect().bottom<=document.getElementById('metrics').getBoundingClientRect().bottom`),'cross-day rates fully visible');
	fs.writeFileSync(path.resolve(__dirname,'../.tmp/monitor-attention.png'),(await checkCorners()).toPNG());
	await press('queue-omp',false);
	await checkPending('omp','review-a,review-b');
	await surface(`document.getElementById('queue-pi').click()`);
	await checkPending('pi','review-c');
	await surface(`document.getElementById('waiting').click()`);
	await checkPending('','review-a,review-b,review-c');
	assert.match(await surface(`document.getElementById('handle').innerText`),/含跨日 1/);
	const liveDir = path.join(root,'.claude','sessions');
	fs.mkdirSync(liveDir,{recursive:true});
	const liveSignal = (status) => fs.writeFileSync(path.join(liveDir,`${process.pid}.json`),JSON.stringify({pid:process.pid,
		sessionId:'review-d',status,waitingFor:'permission prompt',statusUpdatedAt:Date.now()}));
	liveSignal('waiting');
	const {observe} = require('../scripts/monitor-codex-hook.cjs');
	const hook = hook_event_name=>observe({session_id:'review-e',turn_id:'t',tool_name:'Bash',hook_event_name},root);
	hook('PermissionRequest');
	await checkPending('','review-a,review-b,review-c,review-d,review-e');
	await until(()=>surface(`!!document.getElementById('queue-claude') && !!document.getElementById('queue-codex')`),'waiting for all four tools');
	assert.equal(await running(),'运行中 1','waiting and completed sessions cannot inflate the running count');
	assert.ok(await surface(`document.getElementById('active-pi')?.textContent==='运行中 1' && !document.getElementById('active-claude')`));
	await surface(`document.getElementById('sessions').click()`);
	const runningIds = () => evaluate(`document.body.dataset.page==='sessions' && ${selectedPeriod}==='today' && !document.querySelector('#filter-tool').value && document.querySelector('#selection').textContent.includes('运行中') && Array.from(document.querySelectorAll('#content [data-session]'),e=>e.dataset.session).join(',')`);
	await until(async()=>await runningIds()===visibleBurst,'running total opens only the resumed session');
	await click('#reset');
	const occupiedList = () => evaluate(`document.querySelector('.session-list #toggle-records')?.textContent.includes('查看会话记录') && Array.from(document.querySelectorAll('.session-list [data-session]'),e=>e.dataset.session).join(',')`);
	for (let i=0;i<80 && await occupiedList()!=='review-d';i++) await delay(50);
	assert.equal(await occupiedList(),'review-d');
	assert.ok(await surface(`!document.body.innerText.includes('占用') && !document.querySelector('[title*="占用"]')`));
	await capture('occupied');
	const queueFits = () => surface(`['omp','pi','claude','codex'].every(tool=>{
		const e=document.getElementById('queue-'+tool); if (!e) return false;
		const r=e.getBoundingClientRect(); return r.width>0 && r.bottom<=innerHeight && r.right<=innerWidth && e.scrollWidth<=e.clientWidth;
	})`);
	for (let i=0;i<80 && !await queueFits();i++) await delay(50);
	assert.ok(await queueFits(),'all four tools visible');
	assert.ok(await surface(`document.getElementById('queue-claude').textContent.startsWith('Claude') && document.getElementById('queue-codex').textContent.startsWith('Codex')`));
	// Check the actual native response using only a synthetic background on the test display.
	async function checkGlassQueue() {
		const {screen} = require('electron');
		const bounds = hud.getBounds();
		const display = screen.getDisplayMatching(bounds);
		assert.notEqual(display.id,screen.getPrimaryDisplay().id);
		const backdrop = new BrowserWindow({...bounds,frame:false,show:false,skipTaskbar:true,alwaysOnTop:true});
		try {
			await backdrop.loadURL('data:text/html,'+encodeURIComponent('<style>body{background:#111820}</style>'));
			assert.equal(screen.getDisplayMatching(backdrop.getBounds()).id,display.id);
			backdrop.setAlwaysOnTop(true,'pop-up-menu');
			backdrop.showInactive();
			assert.ok(backdrop.isAlwaysOnTop(),'synthetic background is in the same window layer as the HUD');
			hud.moveTop();
			for (const state of ['dark','bright']) {
				if (state==='bright') await backdrop.webContents.executeJavaScript(`document.body.style.background='#f5f9ff'`);
				const glass = () => surface('document.body.dataset.glass');
				for (let i=0;i<60 && await glass()!==state;i++) await delay(50);
				assert.equal(await glass(),state);
				await surface('new Promise(resolve=>requestAnimationFrame(()=>requestAnimationFrame(()=>resolve(true))))');
				const shot = await checkCorners();
				const {width,height} = shot.getSize();
				const pixels = shot.toBitmap();
				const boxes = await surface(`Array.from(document.querySelectorAll('#queue button:enabled'),button=>{
					const r=button.getBoundingClientRect();
					return [r.left/innerWidth,r.top/innerHeight,r.right/innerWidth,r.bottom/innerHeight];
				})`);
				assert.equal(boxes.length,4);
				for (const [left,top,right,bottom] of boxes) {
					let translucent = 0, count = 0;
					for (let y=Math.ceil(top*height)+2;y<bottom*height-2;y++) {
						for (let x=Math.ceil(left*width)+2;x<right*width-2;x++) {
							const alpha=pixels[4*(y*width+x)+3];
							if (alpha>0 && alpha<230) translucent++;
							count++;
						}
					}
					assert.ok(translucent>count/2,`glass visible through shortcuts on ${state} background`);
				}
				fs.writeFileSync(path.resolve(__dirname,`../.tmp/monitor-queue-${state}.png`),shot.toPNG());
			}
		} finally { backdrop.destroy(); }
		console.log('Native glass response and translucent pending shortcuts verified on dark and bright backgrounds');
	}
	await checkGlassQueue();
	fs.writeFileSync(path.resolve(__dirname,'../.tmp/monitor-queue.png'),(await checkCorners()).toPNG());
	assert.equal((await queueOrder()).length,4);
	assert.deepEqual(await metricPositions(),twoToolPositions,'metrics stay in place as waiting tools change');
	await checkColumns();
	const edges = await surface(`Object.fromEntries(['queue','metrics','rate','alerts','rows','tool-omp','tool-pi'].map(id=>[id,document.getElementById(id).getBoundingClientRect().bottom]))`);
	assert.ok(Math.max(edges['tool-omp'],edges['tool-pi'])<=Math.min(edges.metrics,edges.rows)+1,`full tool buttons under queue ${JSON.stringify(edges)}`);
	async function chooseMode(index,name) {
		await surface(`document.getElementById('mode').click();document.getElementById('mode-${index}').click()`);
		for (let i=0;i<40 && await surface('document.body.className')!==name;i++) await delay(50);
		assert.equal(await surface('document.body.className'),name);
		assert.equal(await surface(`document.getElementById('mode').title`),`切换浮窗模式，当前为${['紧凑','简洁','详细','极简','悬停展开','任务栏抽屉'][index]}`);
	}
	await surface(`document.getElementById('mode').click();document.getElementById('mode-5').click()`);
	await until(()=>trigger() && !hud.isVisible(),'taskbar with pending sessions');
	pin = trigger();
	await until(async()=>await pinState()==='待处理 5','pending sessions take priority over running sessions');
	fs.writeFileSync(path.resolve(__dirname,'../.tmp/monitor-taskbar-pending.png'),(await pin.webContents.capturePage()).toPNG());
	movePin(); await until(()=>hud.isVisible(),'reopening the taskbar by hovering');
	await waitHudClass('expanded');
	assert.ok(await queueFits(),'all pending tools fit in the taskbar drawer');
	assert.ok(await surface(`(() => {
		const link=document.getElementById('active-pi'), r=link.getBoundingClientRect();
		return !document.getElementById('failed-pi') && r.bottom<=document.getElementById('metrics').getBoundingClientRect().bottom+1 && document.elementFromPoint(r.x+r.width/2,r.y+r.height/2)===link;
	})()`),'running shortcut is visible and clickable in the drawer without a zero-failure action');
	fs.writeFileSync(path.resolve(__dirname,'../.tmp/monitor-drawer-pending.png'),(await checkCorners()).toPNG());
	await surface(`document.getElementById('queue-omp').click()`);
	await checkPending('omp','review-a,review-b');
	assert.ok(!hud.isVisible() && pin.isVisible(),'opening a tool leaves just the trigger');
	leavePin(); await pinUI(`document.getElementById('taskbar').click()`);
	await until(()=>hud.isVisible(),'reopening after drilldown');
	await chooseMode(4,'strip');
	await waitHudClass('strip');
	assert.match(await surface(`document.getElementById('strip').innerText`),/5/);
	leaveHud();
	await until(()=>surface(`!document.documentElement.matches(':hover')`),'pointer leaves the resized hover bar');
	hoverAt(45,18);
	await waitHudClass('expanded');
	assert.ok(await queueFits(),'hover opens four pending shortcuts');
	fs.writeFileSync(path.resolve(__dirname,'../.tmp/monitor-hover-pending.png'),(await checkCorners()).toPNG());
	// Move off the strip and onto the shortcut before clicking. Leaving the test
	// pointer over the strip can trigger a fresh hover when the window resizes.
	const shortcut = await surface(`(() => {
		const r = document.getElementById('queue-omp').getBoundingClientRect();
		return {x:Math.floor(r.x+r.width/2),y:Math.floor(r.y+r.height/2)};
	})()`);
	hoverAt(shortcut.x,shortcut.y);
	await until(()=>surface(`document.getElementById('queue-omp').matches(':hover')`),'pointer over pending omp shortcut');
	for (const type of ['mouseDown','mouseUp']) hud.webContents.sendInputEvent({type,...shortcut,button:'left',clickCount:1});
	await waitHudClass('strip');
	await checkPending('omp','review-a,review-b');
	assert.equal(await surface('document.body.className'),'strip');
	await chooseMode(0,'tiny');
	assert.ok(await queueFits(),'four direct links in compact mode');
	assert.ok(await surface(`document.getElementById('alerts').getBoundingClientRect().bottom<=document.getElementById('metrics').getBoundingClientRect().bottom`),'full compact alert under four shortcuts');
	fs.writeFileSync(path.resolve(__dirname,'../.tmp/monitor-compact-queue.png'),(await checkCorners()).toPNG());
	await chooseMode(2,'expanded');
	await surface(`document.getElementById('active-pi').click()`);
	const activeMatches = () => evaluate(`document.body.dataset.page==='sessions' && ${selectedPeriod}==='today' &&
		document.querySelector('#filter-tool').value==='pi' && document.querySelector('#selection').textContent.includes('运行中') && document.querySelectorAll('#content [data-session]').length===1 && document.querySelector('#content [data-session]').dataset.session==='${visibleBurst}'`);
	for (let i=0;i<80 && !await activeMatches();i++) await delay(50);
	assert.ok(await activeMatches(),'running session shortcut');
	await chooseMode(3,'strip');
	assert.ok(await queueFits(),'four direct links in strip');
	fs.writeFileSync(path.resolve(__dirname,'../.tmp/monitor-strip.png'),(await checkCorners()).toPNG());
	await surface(`document.getElementById('queue-codex').click()`);
	await checkPending('codex','review-e');
	await chooseMode(1,'standard');
	await surface(`document.getElementById('queue-claude').click()`);
	await checkPending('claude','review-d');
	liveSignal('idle'); hook('Stop');
	await checkPending('claude','');
	await waitForCounts(2,1);
	await surface(`document.getElementById('waiting').click()`);
	await checkPending('','review-a,review-b,review-c');
	const lost = promptPath('pi','review-c');
	fs.renameSync(lost,lost+'.away');
	await checkPending('','review-a,review-b');
	for (let i=0;i<80 && !await surface(`!!document.getElementById('unverified')`);i++) await delay(50);
	await surface(`document.getElementById('unverified').click()`);
	await checkPending('','review-c','待核实');
	fs.renameSync(lost+'.away',lost);
	await checkPending('','','待核实');
	await waitForCounts(2,1);
	await surface(`document.getElementById('waiting').click()`);
	await checkPending('','review-a,review-b,review-c');
	const reply = ([tool,id],call) => fs.appendFileSync(promptPath(tool,id),JSON.stringify({type:'message',id:`reply-${call}`,
		timestamp:Date.now(),message:{role:'toolResult',toolCallId:call}})+'\n');
	for (const prompt of prompts) reply(prompt,'q1');
	reply(prompts[0],'q2');
	await waitForCounts(1,1);
	await checkPending('','review-b,review-c');
	for (const prompt of prompts.slice(1)) reply(prompt,'q2');
	await waitForCounts(0,0);
	await checkPending('','');
	assert.ok(await surface(`document.getElementById('waiting').hidden && document.getElementById('queue').hidden && !document.getElementById('unverified')`));
	// Allow a full source sweep and a HUD refresh, just as for pending counts above.
	async function waitRunning(expected) {
		for (let i=0;i<90 && await running()!==`运行中 ${expected}`;i++) await delay(100);
		assert.equal(await running(),`运行中 ${expected}`);
	}
	await waitRunning(4);
	for (const [tool,id] of prompts) fs.appendFileSync(promptPath(tool,id),JSON.stringify({type:'message',id:'done',timestamp:Date.now(),message:{role:'assistant',stopReason:'stop'}})+'\n');
	await waitRunning(1);
	const beforeBusy = await hudTotal();
	liveSignal('busy');
	await waitRunning(2);
	await surface(`document.getElementById('active-claude').click()`);
	await until(()=>evaluate(`document.querySelector('#filter-tool').value==='claude' && document.querySelector('#content [data-session]')?.dataset.session==='review-d'`),'active Claude opens by tool');
	liveSignal('idle');
	await waitRunning(1);
	assert.ok(await surface(`!document.getElementById('tool-claude')`),'no activity or recorded usage left for Claude');
	assert.equal(await hudTotal(),beforeBusy);
	await until(()=>evaluate(`!document.querySelector('#content [data-session]')`),'idle session leaves the filtered list');
	console.log('Running sessions, tool drilldown, idle ownership and retained usage verified');
	await ensurePanelVisible();
	console.log('Per-tool shortcuts, cross-day drilldown and clearance verified');
	const beforeLarge = await checkColumns();
	const longName = 'project-'+ 'long-name-'.repeat(18);
	fs.writeFileSync(path.join(sessions,'long.jsonl'),[{type:'session',timestamp:now,id:longName,cwd:'D:/'+longName},
		{type:'message',timestamp:now,id:'wide',message:{role:'assistant',model:longName,usage:{input:987654321234567,output:1}}}].map(row=>JSON.stringify(row)+'\n').join(''));
	for (let i=0;i<80 && !/988T/.test(await hudTotal());i++) await delay(100);
	if (!/988T/.test(await hudTotal())) console.error('HUD update',await surface(`document.getElementById('status').innerText`),await evaluate(`window.monitor.snapshot().then(s=>[s.status,s.revision,s.total])`));
	assert.match(await hudTotal(),/988T/);
	assert.deepEqual(await checkColumns(),beforeLarge,'numeric columns stay fixed when totals grow');
	assert.ok(await surface(`Array.from(document.querySelectorAll('#rows strong,#rows span,#total,#rate b')).every(e=>e.scrollWidth<=e.clientWidth+1)`),'large numbers fit');
	fs.writeFileSync(path.resolve(__dirname,'../.tmp/monitor-large.png'),(await checkCorners()).toPNG());
	assert.ok(await surface(`['tool-pi','tool-omp'].every(id=>document.getElementById(id).getBoundingClientRect().bottom<=document.getElementById('metrics').getBoundingClientRect().bottom+1)`),'both large-number tool rows visible');
	// Hiding the topmost HUD can leave the test panel occluded on Windows.
	// Keep animation frames running only for the remaining zoom captures.
	win.webContents.setBackgroundThrottling(false);
	await click('#hud-switch');
	for (let i=0;i<60 && hud.isVisible();i++) await delay(50);
	assert.equal(hud.isVisible(),false,'hide before zoom checks');
	await click('#reset');
	await click('[data-tab="sessions"]');
	await input('search',longName);
	for (let i=0;i<80 && !await evaluate(`!!document.querySelector('[data-session="${longName}"]')`);i++) await delay(50);
	if (!await evaluate(`!!document.querySelector('[data-session="${longName}"]')`)) console.error('Search state',await evaluate(`window.monitor.snapshot().then(s=>[s.status,s.revision,s.total,document.getElementById('search').value.length,document.getElementById('content').innerText.slice(0,180),document.body.dataset.state])`));
	assert.ok(await evaluate(`!!document.querySelector('[data-session="${longName}"]')`));
	try {
		const baseRatio = await evaluate('devicePixelRatio');
		// Layout can finish before Chromium paints the newly scaled scroll layer.
		async function captureSessionRow(scale) {
			const [x,y,w,h] = await evaluate(`(() => {
				const r=document.querySelector('[data-session="${longName}"]').getBoundingClientRect();
				return [r.x/innerWidth,r.y/innerHeight,r.width/innerWidth,r.height/innerHeight];
			})()`);
			for (let frame=0;frame<20;frame++) {
				await evaluate('new Promise(resolve=>requestAnimationFrame(()=>resolve(true)))');
				const shot=await win.webContents.capturePage();
				const {width,height}=shot.getSize();
				const pixels=shot.toBitmap();
				let linkPixels=0;
				for (let j=Math.ceil(y*height);j<(y+h)*height;j++) {
					for (let i=Math.ceil(x*width);i<(x+w)*width;i++) {
						const offset=4*(j*width+i);
						if (Math.min(pixels[offset],pixels[offset+1],pixels[offset+2]) > 95 && Math.max(pixels[offset],pixels[offset+1],pixels[offset+2]) > 180) linkPixels++;
					}
				}
				if (linkPixels>30) {
					fs.writeFileSync(path.resolve(__dirname,`../.tmp/monitor-long-table-${scale}.png`),shot.toPNG());
					return;
				}
			}
			assert.fail(`Session link remained blank at zoom ${scale}`);
		}
		for (const scale of [1.25,1.5]) {
			await ensurePanelVisible();
			win.webContents.setZoomFactor(scale);
			const scaled = `Math.abs(devicePixelRatio-${baseRatio*scale})<0.01`;
			for (let i=0;i<40 && !await evaluate(scaled);i++) await delay(50);
			assert.ok(await evaluate(scaled),`renderer applied zoom ${scale}`);
			await evaluate('window.scrollTo(0,0)');
			await capture(`long-${scale}`);
			await checkNavigation();
			assert.ok(await evaluate(`document.querySelector('[data-session="${longName}"]').closest('tr').getBoundingClientRect().bottom <= innerHeight`),`first search result visible at ${scale}`);
			assert.ok(await evaluate(`(() => {
				const row=document.querySelector('[data-session="${longName}"]').closest('tr');
				const edge=row.cells[1].getBoundingClientRect().left;
				return [...row.querySelectorAll('.session-name > *')].every(node=>node.getBoundingClientRect().right <= edge);
			})()`),`session and project fit before tool at ${scale}`);
			await evaluate(`document.querySelector('[data-session="${longName}"]').scrollIntoView({block:'center'})`);
			await captureSessionRow(scale);
			assert.ok(await evaluate(`(() => {
				const link=document.querySelector('[data-session="${longName}"]'), rect=link.getBoundingClientRect();
				const target=document.elementFromPoint(rect.x+rect.width/2,rect.y+rect.height/2);
				if (target!==link || link.title!=='${longName}' || link.scrollWidth<=link.clientWidth || rect.top<document.querySelector('header').getBoundingClientRect().bottom || rect.bottom>innerHeight) return false;
				target.click();
				return true;
			})()`),'clipped session title is clickable below navigation');
			await checkDialog('session-dialog',`long-details-${scale}`);
			assert.ok(await evaluate(`document.getElementById('session-dialog').textContent.includes('${longName}')`),'complete session name in dialog');
			await click('#close-session');
			await click('#filter-toggle');
			await choose('filter-project', 'D:/' + longName);
			await click('#filter-toggle');
			assert.ok(await evaluate(`(() => {
				const clear = document.getElementById('remove-filter-project');
				return clear.title.includes('D:/${longName}') && clear.scrollWidth <= clear.clientWidth + 1
					&& clear.innerText.includes('移除') && document.querySelector('.session-name > span').title === 'D:/${longName}';
			})()`), `long project leaves its remove action visible at ${scale}`);
			await click('#remove-filter-project');
		}
	} finally {
		win.webContents.setZoomFactor(1);
		win.webContents.setBackgroundThrottling(true);
	}
	await ensurePanelVisible();
	await click('#reset');
	console.log('Per-tool pending, cross-day drilldown, clearance, stable columns, long names, large totals and panel zoom verified');
	const codexDir = path.join(root,'.codex','sessions');
	fs.mkdirSync(codexDir,{recursive:true});
	const failureFile = path.join(codexDir,'rollout-failure.jsonl');
	const terminal = error => JSON.stringify({type:'event_msg',timestamp:Date.now(),payload:{type:'task_complete',error}})+'\n';
	fs.writeFileSync(failureFile,JSON.stringify({type:'session_meta',timestamp:Date.now(),payload:{id:'quota-stop'}})+'\n'+
		JSON.stringify({type:'event_msg',timestamp:Date.now(),payload:{type:'token_count',info:{last_token_usage:{input_tokens:59,output_tokens:91,total_tokens:150}}}})+'\n'+
		terminal({message:'private',codex_error_info:'usage_limit_exceeded'}));
	await click('[data-tab="overview"]');
	await click('#hud-switch');
	const hasFailure = () => evaluate(`document.querySelector('#failed-sessions')?.textContent.includes('1')`);
	for (let i=0;i<100 && !await hasFailure();i++) {
		if (win.isMinimized()) await ensurePanelVisible();
		await delay(50);
	}
	if (!await hasFailure()) console.error('Failure status',await evaluate(`window.monitor.snapshot().then(s=>[s.status,s.revision,s.count,s.sources.find(r=>r.tool==='codex')?.status,document.visibilityState,document.body.dataset.page,document.getElementById('content').innerText.slice(0,160)])`));
	assert.ok(await hasFailure(),'overview exposes the failed turn');
	await choose('filter-tool','codex');
	assert.equal(await evaluate(`document.querySelector('#interval-output').textContent`),'91');
	assert.match(await evaluate(`document.querySelector('#average-speed').textContent`),/缺少耗时/);
	await capture('untimed-output');
	await click('#failed-sessions');
	await checkPending('codex','quota-stop','异常');
	assert.match(await read(),/配额/);
	assert.ok(await evaluate(`document.querySelector('[data-session="quota-stop"]').getBoundingClientRect().bottom <= innerHeight`));
	await capture('failed-sessions');
	await click('[data-session="quota-stop"]');
	assert.match(await evaluate(`document.getElementById('session-body').innerText`),/配额/);
	await click('#close-session');
	await click('#reset');
	assert.equal(await occupiedList(),'review-d');
	assert.ok(await hasFailure(),'the occupied view links to failures outside the held sessions');
	await click('#failed-sessions');
	await checkPending('','quota-stop','异常');
	await click('#reset');
	await click('[data-tab="errors"]');
	await click('#failed-sessions');
	await checkPending('','quota-stop','异常');
	const failureReady = () => hud.isVisible() && surface(`(() => {
		const button=document.getElementById('failed');
		const r=button.getBoundingClientRect();
		return !document.hidden && r.width>0 && document.elementFromPoint(r.x+8,r.y+8)===button;
	})()`);
	for (let i=0;i<100 && !await failureReady();i++) await delay(50);
	assert.ok(await failureReady(),'failed session shortcut is visible and clickable');
	await press('failed',false);
	const failedToday = () => evaluate(`${selectedPeriod}==='today' && document.querySelector('#selection').textContent.includes('异常') && document.querySelector('#content').getAttribute('aria-busy')==='false' && document.querySelector('[data-session]')?.dataset.session==='quota-stop'`);
	for (let i=0;i<80 && !await failedToday();i++) {
		if (win.isMinimized()) await ensurePanelVisible();
		await delay(50);
	}
	if (!await failedToday()) console.error('Failed shortcut state',await evaluate(`[${selectedPeriod},document.body.dataset.page,document.visibilityState,document.querySelector('#content').getAttribute('aria-busy'),document.querySelector('#selection').textContent]`));
	assert.ok(await failedToday(),'HUD opens today’s failed sessions');
	await surface(`document.getElementById('mode').click();document.getElementById('mode-5').click()`);
	await until(()=>trigger() && !hud.isVisible(),'taskbar with unresolved failure');
	pin = trigger();
	await until(async()=>!pin.webContents.isLoading() && await pinState()==='异常 1','unresolved failure on taskbar');
	fs.appendFileSync(failureFile,terminal(null));
	for (let i=0;i<100 && await evaluate(`!!document.querySelector('[data-session]')`);i++) await delay(50);
	assert.equal(await evaluate(`document.querySelectorAll('[data-session]').length`),0);
	for (let i=0;i<90 && await pinState()!=='运行中 1';i++) await delay(100);
	assert.equal(await pinState(),'运行中 1','recovered failure clears on the taskbar');
	await pinUI(`document.getElementById('taskbar').click()`);
	await until(()=>hud.isVisible() && surface(`document.getElementById('failed').hidden && !document.getElementById('failed-codex') && document.querySelector('#tool-codex strong')?.textContent==='150'`),'recovered failure retains billed usage');
	await waitHudClass('expanded');
	fs.writeFileSync(path.resolve(__dirname,'../.tmp/monitor-drawer-active.png'),(await checkCorners()).toPNG());
	await chooseMode(1,'standard');
	console.log('Failed session evidence, matching filters and recovery verified');
	const overnight = path.join(liveDir,`${process.pid}.json`);
	fs.writeFileSync(overnight,JSON.stringify({pid:process.pid,sessionId:'overnight',status:'busy',statusUpdatedAt:new Date().setHours(0,0,0,0)-1}));
	await waitRunning(2);
	await surface(`document.getElementById('active-claude').click()`);
	await until(()=>evaluate(`${selectedPeriod}==='today' && document.querySelector('#filter-tool').value==='claude' &&
		document.querySelector('#content [data-session]')?.dataset.session==='overnight' && !document.querySelector('#content .empty')`),'cross-day running drilldown');
	await capture('overnight');
	fs.unlinkSync(overnight);
	await waitRunning(1);
	await until(()=>evaluate(`!document.querySelector('#content [data-session]')`),'released cross-day session leaves the list');
	console.log('Cross-day running drilldown and release verified');
	const quotaTime = Date.now(), seconds = Math.floor(quotaTime/1000);
	fs.appendFileSync(failureFile,JSON.stringify({type:'event_msg',timestamp:quotaTime,payload:{type:'token_count',rate_limits:{limit_id:'codex',
		primary:{used_percent:12.5,window_minutes:300,resets_at:seconds+7200},secondary:{used_percent:104.5,window_minutes:10080,resets_at:seconds+86400}}}})+'\n');
	const projects = path.join(root,'.claude','projects','sample');
	fs.mkdirSync(projects,{recursive:true});
	fs.writeFileSync(path.join(projects,'meter.jsonl'),JSON.stringify({type:'assistant',timestamp:new Date(quotaTime-600000).toISOString(),
		sessionId:'measured',costUSD:0.25,message:{id:'meter',model:'sample',usage:{input_tokens:1200,output_tokens:300,cache_creation_input_tokens:0,cache_read_input_tokens:0}}})+'\n');
	await click('[data-tab="overview"]');
	await click('#reset');
	const windowsVisible = () => evaluate(`document.querySelectorAll('.quota-row').length===2 && !!document.querySelector('.block-source')`);
	for (let i=0;i<100 && !await windowsVisible();i++) await delay(100);
	assert.ok(await windowsVisible(),'local quotas and estimated block appear');
	assert.deepEqual(await evaluate(`Array.from(document.querySelectorAll('.quota-row progress'),bar=>bar.value)`),[12.5,100]);
	assert.match(await evaluate(`document.querySelector('.quota-source').innerText`),/日志快照[\s\S]*重置[\s\S]*7 天已用 104\.5%/);
	assert.match(await evaluate(`document.querySelector('.block-source').innerText`),/1\.5K Token[\s\S]*预计本段共[\s\S]*预计费用/);
	await evaluate(`document.querySelector('#usage-windows').scrollIntoView({block:'center'})`);
	await capture('usage-windows');
	console.log('Five-hour usage, model breakdown, quota snapshots and Claude block projection verified');
	await click('[data-tab="settings"]');
	await click('#create-backup');
	await until(()=>evaluate(`!document.querySelector('#show-backups').disabled && document.querySelector('#backup-status').textContent.includes('最近备份')`),'manual backup written');
	await click('#show-backups');
	await until(()=>evaluate(`document.querySelector('#backup-dialog').open && document.querySelector('#backup-list').innerText.includes('手动')`),'backup modal');
	assert.match(await evaluate(`document.querySelector('#backup-list').innerText`),/已加密/);
	assert.equal(await evaluate(`document.querySelector('#choose-backup-copy').innerText`),'选择目录');
	await click('#backup-list button');
	await until(()=>evaluate(`document.querySelector('#backup-result').textContent.includes('校验通过')`),'backup decrypted and checked');
	await capture('protected-backup');
	await click('#close-backups');
	console.log('Encrypted snapshot, verification and independent copy controls verified');
	if (process.env.OMP_SEE_TEST_PRICES === '1') {
		await click('[data-tab="settings"]');
		await click('#update-prices');
		for (let i=0;i<240 && await evaluate(`document.querySelector('#update-prices').disabled`);i++) await delay(100);
		const status = await evaluate(`document.querySelector('#price-status').textContent`);
		assert.match(status,/公开报价 .*项.*上次更新/);
		console.log(status);
		const prices = (await import('./monitor-prices.mjs')).readCatalog(path.dirname(settingsPath));
		if (!prices.officialStatus.google) assert.match(status,/Google.*官方报价未能全部核对/);
		const google = Object.entries(prices.prices).find(([key,versions])=>JSON.parse(key)[0] === 'google' && versions.at(-1).official
			&& versions.at(-1).checked === prices.updated && versions.at(-1).rule.length === 1);
		assert.ok(google, 'missing freshly verified single-tier Google text price');
		const charge = () => evaluate(`window.monitor.snapshot().then(s=>s.live?.costs.find(c=>c.currency==='USD')?.amount)`);
		await click('[data-tab="overview"]');
		for (const [provider,model] of [['openai','gpt-5.4-nano'],JSON.parse(google[0])]) {
			const expected = (await charge() ?? 0) + prices.prices[JSON.stringify([provider,model])].at(-1).rule[0].input;
			const timestamp = new Date().toISOString(), id = `public-rate-${provider}`;
			fs.writeFileSync(path.join(sessions,`${id}.jsonl`),[{type:'session',id,timestamp},
				{type:'message',id:'public',timestamp,message:{role:'assistant',provider,model,usage:{input:1000000,output:0,cacheRead:0,cacheWrite:0}}}]
				.map(row=>JSON.stringify(row)+'\n').join(''));
			for (let i=0;i<80 && await charge() !== expected;i++) await delay(100);
			assert.equal(await charge(),expected);
			console.log('Live catalog estimate verified',model,expected);
		}
	}
	await click('[data-tab="errors"]');
	await click('#reset');
	await filterSessions('isolated-tool-failure');
	await until(()=>evaluate(`!!document.querySelector('#empty-search') && !document.querySelector('#content .metrics')`),'empty error search');
	const toolLog = path.join(sessions,'isolated-tool-failure.jsonl');
	const startTime = Date.now();
	fs.writeFileSync(toolLog, JSON.stringify({type:'session',id:'isolated-tool-failure',timestamp:startTime})+'\n');
	await until(()=>evaluate(`document.getElementById('content').innerText.includes('没有请求错误或工具错误') && !!document.querySelector('#empty-search')`),'matching session without errors');
	fs.appendFileSync(toolLog, JSON.stringify({type:'message',id:'tool-failure',timestamp:startTime+1,message:{role:'toolResult',isError:true}})+'\n');
	await until(()=>evaluate(`!!document.querySelector('#content [data-event="tool-failure"]')`),'tool failure visible');
	const errorMetrics = await evaluate(`Object.fromEntries(Array.from(document.querySelectorAll('#content .metrics dt'),dt=>[dt.innerText,dt.nextElementSibling.innerText]))`);
	assert.equal(errorMetrics['工具错误'],'1');
	assert.equal(errorMetrics['请求错误 / 尝试'],'0 / 0');
	assert.equal(errorMetrics['结果未知'],'0');
	assert.doesNotMatch(await evaluate(`document.querySelector('#content tbody').innerText`), /结果未知/);
	await click('.error-list [data-session="isolated-tool-failure"]');
	assert.ok(await evaluate(`document.activeElement.matches('#session-body [data-event="tool-failure"][aria-current="true"]')`));
	await click('#close-session');
	await click('[data-tab="evaluation"]');
	await filterSessions('no-such-efficiency-session');
	assert.ok(await evaluate(`!!document.querySelector('#empty-search') && !document.querySelector('#content .evaluation')`));
	await click('#empty-search');
	await input('model-order','cost');
	const costCurrency = await evaluate('document.getElementById("model-currency").value');
	await filterSessions(visibleBurst);
	assert.equal(await evaluate('document.getElementById("model-order").value'),'total');
	await filterSessions('');
	assert.deepEqual(await evaluate(`[document.getElementById('model-order').value,document.getElementById('model-currency').value]`),['cost',costCurrency]);
	await click('[data-tab="stats"]');
	await click('#project-costs');
	await filterSessions(visibleBurst);
	assert.deepEqual(await evaluate(`Array.from(document.querySelectorAll('.projects th'), th => th.textContent)`), ['项目','已知 Token','未计价 / 用量']);
	await click('.projects tbody button');
	assert.match(await evaluate(`document.querySelector('.session-list [data-session="${visibleBurst}"]').closest('tr').innerText`), /未计价/);
	await click('#return-group');
	assert.ok(await evaluate(`document.activeElement.matches('.projects tbody button')`));
	await filterSessions('no-such-project-session');
	assert.ok(await evaluate(`!!document.querySelector('#empty-search') && !!document.querySelector('#compare') && !document.querySelector('#content .list')`));
	await click('#empty-search');
	assert.ok(await evaluate(`!!document.querySelector('#project-currency') && !!document.querySelector('.projects progress')`));
	await click('[data-tab="errors"]');
	await filterSessions('isolated-tool-failure');
	fs.appendFileSync(toolLog, JSON.stringify({type:'message',id:'charged-error',timestamp:Date.now(),requestId:'charged-request',
		message:{role:'assistant',stopReason:'error',errorMessage:'429 rate limit',usage:{input:0,output:0,cost:{total:0.000005}}}})+'\n');
	const paidFailure = '.error-list [data-event="charged-error"]';
	await until(()=>evaluate(`!!document.querySelector('${paidFailure}')`),'measured request failure visible');
	await choose('error-scope','tool_error');
	assert.deepEqual(await evaluate(`Array.from(document.querySelectorAll('.error-list [data-event]'),link=>link.dataset.event)`),['tool-failure']);
	await choose('error-scope','unknown');
	assert.deepEqual(await evaluate(`Array.from(document.querySelectorAll('.error-list [data-event]'),link=>link.dataset.event)`),['charged-error']);
	await click(paidFailure);
	const chargeEvidence = await evaluate(`Object.fromEntries(Array.from(document.querySelectorAll('#event-body .pairs dt'),dt=>[dt.innerText,dt.nextElementSibling.innerText]))`);
	assert.equal(chargeEvidence['错误分类'], '限流');
	assert.equal(chargeEvidence['金额'], 'USD 0.000005');
	assert.equal(chargeEvidence['Token 总量'], '0');
	await click('#close-event');
	const failedLink = '.error-list tr:has([data-event="charged-error"]) [data-session]';
	await evaluate(`(() => {
		const link = document.querySelector('${failedLink}');
		link.closest('.scroll').scrollLeft = 160;
		link.focus({preventScroll:true});
	})()`);
	await until(()=>evaluate(`(() => {
		const link = document.activeElement;
		return link.matches('${failedLink}') && link.getBoundingClientRect().left >= link.closest('tr').cells[0].getBoundingClientRect().right;
	})()`),'session link clear of the frozen timestamp');
	await click(failedLink);
	const failureRows = await evaluate(`Array.from(document.querySelectorAll('#session-body [data-event="charged-error"]'),
		link=>[link.closest('tr').cells[1].innerText,link.hasAttribute('aria-current')])`);
	assert.deepEqual(failureRows, [['请求错误 · 限流',true],['失败请求用量',false]]);
	assert.equal(await evaluate(`document.querySelector('#session-body .session-cost').innerText`),'USD 0.000005（来源估算）');
	fs.appendFileSync(toolLog, JSON.stringify({type:'message',id:'charged-retry',timestamp:Date.now(),requestId:'charged-request',
		message:{role:'assistant',stopReason:'stop',usage:{input:1,output:1}}})+'\n');
	await until(()=>evaluate(`!document.querySelector('${paidFailure}') && !!document.querySelector('#error-scope option[value="recovered"]')`),'retry moves the last pending request');
	await click('#close-session');
	await until(()=>evaluate(`document.activeElement.id==='error-scope'`),'return to filter when the error list empties');
	assert.equal(await evaluate(`document.querySelector('#error-scope').value`),'unknown');
	await choose('error-scope','all');
	assert.ok(await evaluate(`!!document.querySelector('.error-list [data-event="tool-failure"]')`));
	await click('[data-tab="sessions"]');
	await filterSessions('isolated-tool-failure');
	const retryCost = await evaluate(`document.querySelector('.session-list [data-session="isolated-tool-failure"]').closest('tr').querySelector('.session-cost').innerText`);
	assert.deepEqual(retryCost.trim().split(/\n+/), ['USD <0.001', '来源估算', '1 条未计价']);
	assert.equal(await evaluate(`document.querySelector('.session-list [data-session="isolated-tool-failure"]').closest('tr').querySelector('.session-cost [title]').title`),'0.000005');
	app.quit();
}
app.once("browser-window-created", (_, win) => inspect(win).catch(error => { console.error(error); app.exit(1); }));
