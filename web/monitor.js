import { activityHistory, analyze, comparisonPeriod, decodeHistoryPage, decodePage, prepareHistory, range, report, summarizeHistory } from './analytics.js';
import * as panel from './monitor-panel.js';
import { defaults as watchDefaults, monthlyWatch, validatePolicy, watchSpan } from './budget.js';
import { applyPrices, equivalentSummary, inclusiveInput, priceBook, supportsRates } from './pricing.js';
import { healthReport, liveSection, restorePreferences, setupControls, setupDashboard, showLive, syncPreferences } from './monitor-controls.js';
import { scenarioView } from './scenario-panel.js';
import { openDigests } from './digest-panel.js';
import { tokenValue } from './token-format.js';

const { monitor } = window;
const { el, button, display, tools, dimensions, options } = panel;
const byId = id => document.getElementById(id);
const content = byId('content');
const preset = byId('preset');
const periodButtons = document.querySelectorAll('.periods [data-period]');
let selectedPeriod = 'all';
const search = byId('search');
const filters = byId('filters');
const sessionDialog = byId('session-dialog');
const messages = {
	scanning: ['正在导入', ''],
	checking: ['正在核对来源', '已显示本机保存的历史记录，核对完成后自动更新。'],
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
function decodeEvents(events) {
	const batch = [];
	for (const page of events.pages) batch.push(...decodePage(JSON.parse(page)));
	if (book.size) applyPrices(batch, book);
	return batch;
}
function applyEvents(events, batch) {
	watch = null;
	if (!events.append) availableTools.clear();
	for (const row of batch) availableTools.add(row.tool || '未知');
	syncToolChoices();
	if (book.size) applyPrices(batch, book);
	if (events.append) history.append(batch);
	else {
		rows = batch;
		history = prepareHistory(rows,snapshot?.uncertain,snapshot?.occupied);
	}
	lastScope = undefined;
	filterValues = null;
}
let result;
let view;
let lastScope;
let previousGroup;
let filterValues;
let format = 'md';
let timer, searchTimer, noticeTimer;
let visible = false;
let pending = false;
let again = false;
let busy = false, updatingPrices = false;
const loadBackups = setupControls(runAction, notify);
try { await restorePreferences(); }
catch { notify('无法恢复本地设置，已保留恢复文件。'); }
let simulating = false;
let latestPrices = false;
const equivalents = new WeakMap();
function selectedUsage(metadata) {
	const usage = [];
	history.visitUsage({...metadata, comparisonRange:null}, row => usage.push(row));
	return usage;
}
function equivalentCosts(result) {
	let summary = equivalents.get(result);
	if (!summary || summary.latest !== latestPrices) {
		summary = { latest: latestPrices, values: equivalentSummary(selectedUsage(result.metadata), book, latestPrices) };
		equivalents.set(result, summary);
	}
	return panel.equivalentCosts(summary.values, latestPrices, latest => {
		latestPrices = latest;
		render();
	}, quoteStatus);
}
const dashboard = setupDashboard(() => { savePreferences(); render(); });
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
function period() {
	if (page === 'budget') return watchSpan();
	if (selectedPeriod === '24h') return range('24h', rollingNow);
	if (selectedPeriod !== 'custom') return range(selectedPeriod);
	const from = new Date(`${byId('from').value}T00:00:00`);
	const end = new Date(`${byId('to').value}T00:00:00`);
	const to = end.setDate(end.getDate() + 1);
	return from < to ? { from: from.getTime(), to } : null;
}
function isCurrentWindow(span) {
	if (selectedPeriod === '24h') return true;
	const now = Date.now();
	return span.from <= now && now < span.to;
}
function eventRanges(span) {
	if (!span) return null;
	if (page === 'budget') return [span];
	if (selectedPeriod === 'all') return undefined;
	const comparison = comparisonPeriod(span.from, span.to, query.compare, selectedPeriod);
	// The query moves with the clock, but the worker cursor can span entire hours.
	if (selectedPeriod === '24h') {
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
function setPeriod(value) {
	selectedPeriod = value;
	byId('dates').hidden = value !== 'custom';
	if (value === 'all') query.compare = '';
	if (value === 'custom' && !byId('from').value) {
		const { from, to } = range('7d');
		byId('from').value = dateText(from);
		byId('to').value = dateText(to - 1);
	}
	if (value === '24h') rollingNow = Date.now();
	query.bucket = ['today', 'yesterday', '24h'].includes(value) ? 'hour' : value === 'year' ? 'month' : 'day';
	changed();
}
function setFilter(key, value) {
	if (value) query.filters[key] = value;
	else delete query.filters[key];
}
function fillFilters() {
	if (filters.hidden || filterValues) return;
	filterValues = new Map();
	for (const key of Object.keys(dimensions)) {
		if (key === 'tool') continue;
		const choices = new Set(['未知']);
		if (key === 'sessionType') { choices.add('main'); choices.add('child'); }
		else if (key === 'status' || key === 'pricing') {
			choices.clear();
			for (const value of Object.keys(key === 'status' ? panel.statuses : panel.pricing)) choices.add(value);
		} else {
			for (const row of rows) if (row[key]) choices.add(row[key]);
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
	selection.replaceChildren();
	if (previousGroup) selection.append(button('返回分组', () => {
		const { filters, origin, scroll } = previousGroup;
		query.filters = filters;
		previousGroup = null;
		navigate(origin, true);
		window.scrollTo(0, scroll);
	}));
	for (const [key, text] of Object.entries(dimensions)) {
		if (key === 'tool') continue;
		const value = query.filters[key];
		if (!filters.hidden) {
			const select = byId(`filter-${key}`);
			if (value && !filterValues.get(key).has(value)) {
				select.add(new Option(display(key, value), value));
				filterValues.get(key).add(value);
			}
			select.value = value ?? '';
		}
		if (!value) continue;
		const clear = button(`${text} · ${display(key, value)}　移除`, () => { setFilter(key, ''); changed(); }, 'selected clip');
		clear.title = clear.textContent;
		selection.append(clear);
	}
	selection.hidden = !selection.childElementCount;
	byId('filter-toggle').textContent = filters.hidden ? '更多筛选' : '收起筛选';
	byId('filter-toggle').setAttribute('aria-expanded', String(!filters.hidden));
}
function changed() {
	previousGroup = null;
	panel.resetPages();
	syncQuery();
	render();
}
function reset(tool = '') {
	query = defaults();
	setFilter('tool', tool);
	search.value = '';
	filters.hidden = true;
	previousGroup = null;
	byId('dates').hidden = true;
	selectedPeriod = 'all';
}
function clearFilters() {
	localStorage.setItem('monitorPeriod', 'all');
	savePreferences();
	reset();
	changed();
}
function syncVisibility() {
	const firstRun = page === 'overview' && snapshot?.count === 0 && !snapshot.progress;
	byId('query').hidden = firstRun || page === 'settings' || page === 'budget' || !!snapshot?.progress;
	byId('detail').hidden = !byId('detail').textContent || (firstRun && document.body.dataset.state === 'empty');
}
function showSources() {
	navigate('settings');
	const tool = byId('source-tool');
	tool.scrollIntoView({block: 'center'});
	tool.focus({preventScroll:true});
}
function navigate(next, keepGroups = false) {
	page = next;
	if (!keepGroups) simulating = false;
	document.body.dataset.page = page;
	for (const tab of document.querySelectorAll('[data-tab]')) {
		if (tab.dataset.tab === page) tab.setAttribute('aria-current', 'page');
		else tab.removeAttribute('aria-current');
	}
	if (page !== 'sessions') {
		previousGroup = null;
		showExited = false;
		showRecords = false;
	}
	byId('settings').hidden = page !== 'settings';
	showLive(snapshot?.live, page === 'overview');
	if (page === 'settings') {
		if (snapshot) updateSources(snapshot.sources);
		void loadBackups();
	}
	content.hidden = page === 'settings';
	syncVisibility();
	panel.resetPages(keepGroups);
	syncQuery();
	render();
	window.scrollTo(0, 0);
}
function drill(filters) {
	showRecords = true;
	previousGroup = { filters: query.filters, origin: page, scroll: window.scrollY };
	query.filters = { ...query.filters, ...filters };
	navigate('sessions', true);
}
function openSession(target) {
	const same = row => row.tool === target.tool && row.instance === target.instance && row.session === target.session;
	const matched = result.sessions.find(same);
	const source = rows;
	const all = selectedPeriod === 'all' && !query.search && !Object.keys(query.filters).length;
	function show(row, events, expand) {
		byId('session-body').replaceChildren(panel.sessionDetails(row, events, expand));
		sessionDialog.scrollTop = 0;
	}
	async function expand(event) {
		const button = event.currentTarget;
		let records;
		if (source.some(row => row.partial && same(row))) {
			button.disabled = true;
			button.textContent = '正在读取完整会话…';
			try {
				const reply = await monitor.session(target.tool, target.instance, target.session);
				if (!sessionDialog.open || !button.isConnected) return;
				if (!reply || !reply.pages.length) {
					button.textContent = '读取失败，点击重试';
					return;
				}
				records = decodeEvents(reply);
			} finally {
				button.disabled = false;
			}
		} else records = source.filter(same);
		const full = analyze(prepareHistory(records,snapshot?.uncertain,snapshot?.occupied));
		show(full.sessions[0], full.events);
	}
	show(matched, result.events.filter(same), all ? null : expand);
	sessionDialog.showModal();
}
function rangeLabel({from, to}) {
	if (selectedPeriod === '24h') {
		const clock = ms => new Date(ms).toTimeString().slice(0,5);
		return `近 24 小时 · ${dateText(from).slice(5)} ${clock(from)} 至 ${dateText(to-1).slice(5)} ${clock(to-1)}`;
	}
	if (selectedPeriod === 'all') return '全部历史';
	const start = dateText(from), end = dateText(to - 1);
	if (selectedPeriod === 'today') return `今天 · ${start}`;
	if (selectedPeriod === 'yesterday') return `昨天 · ${start}`;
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
	if (page !== 'overview') scope.append(el('p', 'muted', `${rangeLabel(metadata)} · ${metadata.timeZone}`));
	if (page === 'stats') {
		const toggle = button(simulating ? '返回费用分析' : '成本模拟与订阅回本', () => { simulating = !simulating; render(); }, '');
		toggle.id = 'toggle-scenarios';
		scope.append(toggle);
		if (simulating) return scope;
	}
	if (page === 'stats' && query.groupBy !== 'project') {
		const projects = button('项目成本', () => { query.groupBy = 'project'; changed(); }, '');
		projects.id = 'project-costs';
		scope.append(projects);
	}
	scope.append(el('label', '', '区间对比', compare));
	return scope;
}
function reportActions() {
	const select = el('select');
	select.id = 'format';
	options(select, { md: 'Markdown', csv: 'CSV', json: 'JSON' }, format);
	select.onchange = () => { format = select.value; };
	function send(save) {
		if (query.search !== search.value.trim()) changed();
		return runAction(async () => {
			const text = report(result, format);
			const ok = await (save ? monitor.save(format, text) : monitor.copy(text));
			if (ok) notify(save ? '报告已导出' : '报告已复制');
			else notify(save ? '未导出报告' : '复制失败，请重试');
		});
	}
	const copy = button('复制报告', () => send(false), '');
	const save = button('导出报告', () => send(true), 'primary');
	copy.id = 'copy';
	save.id = 'save';
	const line = el('div', 'heading report', el('h2', '', '用量报告'));
	const archive = button('自动报告', () => openDigests(runAction), '');
	archive.id = 'open-digests';
	line.append(el('label', '', '格式', select), copy, save, archive);
	return line;
}
function openSessions(status) {
	setFilter('status',status);
	navigate('sessions');
}
function openFailedSessions() { openSessions('failed'); }
function render() {
	clearTimeout(searchTimer);
	query.search = search.value.trim();
	if (page === 'settings' || !snapshot) return;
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
			const start = button('查看数据源并添加目录', showSources, 'primary');
			start.id = 'source-start';
			content.replaceChildren(el('div','first-run',el('h2','','还没有用量记录'),
				el('p','muted','在常用工具中完成一次对话，AgentMeter 会自动读取本机日志。'),
				el('p','muted','如果日志放在其他位置，请选择工具并添加对应的会话目录。'), start));
			view = 'first-run';
			content.setAttribute('aria-busy','false');
		}
		return;
	}
	const span = period();
	if (!span) {
		view = 'invalid';
		content.replaceChildren(el('p', 'warning', '请填写完整日期，结束日期不能早于开始日期。'));
		content.setAttribute('aria-busy', 'false');
		return;
	}
	if (revision !== snapshot.revision || loadedRange !== JSON.stringify(eventRanges(span))) {
		view = 'loading';
		content.setAttribute('aria-busy', 'true');
		content.replaceChildren(el('p', 'muted', '正在加载所选区间…'));
		void refresh();
		return;
	}
	const budget = page === 'budget';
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
	if (page === 'reports') parts.push(reportActions());
	const eventCount = result.events?.length ?? result.eventCount;
	if (budget) {
		parts.push(panel.budgetView(result.watch, policy, policyError, editBudget));
	} else if (activity) {
		const spanText = rangeLabel(span);
		parts.push(panel.activityView(result, spanText));
	} else if (page === 'stats' && simulating) {
		parts.push(scopeLine(metadata), scenarioView(selectedUsage(metadata), rules, () => {
			navigate('settings');
			byId('add-rate').scrollIntoView({block:'center'});
		}));
	} else if (summary) {
		if (page !== 'overview' || selectedPeriod !== 'all') parts.push(scopeLine(metadata));
		const costs = () => panel.breakdown(result, value => { setFilter('pricing', value); changed(); }, drill, editRate);
		const trend = () => panel.trend(result, value => { query.bucket = value; changed(); });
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
		} else {
			parts.push(counts());
			if (query.compare) parts.push(panel.comparison(result));
			if (page === 'stats' && result.comparison) parts.push(panel.changeView(history, result));
			if (page === 'stats' && query.groupBy === 'project' && totals.count) parts.push(panel.projectView(result, drill));
			parts.push(costs());
			if (page === 'stats') parts.push(equivalentCosts(result), groups(), trend());
			else parts.push(trend(), groups());
		}
	} else if (page === 'sessions') {
		parts.push(panel.sessions(result, openSession, showExited, showRecords, openFailedSessions, mode => {
			if (mode === 'records') { showRecords = !showRecords; showExited = false; }
			else showExited = !showExited;
			panel.resetPages(true);
			render();
		}));
	} else if (page === 'errors') parts.push(panel.errors(result, openSession, openFailedSessions));
	else if (page === 'evaluation') parts.push(panel.evaluation(result, () => navigate('sessions')));
	if (!budget && !eventCount && !(totals?.active && (page === 'overview' || page === 'sessions'))) {
		const empty = activity ? '没有符合条件的用量记录。' : '没有符合条件的事件。';
		parts.push(el('div', 'empty', snapshot.count ? empty : '本机历史库中暂无事件。',
			snapshot.count ? button('清除筛选', clearFilters) : button('查看数据源', showSources)));
	}
	const focus = content.contains(document.activeElement) && document.activeElement.id;
	content.replaceChildren(...parts);
	view = snapshot.count ? 'results' : 'empty-library';
	if (focus) byId(focus)?.focus({ preventScroll: true });
	content.setAttribute('aria-busy', 'false');
	updateBusy();
}
function notify(message) {
	clearTimeout(noticeTimer);
	byId('notice').textContent = message;
	noticeTimer = setTimeout(() => { byId('notice').textContent = ''; }, 3500);
}
function updateBusy() {
	for (const control of document.querySelectorAll('#settings button, #backup-dialog button, #hud-switch, #save-layout, #save, #copy')) {
		control.disabled = busy || (control.id === 'update-prices' && updatingPrices);
	}
}
async function runAction(fn) {
	if (busy) return;
	busy = true;
	updateBusy();
	try { await fn(); }
	catch { notify('操作未完成，请检查本地权限和采集状态后重试。'); }
	finally { busy = false; updateBusy(); }
}
function updateSources(sources) {
	const count = status => sources.filter(source => source.status === status).length;
	byId('source-health').textContent = `正在采集 ${count('active')} · 读取失败 ${count('failed')} · 暂无记录 ${count('empty')} · 未发现目录 ${count('missing')}。文件数仅统计最近一次检查。`;
	byId('sources').replaceChildren(panel.sources(sources, source => runAction(async () => {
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
	if (status === 'empty' || status === 'failed') detail.append(button('查看数据源', showSources));
	if (status === 'retry') detail.append(button('立即重试', refresh));
}
async function refresh() {
	clearTimeout(timer);
	if (!visible) return;
	if (pending) { again = true; return; }
	pending = true;
	try {
		let next, events, requestedRange, batch;
		try {
			next = await monitor.snapshot();
			if (selectedPeriod === '24h' && (next.revision !== revision || next.live?.day !== snapshot?.live?.day ||
				Math.floor(Date.now()/60000) !== Math.floor(rollingNow/60000))) rollingNow = Date.now();
			if (visible && next.status !== 'stopped' && !next.progress && page !== 'settings') {
				const ranges = eventRanges(period());
				requestedRange = JSON.stringify(ranges);
				if (ranges !== null && (next.revision !== revision || loadedRange !== requestedRange)) {
					batch = [];
					events = await monitor.events(cursor, ranges, line => batch.push(...decodeHistoryPage(JSON.parse(line))));
					if (!events) { showStatus('retry'); return; }
				}
			}
		} catch {
			// Only a stopped dashboard response confirms worker loss. A page transfer
			// can fail independently. Keep the last committed cursor until the next poll.
			showStatus('retry');
			return;
		}
		showStatus(next.status === 'scanning' && !next.progress ? 'checking' : next.status);
		showLive(next.live, page === 'overview');
		if (next.status === 'stopped') { snapshot = next; return; }
		if (page === 'settings' && (!snapshot || JSON.stringify(next.sources) !== JSON.stringify(snapshot.sources))) updateSources(next.sources);
		for (const name of ['hud', 'quick']) {
			const toggle = byId(`toggle-${name}`);
			const checked = String(next[name]);
			if (toggle.getAttribute('aria-checked') !== checked) toggle.setAttribute('aria-checked', checked);
		}
		byId('hud-switch').setAttribute('aria-checked', String(next.hud));
		const healthChanged = JSON.stringify(next.uncertain) !== JSON.stringify(snapshot?.uncertain)
			|| JSON.stringify(next.occupied) !== JSON.stringify(snapshot?.occupied);
		snapshot = next;
		if (healthChanged) {
			history = prepareHistory(rows,next.uncertain,next.occupied);
			lastScope = undefined;
		}
		syncVisibility();
		if (next.progress) {
			if (page !== 'settings') render();
			return;
		}
		const span = period();
		if (events) {
			// A different date can be selected while the worker is streaming pages.
			if (requestedRange !== JSON.stringify(eventRanges(span))) {
				again = true;
				return;
			}
			// Changes outside the loaded periods advance the cursor without changing rows.
			if (!events.append || batch.length) {
				applyEvents(events, batch);
				if (!filters.hidden) syncQuery();
			}
			loadedRange = requestedRange;
			cursor = events.cursor;
			revision = next.revision;
		}
		if (page === 'settings') return;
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
		row.remove();
		byId('budget-error').textContent = '';
	});
	remove.type = 'button';
	const row = el('div', 'budget-row', el('label', '', '币种', currency), el('label', '', '每月限额', limit), remove);
	limits.append(row);
	if (!item) currency.focus();
}
function editBudget() {
	if (policyError) return notify(policyError);
	limits.replaceChildren();
	for (const item of policy.budgets) addLimit(item);
	for (const key of thresholdKeys) byId(key).value = policy[key];
	byId('budget-error').textContent = '';
	budgetDialog.showModal();
	budgetDialog.scrollTop = 0;
}
byId('edit-budget').onclick = editBudget;
byId('cancel-budget').onclick = () => budgetDialog.close();
byId('add-limit').onclick = () => addLimit();
byId('budget-form').oninput = byId('budget-form').onchange = () => { byId('budget-error').textContent = ''; };
byId('budget-form').onsubmit = event => {
	event.preventDefault();
	const next = { budgets: Array.from(limits.children, row => ({ currency: row.querySelector('.currency').value.toUpperCase(),
		limit: row.querySelector('.limit').valueAsNumber })) };
	for (const key of thresholdKeys) next[key] = byId(key).valueAsNumber;
	try { validatePolicy(next); }
	catch (error) { byId('budget-error').textContent = error.message; return; }
	try { localStorage.setItem(policyKey, JSON.stringify(next)); }
	catch { byId('budget-error').textContent = '无法保存预算，请检查本地存储权限和空间。'; return; }
	policy = next;
	savePreferences();
	void monitor.configureBudget(policy, rules);
	watch = null;
	budgetDialog.close();
	render();
	notify('已保存每月预算与提醒阈值。');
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
		if (failed.length) warnings.push(`${failed.join('、')} 官方报价下载失败，请在设置中重试。`);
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
function renderRates() {
	const entries = [];
	for (const [tool,models] of book) if (supportsRates(tool)) for (const hosts of models.values()) for (const periods of hosts.values()) {
		for (let i = periods.length - 1; i >= 0; i--) {
			const next = periods[i + 1];
			entries.push({ rule: periods[i].rule, until: next && dateText(next.from - 1) });
		}
	}
	byId('rates').replaceChildren(...(entries.length ? [panel.rateTable(entries, editRate)] : []));
}
function rateHint() {
	const inclusive = inclusiveInput(byId('rate-tool').value);
	byId('rate-cacheWrite').disabled = inclusive;
	if (inclusive) byId('rate-cacheWrite').value = '';
	byId('rate-hint').textContent = inclusive
		? '从输入扣除缓存读取后按普通输入计价。缓存写入不单独计费。'
		: '输入、输出和缓存读写须有完整记录。免费项请填 0。';
}
function rateScope() {
	return { tool: byId('rate-tool').value, provider: byId('rate-provider').value.trim(), model: byId('rate-model').value.trim() };
}
function rateImpact() {
	byId('remove-rate').textContent = '删除单价';
	byId('rate-error').textContent = '';
	const { tool, provider, model } = rateScope();
	const periods = book.get(tool)?.get(model)?.get(provider);
	const date = rateFrom.value;
	const next = periods?.find(item => item.rule !== editing && item.rule.effectiveFrom > date);
	const start = date ? `本地 ${date} 零点起` : '生效日期留空，作为基础价';
	const end = next ? `至 ${dateText(next.from - 1)}（含当天）` : date ? '沿用至下次调价' : '适用于全部历史和新增记录';
	byId('rate-period').textContent = !date && rateFrom.required ? '请选择新价格开始生效的本地日期。' : `${start}，${end}。`;
}
function editRate(scope, mode = 'add') {
	if (byId('add-rate').hidden) return notify('无法读取已有单价。为保护原数据，已暂停编辑。');
	if (rateDialog.open) return;
	const change = mode === 'change';
	const first = book.get(scope.tool)?.get(scope.model)?.get(scope.provider)?.[0].rule;
	// An unpriced model may already have future rates. Fill its gap without editing those rates.
	editing = mode === 'edit' ? scope : !change && first && !first.effectiveFrom ? first : null;
	const values = editing ?? scope;
	byId('rate-title').textContent = change ? '新增调价' : editing ? '编辑单价' : '添加单价';
	byId('remove-rate').hidden = !editing;
	byId('rate-currency').value = values.currency ?? first?.currency ?? 'USD';
	for (const key of ['tool', 'provider', 'model']) byId(`rate-${key}`).disabled = change;
	for (const key of ['tool', 'provider', 'model', ...counters]) byId(`rate-${key}`).value = values[key] ?? '';
	rateFrom.required = change;
	rateFrom.value = change ? dateText(Date.now()) : values.effectiveFrom ?? '';
	rateHint();
	rateImpact();
	rateDialog.showModal();
	rateDialog.scrollTop = 0;
}
function saveRates(next) {
	let nextBook;
	try { nextBook = priceBook(next,catalog); }
	catch (error) { byId('rate-error').textContent = error.message; return; }
	try { localStorage.setItem(rateKey, JSON.stringify(next)); }
	catch { byId('rate-error').textContent = '本地单价保存失败，请检查存储空间和权限。'; return; }
	rules = next;
	book = nextBook;
	savePreferences();
	rateDialog.close();
	renderRates();
	reprice();
	notify('已按用量发生日期重新估算，来源金额保持不变。');
}
function reprice() {
	void monitor.configureBudget(policy, rules);
	applyPrices(rows, book);
	watch = null;
	history = prepareHistory(rows,snapshot?.uncertain,snapshot?.occupied);
	lastScope = undefined;
	filterValues = null;
	syncQuery();
	render();
}
options(byId('rate-tool'), Object.fromEntries(Object.entries(tools).filter(([tool]) => supportsRates(tool))), 'omp');
byId('rate-tool').onchange = () => { rateHint(); rateImpact(); };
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
		byId('rate-error').textContent = previous < 0 ? '删除后，该时段将不再按本地单价估算。'
			: `删除后，该时段将改用${periods[previous].rule.effectiveFrom ?? '基础价'}对应的单价。`;
	} else saveRates(rules.filter(rule => rule !== editing));
};
byId('rate-form').onsubmit = event => {
	event.preventDefault();
	const rule = { ...rateScope(), currency: byId('rate-currency').value.toUpperCase() };
	if (rateFrom.value) rule.effectiveFrom = rateFrom.value;
	for (const key of counters) {
		const field = byId(`rate-${key}`);
		rule[key] = field.disabled ? 0 : field.valueAsNumber;
	}
	saveRates(editing ? rules.map(item => item === editing ? rule : item) : [...rules, rule]);
};
try {
	const stored = JSON.parse(localStorage.getItem(rateKey) ?? '[]');
	book = priceBook(stored,catalog);
	rules = stored;
} catch {
	byId('rates').textContent = '本地单价数据无效，未应用估算。原数据已保留。';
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
	select.onchange = () => { setFilter(key, select.value); changed(); };
	filters.append(el('label', '', title, select));
}
for (const tab of document.querySelectorAll('[data-tab]')) tab.onclick = () => navigate(tab.dataset.tab);
byId('status').onclick = showSources;
byId('edit-dashboard').onclick = dashboard.edit;
byId('filter-tool').onchange = event => { setFilter('tool', event.target.value); changed(); };
byId('filter-toggle').onclick = () => { filters.hidden = !filters.hidden; syncQuery(); };
byId('reset').onclick = clearFilters;
const extraPeriods = new Set(Array.from(preset.options, option => option.value));
for (const item of periodButtons) item.onclick = () => choosePeriod(item.dataset.period);
const savedPeriod = localStorage.getItem('monitorPeriod');
const canRestore = savedPeriod && savedPeriod !== 'custom' && (extraPeriods.has(savedPeriod) ||
	Array.from(periodButtons).some(item => item.dataset.period === savedPeriod));
setPeriod(canRestore ? savedPeriod : 'all');
function choosePeriod(value) {
	localStorage.setItem('monitorPeriod', value === 'custom' ? 'all' : value);
	savePreferences();
	setPeriod(value);
}
preset.onchange = () => choosePeriod(preset.value);
liveSection.onclick = event => {
	if (event.target.closest('[data-period="24h"]')) choosePeriod('24h');
};
byId('from').onchange = byId('to').onchange = changed;
search.oninput = event => {
	clearTimeout(searchTimer);
	if (!event.isComposing) searchTimer = setTimeout(changed, 180);
};
search.onkeydown = event => {
	if (event.isComposing) return;
	if (event.key === 'Enter') changed();
	if (event.key === 'Escape' && search.value) {
		event.preventDefault();
		search.value = '';
		changed();
	}
};
document.addEventListener('keydown',event => {
	if (!event.ctrlKey || event.altKey || event.shiftKey || event.key.toLowerCase() !== 'f' || event.isComposing
		|| byId('query').hidden || document.querySelector('dialog[open]')) return;
	event.preventDefault();
	search.focus();
	search.select();
});
byId('close-day').onclick = () => byId('day-dialog').close();
byId('day-dialog').onclose = event => { if (!event.target.open) byId('day-body').replaceChildren(); };
byId('close-session').onclick = () => sessionDialog.close();
sessionDialog.onclose = () => { if (!sessionDialog.open) byId('session-body').replaceChildren(); };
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
monitor.onChange(() => { void refresh(); });
monitor.onVisibility(next => {
	if (visible === next) return;
	visible = next;
	if (visible) void refresh();
	else clearTimeout(timer);
});
