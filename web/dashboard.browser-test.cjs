// Run with bun web/dashboard.browser-test.cjs. Uses the installed Electron browser.
const assert = require("node:assert/strict");
const { spawnSync } = require("node:child_process");
const { mkdtempSync, readFileSync, rmSync } = require("node:fs");
const { createServer } = require("node:http");
const { tmpdir } = require("node:os");
const path = require("node:path");
const { setTimeout: delay } = require("node:timers/promises");

if (!process.versions.electron) {
	const profile = mkdtempSync(path.join(tmpdir(), "omp-dashboard-browser-test-"));
	try {
		const result = spawnSync(require("electron"), [__filename, `--user-data-dir=${profile}`], { stdio: "inherit", timeout: 25000 });
		if (result.error) throw result.error;
		process.exitCode = result.status ?? 1;
	} finally {
		rmSync(profile, { recursive: true, force: true, maxRetries: 5 });
	}
} else {
	const { app, BrowserWindow } = require("electron");
	app.whenReady().then(() => run(BrowserWindow)).then(code => app.exit(code), error => {
		console.error(error);
		app.exit(1);
	});
}

const provider = id => ({ id, configured: true, apiKeyKind: "none", modelCount: 0, overrideIds: [] });
const agent = (name, description, extra = {}) => ({ name, source: "project", description, ...extra });
const sessions = [{ file: "a.jsonl", cwd: "project-a", title: "Project A" }, { file: "b.jsonl", cwd: "project-b", title: "Project B" }];
const fixtureTimers = `<script>
	const realSetInterval = window.setInterval;
	window.setInterval = (callback, ms, ...args) => {
		if (ms === 20000) window.addEventListener("fixture:poll", () => callback(...args));
		else return realSetInterval(callback, ms, ...args);
	};
</script>`;

async function run(BrowserWindow) {
	const clients = new Set();
	const requests = [];
	const writes = [];
	let providers;
	let definitions;
	let holdDefinitions;
	let collection;
	let readOnly = false;
	const live = () => ({ now: Date.now(), mode: "standalone", pid: 1, today: {}, agents: [] });
	const fixture = createServer(async (req, res) => {
		const url = new URL(req.url, "http://127.0.0.1");
		const json = (body, status = 200) => res.writeHead(status, { "content-type": "application/json" }).end(JSON.stringify(body));
		if (url.pathname === "/api/events") {
			res.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-cache" });
			res.write(": ready\n\n");
			clients.add(res);
			res.once("close", () => clients.delete(res));
		} else if (url.pathname === "/api/state") {
			if (collection) return json({ ok: false, collection }, 503);
			json({
				live: live(), readOnly, controls: !readOnly,
				models: { available: [] }, providers, sessions: { rows: sessions },
				catalog: { source: "fixture", count: 1, models: [{ provider: "catalog-only", id: "listed", kind: "chat" }] },
				settings: { source: "fixture", values: {} }, paths: {}, agentDefs: [],
			});
		} else if (url.pathname === "/api/agent-defs") {
			const file = url.searchParams.get("file");
			const data = { file, agentDefs: definitions[file] };
			requests.push({ file, send: () => json(data) });
			if (!holdDefinitions) json(data);
		} else if (url.pathname === "/api/open-sessions") {
			json({ open: 0, completed: 0, pending: 0, running: 0, problem: 0 });
		} else if (req.method === "POST") {
			let body = "";
			for await (const chunk of req) body += chunk;
			writes.push([url.pathname, JSON.parse(body)]);
			json({ ok: true, message: "fixture saved", warning: "catalog reload failed" });
		} else {
			const file = url.pathname === "/" ? "index.html" : url.pathname.slice(1);
			const type = { ".html": "text/html", ".js": "text/javascript", ".css": "text/css" }[path.extname(file)];
			if (!type || !["index.html", "hud.html", "app.js", "hud.js", "glass.js", "hud.css", "styles.css"].includes(file)) return res.writeHead(404).end();
			const content = readFileSync(path.join(__dirname, file), "utf8");
			res.writeHead(200, { "content-type": type });
			res.end(file === "index.html" ? content.replace("</head>", fixtureTimers + "</head>") : content);
		}
	});
	await new Promise(resolve => fixture.listen(0, "127.0.0.1", resolve));
	const origin = `http://127.0.0.1:${fixture.address().port}`;
	const {screen} = require('electron');
	const secondary = process.env.OMP_SEE_TEST_SECONDARY === '1';
	const display = secondary ? screen.getAllDisplays().find(d=>d.id!==screen.getPrimaryDisplay().id && d.workArea.width>=800 && d.workArea.height>=600) : screen.getPrimaryDisplay();
	assert.ok(display, 'Secondary display required');
	const {x,y} = display.workArea;
	const window = new BrowserWindow({ x,y, show: false, webPreferences: { backgroundThrottling: false } });
	assert.equal(screen.getDisplayMatching(window.getBounds()).id, display.id);
	const page = code => window.webContents.executeJavaScript(code);
	const click = selector => page(`document.querySelector(${JSON.stringify(selector)}).click()`);
	const dispatchClick = selector => page(`document.querySelector(${JSON.stringify(selector)}).dispatchEvent(new MouseEvent("click", { bubbles: true }))`);
	const value = selector => page(`document.querySelector(${JSON.stringify(selector)}).value`);
	const disabled = selector => page(`document.querySelector(${JSON.stringify(selector)}).disabled`);
	const edit = (selector, value, event = "input") => page(`(() => {
		const control = document.querySelector(${JSON.stringify(selector)});
		control.focus();
		control.value = ${JSON.stringify(value)};
		control.dispatchEvent(new Event(${JSON.stringify(event)}, { bubbles: true }));
	})()`);
	const select = (selector, value) => edit(selector, value, "change");
	const emit = message => {
		assert.equal(clients.size, 1);
		for (const res of clients) res.write(`data: ${JSON.stringify(message)}\n\n`);
	};
	const invalidate = () => emit({ type: "invalidate" });
	const poll = () => page('window.dispatchEvent(new Event("fixture:poll"))');
	const afterPaint = () => page('new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(() => resolve(true))))');
	async function until(predicate, description) {
		const deadline = Date.now() + 2000;
		while (Date.now() < deadline) {
			if (await predicate()) return;
			await delay(10);
		}
		assert.fail(`Timed out waiting for ${description}`);
	}
	async function load(route, pending = null) {
		collection = pending;
		providers = [provider("alpha"), provider("beta")];
		definitions = { "a.jsonl": [agent("review", "A initial")], "b.jsonl": [agent("review", "B initial")] };
		requests.length = 0;
		writes.length = 0;
		holdDefinitions = false;
		await window.loadURL(origin + route);
		await until(() => clients.size === 1, "fixture events connection");
	}
	let failures = 0;
	async function test(name, task) {
		try {
			await task();
			console.log(`PASS ${name}`);
		} catch (error) {
			failures++;
			console.error(`FAIL ${name}\n${error.stack}`);
		}
	}
	try {
		const press = key => page(`document.activeElement.dispatchEvent(new KeyboardEvent('keydown', {key:${JSON.stringify(key)}, bubbles:true, cancelable:true}))`);
		await test('tab navigation wraps, selects the matching panel and keeps a single tab stop', async () => {
			await load('/');
			await page('document.querySelector("[role=tab]").focus()');
			for (const [key, name] of [['ArrowLeft','providers'], ['ArrowRight','overview'], ['End','providers'], ['Home','overview'], ['ArrowRight','models']]) {
				await press(key);
				assert.deepEqual(await page(`(() => {
					const tab = document.activeElement;
					const panel = document.getElementById(tab.getAttribute('aria-controls'));
					return [tab.dataset.tab, tab.getAttribute('aria-selected'), panel?.hidden, panel?.getAttribute('aria-labelledby') === tab.id,
						[...document.querySelectorAll('[role=tab]')].filter(node => node.tabIndex === 0).map(node => node.dataset.tab)];
				})()`), [name, 'true', false, true, [name]]);
			}
			assert.ok(await page(`['catalog-search','catalog-kind'].every(id => document.getElementById(id).labels[0]?.innerText.trim())`));
		});
		await test('one chart stop exposes minute totals by keyboard and pointer across live updates', async () => {
			await load('/');
			await until(() => page(`document.querySelector('#series-chart').getClientRects().length > 0`), 'initial chart');
			const now = Date.now();
			const t = Math.floor(now / 60000) * 60000;
			const series = [{ t, tokens: 321, requests: 7, cost: 1.25 }, { t: t - 60000, tokens: 42, requests: 2, cost: 0.5 }];
			const send = () => emit({ type: 'live', data: { ...live(), now, series } });
			const readout = () => page(`document.querySelector('#series-readout').innerText`);
			send();
			await until(() => page(`document.querySelector('#series-readout')?.innerText.includes('321')`), 'latest minute');
			await page(`document.querySelector('#series-chart').focus()`);
			assert.ok(await page(`document.activeElement.matches('#series-chart[role=slider]') && ![...document.activeElement.querySelectorAll('*')].some(node => node.tabIndex >= 0)`));
			await press('ArrowLeft');
			assert.match(await readout(), /42.*2 次请求.*\$0\.50/);
			assert.equal(await page(`document.activeElement.getAttribute('aria-valuetext')`), await readout());
			series[1].tokens = 123;
			send();
			await until(async () => (await readout()).includes('123'), 'updated inspected minute');
			await press('Home');
			assert.equal(await page(`document.activeElement.getAttribute('aria-valuenow')`), '1');
			await press('End');
			assert.match(await readout(), /321.*7 次请求.*\$1\.25/);
			await page(`document.querySelector('#series-chart .bar:nth-child(59)').dispatchEvent(new MouseEvent('mouseover', {bubbles:true}))`);
			assert.match(await readout(), /123.*2 次请求/);
		});
		await test('secondary chart text stays legible and compact tabs fit a narrow window', async () => {
			await load('/');
			const size = window.getContentSize();
			try {
				window.setContentSize(360, 640);
				await afterPaint();
				assert.ok(await page(`(() => {
					const luminance = color => color.match(/[0-9]+/g).slice(0,3).reduce((sum, channel, index) => {
						const v = channel / 255;
						return sum + [0.2126,0.7152,0.0722][index] * (v <= 0.04045 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4);
					}, 0);
					const foot = document.querySelector('.chart-foot');
					const style = getComputedStyle(foot);
					return parseFloat(style.fontSize) >= 12 && (luminance(style.color) + 0.05) / (luminance(getComputedStyle(foot.closest('.card')).backgroundColor) + 0.05) >= 4.5;
				})()`));
				for (const name of ['overview', 'models', 'agents', 'providers']) {
					await click(`[data-tab="${name}"]`);
					assert.ok(await page(`document.documentElement.scrollWidth <= innerWidth && document.querySelector('.tabs').scrollWidth <= innerWidth`), name);
				}
			} finally { window.setContentSize(...size); }
		});
		await test('viewer can browse models without entering credentials or sending writes', async () => {
			readOnly = true;
			try {
				await load('/');
				await until(() => disabled('#refresh-btn'), 'viewer permissions');
				await click('[data-tab="agents"]');
				assert.ok(await disabled('#cfg-batch'));
				await click('[data-tab="providers"]');
				assert.ok(await disabled('#pv-key'));
				assert.ok(await disabled('#save-provider'));
				await click('[data-tab="models"]');
				assert.ok(await disabled('#ov-save'));
				assert.equal(await disabled('#catalog-search'),false);
				await load('/hud.html');
				await until(() => disabled('#hud-refresh'), 'HUD viewer permissions');
				assert.ok(await disabled('#hud-save-task'));
				assert.equal(writes.length,0);
			} finally { readOnly = false; }
		});
		await test('localized task settings submit the selected configuration values and runtime in milliseconds', async () => {
			await load('/');
			await click('[data-tab="agents"]');
			await until(async () => await value('#cfg-percall') === 'off', 'task settings');
			await select('#cfg-percall', 'eval');
			await select('#cfg-maxeffort', 'xhigh');
			await edit('#cfg-runtime', '120000');
			await click('#save-task-cfg');
			await until(() => writes.length === 1, 'task submission');
			assert.deepEqual(writes[0], ['/api/settings', { values: {
				'task.perCallModel': 'eval', 'task.maxEffort': 'xhigh', 'task.maxRuntimeMs': 120000,
			} }]);
		});
		await test('provider credentials clear immediately on submission', async () => {
			await load('/');
			await edit('#pv-id','beta');
			await edit('#pv-base','https://provider.example/v1');
			await edit('#pv-key','FIXTURE_NEW_ENV');
			await click('#save-provider');
			await until(()=>writes.length===1,'provider update');
			assert.equal(await value('#pv-key'),'');
			assert.equal(writes[0][1].provider.apiKey,'FIXTURE_NEW_ENV');
		});
		await test("dashboard preserves unavailable model draft targets and blocks writes", async () => {
			await load("/");
			await click('[data-tab="models"]');
			await until(async () => await value("#ov-provider") === "alpha", "configured providers");
			await edit("#ov-id", "same-id");
			await edit("#ov-name", "Override draft");
			await edit("#add-id", "new-id");
			await edit("#add-name", "Addition draft");
			providers = [provider("beta")];
			invalidate();
			await until(() => page('document.querySelector("#ov-provider option[value=alpha]")?.disabled ?? true'), "provider disappearance");
			assert.equal(await value("#ov-provider"), "alpha");
			assert.equal(await value("#add-provider"), "alpha");
			for (const id of ["ov-save", "ov-delete", "add-model-btn"]) {
				assert.equal(await disabled(`#${id}`), true);
				await click(`#${id}`);
				await dispatchClick(`#${id}`);
			}
			assert.deepEqual(writes, []);
			await select("#add-provider", "beta");
			await click("#add-model-btn");
			await until(() => writes.length === 1, "explicit model addition");
			assert.deepEqual(writes[0], ["/api/models/add", { provider: "beta", model: { id: "new-id", name: "Addition draft" } }]);
			await until(() => page('[...document.querySelectorAll(".toast.warn")].some(item => item.textContent.includes("catalog reload failed"))'), "dashboard catalog warning");
			await until(async () => !await disabled("#add-model-btn"), "addition write completion");
			providers = [provider("beta"), provider("alpha")];
			invalidate();
			await until(async () => !await disabled("#ov-save"), "original provider restoration");
			await click("#ov-save");
			await until(() => writes.length === 2, "override to restored provider");
			assert.deepEqual(writes[1], ["/api/models/override", { provider: "alpha", id: "same-id", patch: { name: "Override draft" } }]);
			await click('[data-override-provider="catalog-only"]');
			assert.equal(await value("#ov-provider"), "catalog-only");
			assert.equal(await disabled("#ov-delete"), true);
			await select("#ov-provider", "beta");
			await click("#ov-delete");
			await until(() => writes.length === 3, "explicitly retargeted override deletion");
			assert.deepEqual(writes[2], ["/api/models/override", {
				provider: "beta", id: "listed",
				patch: { name: null, contextWindow: null, maxTokens: null, maxContextWindow: null, reasoning: null, api: null },
			}]);
		});
		await test("scoped agent updates preserve focus and ignore out-of-order responses", async () => {
			await load("/");
			await click('[data-tab="agents"]');
			await until(() => page('!!document.querySelector("#agent-scope option[value=\\"a.jsonl\\"]")'), "scope options");
			await select("#agent-scope", "a.jsonl");
			const model = '[data-agent="review"]';
			const body = '#agent-defs-body';
			const shows = text => page(`document.querySelector(${JSON.stringify(body)}).textContent.includes(${JSON.stringify(text)})`);
			await until(() => shows("A initial"), "initial project definitions");
			await edit(model, "draft/model");
			await page(`document.querySelector(${JSON.stringify(model)}).setSelectionRange(2, 5)`);
			definitions["a.jsonl"] = [agent("review", "A polled", { invalid: true }), agent("later", "New agent", { modelOverride: ["alpha/review-large", "beta/review-small"] })];
			await poll();
			await until(() => shows("A polled"), "poll reloading the selected project");
			assert.equal(await page("document.activeElement.dataset.agent"), "review");
			assert.deepEqual(await page("[document.activeElement.selectionStart, document.activeElement.selectionEnd]"), [2, 5]);
			assert.equal(await value(model), "draft/model");
			assert.equal(await page('document.querySelector("[data-agent-disabled=review]").checked'), true);
			holdDefinitions = true;
			definitions["a.jsonl"] = [agent("review", "A older")];
			invalidate();
			await until(() => requests.length === 3, "first invalidation request");
			assert.equal(await shows("A polled"), true);
			definitions["a.jsonl"] = [agent("review", "A newer")];
			invalidate();
			await until(() => requests.length === 4, "second invalidation request");
			requests[3].send();
			await until(() => shows("A newer"), "latest invalidation result");
			const deliveredFromA = count => page(`performance.getEntriesByType("resource").filter(({ name }) => name.endsWith("/api/agent-defs?file=a.jsonl")).length >= ${count}`);
			requests[2].send();
			await until(() => deliveredFromA(4), "older response delivered to the original scope");
			await afterPaint();
			assert.equal(await shows("A newer"), true);
			assert.equal(await shows("A older"), false);
			invalidate();
			await until(() => requests.length === 5, "refresh before changing scope");
			await select("#agent-scope", "b.jsonl");
			await until(() => requests.length === 6, "new scope request");
			assert.equal(requests[5].file, "b.jsonl");
			requests[5].send();
			await until(() => shows("B initial"), "new scope result");
			requests[4].send();
			await until(() => deliveredFromA(5), "earlier scope response delivered");
			await afterPaint();
			assert.equal(await shows("B initial"), true);
			assert.equal(await shows("A newer"), false);
			assert.equal(await value(model), "draft/model");
		});
		await test("agent array overrides stay explicit when saving a disabled change", async () => {
			await load("/");
			definitions["a.jsonl"] = [agent("review", "Candidate models", { modelOverride: ["alpha/review-large", "beta/review-small"] })];
			await click('[data-tab="agents"]');
			await until(() => page('!!document.querySelector("#agent-scope option[value=\\"a.jsonl\\"]")'), "scope options");
			await select("#agent-scope", "a.jsonl");
			await until(() => page('!!document.querySelector("[data-agent=review]")'), "agent model field");
			assert.equal(await value("[data-agent=review]"), "");
			assert.equal(await page('document.querySelector("#agent-defs-body").textContent.includes("alpha/review-large, beta/review-small")'), true);
			await click("[data-agent-disabled=review]");
			await click("[data-agent-apply=review]");
			await until(() => writes.length === 1, "disabled settings write");
			assert.deepEqual(writes[0], ["/api/agent-settings", { agent: "review", disabled: true }]);
			await until(async () => !await disabled("[data-agent-apply=review]"), "disabled write completion");
			await click("[data-agent-clear-override]");
			await click("[data-agent-apply=review]");
			await until(() => writes.length === 2, "explicit override removal");
			assert.deepEqual(writes[1], ["/api/agent-settings", { agent: "review", selector: null }]);
		});
		await test("dashboard distinguishes pending from collection failure and clears it on recovery", async () => {
			await load("/", {});
			const notice = text => page(`document.querySelector("#overview-notice").textContent.includes(${JSON.stringify(text)})`);
			await until(() => notice("正在等待首份用量快照"), "pending snapshot notice");
			collection = { error: "fixture failed" };
			await poll();
			await until(() => notice("用量采集失败"), "failed snapshot notice");
			collection = null;
			emit({ type: "live", data: live() });
			await until(async () => !await notice("用量采集失败"), "snapshot recovery");
			emit({ type: "collection-pending", failed: true });
			emit({ type: "collection-pending", failed: true });
			await until(() => notice("用量采集失败"), "collection failure event notice");
			assert.equal(await page('document.querySelectorAll("#toasts .toast").length'), 0);
			emit({ type: "live", data: live() });
			await until(async () => !await notice("用量采集失败"), "live notice recovery");
		});
		await test("HUD blocks override submission when its selected provider disappears", async () => {
			await load("/hud.html");
			window.setContentSize(300, 280);
			await afterPaint();
			assert.ok(await page(`document.body.classList.contains('simple') && document.querySelector('#hud').scrollWidth <= innerWidth && document.querySelector('#hud-close').getBoundingClientRect().right <= innerWidth`));
			window.setContentSize(412, 280);
			await click("#hud-simple");
			await afterPaint();
			assert.ok(await page(`document.querySelector('.brand-title').getBoundingClientRect().width > 0 &&
				document.querySelector('#hud-conn').getBoundingClientRect().right <= document.querySelector('.hud-actions').getBoundingClientRect().left`), 'Title and connection status must fit before the controls');
			assert.equal(await page(`document.querySelector('#m-tokens-sub').textContent`), '— 会话 · — 请求');
			assert.ok(await page(`document.querySelector('#hud').scrollWidth <= innerWidth && document.querySelector('.hud-body').getBoundingClientRect().bottom <= innerHeight`));
			await click("#hud-expand");
			window.setContentSize(432, 620);
			await afterPaint();
			assert.ok(await page(`document.documentElement.scrollHeight <= innerHeight && document.querySelector('#hud-close').getBoundingClientRect().top >= 0 && document.querySelector('.session-detail').clientHeight > 0`));
			await page(`document.querySelector('#hud-tabs [aria-selected="true"]').focus()`);
			await press('End');
			await press('ArrowLeft');
			assert.ok(await page(`document.activeElement.id === 'tab-providers' && document.activeElement.getAttribute('aria-selected')==='true' && document.querySelectorAll('#hud-tabs [tabindex="0"]').length===1 && document.querySelector('#hud').scrollWidth <= innerWidth`));
			await until(async () => await value("#hud-ov-provider") === "alpha", "HUD configured providers");
			await edit("#hud-ov-id", "hud-id");
			await edit("#hud-ov-context", "8192");
			assert.ok(await page(`document.activeElement.id==='hud-ov-context' && document.querySelector('#hud-close').getBoundingClientRect().top >= 0 && document.documentElement.scrollHeight <= innerHeight`));
			providers = [provider("beta")];
			invalidate();
			await until(() => disabled("#hud-ov-save"), "HUD submission disabling on provider removal");
			assert.equal(await value("#hud-ov-provider"), "alpha");
			await click("#hud-ov-save");
			await dispatchClick("#hud-ov-save");
			assert.deepEqual(writes, []);
			await select("#hud-ov-provider", "beta");
			await click("#hud-ov-save");
			await until(() => writes.length === 1, "HUD explicit override retargeting");
			assert.deepEqual(writes[0], ["/api/models/override", { provider: "beta", id: "hud-id", patch: { contextWindow: 8192 } }]);
			await until(() => page('[...document.querySelectorAll(".hud-toast.warn")].some(item => item.textContent.includes("catalog reload failed"))'), "HUD catalog warning");
		});
	} finally {
		window.destroy();
		fixture.closeAllConnections();
		await new Promise(resolve => fixture.close(resolve));
	}
	return failures ? 1 : 0;
}
