import { activityHistory, analyze, comparisonPeriod, decodeHistoryPage, decodePage, errorCode, fieldLabels, modelTrend, prepareHistory, range, report, summarizeHistory } from './analytics.js';
import * as panel from './monitor-panel.js';
import { defaults as watchDefaults, monthlyWatch, validatePolicy, watchSpan } from './budget.js';
import { applyPrices, equivalentSummary, inclusiveInput, priceBook, supportsRates } from './pricing.js';
import { formWarning, healthReport, liveSection, restorePreferences, setupControls, setupDashboard, showLive, syncPreferences } from './monitor-controls.js';
import { scenarioView } from './scenario-panel.js';
import { openDigests } from './digest-panel.js';
import { tokenValue } from './token-format.js';
import { referenceStart } from './usage-diagnosis.js';
import { costLeaders } from './insights.js';

const { monitor } = window;
const { el, button, display, dimensions, options } = panel;
const { tool: tools } = fieldLabels;
const byId = id => document.getElementById(id);
const content = byId('content');
const preset = byId('preset');
const periodButtons = document.querySelectorAll('.periods [data-period]');
let selectedPeriod = 'all';
const search = byId('search');
const filters = byId('filters');
const sessionDialog = byId('session-dialog');
const sessionScope = byId('session-scope');
const messages = {
	scanning: ['正在导入', ''],
	checking: ['正在补齐历史', '正在核对离线期间的记录，当前统计尚未补齐。'],
	active: ['正在采集', ''],
	empty: ['无可用来源', '当前没有可用的数据源。这里保留本机已保存的历史。'],
	failed: ['来源读取失败', '部分记录可能尚未更新。请检查数据源状态和目录权限。'],
	retry: ['正在重试', '暂时无法刷新用量，稍后自动重试。'],
	stopped: ['采集已停止', '无法连接采集进程。请从系统托盘退出后重新启动。'],
};
const defaults = () => ({ filters: {}, search: '', groupBy: 'tool', bucket: 'day', compare: '' });
let query = defaults();
let page = 'overview';
let showExited = false;
let showRecords = false;
let rows = [];
const availableTools = new Set();
let history = prepareHistory(rows);
let snapshot;
let revision;
let cursor;
let loadedRange;
// The cursor belongs to the worker selection. A narrower view shares its rows
// without changing that selection, so returning to it still accepts deltas.
let source, rangeExpiry, membership, previousView;
function releaseSource() {
	if (pending) {
		rangeExpiry = setTimeout(releaseSource,1000);
		return;
	}
	source = {rows,history,key:loadedRange,ranges:JSON.parse(loadedRange),partial:source.partial};
	membership = rangeExpiry = cursor = previousView = undefined;
}
function covers(ranges) {
	if (!source || ranges === null) return false;
	if (!source.ranges) return true;
	if (!ranges) return false;
	const [first] = source.ranges;
	const now = Date.now();
	// Ownership outside the first worker period was not requested.
	if (ranges[0].from <= now && now < ranges[0].to && !(first.from <= now && now < first.to)) return false;
	return ranges.every(({from,to}) => source.ranges.some(span => span.from <= from && to <= span.to
		&& (!source.partial || span.to === to)));
}
let loadedAt, stopped = false;
function decodeEvents(events) {
	const batch = [];
	for (const page of events.pages) batch.push(...decodePage(JSON.parse(page)));
	if (book.size) applyPrices(batch, book);
	return batch;
}
function showRange(ranges, key, switching = false) {
	// Retain one larger subview, sharing its row objects with the worker selection.
	const cached = switching && previousView?.key === key ? previousView : undefined;
	if (cached || !switching) previousView = undefined;
	if (switching && membership && key !== source.key && rows.length > (previousView?.rows.length ?? 0)) {
		previousView = {key:loadedRange,rows,history,membership};
	}
	if (key === source.key) {
		previousView = undefined;
		clearTimeout(rangeExpiry);
		membership = rangeExpiry = undefined;
		rows = source.rows;
		history = source.history;
	} else if (cached) {
		({rows,history,membership} = cached);
	} else {
		const now = Date.now();
		membership = new Set();
		rows = source.history.sessionRows(ranges,ranges[0].from <= now && now < ranges[0].to,membership);
		history = prepareHistory(rows,snapshot.uncertain,snapshot.occupied);
		// Incoming events must not extend the lifetime of an unused larger selection.
		rangeExpiry ??= setTimeout(releaseSource,60000);
	}
	watch = null;
	availableTools.clear();
	for (const row of rows) availableTools.add(row.tool || '未知');
	syncToolChoices();
	lastScope = undefined;
	filterValues = null;
}
let result;
let view;
let lastScope;
let previousGroup;
let filterValues;
const fromDate = byId('from'), toDate = byId('to');
const swapDates = byId('swap-dates');
let lastCustom;
const dateHint = byId('date-hint'), defaultDateHint = dateHint.textContent;
let timer, searchTimer, noticeTimer, periodTimer;
let composingSearch = false;
let noticeKind;
let visible = false;
let pending = false;
let again = false;
let busy = false, updatingPrices = false;
function applyTheme(node, key, [,seed,secondary,tertiary]) {
	if (node.dataset.theme === key && node.style.getPropertyValue('--seed') === seed) return;
	node.dataset.theme = key;
	node.style.setProperty('--seed',seed);
	node.style.setProperty('--secondary',secondary ?? '');
	node.style.setProperty('--tertiary',tertiary ?? '');
}
function themeOptions(group, field) {
	let selected, request;
	const inputs = new Map();
	group.onchange = async event => {
		const current = request = monitor.setTheme(event.target.value,field);
		const saved = await current.catch(() => false);
		if (current !== request) return;
		request = undefined;
		if (!saved) {
			inputs.get(selected).checked = true;
			notify('配色未能保存，请检查本地设置目录是否可写。','theme-error');
		} else if (noticeKind === 'theme-error') clearNotice();
	};
	return (key, colors, panel) => {
		if (!inputs.size) {
			function option(id,name) {
				const input = document.createElement('input');
				input.type = 'radio';
				input.name = field;
				input.value = id;
				inputs.set(id,input);
				group.append(el('label','',input,name));
				return input;
			}
			if (panel) option('panel','跟随面板');
			for (const [id,palette] of Object.entries(colors)) applyTheme(option(id,palette[0]),id,palette);
		}
		if (panel) applyTheme(inputs.get('panel'),panel,colors[panel]);
		selected = key;
		if (!request) inputs.get(key).checked = true;
	};
}
const panelThemes = themeOptions(byId('themes'),'theme');
const hudThemes = themeOptions(byId('hud-themes'),'hudTheme');
monitor.onTheme((key, colors, hudKey) => {
	applyTheme(document.documentElement,key,colors[key]);
	panelThemes(key,colors);
	hudThemes(hudKey,colors,key);
});
monitor.onAccent(seed => {
	for (const node of document.querySelectorAll(':root[data-theme="system"], .theme-options input[data-theme="system"]')) {
		node.style.setProperty('--seed',seed);
	}
});
const enhanced = await monitor.enhanced();
if (enhanced) {
	for (const id of ['source-tool','add-source','backup-copies','backup-destination']) byId(id).hidden = true;
	byId('source-help').textContent = '增强模式只读取管理员授权的目录。如需增减目录，请联系管理员。';
	byId('backup-protection').textContent = '备份由采集服务账户加密。增强模式仅支持服务本地备份。';
	document.querySelector('main > footer').textContent = '退出桌面端后，独立采集服务仍会继续采集。';
}
const loadBackups = setupControls(runAction, notify);
try { await restorePreferences(); }
catch { notify('无法恢复本地设置，已保留恢复文件。'); }
let simulating = false;
let latestPrices = false;
const equivalents = new WeakMap();
function selectedUsage(metadata, leaders) {
	const usage = [];
	history.visitUsage({...metadata, comparisonRange:null}, (row,project) => {
		usage.push(row);
		leaders?.add(row,project);
	});
	return usage;
}
function equivalentCosts(result) {
	let summary = equivalents.get(result);
	if (!summary || summary.latest !== latestPrices) {
		const leaders = summary ? null : costLeaders();
		const values = equivalentSummary(selectedUsage(result.metadata, leaders), book, latestPrices);
		summary = { latest:latestPrices, values, leaders:summary?.leaders ?? leaders.read() };
		equivalents.set(result, summary);
	}
	return panel.equivalentCosts(summary.values, latestPrices, latest => {
		latestPrices = latest;
		render();
	}, quoteStatus, result.totals, summary.leaders);
}
const dashboard = setupDashboard(() => { savePreferences(); render(); });
const usageWindows = byId('usage-windows');
function showBudgetNotice() {
	return page === 'overview' && dashboard.items.includes('budget') && policy !== watchDefaults && !query.compare;
}
function savePreferences() {
	void syncPreferences().then(ok => {
		if (!ok) notify('单价或预算无法同步，请检查设置及备份状态。');
	}).catch(() => notify('未能同步本地备份设置。'));
}

function dateText(ms) {
	const date = new Date(ms);
	return `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, '0')}-${String(date.getDate()).padStart(2, '0')}`;
}
let rollingNow = Date.now();
const rollingPeriod = () => selectedPeriod === '5h' || selectedPeriod === '24h';
function period() {
	if (page === 'budget') return watchSpan();
	if (rollingPeriod()) return range(selectedPeriod, rollingNow);
	if (selectedPeriod !== 'custom') return range(selectedPeriod);
	return customPeriod();
}
function customPeriod() {
	const from = new Date(`${fromDate.value}T00:00:00`);
	const end = new Date(`${toDate.value}T00:00:00`);
	const to = end.setDate(end.getDate() + 1);
	return from < to ? { from: from.getTime(), to } : null;
}
function showDateError(invalid) {
	const start = invalid && !Number.isFinite(Date.parse(`${fromDate.value}T00:00:00`));
	const end = invalid && !Number.isFinite(Date.parse(`${toDate.value}T00:00:00`));
	const reversed = invalid && !start && !end;
	const message = reversed ? '结束日期不能早于开始日期。'
		: start && end ? '请填写开始日期和结束日期。'
		: start ? '请填写完整的开始日期。'
		: end ? '请填写完整的结束日期。' : defaultDateHint;
	if (dateHint.textContent === message) return;
	if (start) fromDate.setAttribute('aria-invalid', 'true');
	else fromDate.removeAttribute('aria-invalid');
	if (end || reversed) toDate.setAttribute('aria-invalid', 'true');
	else toDate.removeAttribute('aria-invalid');
	swapDates.hidden = !reversed;
	dateHint.className = invalid ? 'warning' : 'muted';
	dateHint.textContent = message;
}
function isCurrentWindow(span) {
	if (rollingPeriod()) return true;
	const now = Date.now();
	return span.from <= now && now < span.to;
}
function eventRanges(span) {
	if (!span) return null;
	if (page === 'budget') return [span];
	if (selectedPeriod === 'all') return undefined;
	const comparison = comparisonPeriod(span.from, span.to, query.compare, selectedPeriod);
	if (page === 'evaluation') span = {from:referenceStart(span.from),to:span.to};
	// The query moves with the clock, but the worker cursor can span entire hours.
	if (rollingPeriod()) {
		const hour = 3600000;
		const cover = ({from,to}) => ({from:Math.floor(from/hour)*hour, to:Math.ceil(to/hour)*hour});
		if (comparison) return [cover(span),cover(comparison)];
		span = cover(span);
	}
	if (comparison) return [span, comparison];
	if (showBudgetNotice()) {
		const month = watchSpan();
		if (span.from > month.from || span.to < month.to) return [span, month];
	}
	return [span];
}
function setPeriod(value, defer = false) {
	previousGroup = null;
	selectedPeriod = value;
	byId('dates').hidden = value !== 'custom';
	if (value === 'all') query.compare = '';
	if (value === 'custom' && !customPeriod()) {
		const { from, to } = lastCustom ?? range('7d');
		fromDate.value = dateText(from);
		toDate.value = dateText(to - 1);
	}
	if (rollingPeriod()) rollingNow = Date.now();
	query.bucket = rollingPeriod() || value === 'today' || value === 'yesterday' ? 'hour' : value === 'year' ? 'month' : 'day';
	if (defer) schedulePeriodRefresh();
	changed();
}
function setFilter(key, value) {
	if (value) query.filters[key] = value;
	else delete query.filters[key];
}
function changeFilter(key, value) {
	setFilter(key, value);
	// Switching between all and unpriced leaves the breakdown's rows unchanged.
	changed(key === 'pricing' && (!value || value === 'unpriced') && searchTimer === undefined);
}
function fillFilters() {
	if (filters.hidden || filterValues) return;
	filterValues = new Map();
	for (const key of Object.keys(dimensions)) {
		if (key === 'tool') continue;
		const choices = new Set([key === 'errorClass' ? 'unknown' : '未知']);
		if (key === 'sessionType') { choices.add('main'); choices.add('child'); }
		else if (key === 'status' || key === 'pricing') {
			choices.clear();
			for (const value of Object.keys(key === 'status' ? fieldLabels.status : panel.pricing)) choices.add(value);
		} else {
			for (const row of rows) if (row[key]) choices.add(key === 'errorClass' ? errorCode(row[key]) : row[key]);
		}
		const items = Array.from(choices, value => new Option(display(key, value), value));
		const select = byId(`filter-${key}`);
		select.replaceChildren(new Option('全部', ''), ...items);
		filterValues.set(key, choices);
	}
}
function syncToolChoices() {
	const selected = query.filters.tool ?? '';
	const select = byId('filter-tool');
	const keys = [...availableTools];
	if (selected && !availableTools.has(selected)) keys.push(selected);
	keys.sort();
	if (select.options.length !== keys.length + 1 || keys.some((key,i) => select.options[i+1].value !== key)) {
		select.replaceChildren(new Option('全部工具',''),...keys.map(key=>new Option(display('tool',key),key)));
	}
	select.value = selected;
}
function syncQuery() {
	for (const item of periodButtons) item.setAttribute('aria-pressed', String(item.dataset.period === selectedPeriod));
	preset.value = extraPeriods.has(selectedPeriod) ? selectedPeriod : '';
	fillFilters();
	syncToolChoices();
	const selection = byId('selection');
	const selected = selection.contains(document.activeElement) ? document.activeElement : null;
	const neighbor = selected?.nextElementSibling ?? selected?.previousElementSibling;
	selection.replaceChildren();
	if (previousGroup && page === 'sessions') {
		const back = button('返回分组', () => {
			setSearch(previousGroup.search);
			query.filters = previousGroup.filters;
			navigate(previousGroup.origin, true);
		});
		back.id = 'return-group';
		selection.append(back);
	}
	for (const [key, text] of Object.entries(dimensions)) {
		if (key === 'tool') continue;
		const value = query.filters[key];
		if (!filters.hidden) {
			const select = byId(`filter-${key}`);
			// A selection from another date stays available only until it is cleared.
			const choices = filterValues.get(key);
			const last = select.lastElementChild;
			if (last.value !== value) {
				if (!choices.has(last.value)) last.remove();
				if (value && !choices.has(value)) select.add(new Option(display(key, value), value));
			}
			select.value = value ?? '';
		}
		if (!value) continue;
		const label = display(key, value);
		const clear = button(`${text} ·`, () => changeFilter(key, ''), 'selected');
		clear.append(panel.groupLabel(label, key === 'project'), '移除');
		clear.id = `remove-filter-${key}`;
		clear.title = `移除${text}筛选 · ${label}`;
		selection.append(clear);
	}
	selection.hidden = !selection.childElementCount;
	if (selected) {
		const current = byId(selected.id);
		if (current) current.focus({ preventScroll: true });
		else if (selected.classList.contains('selected')) {
			const next = neighbor && byId(neighbor.id);
			(next ?? byId('filter-toggle')).focus();
		}
	}
	byId('filter-toggle').textContent = filters.hidden ? '更多筛选' : '收起筛选';
	byId('filter-toggle').setAttribute('aria-expanded', String(!filters.hidden));
}
function changed(keepUnpriced = false) {
	flushSearch();
	panel.resetPages(!!previousGroup, keepUnpriced);
	syncQuery();
	render();
}
function setSearch(text) {
	cancelSearch();
	search.value = query.search = text;
}
function reset(tool = '') {
	query = defaults();
	setSearch('');
	setFilter('tool', tool);
	filters.hidden = true;
	previousGroup = null;
	byId('dates').hidden = true;
	selectedPeriod = 'all';
}
function resetQuery() {
	lastCustom = undefined;
	fromDate.value = toDate.value = '';
	localStorage.setItem('monitorPeriod', 'all');
	savePreferences();
	reset();
	changed();
}
function syncVisibility() {
	const firstRun = page === 'overview' && snapshot?.count === 0 && !snapshot.progress;
	byId('query').hidden = firstRun || page === 'settings' || page === 'budget' || !!snapshot?.progress;
	byId('report-actions').hidden = page !== 'reports' || !snapshot || !!snapshot.progress;
	byId('detail').hidden = !byId('detail').textContent || (firstRun && document.body.dataset.state === 'empty');
}
function showSources() {
	navigate('settings');
	const tool = byId(enhanced ? 'export-health' : 'source-tool');
	tool.scrollIntoView({block: 'center'});
	tool.focus({preventScroll:true});
}
function navigate(next, keepGroups = false) {
	flushSearch();
	dismissSaveConfirmation();
	page = next;
	if (!keepGroups) {
		simulating = false;
		if (page !== 'sessions') previousGroup = null;
	}
	document.body.dataset.page = page;
	for (const tab of document.querySelectorAll('[data-tab]')) {
		if (tab.dataset.tab === page) tab.setAttribute('aria-current', 'page');
		else tab.removeAttribute('aria-current');
	}
	if (page !== 'sessions') {
		showExited = false;
		showRecords = false;
	}
	byId('settings').hidden = page !== 'settings';
	showLive(snapshot?.live, !stopped && page === 'overview', snapshot?.quotas);
	if (page === 'settings') {
		if (snapshot) updateSources(snapshot.sources);
		void loadBackups();
	}
	content.hidden = page === 'settings';
	syncVisibility();
	panel.resetPages(keepGroups || !!previousGroup);
	syncQuery();
	window.scrollTo(0, 0);
	render();
}
function drill(filters, linkId) {
	flushSearch();
	showRecords = true;
	previousGroup = { filters: query.filters, search: query.search, origin: page, scroll: window.scrollY, linkId };
	query.filters = { ...query.filters, ...filters };
	navigate('sessions', true);
	byId('return-group').focus();
}
function openSession(target) {
	const same = row => row.tool === target.tool && row.instance === target.instance && row.session === target.session;
	const matched = result.sessions.find(same);
	const error = target.kind === 'error' || target.kind === 'tool_error' ? target : undefined;
	const reading = { error, time: error?.time };
	const all = selectedPeriod === 'all' && !query.search && !Object.keys(query.filters).length;
	const body = byId('session-body');
	const title = byId('session-title');
	const filtered = { node: panel.sessionDetails(matched, result.events.filter(same), { ...reading }) };
	let complete, current;
	function show(view) {
		if (current) {
			current.top = sessionDialog.scrollTop;
			const grid = current.node.querySelector('.list .scroll');
			if (grid) current.scroll = { left: grid.scrollLeft, top: grid.scrollTop };
		}
		current = view;
		body.replaceChildren(view.node);
		title.textContent = all || view === complete ? '完整会话' : '会话详情 · 当前筛选';
		sessionScope.textContent = view === complete ? '返回匹配结果' : '查看完整会话';
		if (!sessionDialog.open) panel.showDetail(sessionDialog);
		else sessionScope.focus({ preventScroll: true });
		if (view.scroll) view.node.querySelector('.list .scroll')?.scrollTo(view.scroll);
		sessionDialog.scrollTop = view.top ?? 0;
		if (error && view.top == null) {
			const link = view.node.querySelector('[data-event][aria-current="true"]');
			if (link) {
				link.scrollIntoView({ block: 'center', inline: 'nearest' });
				sessionDialog.scrollTop = sessionDialog.scrollHeight;
				link.focus({ preventScroll: true });
			}
		}
	}
	async function expand() {
		if (current === complete) return show(filtered);
		// Reuse the dialog only while its events, prices and session state are unchanged.
		if (complete && complete.revision === revision && complete.history === history) return show(complete);
		const version = { revision, history, top: complete?.top, scroll: complete?.scroll };
		let records;
		if (rows.some(row => row.partial && same(row))) {
			sessionScope.disabled = true;
			sessionScope.textContent = '正在读取完整会话…';
			const reply = await monitor.session(target.tool, target.instance, target.session).catch(() => false);
			if (!sessionDialog.open || !filtered.node.isConnected) return;
			sessionScope.disabled = false;
			if (!reply || !reply.pages.length) {
				sessionScope.textContent = '读取失败，点击重试';
				sessionScope.focus({ preventScroll: true });
				return;
			}
			records = decodeEvents(reply);
		} else {
			records = rows.filter(same);
			if (!records.length) {
				sessionScope.textContent = '会话已不在当前记录中';
				return;
			}
		}
		const full = analyze(prepareHistory(records,snapshot?.uncertain,snapshot?.occupied));
		complete = { ...version, node: panel.sessionDetails(full.sessions[0], full.events, reading) };
		show(complete);
	}
	sessionScope.hidden = all;
	sessionScope.disabled = false;
	sessionScope.onclick = all ? null : expand;
	show(filtered);
}
function rangeLabel({from, to}, comparison = false) {
	if (rollingPeriod()) {
		const stamp = ms => `${dateText(ms).slice(comparison ? 0 : 5)} ${new Date(ms).toTimeString().slice(0,5)}`;
		const span = `${stamp(from)} 至 ${stamp(to-1)}`;
		return comparison ? span : `近 ${selectedPeriod === '5h' ? 5 : 24} 小时 · ${span}`;
	}
	if (selectedPeriod === 'all') return '全部历史';
	const start = dateText(from), end = dateText(to - 1);
	if (!comparison && selectedPeriod === 'today') return `今天 · ${start}`;
	if (!comparison && selectedPeriod === 'yesterday') return `昨天 · ${start}`;
	return start === end ? start : `${start} 至 ${end}`;
}
function scopeLine(metadata) {
	const compare = el('select');
	compare.id = 'compare';
	options(compare, { '': '不对比', previous: '环比', year: '同比' }, query.compare);
	compare.disabled = selectedPeriod === 'all';
	compare.title = compare.disabled ? '请选择有限的日期范围后再对比' : '选择对比区间';
	compare.onchange = () => { query.compare = compare.value; changed(); };
	const scope = el('div', 'heading scope');
	if (simulating) scope.append(el('p', 'muted', `${rangeLabel(metadata)} · ${metadata.timeZone}`));
	if (page === 'stats') {
		const toggle = button(simulating ? '返回费用分析' : '成本模拟与订阅回本', () => { flushSearch(); simulating = !simulating; render(); }, '');
		toggle.id = 'toggle-scenarios';
		scope.append(toggle);
		if (simulating) return scope;
	}
	if (page === 'stats' && result.totals.count) {
		const projects = button('项目成本', () => {
			if (query.groupBy !== 'project' || searchTimer !== undefined) {
				query.groupBy = 'project';
				changed();
			}
			const section = content.querySelector('.projects');
			section?.scrollIntoView({ block: 'start' });
			section?.querySelector('select, button').focus({ preventScroll: true });
		}, '');
		projects.id = 'project-costs';
		scope.append(projects);
	}
	const label = el('label', '', '区间对比', compare);
	if (metadata.comparisonRange) {
		const hint = el('span', 'muted', `对比期 ${rangeLabel(metadata.comparisonRange, true)}`);
		hint.id = 'compare-range';
		compare.setAttribute('aria-describedby', hint.id);
		scope.append(el('div', 'line compare-period', hint, label));
	} else scope.append(label);
	return scope;
}
const modelRows = new WeakMap();
function periodModels(result) {
	let rows = modelRows.get(result);
	if (!rows) {
		const {metadata} = result;
		rows = modelTrend(visit => history.visitUsage({...metadata,comparisonRange:null}, visit), metadata.bucket);
		modelRows.set(result, rows);
	}
	return rows;
}
function reportReady() {
	return page === 'reports' && (view === 'results' || view === 'empty-library');
}
function sendReport(save) {
	applySearch();
	if (!reportReady()) return;
	return runAction(async () => {
		const format = byId('format').value;
		const text = report(result, format, periodModels(result));
		const ok = await (save ? monitor.save(format, text) : monitor.copy(text));
		if (ok) notify(save ? '报告已导出' : '报告已复制');
		else notify(save ? '未导出报告' : '复制失败，请重试');
	});
}
byId('copy').onclick = () => sendReport(false);
byId('save').onclick = () => sendReport(true);
byId('open-digests').onclick = () => openDigests(runAction);
function openSessions(status) {
	setFilter('status',status);
	navigate('sessions');
}
function openFailedSessions() { openSessions('failed'); }
function render() {
	if (page === 'settings') return;
	if (stopped && !loadedAt) {
		view = 'offline';
		content.setAttribute('aria-busy','false');
		content.replaceChildren(el('p','muted','采集已中断，尚未取得完整的历史记录。'));
		updateBusy();
		return;
	}
	if (!snapshot) return;
	if (snapshot.progress) {
		view = 'progress';
		const {tool,done,total} = snapshot.progress;
		content.setAttribute('aria-busy','false');
		const label = `正在扫描 ${tools[tool] ?? tool}`;
		const bar = el('progress');
		bar.max = total;
		bar.value = done;
		bar.setAttribute('aria-label',label);
		const metrics = el('dl','metrics compact');
		for (const [name,value] of [['已入库 Token',snapshot.total],['已知用量记录',snapshot.known],['已入库事件',snapshot.count]]) {
			metrics.append(el('div','',el('dt','',name),el('dd','',name === '已入库 Token' ? tokenValue(value) : value?.toLocaleString('zh-CN') ?? '—')));
		}
		content.replaceChildren(el('div','heading',el('h2','',label),el('span','muted',`${done} / ${total} 个文件`)),
			bar,metrics,el('p','muted','统计随导入更新。扫描结束后自动显示完整明细。'));
		return;
	}
	if (page === 'overview' && !snapshot.count) {
		if (view !== 'first-run') {
			const start = button(enhanced ? '查看授权数据源' : '查看数据源并添加目录', showSources, 'primary');
			start.id = 'source-start';
			content.replaceChildren(el('div','first-run',el('h2','','还没有用量记录'),
				el('p','muted','在常用工具中完成一次对话，AgentMeter 会自动读取本机日志。'),
				el('p','muted',enhanced ? '请确认日志位于管理员授权的采集目录中。' : '如果日志放在其他位置，请选择工具并添加对应的会话目录。'), start));
			if (dashboard.items.includes('live')) content.append(usageWindows);
			view = 'first-run';
			content.setAttribute('aria-busy','false');
		}
		return;
	}
	const span = period();
	showDateError(!span);
	if (!span) {
		view = 'invalid';
		content.replaceChildren();
		content.setAttribute('aria-busy', 'false');
		updateBusy();
		return;
	}
	const sameRange = loadedRange === JSON.stringify(eventRanges(span));
	if (stopped && !sameRange && loadedRange !== undefined) {
		view = 'offline';
		content.setAttribute('aria-busy','false');
		content.replaceChildren(el('p','muted','此区间未缓存。请切回上次查看的范围，或重新启动后加载。'));
		updateBusy();
		return;
	}
	if (!stopped && (revision !== snapshot.revision || !sameRange)) {
		if (view !== 'loading' || (byId('compare') && document.activeElement.id !== 'compare')) {
			view = 'loading';
			content.setAttribute('aria-busy', 'true');
			const loading = el('p', 'muted', '正在加载所选区间…');
			const active = document.activeElement;
			if (active.id === 'compare') {
				content.replaceChildren(el('div', 'heading scope', loading, active.closest('label')));
				active.focus({ preventScroll: true });
			} else content.replaceChildren(loading);
			updateBusy();
		}
		if (periodTimer === undefined) void refresh();
		return;
	}
	const budget = page === 'budget';
	if (!budget && selectedPeriod === 'custom') lastCustom = span;
	const overviewAlerts = showBudgetNotice();
	if ((budget || overviewAlerts) && (!watch || Date.now() >= watch.nextAt)) watch = monthlyWatch(rows, policy);
	const summary = page === 'overview' || page === 'stats' || page === 'reports';
	const activity = page === 'activity';
	const currentWindow = isCurrentWindow(span);
	const scope = JSON.stringify([span, selectedPeriod, query, activity, currentWindow]);
	// Reuse an open drilldown's aggregates until the selection or the data changes.
	if (budget) {
		result = { metadata: span, watch };
		lastScope = 'budget';
	} else if (!result || scope !== lastScope || (!activity && !summary && !result.events)) {
		const read = activity ? activityHistory : summary ? summarizeHistory : analyze;
		result = read(history, { ...span, ...query, preset: selectedPeriod, currentWindow });
		lastScope = scope;
	}
	const parts = [];
	const { totals, metadata } = result;
	const eventCount = result.events?.length ?? result.eventCount;
	if (budget) {
		parts.push(panel.budgetView(result.watch, policy, policyError, editBudget));
	} else if (activity) {
		const spanText = rangeLabel(span);
		parts.push(panel.activityView(result, spanText));
	} else if (page === 'stats' && simulating) {
		// A rolling window advances on each refresh, but its subscription draft stays with the preset.
		const pricePeriod = rollingPeriod() ? selectedPeriod : [metadata.from, metadata.to];
		parts.push(scopeLine(metadata), scenarioView(selectedUsage(metadata), rules, pricePeriod, () => {
			navigate('settings');
			const add = byId('add-rate');
			const target = add.hidden ? byId('rates') : add;
			target.scrollIntoView({ block: 'center' });
			target.focus({ preventScroll: true });
		}));
	} else if (summary) {
		if (page !== 'overview' || selectedPeriod !== 'all') parts.push(scopeLine(metadata));
		const costs = () => panel.breakdown(result, value => changeFilter('pricing', value), drill, editRate);
		const trend = () => panel.trend(result, value => { query.bucket = value; changed(); }, periodModels);
		const groups = () => panel.groups(result, page !== 'overview', value => { query.groupBy = value; changed(); }, drill);
		const counts = () => el('section', 'usage-summary',
			el('div', 'line range-title', el('h2', '', rangeLabel(metadata)), el('span', 'muted', `${query.filters.tool ? panel.display('tool',query.filters.tool) : '全部工具'} · ${metadata.timeZone}`)),
			panel.summary(totals,page === 'overview' && currentWindow && !query.filters.status && !query.search
				? () => navigate('sessions') : null,page === 'overview' ? () => navigate('stats') : null),
			panel.countLine(totals, eventCount));
		if (page === 'overview') {
			if (query.compare) parts.push(panel.comparison(result));
			const widgets = {
				live: () => liveSection, summary: counts, costs, trend, groups,
				activity: () => el('div', 'line activity',
					totals.waiting ? button(`待处理 ${totals.waiting}`, () => openSessions('waiting'), 'link warning') : '',
					totals.unverified ? button(`待核实 ${totals.unverified}`, () => openSessions('unverified')) : '',
					panel.failedSessions(totals.failed,openFailedSessions), el('span','muted',`运行中 ${totals.active}`),
					button('会话明细', () => navigate('sessions')), button('错误记录', () => navigate('errors'))),
				budget: () => overviewAlerts ? panel.budgetNotice(watch, () => navigate('budget'))
					: el('div','line month-notice',button('本月预算', () => navigate('budget'))),
			};
			let actions;
			for (const key of dashboard.items) {
				if (!eventCount && (key === 'trend' || (!totals.active && ['activity','groups'].includes(key)))) continue;
				const section = widgets[key]();
				if (key === 'activity' || key === 'budget') {
					if (!actions) parts.push(actions = el('div','overview-actions'));
					actions.append(section);
				} else {
					actions = undefined;
					const previous = parts.at(-1);
					if ((key === 'live' && previous?.classList.contains('usage-summary')) || (key === 'summary' && previous === liveSection)) {
						parts[parts.length - 1] = el('div', 'overview-totals', previous, section);
					} else parts.push(section);
				}
			}
			if (dashboard.items.includes('live')) {
				const index = parts.findIndex(item => item === liveSection || item.contains(liveSection));
				parts.splice(index + 1, 0, usageWindows);
			}
		} else {
			const emptyStats = page === 'stats' && !eventCount;
			if (!emptyStats) parts.push(counts());
			if (query.compare) parts.push(panel.comparison(result));
			if (page === 'stats' && !emptyStats) parts.push(equivalentCosts(result));
			if (page === 'stats' && result.comparison && (totals.count || result.comparison.count)) parts.push(panel.changeView(history, result));
			if (!emptyStats) {
				if (page === 'stats' && query.groupBy === 'project' && totals.count) parts.push(panel.projectView(result, drill));
				parts.push(costs());
				if (page === 'stats') parts.push(groups(), trend());
				else parts.push(trend(), groups());
			}
		}
	} else if (page === 'sessions') {
		if (result.sessions.length) parts.push(panel.sessions(result, openSession, showExited, showRecords, openFailedSessions, mode => {
			flushSearch();
			if (mode === 'records') { showRecords = !showRecords; showExited = false; }
			else showExited = !showExited;
			panel.resetPages(true);
			render();
		}));
	} else if (page === 'errors') {
		if (eventCount) parts.push(panel.errors(result, openSession, openFailedSessions));
	} else if (page === 'evaluation' && eventCount) parts.push(panel.evaluation(result, rows, () => {
		showRecords = true;
		showExited = true;
		navigate('sessions');
	}));
	const noErrors = page === 'errors' && eventCount > 0 && !result.errors.length;
	if (noErrors || (!budget && !eventCount && !(totals?.active && (page === 'overview' || page === 'sessions')))) {
		const empty = noErrors ? '当前范围内没有请求错误或工具错误。'
			: activity ? '没有符合条件的用量记录。' : page === 'sessions' ? '没有符合条件的会话。' : '没有符合条件的事件。';
		const message = el('div', 'empty', snapshot.count ? empty : '本机历史库中暂无事件。');
		const filtered = Object.keys(query.filters).length > 0;
		function action(id, label, handle) {
			const control = button(label, handle);
			control.id = id;
			message.append(control);
		}
		if (!snapshot.count) action('empty-sources', '查看数据源', showSources);
		else if (query.search || filtered) {
			const clear = all => {
				setSearch('');
				if (all) query.filters = {};
				changed();
				search.focus();
			};
			if (query.search) action('empty-search', '清除搜索', () => clear(false));
			if (filtered) action('empty-filters', query.search ? '清除搜索和筛选' : '清除筛选', () => clear(true));
		} else if (selectedPeriod !== 'all') {
			action('empty-history', '查看全部历史', () => {
				choosePeriod('all');
				document.querySelector('.periods [data-period="all"]').focus();
			});
		}
		if (noErrors) parts.push(message);
		else parts.unshift(message);
	}
	const active = document.activeElement;
	const focus = content.contains(active) && active.id;
	const restoreList = !active.id && active !== document.body && panel.listFocus(active);
	const restoreScroll = (page === 'sessions' || page === 'errors') && panel.listScroll(content);
	const selection = focus && active instanceof HTMLInputElement && active.selectionStart !== null
		? [active.selectionStart, active.selectionEnd, active.selectionDirection] : null;
	content.replaceChildren(...parts);
	if (restoreScroll) restoreScroll();
	view = snapshot.count ? 'results' : 'empty-library';
	// Returning to the overview may require another range from the worker first.
	if (previousGroup?.origin === page) {
		const { scroll, linkId } = previousGroup;
		previousGroup = null;
		window.scrollTo(0, scroll);
		const link = byId(linkId);
		link?.focus({ preventScroll: true });
		link?.scrollIntoView({ block: 'nearest', inline: 'nearest' });
	} else if (restoreList) {
		restoreList();
	} else if (focus) {
		const control = byId(focus);
		if (!control && focus === 'toggle-exited') content.querySelector('[data-session]')?.focus();
		else control?.focus({ preventScroll: true });
		if (selection) control?.setSelectionRange(...selection);
	}
	content.setAttribute('aria-busy', 'false');
	updateBusy();
}
function clearNotice() {
	clearTimeout(noticeTimer);
	noticeKind = undefined;
	byId('notice').textContent = '';
}
function dismissSaveConfirmation() {
	if (noticeKind === 'saved') clearNotice();
}
// Capture before a click can trigger a fresh confirmation or a sync error.
document.addEventListener('click', dismissSaveConfirmation, true);
function notify(message, kind) {
	clearTimeout(noticeTimer);
	noticeKind = kind;
	byId('notice').textContent = message;
	noticeTimer = setTimeout(clearNotice, 3500);
}
function updateBusy() {
	byId('copy').disabled = byId('save').disabled = busy || !reportReady();
	for (const control of document.querySelectorAll('#settings button, #backup-dialog button, #hud-switch, #save-layout, #open-digests, #refresh-digests, #digest-content button, #digest-content select')) {
		control.disabled = busy || (control.id === 'update-prices' && updatingPrices);
	}
}
async function runAction(fn) {
	if (busy) return;
	busy = true;
	updateBusy();
	try { await fn(); }
	catch (error) {
		const message = error?.message?.includes('MONITOR_CONSENT_DENIED')
			? '未通过 Windows Hello 本人验证，操作已取消。请检查登录选项后重试。'
			: '操作未完成，请检查本地权限和采集状态后重试。';
		if (byId('backup-dialog').open) byId('backup-result').textContent = message;
		else if (byId('digest-dialog').open) byId('digest-message').textContent = message;
		else notify(message);
	} finally { busy = false; updateBusy(); }
}
function updateSources(sources) {
	const count = status => sources.filter(source => source.status === status).length;
	byId('source-health').textContent = `正在采集 ${count('active')} · 读取失败 ${count('failed')} · 暂无记录 ${count('empty')} · 未发现目录 ${count('missing')}。文件数仅统计最近一次检查。`;
	byId('sources').replaceChildren(panel.sources(sources, enhanced ? null : source => runAction(async () => {
		if (!window.confirm(`停止采集此目录？\n${source.root}`)) return;
		const removed = await monitor.removeSource(source.tool, source.instance);
		notify(removed ? '已移除数据源' : '未能移除数据源');
		await refresh();
	}), source => runAction(async () => {
		const ok = await monitor.rescan(source.tool, source.instance);
		notify(ok ? '已完成来源复查' : '复查失败，请查看来源状态。');
		await refresh();
	})));
	updateBusy();
}
function showStatus(status) {
	if (document.body.dataset.state === status) return;
	document.body.dataset.state = status;
	const [title, text] = messages[status];
	byId('status').textContent = title;
	const detail = byId('detail');
	detail.hidden = !text;
	detail.replaceChildren(text);
	if (status === 'stopped' && loadedAt) detail.prepend(`当前显示缓存数据，最后更新 ${panel.time(loadedAt)}。`);
	if (status === 'empty' || status === 'failed') detail.append(button('查看数据源', showSources));
	if (status === 'retry') detail.append(button('立即重试', refresh));
}
async function refresh() {
	clearTimeout(timer);
	if (!visible || periodTimer !== undefined) return;
	if (pending) { again = true; return; }
	pending = true;
	try {
		let next, events, requestedRange, ranges, batch, readRanges, healthChanged;
		try {
			next = await monitor.snapshot();
			if (periodTimer !== undefined) return;
			healthChanged = JSON.stringify(next.uncertain) !== JSON.stringify(snapshot?.uncertain)
				|| JSON.stringify(next.occupied) !== JSON.stringify(snapshot?.occupied);
			if (next.status !== 'stopped' && rollingPeriod() && (next.revision !== revision || next.live?.day !== snapshot?.live?.day ||
				Math.floor(Date.now()/60000) !== Math.floor(rollingNow/60000))) rollingNow = Date.now();
			if (visible && next.status !== 'stopped' && !next.progress && page !== 'settings') {
				ranges = eventRanges(period());
				requestedRange = JSON.stringify(ranges);
				if (ranges !== null && (next.revision !== revision || loadedRange !== requestedRange)) {
					const reuse = covers(ranges);
					if (!reuse || next.revision !== revision) {
						readRanges = reuse ? source.ranges : ranges;
						batch = [];
						events = await monitor.events(cursor, readRanges, line => batch.push(...decodeHistoryPage(JSON.parse(line))));
						if (!events) { showStatus('retry'); return; }
					}
				}
			}
		} catch {
			// Only a stopped dashboard response confirms worker loss. A page transfer
			// can fail independently. Keep the last committed cursor until the next poll.
			showStatus('retry');
			return;
		}
		showStatus(next.status === 'scanning' && !next.progress ? 'checking' : next.status);
		const check = byId('check-history');
		check.disabled = busy || next.status === 'scanning' || next.status === 'stopped';
		if (next.catchup) {
			const {tool,done,total} = next.catchup;
			byId('detail').textContent = `正在核对 ${tools[tool] ?? tool} · ${done} / ${total} 个文件。当前统计尚未补齐，完成后自动更新。`;
		}
		if (next.status === 'stopped') {
			if (!stopped) {
				stopped = true;
				showLive(null, false);
				if (view === 'loading' || !loadedAt) render();
			}
			return;
		}
		stopped = false;
		showLive(next.live, page === 'overview', next.quotas);
		if (page === 'settings' && (!snapshot || JSON.stringify(next.sources) !== JSON.stringify(snapshot.sources))) updateSources(next.sources);
		for (const name of ['hud', 'quick']) {
			const toggle = byId(`toggle-${name}`);
			const checked = String(next[name]);
			if (toggle.getAttribute('aria-checked') !== checked) toggle.setAttribute('aria-checked', checked);
		}
		byId('hud-switch').setAttribute('aria-checked', String(next.hud));
		snapshot = next;
		if (healthChanged) {
			previousView = undefined;
			history = prepareHistory(rows,next.uncertain,next.occupied);
			if (source) source.history = source.rows === rows ? history : prepareHistory(source.rows,next.uncertain,next.occupied);
			lastScope = undefined;
		}
		syncVisibility();
		if (next.progress) {
			if (page !== 'settings') render();
			return;
		}
		const span = period();
		if (ranges !== null && page !== 'settings' && visible) {
			// A different date can be selected while the worker is streaming pages.
			if (requestedRange !== JSON.stringify(eventRanges(span))) {
				again = true;
				return;
			}
			let changed = loadedRange !== requestedRange || (healthChanged && !!membership);
			if (events) {
				previousView = undefined;
				if (book.size) applyPrices(batch,book);
				if (events.append) {
					source.history.append(batch);
					if (batch.length && !changed && membership) {
						// A new session needs pre-period evidence from the backing set.
						const visibleBatch = [];
						for (const row of batch) {
							if (membership.has(JSON.stringify([row.tool,row.instance,row.session]))) visibleBatch.push(row);
							else if (ranges.some(({from,to})=>row.time >= from && row.time < to) || next.occupied?.length) {
								changed = true;
								break;
							}
						}
						if (!changed) {
							batch = visibleBatch;
							history.append(batch);
						}
					}
					if (batch.length && !changed) {
						for (const row of batch) availableTools.add(row.tool || '未知');
						syncToolChoices();
						watch = filterValues = null;
						lastScope = undefined;
					}
				} else {
					source = {rows:batch,history:prepareHistory(batch,next.uncertain,next.occupied),ranges:readRanges,
						key:JSON.stringify(readRanges),partial:!!readRanges && batch.some(row=>row.partial)};
					changed = true;
				}
				cursor = events.cursor;
				revision = next.revision;
			}
			if (changed) showRange(ranges,requestedRange,!events && !healthChanged);
			if (!filters.hidden && (changed || batch?.length)) syncQuery();
			loadedRange = requestedRange;
		}
		if (page === 'settings') return;
		if (span && revision === next.revision && loadedRange === requestedRange) loadedAt = Date.now();
		if (page === 'overview' && !next.count) {
			if (view !== 'first-run') render();
			return;
		}
		if (!span) {
			if (view !== 'invalid') render();
			return;
		}
		// A loading screen or the first record elsewhere can change the view even with no new rows.
		// Relative periods also roll over at local midnight without new events.
		if (!lastScope || view !== (next.count ? 'results' : 'empty-library') ||
			span.from !== result.metadata.from || span.to !== result.metadata.to ||
			(page !== 'budget' && result.metadata.currentWindow !== isCurrentWindow(span)) ||
			((page === 'budget' || showBudgetNotice()) && watch && Date.now() >= watch.nextAt)) render();
	} finally {
		pending = false;
		if (visible) timer = setTimeout(refresh, again ? 0 : snapshot?.progress ? 500 : 2000);
		again = false;
	}
}

const budgetDialog = byId('budget-dialog');
const limits = byId('limits');
const thresholdKeys = ['sessionTokens', 'perMinute', 'spike'];
const policyKey = 'monitorBudget';
let policy = watchDefaults, watch, policyError = '';
try {
	const stored = localStorage.getItem(policyKey);
	if (stored !== null) {
		const parsed = JSON.parse(stored);
		validatePolicy(parsed);
		policy = parsed;
	}
} catch {
	policyError = '无法读取原预算，已保留原设置并暂停编辑。用量提醒使用默认阈值。';
}
const budgetError = byId('budget-error');
const budgetFix = byId('budget-fix');
function clearBudgetError() {
	budgetFix.hidden = true;
	const invalid = budgetDialog.querySelector('[aria-invalid]');
	invalid?.removeAttribute('aria-invalid');
	invalid?.removeAttribute('aria-describedby');
	budgetError.textContent = '';
	byId('save-budget').parentElement.before(budgetError);
}
function addLimit(item) {
	const currency = el('input', 'currency');
	currency.required = true;
	currency.maxLength = 3;
	currency.pattern = '[a-zA-Z]{3}';
	currency.placeholder = 'CNY / USD';
	currency.value = item?.currency ?? '';
	const limit = el('input', 'limit');
	limit.type = 'number';
	limit.min = '0';
	limit.step = 'any';
	limit.required = true;
	limit.value = item?.limit ?? '';
	const remove = button('移除', () => {
		const next = row.nextElementSibling ?? row.previousElementSibling;
		row.remove();
		refreshBudgetError();
		(next?.querySelector('.currency') ?? byId('add-limit')).focus();
	});
	remove.type = 'button';
	const row = el('div', 'budget-row', el('label', '', '币种', currency), el('label', '', '每月限额', limit), remove);
	limits.append(row);
	if (!item) {
		refreshBudgetError();
		currency.focus();
	}
}
function editBudget() {
	if (policyError) return notify(policyError);
	clearBudgetError();
	limits.replaceChildren();
	for (const item of policy.budgets) addLimit(item);
	for (const key of thresholdKeys) byId(key).value = policy[key];
	budgetDialog.showModal();
	(limits.querySelector('.currency') ?? byId('add-limit')).focus({ preventScroll: true });
	budgetDialog.scrollTop = 0;
}
byId('edit-budget').onclick = editBudget;
budgetDialog.onclose = () => {
	if (budgetDialog.open || page !== 'budget') return;
	if (document.activeElement === document.body || budgetDialog.contains(document.activeElement)) {
		byId('budget-settings')?.focus({ preventScroll: true });
	}
};
byId('cancel-budget').onclick = () => budgetDialog.close();
byId('add-limit').onclick = () => addLimit();
function budgetDraft() {
	const next = { budgets: Array.from(limits.children, row => {
		const currency = row.querySelector('.currency');
		return { currency: currency.validity.valid ? currency.value.toUpperCase() : '', limit: row.querySelector('.limit').valueAsNumber };
	}) };
	for (const key of thresholdKeys) next[key] = byId(key).valueAsNumber;
	try { validatePolicy(next); }
	catch (error) {
		const field = error.index == null ? byId(error.field) : limits.children[error.index].querySelector(`.${error.field}`);
		if (!field.hasAttribute('aria-invalid')) {
			clearBudgetError();
			field.setAttribute('aria-invalid', 'true');
			field.setAttribute('aria-describedby', budgetError.id);
			const row = field.closest('.budget-row');
			if (row) row.append(budgetError);
			else field.closest('label').after(budgetError);
			budgetFix.hidden = false;
		}
		if (budgetError.textContent !== error.message) budgetError.textContent = error.message;
		return;
	}
	if (budgetError.textContent) clearBudgetError();
	return next;
}
function refreshBudgetError() {
	// After a failed save, keep the first remaining error marked without moving focus while typing.
	if (budgetError.textContent) budgetDraft();
}
function focusBudgetError() {
	const field = budgetDialog.querySelector('[aria-invalid]');
	field.focus({ preventScroll: true });
	field.scrollIntoView({ block: 'center' });
}
budgetFix.onclick = focusBudgetError;
byId('budget-form').oninput = refreshBudgetError;
byId('budget-form').onsubmit = event => {
	event.preventDefault();
	const next = budgetDraft();
	if (!next) return focusBudgetError();
	try { localStorage.setItem(policyKey, JSON.stringify(next)); }
	catch { return formWarning('budget-error', '无法保存预算，请检查本地存储权限和空间。'); }
	policy = next;
	savePreferences();
	void monitor.configureBudget(policy, rules);
	watch = null;
	budgetDialog.close();
	render();
	notify('已保存每月预算与提醒阈值。', 'saved');
};

const rateDialog = byId('rate-dialog');
const rateKey = 'monitorPrices';
const rateFrom = byId('rate-from');
const counters = ['input', 'output', 'cacheRead', 'cacheWrite'];
let catalog = await monitor.catalog();
let rules = [], book = new Map(), editing;
const autoPrices = byId('auto-prices');
const priceStatus = byId('price-status');
const quoteStatus = el('p','muted');
quoteStatus.setAttribute('role','status');
let priceTimer;
function showCatalog(error = '') {
	const warnings = error ? [error] : [];
	const sources = [];
	if (catalog) {
		let conflicts = 0, checked = 0, withdrawn = 0;
		for (const key in catalog.prices) {
			const current = catalog.prices[key].at(-1);
			if (!current.official && catalog.prices[key].at(-2)?.official) withdrawn++;
			if (!current.rule) continue;
			if (current.conflict) conflicts++;
			if (current.official && current.checked) checked = Math.max(checked,current.checked);
		}
		sources.push(`公开报价 ${catalog.count.toLocaleString('zh-CN')} 项 · 上次更新 ${panel.time(catalog.updated)}`);
		const providers = {openai:'OpenAI', anthropic:'Anthropic', google:'Google', deepseek:'DeepSeek'};
		const success = [], failed = [];
		for (const [key, count] of Object.entries(catalog.officialStatus ?? {})) {
			if (count) success.push(`${providers[key]} ${count} 项`);
			else failed.push(providers[key]);
		}
		if (success.length) sources.push(`官方报价 ${success.join('、')}`);
		else if (!checked && !failed.length) warnings.push('尚无官方报价，请在设置中更新公开单价。');
		if (checked) sources.push(`官方最近核对 ${panel.time(checked)}`);
		if (catalog.officialStatus && catalog.referenceUpdated !== catalog.updated) warnings.push('models.dev 更新失败，仅使用可用报价。');
		else sources.push('补充来源 models.dev');
		if (failed.length) warnings.push(`${failed.join('、')} 官方报价未能全部核对，请在设置中重试。`);
		if (conflicts) warnings.push(`${conflicts} 项报价冲突，优先采用官方价。`);
		if (withdrawn) warnings.push(`${withdrawn} 项已无法核对官方价，旧价仅用于历史时段。`);
	} else if (catalog === false) warnings.push('价格缓存无法读取，请重新下载。');
	else sources.push('尚未下载公开单价，可在设置中立即更新。');
	for (const status of [priceStatus,quoteStatus]) {
		status.textContent = sources.join(' · ');
		if (warnings.length) status.append(el('span','warning',warnings.join(' ')));
	}
}
function schedulePrices(failed = false) {
	clearTimeout(priceTimer);
	if (!autoPrices.checked || updatingPrices) return;
	const partial = catalog?.officialStatus && (catalog.referenceUpdated !== catalog.updated || Object.values(catalog.officialStatus).includes(0));
	const interval = partial ? 3600000 : 86400000;
	const age = Math.max(0,Date.now() - (catalog?.updated ?? 0));
	priceTimer = setTimeout(updatePrices,failed ? 3600000 : Math.max(0,interval-age));
}
async function updatePrices() {
	if (updatingPrices) return;
	updatingPrices = true;
	priceStatus.textContent = quoteStatus.textContent = '正在下载官方报价和 models.dev 价目表…';
	byId('update-prices').disabled = true;
	const response = await monitor.updateCatalog().catch(() => false);
	updatingPrices = false;
	byId('update-prices').disabled = busy;
	if (response) {
		catalog = response.catalog;
		book = priceBook(rules,catalog);
		reprice();
		showCatalog(response.synced ? '' : '实时费用和报告同步失败，请检查本地设置。');
		void refresh();
	} else showCatalog('更新失败，现有单价保持不变。');
	schedulePrices(!response);
}
byId('update-prices').onclick = updatePrices;
autoPrices.checked = localStorage.getItem('monitorAutoPrices') !== '0';
autoPrices.onchange = () => {
	localStorage.setItem('monitorAutoPrices',autoPrices.checked ? '1' : '0');
	schedulePrices();
};
let editingIndex;
function renderRates(saved) {
	const entries = [];
	for (const [tool,models] of book) if (supportsRates(tool)) for (const hosts of models.values()) for (const periods of hosts.values()) {
		for (let i = periods.length - 1; i >= 0; i--) {
			const next = periods[i + 1];
			entries.push({ rule: periods[i].rule, until: next && dateText(next.from - 1) });
		}
	}
	const target = saved ?? entries[editingIndex]?.rule ?? (editingIndex != null ? entries.at(-1)?.rule : undefined);
	byId('rates').replaceChildren(...(entries.length ? [panel.rateTable(entries, editRate, target)] : []));
	if (page === 'settings' && (saved || editingIndex != null)) {
		const action = byId('saved-rate') ?? byId('add-rate');
		const table = action.closest('.scroll');
		const root = document.documentElement;
		const fits = table && table.offsetHeight <= root.clientHeight - parseFloat(getComputedStyle(root).scrollPaddingTop);
		if (fits) table.scrollIntoView({ block: 'start' });
		action.focus({ preventScroll: true });
		action.scrollIntoView({ block: fits ? 'nearest' : 'center', inline: 'nearest' });
	}
}
function rateHint() {
	const inclusive = inclusiveInput(byId('rate-tool').value);
	byId('rate-cacheWrite').disabled = inclusive;
	byId('rate-hint').textContent = inclusive
		? '从输入扣除缓存读取后按普通输入计价。缓存写入不单独计费。'
		: '输入、输出和缓存读写须有完整记录。免费项请填 0。';
}
function rateScope() {
	return { tool: byId('rate-tool').value, provider: byId('rate-provider').value.trim(), model: byId('rate-model').value.trim() };
}
const rateError = byId('rate-error');
function clearRateError() {
	const field = rateDialog.querySelector('[aria-invalid]:not(#rate-from)');
	field?.removeAttribute('aria-invalid');
	field?.removeAttribute('aria-describedby');
	rateError.textContent = '';
	byId('save-rate').parentElement.before(rateError);
}
function rateImpact() {
	byId('remove-rate').textContent = '删除单价';
	if (rateError.textContent && !rateDialog.querySelector('[aria-invalid]:not(#rate-from):invalid')) clearRateError();
	const { tool, provider, model } = rateScope();
	const periods = book.get(tool)?.get(model)?.get(provider);
	const date = rateFrom.value;
	const period = byId('rate-period');
	const conflict = periods?.some(({rule}) => rule !== editing && (rule.effectiveFrom ?? '') === date);
	let warning = '';
	if (!rateFrom.validity.valid) warning = '请选择完整、有效的生效日期。';
	else if (conflict) warning = date ? `${date} 已有单价，请选择其他日期或编辑已有记录。` : '该模型已有基础价，请填写调价日期或编辑已有记录。';
	period.classList.toggle('warning', !!warning);
	if (warning) {
		rateFrom.setAttribute('aria-invalid', 'true');
		period.textContent = warning;
		return;
	}
	rateFrom.removeAttribute('aria-invalid');
	const next = periods?.find(item => item.rule !== editing && item.rule.effectiveFrom > date);
	const start = date ? `本地 ${date} 零点起` : '生效日期留空，作为基础价';
	const end = next ? `至 ${dateText(next.from - 1)}（含当天）` : date ? '沿用至下次调价' : '适用于全部历史和新增记录';
	period.textContent = `${start}，${end}。`;
}
function editRate(scope, mode = 'add', index) {
	if (byId('add-rate').hidden) return notify('无法读取已有单价。为保护原数据，已暂停编辑。');
	if (rateDialog.open) return;
	const change = mode === 'change';
	editingIndex = index;
	clearRateError();
	const first = book.get(scope.tool)?.get(scope.model)?.get(scope.provider)?.[0].rule;
	// An unpriced model may already have future rates. Fill its gap without editing those rates.
	editing = mode === 'edit' ? scope : !change && first && !first.effectiveFrom ? first : null;
	const values = editing ?? scope;
	byId('rate-title').textContent = change ? '新增调价' : editing ? '编辑单价' : '添加单价';
	byId('remove-rate').hidden = !editing;
	byId('rate-currency').value = values.currency ?? first?.currency ?? 'USD';
	for (const key of ['tool', 'provider', 'model']) byId(`rate-${key}`).disabled = change;
	for (const key of ['tool', 'provider', 'model', ...counters]) byId(`rate-${key}`).value = values[key] ?? '';
	const write = byId('rate-cacheWrite');
	let draft = write.value;
	byId('rate-tool').onchange = () => {
		if (!write.disabled) draft = write.value;
		rateHint();
		write.value = write.disabled ? '' : draft;
		rateImpact();
	};
	rateFrom.required = change;
	rateFrom.value = change ? dateText(Date.now()) : values.effectiveFrom ?? '';
	byId('rate-tool').onchange();
	panel.showDetail(rateDialog);
	const initial = byId(change ? 'rate-from' : !values.model ? 'rate-model' : 'rate-input');
	initial.focus({ preventScroll: true });
	initial.scrollIntoView({ block: 'nearest' });
}
function saveRates(next, saved) {
	let nextBook;
	try { nextBook = priceBook(next,catalog); }
	catch (error) { return formWarning('rate-error', error.message); }
	try { localStorage.setItem(rateKey, JSON.stringify(next)); }
	catch { return formWarning('rate-error', '本地单价保存失败，请检查存储空间和权限。'); }
	rules = next;
	book = nextBook;
	savePreferences();
	rateDialog.close();
	renderRates(saved);
	reprice();
	if (page !== 'settings') {
		const target = byId('unpriced-summary') ?? byId('unpriced') ?? byId('pricing-coverage');
		target?.focus({ preventScroll: true });
		target?.scrollIntoView({ block: 'nearest' });
	}
	notify('已按用量发生日期重新估算，来源金额保持不变。', 'saved');
}
function reprice() {
	previousView = undefined;
	void monitor.configureBudget(policy, rules);
	if (source) {
		applyPrices(source.rows, book);
		source.history = prepareHistory(source.rows,snapshot.uncertain,snapshot.occupied);
		showRange(loadedRange && JSON.parse(loadedRange),loadedRange);
	}
	syncQuery();
	render();
}
options(byId('rate-tool'), Object.fromEntries(Object.entries(tools).filter(([tool]) => supportsRates(tool))), 'omp');
byId('rate-form').oninput = rateImpact;
rateFrom.onchange = rateImpact;
byId('add-rate').onclick = () => editRate({ tool: 'omp' });
byId('cancel-rate').onclick = () => rateDialog.close();
byId('remove-rate').onclick = event => {
	const button = event.currentTarget;
	if (button.textContent === '删除单价') {
		button.textContent = '确认删除单价';
		const periods = book.get(editing.tool).get(editing.model).get(editing.provider);
		const previous = periods.findIndex(item => item.rule === editing) - 1;
		clearRateError();
		const original = `${tools[editing.tool]} · ${editing.provider || '未记录供应商'} · ${editing.model} · ${editing.effectiveFrom ?? '基础价'}`;
		const effect = previous < 0 ? '该时段将不再按本地单价估算。'
			: `该时段将改用 ${periods[previous].rule.effectiveFrom ?? '基础价'} 对应的单价。`;
		formWarning('rate-error', `将删除已保存的 ${original}。${effect}`);
	} else saveRates(rules.filter(rule => rule !== editing));
};
byId('rate-form').onsubmit = event => {
	event.preventDefault();
	clearRateError();
	rateImpact();
	const invalid = rateDialog.querySelector('input:invalid, #rate-from[aria-invalid]');
	if (invalid) {
		if (invalid !== rateFrom) {
			invalid.setAttribute('aria-invalid', 'true');
			invalid.setAttribute('aria-describedby', rateError.id);
			invalid.closest('.rate-fields').after(rateError);
			rateError.textContent = invalid.id === 'rate-model' ? '请填写模型名称。'
				: invalid.id === 'rate-currency' ? '币种须为三个英文字母。'
				: `${invalid.closest('label').textContent}单价须为非负数，免费项请填 0。`;
		}
		invalid.focus({ preventScroll: true });
		invalid.scrollIntoView({ block: 'center' });
		return;
	}
	const rule = { ...rateScope(), currency: byId('rate-currency').value.toUpperCase() };
	if (rateFrom.value) rule.effectiveFrom = rateFrom.value;
	for (const key of counters) {
		const field = byId(`rate-${key}`);
		rule[key] = field.disabled ? 0 : field.valueAsNumber;
	}
	saveRates(editing ? rules.map(item => item === editing ? rule : item) : [...rules, rule], rule);
};
try {
	const stored = JSON.parse(localStorage.getItem(rateKey) ?? '[]');
	book = priceBook(stored,catalog);
	rules = stored;
} catch {
	byId('rates').textContent = '本地单价数据无效，未应用估算。原数据已保留。';
	byId('rates').tabIndex = -1;
	byId('add-rate').hidden = true;
}
if (rules.length) renderRates();
showCatalog();
schedulePrices();
savePreferences();
void monitor.configureBudget(policy, rules);

syncToolChoices();
options(byId('source-tool'), tools, 'omp');
for (const [key, title] of Object.entries(dimensions)) {
	if (key === 'tool') continue;
	const select = el('select');
	select.id = `filter-${key}`;
	select.onchange = () => changeFilter(key, select.value);
	filters.append(el('label', '', title, select));
}
for (const tab of document.querySelectorAll('[data-tab]')) tab.onclick = () => navigate(tab.dataset.tab);
byId('status').onclick = showSources;
byId('edit-dashboard').onclick = dashboard.edit;
byId('filter-tool').onchange = event => changeFilter('tool', event.target.value);
byId('filter-toggle').onclick = () => { filters.hidden = !filters.hidden; syncQuery(); };
byId('reset').onclick = resetQuery;
const extraPeriods = new Set(Array.from(preset.options, option => option.value));
for (const item of periodButtons) item.onclick = () => choosePeriod(item.dataset.period);
const savedPeriod = localStorage.getItem('monitorPeriod');
const canRestore = savedPeriod && savedPeriod !== 'custom' && (extraPeriods.has(savedPeriod) ||
	Array.from(periodButtons).some(item => item.dataset.period === savedPeriod));
setPeriod(canRestore ? savedPeriod : 'all');
function choosePeriod(value) {
	// A HUD shortcut can temporarily show a different period from the saved one.
	const saved = value === 'custom' ? 'all' : value;
	if (localStorage.getItem('monitorPeriod') !== saved) {
		localStorage.setItem('monitorPeriod', saved);
		savePreferences();
	}
	if (value !== selectedPeriod) {
		setPeriod(value, true);
	} else if (searchTimer !== undefined) applySearch();
	if (value === 'custom') {
		const invalid = byId('dates').querySelector('[aria-invalid="true"]');
		(invalid ?? fromDate).focus();
	}
}
function schedulePeriodRefresh() {
	// Reflect the selected button immediately. A burst of clicks should only
	// advance the history cursor for the final range, even during live imports.
	clearTimeout(periodTimer);
	periodTimer = setTimeout(() => {
		periodTimer = undefined;
		void refresh();
	}, covers(eventRanges(period())) ? 0 : 20);
}
preset.onchange = () => choosePeriod(preset.value);
liveSection.onclick = event => {
	if (event.target.closest('[data-period="24h"]')) choosePeriod('24h');
};
function datesChanged() {
	previousGroup = null;
	schedulePeriodRefresh();
	changed();
}
swapDates.onclick = () => {
	[fromDate.value, toDate.value] = [toDate.value, fromDate.value];
	toDate.focus({ preventScroll: true });
	datesChanged();
};
for (const field of [fromDate, toDate]) {
	// A calendar pick can emit input and change for the same value.
	let draft;
	field.oninput = field.onchange = event => {
		const duplicate = event.type === 'change' && draft === field.value;
		draft = event.type === 'input' ? field.value : undefined;
		if (!duplicate) datesChanged();
	};
}
// Only explicit user actions flush typing. Background renders leave the draft alone.
function cancelSearch() {
	clearTimeout(searchTimer);
	searchTimer = undefined;
}
function flushSearch() {
	if (searchTimer === undefined) return;
	cancelSearch();
	query.search = search.value.trim();
}
function applySearch() {
	if (composingSearch) return;
	cancelSearch();
	const text = search.value.trim();
	if (query.search === text) return;
	query.search = text;
	changed();
}
function scheduleSearch(event) {
	cancelSearch();
	if (composingSearch || event.isComposing) return;
	if (!search.value.trim()) applySearch();
	else searchTimer = setTimeout(applySearch, 180);
}
search.addEventListener('compositionstart', () => {
	composingSearch = true;
	cancelSearch();
});
search.addEventListener('input', scheduleSearch);
search.addEventListener('compositionend', event => {
	composingSearch = false;
	scheduleSearch(event);
});
search.onkeydown = event => {
	if (composingSearch || event.isComposing) return;
	if (event.key === 'Enter') applySearch();
	if (event.key === 'Escape' && search.value) {
		event.preventDefault();
		search.value = '';
		applySearch();
	}
};
document.addEventListener('keydown',event => {
	if (!event.ctrlKey || event.altKey || event.shiftKey || event.key.toLowerCase() !== 'f' || event.isComposing
		|| byId('query').hidden || document.querySelector('dialog[open]')) return;
	event.preventDefault();
	search.focus({ preventScroll: true });
	search.scrollIntoView({ block: 'nearest' });
	search.select();
});
byId('close-day').onclick = () => byId('day-dialog').close();
byId('day-dialog').onclose = event => { if (!event.target.open) byId('day-body').replaceChildren(); };
byId('close-session').onclick = () => sessionDialog.close();
sessionDialog.onclose = () => {
	if (sessionDialog.open) return;
	sessionScope.onclick = null;
	byId('session-body').replaceChildren();
};
byId('close-event').onclick = () => byId('event-dialog').close();
byId('export-health').onclick = () => runAction(async () => {
	const data = await monitor.snapshot();
	if (data.status === 'stopped') return notify('采集已停止，暂时无法导出诊断。');
	notify(await monitor.save('json', healthReport(data.sources)) ? '已导出脱敏诊断' : '未保存诊断');
});
byId('add-source').onclick = () => runAction(async () => {
	const added = await monitor.addSource(byId('source-tool').value);
	notify(added ? '已添加目录' : '未添加目录。请选择可读且与现有来源不重叠的目录。');
	await refresh();
});
byId('check-history').onclick = () => runAction(async () => {
	const control = byId('check-history');
	control.disabled = true;
	control.textContent = '正在核对…';
	try {
		const ok = await monitor.rebuild();
		await refresh();
		notify(ok ? '已核对所有可读取的历史记录' : '历史未完全补齐，请查看数据源状态。');
	} finally {
		control.textContent = '核对历史';
		control.disabled = stopped || snapshot?.status === 'scanning';
	}
});
byId('rebuild').onclick = () => runAction(async () => {
	if (!window.confirm('重新扫描所有已接入的目录并重建索引？')) return;
	notify('正在重建索引…');
	notify(await monitor.rebuild() ? '已重建索引' : '部分来源未能重建，请查看来源状态。');
	await refresh();
});
for (const [name, toggle] of [['hud', monitor.toggleHud], ['quick', monitor.toggleQuick]]) {
	const node = byId(`toggle-${name}`);
	node.onclick = () => runAction(async () => {
		const checked = String(await toggle());
		node.setAttribute('aria-checked', checked);
		if (name === 'hud') byId('hud-switch').setAttribute('aria-checked', checked);
		await refresh();
	});
}
byId('hud-switch').onclick = byId('toggle-hud').onclick;
function openShortcut(tool) {
	byId('digest-dialog').close();
	byId('backup-dialog').close();
	byId('event-dialog').close();
	byId('day-dialog').close();
	sessionDialog.close();
	if (tool === 'settings' || tool === 'overview') {
		navigate(tool);
		void refresh();
		return;
	}
	if (tool === 'budget') {
		// The HUD can be ahead of a hidden panel. Keep its cursor, but refresh before showing amounts.
		revision = undefined;
		navigate('budget');
		return;
	}
	const [state,source] = tool.split(':');
	if (['waiting','unverified','active','failed'].includes(state)) {
		reset(source);
		setFilter('status',state);
		showExited = false;
		setPeriod(state === 'waiting' || state === 'unverified' ? 'all' : 'today');
		navigate('sessions');
		void refresh();
		return;
	}
	const rolling = tool === '24h';
	reset(rolling ? '' : tool);
	setPeriod(rolling ? '24h' : 'today');
	navigate(rolling ? 'overview' : 'stats');
	void refresh();
}
const editors = [byId('dashboard-dialog'), byId('layout-dialog'), budgetDialog, rateDialog];
monitor.onFilter(tool => {
	const editor = editors.find(dialog => dialog.open);
	if (!editor) return openShortcut(tool);
	// Leave the form intact. Only the most recent shortcut is still relevant.
	const heading = editor.querySelector('.heading');
	const existing = editor.querySelector('.pending-link');
	if (existing) {
		existing.dataset.target = tool;
		return;
	}
	const stay = button('留在当前页', () => {
		editor.removeEventListener('close', follow);
		message.remove();
	});
	stay.type = 'button';
	const message = el('div', 'pending-link line', '保存或取消编辑后，将打开刚选择的页面。', stay);
	message.dataset.target = tool;
	message.setAttribute('role', 'status');
	heading.after(message);
	message.scrollIntoView({block:'nearest'});
	function follow() {
		message.remove();
		openShortcut(message.dataset.target);
	}
	editor.addEventListener('close', follow, {once:true});
});
byId('startup').remove();
document.body.removeAttribute('data-starting');
monitor.onChange(() => { void refresh(); });
monitor.onVisibility(next => {
	if (visible === next) return;
	visible = next;
	if (visible) void refresh();
	else clearTimeout(timer);
});
