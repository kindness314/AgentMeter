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
	win.setTitle('本地用量监控 · 自动测试中，稍后自行关闭');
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
	win.close();
	assert.equal(win.isVisible(), false);
	const second = spawn(process.execPath, [__filename, name], { timeout: 5000 });
	const [code] = await once(second, "close");
	assert.equal(code, 0);
	assert.equal(win.isVisible(), true);
	assert.equal(BrowserWindow.getAllWindows().length, 1);
	console.log("Independent startup and single-instance restore verified");
	const root = path.resolve(__dirname, "../.tmp", name);
	assert.equal(process.env.USERPROFILE, root);
	const evaluate = script => win.webContents.executeJavaScript(script);
	const click = selector => evaluate(`document.querySelector(${JSON.stringify(selector)}).click()`);
	const now = Date.now();
	for (const [tool, factor] of [["omp", 2], ["pi", 1]]) {
		const dir = path.join(root, `.${tool}`, "agent", "sessions");
		fs.mkdirSync(dir, { recursive: true });
		for (let i = 0; i < 7; i++) {
			const timestamp = new Date(now - (6 - i) * 86400000).toISOString();
			const started = i === 6 ? new Date(now - 2 * 86400000).toISOString() : timestamp;
			const rows = [{ type: "session", id: `session-${i}`, timestamp: started, cwd: "D:/example" },
				{ type: "message", timestamp, id: "answer", message: { role: "assistant", model: "sample", provider: "fixture", stopReason: "stop",
					content: "DO_NOT_FORWARD", usage: { input: (i + 1) * factor * 100, output: 50, cacheRead: 20, cacheWrite: 5 } } }];
			fs.writeFileSync(path.join(dir, `${i}.jsonl`), rows.map(row => JSON.stringify(row)).join("\n") + "\n");
		}
	}
	for (let i = 0; i < 80 && !/14 \/ 14/.test(await read()); i++) await delay(100);
	assert.match(await read(), /14 \/ 14/);
	assert.equal(await evaluate('document.querySelector("#total").textContent'), '9,450');
	assert.equal(await evaluate('window.monitor.events().then(result=>result.pages.some(page=>page.includes("DO_NOT_FORWARD")))'), false);
	assert.match(await evaluate('document.querySelector("#live").innerText'),/全部工具/);
	assert.match(await evaluate('document.querySelector(".range-title").innerText'),/全部历史/);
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
	fs.writeFileSync(path.resolve(__dirname, "../.tmp/monitor-overview.png"), (await win.webContents.capturePage()).toPNG());
	const capture = async name => {
		await evaluate('new Promise(resolve=>requestAnimationFrame(()=>requestAnimationFrame(()=>resolve(true))))');
		assert.ok(await evaluate('document.documentElement.scrollWidth <= innerWidth'));
		fs.writeFileSync(path.resolve(__dirname,`../.tmp/monitor-${name}.png`),(await win.webContents.capturePage()).toPNG());
	};
	await click('#edit-dashboard');
	await click('#dashboard-items input[value="live"]');
	await click('#dashboard-items input[value="costs"]');
	await click('#dashboard-items [aria-label="上移分组明细"]');
	await click('#save-dashboard');
	assert.equal(await evaluate('document.querySelector("#live")?.offsetHeight || 0'),0);
	assert.ok(await evaluate(`!!document.querySelector('table[aria-label="费用明细"]') && document.querySelector('#groupBy').compareDocumentPosition(document.querySelector('#bucket'))===Node.DOCUMENT_POSITION_FOLLOWING`));
	await capture('custom-overview');
	await click('[data-group="omp"]');
	await click('[data-session]');
	await click('#session-dialog [data-event]');
	assert.equal(await evaluate('document.querySelector("#event-dialog").open'), true);
	await evaluate('document.querySelector("#event-dialog").close();document.querySelector("#session-dialog").close()');
	assert.equal(await evaluate('document.querySelector("#filter-tool").value'), 'omp');
	win.setSize(800, 600);
	await click('[data-tab="stats"]');
	await evaluate('new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(() => resolve(true))))');
	assert.equal(await evaluate('document.documentElement.scrollWidth <= innerWidth'), true);
	fs.writeFileSync(path.resolve(__dirname, "../.tmp/monitor-small.png"), (await win.webContents.capturePage()).toPNG());
	console.log("Native samples, usage coverage, total, privacy, event drilldown and compact layout verified");
	await click('#toggle-scenarios');
	const input = (id,value) => evaluate(`(() => { const field=document.getElementById(${JSON.stringify(id)});field.value=${JSON.stringify(value)};field.dispatchEvent(new Event(field.tagName==='SELECT'?'change':'input')); })()`);
	for (const key of ['input','cacheRead','cacheWrite','output']) await input(`scenario-${key}`,'1000');
	assert.match(await read(), /模拟总额 USD 6\.125/);
	await input('subscription-price','3.0625');
	assert.match(await read(), /没有符合条件的用量/);
	await input('subscription-mode','simulated');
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
	await click('#open-digests');
	for (let i=0;i<60 && !await evaluate('!!document.querySelector("#digest-kind")');i++) await delay(50);
	const digestTotal = () => evaluate('document.querySelector("#digest-total").innerText');
	assert.equal(await digestTotal(),'1,950');
	await capture('digests');
	const archive = await evaluate('window.monitor.digests()');
	assert.doesNotMatch(JSON.stringify(archive),/DO_NOT_FORWARD|example|session-|fixture|private|model/i);
	for (const kind of ['week','month','day']) {
		await input('digest-kind',kind);
		const expected = archive.find(row=>row.kind===kind);
		assert.equal(await digestTotal(),expected.total?.toLocaleString('zh-CN') ?? '—');
	}
	await click('#close-digests');
	await click('[data-tab="stats"]');
	console.log('Dashboard ordering, cost simulation, subscription return and automatic reports verified');
	await click('#reset');
	const sessions = path.join(root,'.pi','agent','sessions');
	const append = (id, session = 6, time = Date.now()) => fs.appendFileSync(path.join(sessions,`${session}.jsonl`),
		JSON.stringify({type:'message',id,timestamp:new Date(time).toISOString(),message:{role:'assistant',usage:{input:4,output:6}}})+'\n');
	async function total(expected) {
		const value = () => evaluate('document.querySelector("#total")?.textContent');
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
	append('added-incrementally');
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
	await search('session-6','2,270');
	await search('','9,470');
	const loaded = once(win.webContents,'did-finish-load');
	win.reload();
	await loaded;
	await total('9,470');
	console.log('Cursor recovery and live incremental totals verified');
	const minimized = once(win,'minimize');
	win.minimize();
	await minimized;
	append('while-minimized');
	for (let i=0; i<60 && await evaluate('window.monitor.snapshot().then(s=>s.total)') !== 9480; i++) await delay(100);
	assert.equal(await evaluate('window.monitor.snapshot().then(s=>s.total)'),9480);
	assert.equal(await evaluate('document.querySelector("#total").textContent'),'9,470');
	win.restore();
	await total('9,480');
	console.log('Minimized collection and restored totals verified');
	assert.ok(win.isVisible() && !win.isMinimized());
	const choose = (id,value) => evaluate(`(() => {
		const select = document.getElementById(${JSON.stringify(id)});
		select.value = ${JSON.stringify(value)};
		select.dispatchEvent(new Event('change'));
	})()`);
	assert.equal(await evaluate('window.monitor.events(undefined, [])'),false);
	assert.equal(await evaluate('window.monitor.session("pi", "default", 1)'),false);
	assert.equal(await evaluate('window.monitor.events(1, [{from:0,to:1,extra:true}])'),false);
	await choose('preset','custom');
	await choose('from','2000-01-02');
	await choose('to','2000-01-01');
	assert.match(await read(), /结束日期不能早于开始日期/);
	await choose('from','2000-01-01');
	for (let i=0;i<40 && !(await read()).includes('没有符合条件的事件');i++) await delay(50);
	assert.match(await read(),/没有符合条件的事件/);
	// Both older uses belong to today's session. Its full view must recover the deferred one.
	for (const id of ['prior-a','prior-b']) fs.appendFileSync(path.join(sessions,'6.jsonl'),
		JSON.stringify({type:'message',id,timestamp:new Date(now - 2*86400000 + 1000).toISOString(),
			message:{role:'assistant',usage:{input:0,output:0}}})+'\n');
	const knownCount = () => evaluate('window.monitor.snapshot().then(s => s.known)');
	for (let i=0;i<60 && await knownCount()!==19;i++) await delay(100);
	assert.equal(await knownCount(),19);
	await choose('preset','today');
	await total('2,280');
	await choose('compare','previous');
	await total('2,280');
	assert.match(await read(),/上一周期[\s\S]*1,950/);
	await click('[data-tab="stats"]');
	await choose('change-unit','');
	assert.equal(await evaluate(`document.querySelector('#change-unit').closest('section').querySelector('dd').innerText`), '+330');
	await click('table[aria-label="消耗变化归因"] tbody button');
	assert.ok(await evaluate('document.querySelector("#day-dialog").open && !!document.querySelector("#day-body [data-event]")'));
	await click('#close-day');
	await choose('preset','yesterday');
	await choose('preset','7d');
	await choose('preset','today');
	await total('2,280');
	const restored = once(win.webContents,'did-finish-load');
	win.reload();
	await restored;
	await total('2,280');
	assert.equal(await evaluate('document.querySelector("#preset").value'),'today');
	assert.ok(await evaluate(`!!document.querySelector('table[aria-label="费用明细"]') && !document.querySelector('#live')`));
	await click('#edit-dashboard');
	await click('#default-dashboard');
	await click('#save-dashboard');
	assert.ok(await evaluate(`!!document.querySelector('#live') && !document.querySelector('table[aria-label="费用明细"]')`));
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
	assert.equal(await evaluate('document.querySelector("#total").textContent'),'2,280');
	append('outside-today', 0, now - 6 * 86400000);
	assert.equal(await outsideToday, true, 'An unrelated session replaced the current statistics');
	assert.equal(await evaluate('document.querySelector("#total").textContent'),'2,280');
	append('inside-today');
	await total('2,290');
	await click('[data-group="pi"]');
	await click('[data-session="session-6"]');
	const ids = () => evaluate('Array.from(document.querySelectorAll("#session-body [data-event]"),node=>node.dataset.event)');
	const todayIds = await ids();
	assert.ok(todayIds.includes('inside-today') && !todayIds.includes('session'));
	await evaluate(`Array.from(document.querySelectorAll('#session-body button')).find(b=>b.textContent==='查看完整会话').click()`);
	for (let i=0;i<60 && !(await ids()).includes('prior-b');i++) await delay(50);
	assert.deepEqual(await ids(),['session','prior-a','prior-b',...todayIds]);
	await evaluate('document.querySelector(".session-flow").scrollIntoView({block:"center"})');
	assert.ok(await evaluate('document.querySelectorAll(".flow-slot input:checked").length===1 && document.querySelector(".flow-details").innerText.includes("已知 Token")'));
	await click('.flow-slot input');
	await click('.flow-open');
	assert.ok(await evaluate('document.querySelector("#event-dialog").open'));
	await click('#close-event');
	await capture('session-flow');
	await click('#close-session');
	await click('[data-tab="overview"]');
	await click('#reset');
	await total('9,500');
	assert.equal(await evaluate('document.querySelector("#preset").value'),'all');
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
		const displayed = document.querySelector('#total').textContent;
		const {status, known, total} = await window.monitor.snapshot();
		return {status, known, total, displayed};
	})()`);
	const seeded = {status:'active', known:86, total:10150, displayed:'10,150'};
	assert.deepEqual(await state(), seeded);
	// Drain creation notifications, then anchor both rounds to a fresh three-second sweep interval.
	await delay(350);
	assert.equal(await evaluate('window.monitor.rebuild()'), true);
	const deadline = performance.now() + 2500;
	await delay(350);
	assert.deepEqual(await state(), seeded);
	for (const [size, known, tokens, displayed] of [[64,150,10790,'10,790'], [65,215,11440,'11,440']]) {
		for (let i = 0; i < size; i++) append(`round-${size}-${i}`, logs[i]);
		let current = await state();
		while (current.displayed !== displayed && performance.now() < deadline) {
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
	await click('#content .budget-edit');
	await evaluate('document.querySelector("#perMinute").value=2');
	await click('#save-budget');
	await click('[data-tab="overview"]');
	for (let i=0; i<50 && !/单会话 60 秒内/.test(await read()); i++) await delay(100);
	assert.match(await read(), /单会话 60 秒内/);
	assert.equal(await evaluate('document.querySelector("#live").hidden'), false);
	console.log('Live session alert and updated policy verified');
	app.quit();
}
app.once("browser-window-created", (_, win) => inspect(win).catch(error => { console.error(error); app.exit(1); }));
