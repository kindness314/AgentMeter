const { app, BrowserWindow } = require("electron");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const { setTimeout: delay } = require("node:timers/promises");
const { startDesktop } = require("./monitor-app.cjs");
const root = process.argv[2];
assert.match(root, /^desktop-[a-zA-Z0-9]+$/);
const workspace = path.resolve(__dirname, "../.tmp", root);
assert.equal(process.env.OMP_SEE_TEST_SECONDARY,'1');
for (const key of ['USERPROFILE','HOME','TEMP','TMP','LOCALAPPDATA','APPDATA']) assert.equal(process.env[key],workspace);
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
	fs.writeFileSync(path.join(source, "rows"), "12012\nnull\n");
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
	assert.equal(await evaluate('document.querySelectorAll("[data-tab]").length'), 9);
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
	assert.deepEqual(await evaluate('Array.from(document.querySelectorAll("#live span[title]"), n => [n.textContent, n.title])'),
		[['12K','12,012'],['12K','12,012'],['12K','12,012'],['2.4K','2,402.4']]);
	const capture = async name => {
		await evaluate('new Promise(resolve=>requestAnimationFrame(()=>requestAnimationFrame(()=>resolve(true))))');
		fs.writeFileSync(path.resolve(__dirname,`../.tmp/monitor-${name}.png`),(await desktop.win.webContents.capturePage()).toPNG());
	};
	await capture('live');
	const flow = await evaluate(`import('./session-flow.js').then(({sessionFlow}) => {
		const chart = sessionFlow([{time:0,kind:'usage',total:12012},{time:0,kind:'usage',total:7}]);
		return [chart.querySelector('.flow-summary strong').textContent,chart.querySelector('.flow-summary [title]').title,
			chart.querySelector('.flow-details p').textContent,chart.querySelector('.flow-slot').title];
	})`);
	assert.equal(flow[0], 'Token 峰值 12K');
	assert.equal(flow[1], '12,019');
	assert.match(flow[2], /已知 Token 12K/);
	assert.match(flow[3], /Token 12,019/);
	desktop.menu.items.find(item=>item.label==='数据源与备份').click();
	await shown(/数据源健康/);
	desktop.menu.items.find(item=>item.label==='实时用量').click();
	await shown(/近 5 分钟/);
	const click = selector => evaluate(`document.querySelector(${JSON.stringify(selector)}).click()`);
	async function toggle(selector) {
		// A native show/hide event can precede the renderer completing the previous IPC action.
		const disabled = () => evaluate(`document.querySelector(${JSON.stringify(selector)}).disabled`);
		for (let i = 0; i < 40 && await disabled(); i++) await delay(50);
		assert.equal(await disabled(), false, `${selector} must be enabled before clicking`);
		await click(selector);
	}
	for (const tab of ["sessions", "stats", "activity", "budget", "errors", "evaluation", "reports", "settings"]) {
		await click(`[data-tab="${tab}"]`);
		assert.equal(await evaluate('document.body.dataset.page'), tab);
		if (tab === 'activity') {
			await click('.heatmap button');
			assert.ok(await evaluate('document.querySelector("#day-dialog").open && !!document.querySelector("#day-body [data-event]")'));
			await click('#close-day');
		}
		if (tab === 'budget') {
			await shown(/本月预算/);
			assert.ok(await evaluate('document.querySelector("#query").hidden'));
			await click('#content .budget-edit');
			await click('#add-limit');
			await click('#cancel-budget');
			await click('#content .budget-edit');
			assert.equal(await evaluate('document.querySelectorAll("#limits input").length'), 0);
			await click('#cancel-budget');
		}
		if (tab === "reports") {
			assert.equal(await evaluate('document.querySelector("#format").options.length'), 3);
			const {clipboard} = require('electron');
			const submit = require('node:util').promisify(require('node:child_process').execFile);
			const formats = await submit('powershell.exe',['-NoProfile','-Command',`Add-Type -Namespace Monitor -Name Native -MemberDefinition '[System.Runtime.InteropServices.DllImport("user32.dll")] public static extern int CountClipboardFormats();'; [Monitor.Native]::CountClipboardFormats()`],{windowsHide:true});
			if (formats.stdout.trim() === '0' && !(await clipboard.read()).length) {
				await click('#copy');
				await shown(/报告已复制/);
				const text = await clipboard.readText();
				if (text.includes('codex') && await clipboard.readText() === text) clipboard.clear();
				assert.ok(text.includes('codex'));
				console.log('Report clipboard verified');
			} else console.log('Preserved existing clipboard');
			assert.equal(process.env.USERPROFILE, workspace);
			for (const folder of ['Desktop', 'Documents', 'Downloads']) assert.ok(fs.statSync(path.join(workspace, folder)).isDirectory());
			const destination = path.join(workspace,'Documents','合成报告.json');
			await evaluate(`const formatSelect = document.getElementById('format'); formatSelect.value='json'; formatSelect.dispatchEvent(new Event('change'))`);
			const save = submit('powershell.exe',['-NoProfile','-ExecutionPolicy','Bypass','-File',path.resolve(__dirname,'../scripts/monitor-save.test.ps1'),
				String(process.pid),String(desktop.win.getNativeWindowHandle().readBigUInt64LE()),destination],{timeout:12000,windowsHide:true});
			await Promise.all([save,click('#save')]);
			await shown(/报告已导出/);
			assert.equal(JSON.parse(fs.readFileSync(destination,'utf8')).totals.total,12012);
			fs.unlinkSync(destination);
			console.log('Native save dialog and exported total verified');
			const generated = JSON.parse(fs.readFileSync(path.join(data,'digests.json'),'utf8')).reports;
			assert.deepEqual(generated.map(r=>r.kind).sort(),['day','month','week']);
			await click('#open-digests');
			await shown(/导出本期/);
			const archive = submit('powershell.exe',['-NoProfile','-ExecutionPolicy','Bypass','-File',path.resolve(__dirname,'../scripts/monitor-save.test.ps1'),
				String(process.pid),String(desktop.win.getNativeWindowHandle().readBigUInt64LE()),destination],{timeout:12000,windowsHide:true});
			await Promise.all([archive,click('#digest-dialog .primary')]);
			for (let i=0;i<50 && !await evaluate('document.querySelector("#digest-message").innerText.includes("已导出")');i++) await delay(50);
			assert.deepEqual(JSON.parse(fs.readFileSync(destination,'utf8')),generated.find(r=>r.kind==='day'));
			fs.unlinkSync(destination);
			await click('#close-digests');
			console.log('Automatic generation before opening reports and archived JSON export verified');
		}
	}
	const theme = () => evaluate('document.querySelector("#themes :checked").value');
	assert.equal(await theme(),'system');
	const hudTheme = () => evaluate('document.querySelector("#hud-themes :checked").value');
	assert.equal(await hudTheme(),'panel');
	assert.equal(await evaluate(`window.monitor.setTheme('panel','theme')`),false);
	assert.equal(await evaluate(`window.monitor.setTheme('sky','hudMode')`),false);
	assert.equal(await evaluate(`window.monitor.setTheme('__proto__')`),false);
	await click('#themes input[value="iris"]');
	const activeColor = `document.documentElement.style.getPropertyValue('--seed')`;
	const iris = await evaluate(`document.querySelector('#themes input[value="iris"]').style.getPropertyValue('--seed')`);
	const floating = BrowserWindow.getAllWindows().find(win=>win !== desktop.win);
	for (let i=0;i<40 && await floating.webContents.executeJavaScript(activeColor) !== iris;i++) await delay(50);
	assert.ok(iris && await evaluate(activeColor) === iris && await floating.webContents.executeJavaScript(activeColor) === iris);
	assert.equal(await theme(),'iris');
	const blocked = path.join(data,'desktop.json.new');
	fs.mkdirSync(blocked);
	try {
		await click('#hud-themes input[value="mint"]');
		await shown(/配色未能保存/);
		assert.equal(await hudTheme(),'panel');
		assert.equal(await floating.webContents.executeJavaScript(activeColor),iris);
	} finally { fs.rmdirSync(blocked); }
	await click('#hud-themes input[value="sky"]');
	const sky = await evaluate(`document.querySelector('#hud-themes input[value="sky"]').style.getPropertyValue('--seed')`);
	for (let i=0;i<40 && await floating.webContents.executeJavaScript(activeColor) !== sky;i++) await delay(50);
	assert.equal(await floating.webContents.executeJavaScript(activeColor),sky);
	assert.doesNotMatch(await evaluate('document.querySelector("#notice").textContent'),/配色未能保存/);
	assert.equal(await evaluate(activeColor),iris);
	await toggle('#sources button');
	await shown(/已完成来源复查/);
	await shown(/强制复查/);
	const safe = await evaluate(`import('./monitor-controls.js').then(async m => m.healthReport((await window.monitor.snapshot()).sources))`);
	assert.doesNotMatch(safe,/root|instance|desktop-|session|rows/);
	assert.equal(JSON.parse(safe)[0].filesRead,1);
	await capture('health');
	await toggle('#edit-layout');
	await shown(/锁定拖动/);
	assert.equal(await evaluate('document.querySelector("#hud-display").options.length'),1);
	await click('#hud-metrics input[value=health]');
	await click('#hud-lock');
	await click('#hud-metrics button[aria-label="上移实时速率"]');
	await click('#hud-metrics button[aria-label="上移实时速率"]');
	await evaluate('document.querySelector("#hud-mode").value="1";document.querySelector("#hud-size").value=14;document.querySelector("#hud-opacity").value=90');
	await capture('layout');
	await click('#save-layout');
	await shown(/已保存浮窗布局/);
	const custom = await evaluate('window.monitor.layout()');
	assert.deepEqual(custom.metrics,['rate','total','alerts','budget','tools']);
	assert.ok(custom.locked && custom.fontSize===14 && custom.opacity===90);
	async function surface(kind) {
		for (let i = 0; i < 50; i++) {
			for (const win of BrowserWindow.getAllWindows()) {
				if (win === desktop.win || backgrounds.includes(win) || !win.isVisible() || win.webContents.isLoading()) continue;
				const selector = kind === 'strip' ? '#strip:not([hidden])' : '#tool-codex';
				if (await win.webContents.executeJavaScript(`document.body.classList.contains('${kind}') && !!document.querySelector('${selector}')`)) return win;
			}
			await delay(100);
		}
		for (const win of BrowserWindow.getAllWindows()) if (!backgrounds.includes(win) && win !== desktop.win) console.log('Surface state',win.isVisible(),await win.webContents.executeJavaScript('[document.hidden, document.body.className,document.body.innerText]'));
		throw new Error(`No visible ${kind} window`);
	}
	const {screen} = require('electron');
	console.log('Display scales',screen.getAllDisplays().map(d => d.scaleFactor));
	const target = screen.getDisplayMatching(desktop.win.getBounds());
	const primary = screen.getPrimaryDisplay();
	const secondaryOnly = process.env.OMP_SEE_TEST_SECONDARY === '1';
	if (secondaryOnly) assert.notEqual(target.id,primary.id);
	const displays = [target,...screen.getAllDisplays().filter(d => d.id !== target.id && (!secondaryOnly || d.id !== primary.id))];
	const backgrounds = await Promise.all(displays.map(async ({workArea}) => {
		const win = new BrowserWindow({x:workArea.x+30,y:workArea.y+50,width:Math.min(840,workArea.width-60),
			height:Math.min(440,workArea.height-100),frame:false,alwaysOnTop:true,show:false});
		await win.loadURL('data:text/html,' + encodeURIComponent(`<style>
			body {margin:0; background:linear-gradient(to right,white 50%,black 50%)}
			@keyframes pulse {from {opacity:0.02} to {opacity:0.08}}
			div {height:100vh; background:gray; animation:pulse 0.5s infinite alternate}
		</style><div></div>`));
		win.showInactive();
		return win;
	}));
	let background = backgrounds[0];
	assert.equal(await evaluate('document.querySelector("#toggle-hud").getAttribute("aria-checked")'), 'true');
	const hud = await surface('standard');
	assert.match(await hud.webContents.executeJavaScript('document.querySelector("#rate").title'), /2,402\.4 Token\/分\n近5分 12,012 Token\n近1小时 12,012 Token/);
	assert.equal(await hud.webContents.executeJavaScript(`document.querySelector('#health').hidden && document.querySelector('#handle').dataset.locked==='true' && document.querySelector('#rate').innerText.includes('输出/秒')`),true);
	await evaluate(`window.monitor.configureLayout({...${JSON.stringify(custom)},metrics:['total','health','rate','alerts','budget','tools'],fontSize:13,opacity:100,locked:false})`);
	assert.equal(screen.getDisplayMatching(hud.getBounds()).id,target.id);
	function backdrop(color) {
		const {x,y,width,height} = background.getBounds();
		const size = hud.getBounds();
		hud.setPosition(x + Math.round(width*(color === 'white' ? 0.25 : 0.75)-size.width/2),y + Math.round((height-size.height)/2));
		hud.moveTop();
	}
	for (const win of backgrounds) win.setAlwaysOnTop(true,'screen-saver');
	hud.setAlwaysOnTop(true,'screen-saver');
	background.moveTop();
	backdrop('white');
	async function glassState(expected) {
		const state = () => hud.webContents.executeJavaScript('document.body.dataset.glass');
		for (let i=0; i<50 && await state() !== expected; i++) await delay(50);
		if (await state() !== expected) console.log('Native state',await hud.webContents.executeJavaScript('surface.read().then(r=>r.glass)'),hud.getBounds(),background.getBounds());
		assert.equal(await state(),expected);
	}
	await glassState('bright');
	backdrop('black');
	await glassState('dark');
	const original = hud.getBounds();
	for (let i=1; i<displays.length; i++) {
		const display = displays[i];
		background = backgrounds[i];
		background.focus();
		background.moveTop();
		backdrop('white');
		await glassState('bright');
		assert.equal(screen.getDisplayMatching(hud.getBounds()).id,display.id);
		backdrop('black');
		await glassState('dark');
		console.log('Secondary display native response verified');
	}
	background = backgrounds[0];
	hud.setBounds(original);
	for (const mode of ['expanded','strip','tiny','standard']) {
		const choice = ['tiny','standard','expanded','strip'].indexOf(mode);
		await hud.webContents.executeJavaScript(`document.querySelector('#mode').click();document.querySelector('#mode-${choice}').click()`);
		await surface(mode);
		const {width,height} = hud.getContentBounds();
		const painted = () => hud.webContents.executeJavaScript(`!document.hidden && Math.abs(innerWidth-${width}) <= 1 && Math.abs(innerHeight-${height}) <= 1`);
		for (let i=0; i<30 && !await painted(); i++) await delay(50);
		assert.ok(await painted(), `HUD viewport should follow ${mode} bounds`);
		assert.equal(await hud.webContents.executeJavaScript('document.body.scrollWidth <= innerWidth'),true);
		if (mode === 'strip') {
			assert.equal((await evaluate('window.monitor.layout()')).mode,3);
			assert.ok(height < 50 && width < 260);
			assert.equal(await hud.webContents.executeJavaScript('surface.read().then(r=>r.glass)'),null);
			assert.match(await hud.webContents.executeJavaScript('document.body.innerText'), /12K Token/);
			assert.match(await hud.webContents.executeJavaScript('document.querySelector("#strip").title'), /12,012/);
			assert.equal(await hud.webContents.executeJavaScript('document.querySelector("#strip").scrollWidth <= document.querySelector("#strip").clientWidth'),true);
			fs.writeFileSync(path.resolve(__dirname,'../.tmp/monitor-strip.png'),(await hud.webContents.capturePage()).toPNG());
			await evaluate(`window.monitor.configureLayout({...${JSON.stringify(custom)},mode:3,fontSize:16})`);
			const stripText = () => hud.webContents.executeJavaScript('document.querySelector("#strip").textContent');
			for (let i=0;i<40 && !(await stripText()).includes('暂无输出记录');i++) await delay(50);
			assert.match(await stripText(), /暂无输出记录/);
			assert.match(await hud.webContents.executeJavaScript('document.querySelector("#strip").title'), /2,402\.4 Token\/分/);
			assert.equal(await hud.webContents.executeJavaScript(`document.querySelector('#handle').dataset.locked==='true' && document.body.scrollWidth <= innerWidth`),true);
			for (const [metric,expected] of [['health',/运行中 0/],['tools',/Codex 12K/],['alerts',/提醒|实时数据/],['budget',/本月|预算|计价/]]) {
				await evaluate(`window.monitor.configureLayout({...${JSON.stringify(custom)},mode:3,metrics:['${metric}']})`);
				for (let i=0;i<40 && !expected.test(await stripText());i++) await delay(50);
				assert.match(await stripText(),expected);
			}
			await evaluate(`window.monitor.configureLayout({...${JSON.stringify(custom)},mode:3,metrics:['total','health','rate','alerts','budget','tools'],fontSize:13,opacity:100,locked:false})`);
		}
	}
	fs.writeFileSync(path.resolve(__dirname,'../.tmp/monitor-hud.png'),(await hud.webContents.capturePage()).toPNG());
	console.log('Native glass bright/dark response, four modes and single-line metric selection verified');
	assert.match(await hud.webContents.executeJavaScript('document.body.innerText'), /12K Token/);
	await hud.webContents.executeJavaScript('document.querySelector("#dock").click()');
	const docked = () => hud.webContents.executeJavaScript('!document.querySelector("#restore").hidden && document.querySelector("main").hidden');
	for (let i = 0; i < 30 && !await docked(); i++) await delay(50);
	assert.ok(await docked() && hud.getBounds().width < 70);
	assert.equal(await hud.webContents.executeJavaScript('surface.read().then(r=>r.glass)'),null);
	await hud.webContents.executeJavaScript('document.querySelector("#restore").click()');
	for (let i = 0; i < 30 && await docked(); i++) await delay(50);
	assert.ok(!await docked() && hud.getBounds().width > 250);
	assert.ok(await hud.webContents.executeJavaScript('surface.read().then(r=>!!r.glass)'));
	await toggle('#toggle-hud');
	for (let i=0; i<40 && hud.isVisible(); i++) await delay(50);
	assert.equal(hud.isVisible(),false);
	background.moveTop();
	await toggle('#toggle-hud');
	for (let i=0; i<40 && !hud.isVisible(); i++) await delay(50);
	assert.equal(hud.isVisible(),true);
	backdrop('white');
	await glassState('bright');
	for (const win of backgrounds) win.destroy();
	await toggle('#toggle-hud');
	await toggle('#toggle-quick');
	for (let i = 0; i < 30 && !(await desktop.snapshot()).quick; i++) await delay(100);
	for (let i = 0; i < 30 && await evaluate('document.getElementById("toggle-hud").disabled'); i++) await delay(50);
	assert.equal(hud.isVisible(), false);
	// Bound both windows by the first possible poll after the HUD becomes visible again.
	const pollDeadline = performance.now() + 3000;
	await toggle('#toggle-hud');
	assert.equal(await surface('standard'), hud);
	desktop.win.close();
	desktop.tray.emit("click");
	const quick = await surface('quick');
	assert.equal(await quick.webContents.executeJavaScript(activeColor),iris);
	const palette = `['--chart','--cost'].map(name=>getComputedStyle(document.documentElement).getPropertyValue(name))`;
	const preview = await evaluate(`['--chart','--cost'].map(name=>getComputedStyle(document.querySelector('#themes :checked')).getPropertyValue(name))`);
	assert.ok(preview.every(Boolean) && preview[0] !== preview[1]);
	for (const win of [desktop.win,quick]) assert.deepEqual(await win.webContents.executeJavaScript(palette),preview);
	assert.deepEqual(await hud.webContents.executeJavaScript(palette),await evaluate(`['--chart','--cost'].map(name=>getComputedStyle(document.querySelector('#hud-themes :checked')).getPropertyValue(name))`));
	if (secondaryOnly) assert.equal(screen.getDisplayMatching(quick.getBounds()).id,target.id);
	await quick.webContents.executeJavaScript('document.querySelector("#unit").click()');
	assert.match(await quick.webContents.executeJavaScript('document.body.innerText'), /100%/);
	await quick.webContents.executeJavaScript('document.querySelector("#tool-codex").click();document.querySelector("#back").click()');
	assert.equal(await quick.webContents.executeJavaScript('document.querySelector("#tool-codex").getAttribute("aria-pressed")'), 'true');
	await quick.webContents.executeJavaScript('document.querySelector("#tool-codex").click()');
	async function visibleTotals() {
		assert.equal(desktop.win.isVisible(), false);
		// Chromium may report document.hidden even when the native window has focus.
		assert.ok(hud.isVisible() && !hud.isMinimized() && quick.isVisible() && !quick.isMinimized());
		assert.ok(quick.isFocused());
		const [hudTotal, detail] = await Promise.all([
			hud.webContents.executeJavaScript(`(() => {
				const total = document.querySelector('#total');
				return !document.querySelector('main').hidden && total.offsetWidth > 0 && total.innerText === '12K Token' && total.title;
			})()`),
			quick.webContents.executeJavaScript(`({
				visible: document.hasFocus() && !document.querySelector('#back').hidden && document.querySelector('#back').offsetWidth > 0,
				focus: document.activeElement.id,
				tool: document.querySelector('#handle').innerText,
				share: document.querySelector('#total').innerText,
				tokens: [...document.querySelectorAll('#rows > div')].find(row => row.firstChild.textContent === '已知 Token')?.querySelector('b').innerText
			})`),
		]);
		assert.equal(detail.visible, true);
		assert.equal(detail.focus, 'back');
		assert.equal(detail.tool, 'Codex');
		assert.equal(detail.share, '100%');
		return [hudTotal && hudTotal.match(/今日已知 Token ([\d,]+)/)?.[1], detail.tokens];
	}
	assert.deepEqual(await visibleTotals(), ['12,012', '12,012']);
	fs.appendFileSync(path.join(source, 'rows'), '7\n');
	let totals = await visibleTotals();
	while ((totals[0] !== '12,019' || totals[1] !== '12,019') && performance.now() < pollDeadline) {
		await delay(50);
		totals = await visibleTotals();
	}
	assert.deepEqual(totals, ['12,019', '12,019']);
	assert.ok(performance.now() < pollDeadline, 'Both surfaces must update before the first three-second poll');
	console.log('Live HUD and focused tray detail updated with main window hidden');
	await quick.webContents.executeJavaScript('document.querySelector("#all").click()');
	for (let i = 0; i < 30 && await evaluate('document.body.dataset.page') !== 'stats'; i++) await delay(100);
	assert.equal(await evaluate('document.querySelector("#filter-tool").value'), 'codex');
	assert.equal(await evaluate(`document.querySelector('.periods [aria-pressed=true]').dataset.period`), 'today');
	assert.equal(desktop.win.isVisible(), true);
	assert.equal(quick.isVisible(), false);
	await click('[data-tab="settings"]');
	await toggle('#toggle-hud');
	await toggle('#toggle-quick');
	await toggle('#create-backup');
	await shown(/已备份 4 条事件/);
	await toggle('#show-backups');
	await shown(/手动 ·/);
	assert.ok(await evaluate(`document.querySelector('[data-restore^="auto-"]')!==null`));
	const manual = '[data-restore^="manual-"]';
	await click(manual);
	await shown(/确认恢复/);
	await capture('backups');
	await click(manual);
	await shown(/等待恢复/);
	await click('#backup-pending button');
	await shown(/已取消恢复/);
	await click(manual);
	await shown(/确认恢复/);
	await click(manual);
	await shown(/等待恢复/);
	await click('#close-backups');
	await evaluate(`localStorage.setItem('monitorPeriod','yesterday')`);
	console.log('Live rate, health checks, HUD layout, automatic / manual backups, verification and restore cancellation passed');
	console.log('Nine tabs, budget cancellation, daily usage, report formats, docking, restore, percentages and filtered navigation passed');
	await desktop.stop();
	assert.equal(desktop.tray.isDestroyed(), true);
	assert.equal(desktop.child.exitCode, 0);
	fs.rmSync(source, { recursive: true });
	desktop = await startDesktop(data);
	await shown(/无可用来源/);
	await shown(/3 \/ 4/);
	assert.equal(await evaluate('document.querySelector("#total [title]").title'), '12,019');
	assert.notEqual(await evaluate('localStorage.getItem("monitorPeriod")'),'yesterday');
	assert.ok(await evaluate('window.monitor.backups().then(result=>result.items.some(b=>b.kind==="restore" && b.count===4))'));
	assert.equal(await theme(),'iris');
	assert.equal(await hudTheme(),'sky');
	assert.equal(await evaluate(activeColor),iris);
	console.log("Reopened", await evaluate('document.querySelector("#coverage").textContent'));
	fs.writeFileSync(path.resolve(__dirname, "../.tmp/monitor.png"), (await desktop.win.webContents.capturePage()).toPNG());
	const stopped = evaluate(`new Promise(resolve => window.monitor.onChange(async () => {
		if ((await window.monitor.snapshot()).status === 'stopped') resolve(true);
	}))`);
	assert.equal(await evaluate('window.monitor.snapshot().then(s => s.status)'), 'empty');
	desktop.child.kill();
	await shown(/采集已停止/);
	assert.equal(await stopped, true);
	await shown(/最后更新.*\d\d:\d\d/);
	await click('[data-tab="sessions"]');
	await click('[data-tab="overview"]');
	assert.equal(await evaluate('document.querySelector("#total [title]").title'), '12,019');
	await click('.periods [data-period="yesterday"]');
	await shown(/未缓存/);
	assert.equal(await evaluate('document.querySelector("#content").getAttribute("aria-busy")'), 'false');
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
