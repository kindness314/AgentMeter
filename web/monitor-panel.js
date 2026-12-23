import { activityYearBins, efficiency, efficiencyRows, fieldLabels, inputSize, pricingStatus, range } from './analytics.js';
import { cacheCostSummary, inclusiveInput, supportsRates } from './pricing.js';
import { budgetStatus, budgetWarning, budgetOutlook, canForecast, visibleBudgetStatus, intervalCosts, projectCosts } from './budget.js';
import { budgetPercent, spendText, shortAmount } from './amount.js';
import { changes, changeEvidence, changeValue, errorGroups, contextSummary, contextEvidence as contextEvents, repeatMinutes,
	diagnostics, diagnosticRows, habitTrend, compressionFrequency, habitChange } from './insights.js';
import { diagnose, evidenceRows, trackFindings } from './usage-diagnosis.js';
import { sessionFlow } from './session-flow.js';
import { tokenValue, shortTokens, shortPercent } from './token-format.js';

export const dimensions = {
	tool: '工具', instance: '实例', project: '项目', model: '模型', provider: '供应商', access: '接入方式',
	protocol: '请求协议', origin: '调用来源', entry: '使用入口', sessionType: '会话类型', status: '会话状态',
	errorClass: '错误分类', kind: '事件类型', pricing: '计价状态', amountType: '费用类型', currency: '币种', metering: '计量口径',
};
export const pricing = { priced: '已计价', unpriced: '未计价', na: '非用量事件' };
const labels = {
	...fieldLabels, pricing,
	outcome: { recovered: '重试已恢复', failed: '最终失败', unknown: '结果未知' },
};
const number = new Intl.NumberFormat('zh-CN', { maximumFractionDigits: 3 });
const money = new Intl.NumberFormat('zh-CN', { maximumFractionDigits: 12 });
const amountText = amount => amount == null ? '—' : amount && Math.abs(amount) < 1e-12 ? String(amount) : money.format(amount);
const percent = new Intl.NumberFormat('zh-CN', { style: 'percent', maximumFractionDigits: 2 });
const stamp = new Intl.DateTimeFormat('zh-CN', { dateStyle: 'short', timeStyle: 'medium', hour12: false });
const num = value => value == null ? '—' : number.format(value);
const rate = value => value == null ? '—' : percent.format(value);
const coverage = stats => stats.count ? `${num(stats.known)} / ${num(stats.count)}` : '—';
export const time = value => value == null ? '—' : stamp.format(value);
export function display(key, value) {
	if (value == null || value === '') return '未知';
	return Object.hasOwn(labels[key] ?? {}, value) ? labels[key][value] : value;
}

// All source metadata, including paths and event IDs, is inserted as text.
export function el(tag, className, ...children) {
	const node = document.createElement(tag);
	if (className) node.className = className;
	node.append(...children);
	return node;
}
export function button(text, action, className = 'link') {
	const node = el('button', className, text);
	node.addEventListener('click', action);
	return node;
}
export function options(select, choices, value) {
	select.replaceChildren(...Object.entries(choices).map(([key, text]) => new Option(text, key)));
	select.value = value;
}
function control(id, title, choices, value, change) {
	const select = el('select');
	select.id = id;
	options(select, choices, value);
	select.onchange = () => change(select.value);
	return el('label', '', title, select);
}
const heading = (title, ...controls) => el('div', 'heading', el('h2', '', title), ...controls);
const note = (...content) => el('p', 'muted', ...content);
const numeric = value => el('span', 'numeric', value);
const state = (key, value) => el('span', ['active', 'recovered'].includes(value) ? 'good' : value === 'failed' ? 'bad' : value === 'waiting' ? 'warning' : 'muted', display(key, value));
function pairs(items, className = 'pairs') {
	return el('dl', className, ...items.map(([name, value, id]) => {
		const dd = el('dd', '', value);
		if (id) dd.id = id;
		return el('div', '', el('dt', '', name), dd);
	}));
}
function clipped(value) {
	const node = el('span', 'clip', value ?? '未知');
	node.title = node.textContent;
	return node;
}
function table(title, headers, rows) {
	const node = el('table', '',
		el('thead', '', el('tr', '', ...headers.map((name, i) => el('th', rows[0][i].className === 'numeric' ? 'right' : '', name)))),
		el('tbody', '', ...rows.map(row => el('tr', '', ...row.map(cell => el('td', '', cell))))));
	node.setAttribute('aria-label', title);
	const scroll = el('div', 'scroll', node);
	node.addEventListener('focusin', ({ target }) => {
		const cell = target.closest('td');
		if (!cell?.cellIndex) return;
		// Account for the sticky first column after a live render restores scrollLeft.
		requestAnimationFrame(() => {
			if (target !== document.activeElement || !scroll.scrollLeft) return;
			const edge = cell.parentElement.cells[0].getBoundingClientRect().right;
			const left = target.getBoundingClientRect().left;
			if (left < edge) scroll.scrollLeft -= edge - left + 4;
		});
	});
	return scroll;
}

// Keep the DOM bounded when a source has years of history.
const pages = new Map();
const unpricedTitle = '未计价明细';
let errorScope = 'all';
export function resetPages(keepGroups = false, keepUnpriced = false) {
	errorScope = 'all';
	if (keepGroups) {
		pages.delete('会话记录');
		return;
	}
	const position = keepUnpriced && pages.get(unpricedTitle);
	pages.clear();
	if (position) pages.set(unpricedTitle, position);
}
const lists = new WeakMap();
const sameSession = (a, b) => a.tool === b.tool && a.instance === b.instance && a.session === b.session;
const sameSource = (a, b) => a.id === b.id && sameSession(a, b);
export const sameEvent = (a, b) => a.kind === b.kind && sameSource(a, b);
const sameModel = (a, b) => a.tool === b.tool && a.provider === b.provider && a.model === b.model;
export function list(title, headers, rows, cells, size = 30, { newestFirst = false, same } = {}) {
	const container = el('div', 'list');
	const last = Math.ceil(rows.length / size) - 1;
	const position = pages.get(title) ?? { page: 0, left: 0 };
	// A live update can move the originating group to a different page.
	if (position.locate) {
		const index = rows.findIndex(position.locate);
		if (index >= 0) position.page = Math.floor(index / size);
		delete position.locate;
	}
	const rowAt = index => rows[newestFirst ? rows.length - 1 - index : index];
	let start;
	lists.set(container, same ? {
		position, same,
		row: index => rowAt(start + index),
		reveal(target, column, follow) {
			// Live refresh stays on the visible page. Only returning from a dialog can change pages.
			const end = follow ? rows.length : Math.min(start + size, rows.length);
			for (let index = follow ? 0 : start; index < end; index++) {
				if (!same(rowAt(index), target)) continue;
				const page = Math.floor(index / size);
				if (position.page !== page) show(page);
				return container.querySelector('tbody').rows[index % size].cells[column].querySelector('button');
			}
		},
	} : { position });
	function show(page) {
		position.page = page;
		pages.set(title, position);
		start = page * size;
		const visible = [];
		for (let index = start; index < Math.min(start + size, rows.length); index++) visible.push(cells(rowAt(index), index));
		const scroll = table(title, headers, visible);
		container.replaceChildren(scroll);
		scroll.onscroll = () => {
			if (scroll.isConnected) position.left = scroll.scrollLeft;
		};
		// A live refresh builds the replacement table before it enters the document.
		if (position.left) {
			if (scroll.isConnected) scroll.scrollLeft = position.left;
			else requestAnimationFrame(() => { scroll.scrollLeft = position.left; });
		}
		if (!last) return;
		function move(next) {
			position.left = scroll.scrollLeft;
			show(next);
			const target = container.firstElementChild;
			target.tabIndex = 0;
			target.focus({ preventScroll: true });
			const heading = container.previousElementSibling;
			const anchor = heading?.matches('dialog .heading') ? heading : container;
			anchor.scrollIntoView({ block: 'start' });
		}
		const controls = el('div', 'line');
		function addPage(action, label, destination) {
			const control = button(label, () => move(destination), '');
			control.dataset.page = action;
			control.disabled = destination === page || destination < 0 || destination > last;
			controls.append(control);
		}
		if (last > 1) addPage('first', '首页', 0);
		addPage('previous', '上一页', page - 1);
		addPage('next', '下一页', page + 1);
		if (last > 1) addPage('last', '末页', last);
		container.append(el('div', 'pager', `第 ${num(start + 1)}–${num(start + visible.length)} 条，共 ${num(rows.length)} 条`, controls));
	}
	if (rows.length) show(Math.min(position.page, last));
	else container.append(note('当前范围没有记录。'));
	return container;
}

// Keep the disclosure open while replacing its contents with fresh statistics.
export function disclosure(id, label, ...children) {
	const summary = el('summary', '', label);
	summary.id = id;
	const details = el('details', '', summary, ...children);
	details.open = document.getElementById(id)?.parentElement.open ?? false;
	return details;
}

export function outputSpeed(speed, output) {
	return speed == null ? el('span','muted speed-note',output == null ? '暂无输出记录' : '缺少耗时') : tokenValue(speed);
}
export function summary(stats, openOccupied, openCosts) {
	const metrics = pairs([
		['已知 Token', tokenValue(stats.total), 'total'], ['请求次数', num(stats.requests)],
		[openOccupied ? '仍打开的会话' : '会话记录', openOccupied ? button(num(stats.occupied),openOccupied,'link') : num(stats.sessionCount), 'session-count'],
		['其中子任务', num(openOccupied ? stats.occupiedChildren : stats.children)],
		['平均输出 Token/s', outputSpeed(stats.speed,stats.output), 'average-speed'],
		['请求错误率', briefRate(stats.errorRate)],
	], 'metrics');
	metrics.querySelector('#average-speed').parentElement.title = stats.speed == null ? '所选区间缺少同时记录输出量与有效耗时的请求' : '所选区间内，有效请求的输出 Token 总量除以这些请求的总耗时（秒）';
	if (openOccupied) metrics.querySelector('#session-count button').title = `仅统计能核实仍由工具打开的会话，包含已完成的会话。区间内共 ${num(stats.sessionCount)} 条记录，含子任务和已退出会话。`;
	if (openCosts) {
		const costs = intervalCosts(stats.costs);
		const subscriptions = stats.costs.some(cost => cost.amountType === 'subscription');
		const action = button(spendText(costs,stats.unpriced,subscriptions),openCosts,'link');
		action.id = 'interval-cost';
		action.title = ['查看所选范围的费用明细',...costs.map(c=>`${c.currency} ${c.spent}（估算 ${c.estimated}）`),
			subscriptions ? '不含订阅等价' : ''].filter(Boolean).join('\n');
		const aside = el('dd','summary-cost',action);
		if (stats.count) aside.append(el('span','muted',`已计价 ${num(stats.count-stats.unpriced)} / ${num(stats.count)} 条`));
		metrics.firstChild.append(aside);
	}
	return metrics;
}
export function countLine(stats, eventCount) {
	const known = numeric(coverage(stats));
	known.id = 'coverage';
	const count = numeric(num(eventCount));
	count.id = 'count';
	const output = numeric(stats.output == null ? '未记录' : tokenValue(stats.output));
	output.id = 'interval-output';
	return el('div', 'line footnote', '已知输出 Token',output,'总量已知 / 用量记录', known, '事件数', count, stats.known < stats.count ? '— 表示缺失' : '');
}
const measureValue = (row, key) => key === 'requests' ? num(row[key]) : tokenValue(row[key]);
const measures = [
	['total', 'Token 总量'], ['requests', '请求'], ['input', '输入'], ['output', '输出'],
	['cacheRead', '缓存读取'], ['cacheWrite', '缓存写入'], ['speed', '输出 Token/秒'],
];
function amounts(stats, type) {
	const costs = stats.costs.filter(cost => cost.amountType === type);
	if (!costs.length) return '—';
	const format = fn => costs.map(cost => `${cost.currency ?? '未知币种'} ${fn(cost.amount)}`).join(' · ');
	return reading(format(shortAmount),format(amountText));
}
const cacheTitle = '缓存读取占比';
function cacheCell(stats) {
	const value = numeric(briefRate(stats.cacheReadRate));
	if (stats.cacheSamples && stats.cacheSamples < stats.count) value.append(`（${stats.cacheSamples}/${stats.count} 条）`);
	return value;
}
function cacheNote(stats) {
	if (!stats.cacheSamples) return note('没有可计算占比的记录。需要完整的输入和缓存数据，且输入总量大于零。');
	return note(`占比覆盖 ${num(stats.cacheSamples)} / ${num(stats.count)} 条用量记录。完整输入 `, tokenValue(stats.cacheSampleInput), ' Token，其中 ', tokenValue(stats.cacheSampleRead), ' Token 来自缓存。');
}
const costHeaders = [...Object.values(labels.amountType), '已知未计价 Token', '未计价记录'];
const costCells = stats => [...Object.keys(labels.amountType).map(type => numeric(amounts(stats, type))),
	numeric(tokenValue(stats.unpricedTokens)), numeric(num(stats.unpriced))];
function pricingLine(stats, selected, change) {
	const line = el('div', 'line footnote', '计价覆盖率', numeric(briefRate(stats.pricingRate)));
	line.id = 'pricing-coverage';
	line.tabIndex = -1;
	if (stats.count) line.append(`已计价 ${num(stats.count - stats.unpriced)} / ${num(stats.count)} 条用量记录`);
	const missing = stats.unpriced - stats.unpricedKnown;
	if (missing) line.append(`，未计价中有 ${num(missing)} 条缺少 Token 总量`);
	if (selected || stats.unpriced) {
		const toggle = button(selected ? '移除未计价筛选' : '只看未计价', () => change(selected ? '' : 'unpriced'));
		toggle.id = 'unpriced';
		line.append(toggle);
	}
	return line;
}
export function rateTable(entries, edit, target) {
	const title = '本地模型单价';
	if (target) pages.set(title, { page: 0, left: 0, locate: entry => entry.rule === target });
	return list(title, ['模型', '工具', '供应商', '生效日期', '币种', '输入', '输出', '缓存读', '缓存写', '操作'], entries,
		({ rule, until }, index) => {
			const action = button('编辑', () => edit(rule, 'edit', index));
			if (rule === target) action.id = 'saved-rate';
			return [clipped(rule.model), display('tool', rule.tool), clipped(rule.provider || '未知'),
				el('span', '', rule.effectiveFrom ?? '基础价', until ? el('span', 'muted rate-until', `至 ${until}`) : ''), rule.currency,
				...['input', 'output', 'cacheRead'].map(key => numeric(amountText(rule[key]))),
				numeric(inclusiveInput(rule.tool) ? '—' : amountText(rule.cacheWrite)),
				el('div', 'line', action, button('新增调价', () => edit(rule, 'change')))];
		});
}
// Clip the shared directory prefix while keeping the path's own reading order.
export function groupLabel(label, project, open) {
	const path = project && /[\\/]/.test(label);
	const text = path ? el('bdi', '', label) : label;
	const node = open ? button(text, open, 'link clip') : el('span', 'clip', text);
	if (path) node.dir = 'rtl';
	node.title = label;
	return node;
}
function drillLink(title, label, filters, drill, locate) {
	const link = groupLabel(label, filters.project, () => {
		pages.get(title).locate = locate;
		drill(filters, link.id);
	});
	link.id = `drill-${title}-${encodeURIComponent(JSON.stringify(filters))}`;
	return link;
}
function unpricedDetails(rows, drill, edit) {
	const title = unpricedTitle;
	const summary = el('summary', '', `${title} · ${num(rows.length)} 组，按已知 Token 降序`);
	summary.id = 'unpriced-summary';
	const details = el('details', '', summary);
	details.id = 'unpriced-models';
	function show() {
		details.append(list(title, ['模型', '工具', '供应商', '已知 Token', '总量已知 / 未计价', '单价'], rows, row => {
			const { tool, provider, model } = row;
			const link = drillLink(title, model, { tool, provider, model, pricing: 'unpriced' }, drill,
				item => item.tool === tool && item.provider === provider && item.model === model);
			link.title = `查看 ${model} 的未计价会话`;
			const action = model !== '未知' && supportsRates(tool)
				? button('设置单价', () => edit({ tool, provider: provider === '未知' ? '' : provider, model })) : '—';
			return [link, display('tool', tool), clipped(provider), numeric(tokenValue(row.total)), numeric(coverage(row)), action];
		}, 8, { same: sameModel }));
	}
	if (pages.has(title)) {
		details.open = true;
		show();
	}
	details.ontoggle = () => {
		if (!details.isConnected) return;
		if (!details.open) {
			pages.delete(title);
			details.querySelector('.list')?.remove();
		} else if (details.childElementCount === 1) show();
	};
	return details;
}
function cacheEconomics(stats, result) {
	const previous = result?.comparison;
	if (!stats.cacheCosts.length && !previous?.cacheCosts.length) return '';
	const headers = ['币种', '样本 / 用量', '无缓存', '有缓存', '读取节省', '写入差额', '净节省', '节省率'];
	if (previous) headers.unshift('区间');
	const rows = [];
	function append(period, label) {
		if (!period.cacheCosts.length) {
			rows.push([label, '—', numeric(`0 / ${num(period.count)}`), ...headers.slice(3).map(() => numeric('—'))]);
			return;
		}
		for (const cost of period.cacheCosts) {
			const net = numeric(briefCost(cost.netSavings));
			if (cost.netSavings < 0) net.dataset.loss = 'true';
			const cells = [cost.currency, numeric(`${num(cost.count)} / ${num(period.count)}`),
				...[cost.withoutCache, cost.withCache, cost.readSavings, cost.writePremium].map(value => numeric(briefCost(value))),
				net, numeric(briefRate(cost.savingsRate))];
			if (previous) cells.unshift(label);
			rows.push(cells);
		}
	}
	append(stats, '当前');
	if (previous) append(previous, result.metadata.compare === 'year' ? '上年同期' : '上一周期');
	const title = '缓存费用对照';
	// Session and event dialogs must not share the main table's scroll position.
	const costs = result ? list(title, headers, rows, row => row, rows.length) : table(title, headers, rows);
	return el('section', 'cache-costs', heading(title), costs,
		note('两种费用均按本地单价估算，含相同的输出费用。净节省为读取节省减去写入差额，负数表示使用缓存更贵。'));
}
function cacheNet(stats) {
	const format = fn => stats.cacheCosts.map(cost => `${cost.currency} ${fn(cost.netSavings)}`).join(' · ') || '—';
	return numeric(reading(format(shortAmount),format(amountText)));
}
export function breakdown(result, change, drill, edit) {
	const { totals: stats, unpricedModels, metadata } = result;
	const section = el('section', '', heading('用量与费用'),
		pairs([...measures.slice(2).map(([key, title]) => [title, measureValue(stats, key)]), [cacheTitle, briefRate(stats.cacheReadRate)]], 'metrics compact'),
		cacheNote(stats),
		list('费用明细', costHeaders, [stats], costCells),
		pricingLine(stats, metadata.filters.pricing === 'unpriced', change),
		note('本地估算按当前设置的单价补算，来源金额优先。不同币种分别统计，未计价记录不计入金额。'));
	if (unpricedModels.length) section.append(unpricedDetails(unpricedModels, drill, edit));
	section.append(cacheEconomics(stats, result));
	return section;
}
function leadingCosts({currency,project,tool,model}) {
	function item(name,entry) {
		const label = name === '模型' ? [model.name || '未知', display('tool',model.tool),model.provider].filter(Boolean).join(' · ')
			: name === '工具' ? display('tool',entry.key) : entry.key;
		return el('span','line',name,groupLabel(label,name === '项目'),briefCost(entry.amount),entry.ties > 1 ? `（${entry.ties} 项并列）` : '');
	}
	return el('div','line cost-leaders',el('strong','',currency),item('项目',project),item('模型',model),item('工具',tool));
}
export function equivalentCosts(stats, latest, change, quoteStatus, totals, leaders) {
	const mode = control('equivalent-mode', '计价方式', {historical:'历史时价', latest:'最新重算'},
		latest ? 'latest' : 'historical', value => change(value === 'latest'));
	const section = el('section', 'equivalent-costs', heading('费用概览', mode));
	const { count, priced, officialCount, sourceCount } = stats;
	if (count) {
		const usd = value => reading(`USD ${shortAmount(value)}`,`USD ${amountText(value)}`);
		const supplementCount = priced - officialCount;
		section.append(pairs([
			['来源记录的实际金额', totals.costs.some(c => c.amountType === 'actual') ? amounts(totals,'actual') : '未记录'],
			['API 等价成本' + (priced && priced < count ? '（部分）' : ''), priced ? usd(stats.amount) : '—', 'equivalent-total'],
		], 'metrics compact cost-headline'), note('实际金额仅含来源明确标记的支出。API 等价成本按报价另算，两项不可相加。'));
		if (leaders.length) section.append(heading('费用最高的项目、模型和工具'), ...leaders.map(leadingCosts),
			note('同一批费用分别排名，包含实际金额和估算，排除订阅等价及未计价记录。'));
		section.append(heading('API 等价成本明细'),pairs([
			[`官方估算 · ${num(officialCount)} 条`, officialCount ? usd(stats.officialAmount) : '—', 'equivalent-official'],
			[`补充估算 · ${num(supplementCount)} 条`, supplementCount ? usd(stats.supplementAmount) : '—', 'equivalent-supplement'],
			[`来源已有估算 · ${num(sourceCount)} 条`, sourceCount ? usd(stats.sourceAmount) : '—', 'equivalent-source'],
		], 'metrics compact'));
		const covered = numeric(briefRate(priced/count));
		covered.append(`（${num(priced)} / ${num(count)} 条）`);
		covered.id = 'equivalent-coverage';
		const line = el('div', 'line footnote', '计价覆盖率', covered, '未计价 Token（已知）', numeric(tokenValue(stats.unpricedTokens)));
		if (stats.unknownTokens) line.append(el('span','warning',`另有 ${num(stats.unknownTokens)} 条缺少 Token 总量`));
		section.append(line);
		const reasons = Object.entries(stats.reasons).map(([reason,n]) => `${reason} ${num(n)} 条`);
		if (reasons.length) section.append(el('p','warning',`未计价原因 · ${reasons.join('、')}`));
	} else section.append(note('所选范围内没有符合筛选条件的用量。'));
	section.append(note(latest ? '按最新单价重算。' : '按用量发生时的单价估算。',
		'优先采用官方标准价，缺价时依次用手填美元单价和 models.dev 补算。来源已有估算仅列出美元金额，不计入合计。切换计价方式不改写原始金额或预算。'), quoteStatus);
	return section;
}
export function comparison(result) {
	const previous = result.comparison;
	if (!previous) return note('对比区间不可用。');
	const { comparisonRange, compare } = result.metadata;
	const title = compare === 'year' ? '上年同期' : '上一周期';
	const delta = result.totals.total == null || previous.total == null ? null : result.totals.total - previous.total;
	const change = delta == null ? '缺少可比总量' : !delta ? '已知 Token 持平'
		: el('span', '', `已知 Token 比${title}${delta > 0 ? '多' : '少'} `, tokenValue(Math.abs(delta)),
			previous.total ? el('span', '', '（', briefRate(Math.abs(delta) / previous.total), '）') : '');
	return el('section', '', heading(title,change), note(`${time(comparisonRange.from)} 至 ${time(comparisonRange.to - 1)}`),
		list('区间对比', ['区间', 'Token 总量', '请求', '会话总数', '其中子任务', '请求错误率', cacheTitle, ...costHeaders],
			[result.totals, previous], (stats, i) => [i ? title : '当前区间', numeric(tokenValue(stats.total)), ...[stats.requests, stats.sessionCount, stats.children].map(v => numeric(num(v))), numeric(briefRate(stats.errorRate)), cacheCell(stats), ...costCells(stats)]));
}
const alertTitle = { spike: '今日用量突增', session: '高消耗会话', burst: '高频请求' };

export function budgetNotice(watch, open) {
	const warnings = [];
	for (const cost of watch.costs) {
		const status = visibleBudgetStatus(cost,watch);
		if (budgetWarning({status})) warnings.push(`${cost.currency} ${budgetStatus[status]}`);
	}
	if (watch.alerts.length) warnings.push(`${num(watch.alerts.length)} 项用量提醒`);
	const line = el('div', 'line month-notice', el('span', 'muted', '本月 · 全部工具'));
	if (warnings.length) line.append(el('span', 'warning', warnings.join(' · ')));
	line.append(button('查看预算与提醒', open));
	return line;
}

function budgetRow(cost,watch) {
	const amount = value => numeric(budgetAmount(value));
	const progress = el('div', 'budget-progress');
	if (cost.limit && cost.count) {
		const bar = el('progress');
		bar.max = cost.limit;
		bar.value = cost.spent;
		bar.setAttribute('aria-label', `${cost.currency} 预算使用率`);
		const usage = budgetPercent(cost);
		bar.setAttribute('aria-valuetext', usage);
		progress.append(bar, usage);
	}
	const predict = canForecast(cost,watch);
	const status = visibleBudgetStatus(cost,watch);
	progress.append(el('span', budgetWarning({status}) ? 'warning' : 'muted', budgetStatus[status]));
	return [cost.currency, amount(cost.limit), amount(cost.count ? cost.spent : null), progress,
		amount(cost.remaining), amount(cost.daily), amount(predict ? cost.forecast : null)];
}

function budgetAmount(value) {
	const text = value < 0 ? `超支 ${shortAmount(-value)}` : shortAmount(value);
	const label = reading(text, value == null ? '' : amountText(value));
	if (value < 0) label.className = 'warning';
	return label;
}

function sameAlert(a, b) {
	return a.kind === b.kind && (a.kind === 'spike' || sameSession(a.events[0], b.events[0]));
}
function alertRow(alert) {
	const { kind, events, value } = alert;
	const first = events[0];
	const scope = kind === 'spike' ? '全部工具' : `${display('tool', first.tool)} · ${first.session} · ${first.instance}`;
	const detail = kind === 'spike' ? el('span', '', tokenValue(value), ' Token · 近期日均的 ', reading(Number((value / alert.baseline).toFixed(1)),amountText(value / alert.baseline)), ' 倍')
		: kind === 'burst' ? `60 秒内 ${num(value)} 次` : el('span', '', '本月 ', tokenValue(value), ' Token');
	const label = alertTitle[kind];
	return [button(label, () => openRecords(label, events)), clipped(scope), detail, time(events.at(-1).time)];
}

export function budgetView(watch, policy, error, edit) {
	const month = new Date(watch.from);
	const settings = button('设置预算与提醒', edit, 'budget-edit');
	settings.id = 'budget-settings';
	const root = el('section', 'budget-view', heading('本月预算', el('span', 'muted', `${month.getFullYear()} 年 ${month.getMonth() + 1} 月 · 本地时间 · 全部工具`), settings));
	if (error) root.append(el('p', 'warning', error));
	if (watch.costs.length) {
		for (const cost of watch.costs) {
			const { daysLeft, allowance, coverage, balance, reason } = budgetOutlook(cost, watch);
			const line = el('p', '', el('strong', '', cost.currency), cost.hasEstimate ? '（含估算）' : ' ');
			if (cost.remaining < 0) line.append(el('span', 'warning', '已超支 '), budgetAmount(-cost.remaining));
			else if (reason) line.append(reason);
			else {
				line.append('按本月日均推算，月底');
				if (balance === 0) line.append('预计用完预算');
				else line.append(balance < 0 ? el('span', 'warning', '预计超支 ') : '预计结余 ', budgetAmount(Math.abs(balance)));
				line.append(balance >= 0 ? '，余额预计可用到月底' : coverage < 1 ? '，余额不足一天用量'
					: `，余额约可用 ${Number(coverage.toFixed(1))} 天`);
			}
			if (allowance != null) line.append(daysLeft === 1 ? '，今天剩余 ' : `，余下 ${daysLeft} 天（含今天）日均额度约 `, budgetAmount(allowance));
			root.append(line);
		}
		root.append(list('月度预算', ['币种', '月限额', '已用', '预算进度', '剩余', '日均', '月底预计'], watch.costs,
			cost => budgetRow(cost,watch), watch.costs.length));
		const breakdown = disclosure('budget-breakdown', '费用构成');
		breakdown.append(list('预算费用构成', ['币种', '实际金额', '估算金额', '已计入记录'], watch.costs, cost => [cost.currency,
			numeric(budgetAmount(cost.count ? cost.actual : null)), numeric(budgetAmount(cost.count ? cost.estimated : null)), numeric(num(cost.count))], watch.costs.length));
		root.append(breakdown);
	} else root.append(note('本月暂无可计入的金额。可以先设置预算，或在设置页补充模型单价。'));
	root.append(el('p', 'muted', `计入 ${num(watch.count - watch.unpriced - watch.subscriptions)} / ${num(watch.count)} 条用量（实际金额、来源及本地估算）。排除`,
		el('span', watch.unpriced ? 'warning' : '', `未计价 ${num(watch.unpriced)} 条`), `、订阅等价 ${num(watch.subscriptions)} 条。`),
		note(`日均按本月已过 ${watch.elapsed} 天（含今天）计算，月底预计按 ${watch.days} 天推算。仅计入已知金额，缺失记录可能导致低估。`),
		heading('用量提醒', el('span', 'muted', '仅在面板提示，不限制请求')),
		pairs([['今日已知 Token', tokenValue(watch.todayTotal)], ['近期日均 Token', tokenValue(watch.baseline)], ['基准样本', `${watch.sampleDays} / 7 天`],
			['本月提醒', num(watch.alerts.length)]], 'metrics compact'));
	if (watch.alerts.length) root.append(list('用量提醒', ['查看记录', '工具 · 会话 · 实例', '触发依据', '最后记录'], watch.alerts, alertRow, 10, { same: sameAlert }));
	else root.append(note('本月暂无达到阈值的用量记录。'));
	root.append(note(`今日已知 Token 达到前 7 天活跃日日均的 ${num(policy.spike)} 倍时提示。基准仅含总量完整且大于零的日期，至少需要 3 天。`),
		note(`单会话本月累计达到 `, tokenValue(policy.sessionTokens), ` Token，或任意 60 秒内达到 ${num(policy.perMinute)} 次请求（含请求错误）时提示。高频仅列最密集的一段。`));
	return root;
}

const weekLabels = ['周一', '周二', '周三', '周四', '周五', '周六', '周日'];
const hourLabels = Array.from({ length: 24 }, (_, i) => String(i).padStart(2, '0') + ':00');
const activityText = (label, bin, format = num) => `${label} · ${num(bin.count)} 条用量 · 已知 Token ${format(bin.total)} · 总量已知 ${num(bin.known)} 条`;
let activityYear, activityUnit = 'total';

function openRecords(label, rows, daily = false) {
	const title = daily ? '当日用量' : label;
	pages.delete(title);
	showRecords(`${label} · ${num(rows.length)} 条${daily ? '用量' : '记录'}`, events(rows, title));
}
function showRecords(title, ...body) {
	const dialog = document.getElementById('day-dialog');
	document.getElementById('day-title').textContent = title;
	document.getElementById('day-body').replaceChildren(...body);
	showDetail(dialog);
}
// Keep the first readable row in place when new activity changes the order on this page.
export function listScroll(content) {
	const selector = ':is(.session-list, .error-list) .list';
	const container = content.querySelector(selector);
	const scroll = container?.querySelector('.scroll');
	if (!scroll?.scrollTop) return;
	const previous = lists.get(container);
	const { scrollTop, scrollLeft } = scroll;
	const edge = scroll.querySelector('thead').getBoundingClientRect().bottom;
	let item, offset;
	for (const row of scroll.querySelector('tbody').rows) {
		offset = row.getBoundingClientRect().top - edge;
		if (offset < -1) continue;
		item = previous.row(row.sectionRowIndex);
		break;
	}
	return () => {
		const next = content.querySelector(selector);
		const current = lists.get(next);
		if (current?.position !== previous.position) return;
		const grid = next.querySelector('.scroll');
		let top = scrollTop;
		if (item) {
			for (const row of grid.querySelector('tbody').rows) {
				if (!current.same(current.row(row.sectionRowIndex), item)) continue;
				top = row.getBoundingClientRect().top - grid.querySelector('thead').getBoundingClientRect().bottom - offset;
				break;
			}
		}
		// A vertical scroll event also saves scrollLeft, so restore both axes together.
		grid.scrollTo(scrollLeft, top);
	};
}
export function listFocus(opener, follow = false) {
	const list = lists.get(opener.closest('#content .list'));
	if (!list) return;
	const cell = opener.closest('td');
	const index = cell?.parentElement.sectionRowIndex;
	const row = cell && list.row?.(index);
	const action = opener.dataset.page;
	if (!row && !action && !opener.matches('.scroll')) return;
	const sessionList = opener.closest('.session-list');
	const errorList = opener.closest('.error-list');
	// Follow a reordered row only while the user is still looking at it.
	const bounds = row && !follow && opener.getBoundingClientRect();
	const visible = bounds && opener.contains(document.elementFromPoint(bounds.left + bounds.width / 2, bounds.top + bounds.height / 2));
	return () => {
		for (const container of document.querySelectorAll('#content .list')) {
			const current = lists.get(container);
			if (current?.position !== list.position) continue;
			let target;
			if (row) target = current.reveal(row, cell.cellIndex, follow);
			if (action) target = container.querySelector(`.pager [data-page="${action}"]`);
			const moved = visible && target && target.closest('tr').sectionRowIndex !== index;
			if (!target || target.disabled) {
				target = container.querySelector('.scroll');
				if (!target) break;
				target.tabIndex = 0;
			}
			target.focus({ preventScroll: true });
			if (follow || moved) target.scrollIntoView({ block: 'nearest', inline: 'nearest' });
			return;
		}
		if (errorList && document.body.dataset.page === 'errors') {
			const target = document.getElementById('error-scope') ?? document.querySelector('#content .empty button');
			target?.focus();
		}
		if (sessionList && document.body.dataset.page === 'sessions') {
			const target = document.getElementById('toggle-exited') ?? document.getElementById('toggle-records')
				?? document.querySelector('#content .empty button');
			target?.focus();
		}
	};
}
export function showDetail(dialog) {
	const opener = document.activeElement;
	const restore = listFocus(opener, true);
	dialog.showModal();
	dialog.scrollTop = 0;
	if (!restore && !opener.matches('button.heat-cell')) return;
	dialog.addEventListener('close', () => {
		if (opener.isConnected || dialog.open) return;
		if (document.activeElement !== document.body && !dialog.contains(document.activeElement)) return;
		if (restore) restore();
		else document.getElementById(opener.id)?.focus({ preventScroll: true });
	}, { once: true });
}

function heatLevel(value, peak) {
	return value == null ? 'unknown' : value === 0 ? 'zero' : Math.ceil(4 * Math.sqrt(value / peak));
}

function heatLegend(peak, hasOutside) {
	const legend = el('div', 'heat-legend');
	if (hasOutside) legend.append(el('span','heat-cell heat-outside'),'范围外');
	legend.append(el('span','heat-cell heat-empty'),'无记录');
	if (activityUnit === 'total') legend.append(el('span', 'heat-cell heat-zero'), '零', el('span', 'heat-cell heat-unknown'), '未知');
	if (!peak) return legend;
	legend.append(activityUnit === 'total' ? '　Token' : '　条数');
	// Invert the square-root scale. A small peak can skip entire colour levels.
	let low = 1;
	for (let i = 1; i <= 4; i++) {
		const high = Math.floor(peak * (i*i/16));
		if (high < low) continue;
		const exact = low === high ? num(low) : `${num(low)}–${num(high)}`;
		const label = el('bdi','',el('span',`heat-cell heat-${i}`),exact);
		legend.append(label);
		low = high + 1;
	}
	return legend;
}

function activityHighlights(year, scope) {
	if (!year.count) return '';
	const line = el('div','line activity-highlights');
	const unit = activityUnit === 'total' ? ' Token' : ' 条';
	function peak(label, bins, name) {
		let best = 0, first, ties = 0;
		for (const [key,bin] of bins) {
			const value = bin[activityUnit];
			if (value > best) { best = value; first = name(key,bin); ties = 1; }
			else if (value === best) ties++;
		}
		if (best) line.append(el('span','',label,' ',el('strong','',first),' · ',tokenValue(best),unit,ties > 1 ? `（${ties} 项并列）` : ''));
	}
	peak('单日最高',year.days,(_,day)=>day.key);
	peak('高峰时段',year.hours.entries(),hour=>`${hourLabels[hour]}–${hourLabels[hour].slice(0,2)}:59`);
	const end = new Date(Math.min(scope.to,Date.now(),new Date(year.year+1,0,1).getTime()));
	end.setHours(0,0,0,0);
	const start = new Date(end);
	start.setDate(start.getDate()-14);
	if (start.getFullYear() === year.year && start.getTime() >= scope.from) {
		const ordinal = (Date.UTC(year.year,start.getMonth(),start.getDate()) - Date.UTC(year.year,0,1))/86400000;
		let recent = 0, prior = 0;
		for (let i=0;i<14;i++) if (year.days.has(ordinal+i)) {
			if (i < 7) prior++; else recent++;
		}
		line.append(el('span','',`最近 7 个完整日活跃 ${recent} 天，` + (recent === prior ? '与前 7 天持平' : `比前 7 天${recent > prior ? '多' : '少'} ${Math.abs(recent-prior)} 天`)));
	}
	return line.childElementCount ? line : '';
}

function emptyCell(label, outside, readout) {
	const cell = el('span',`heat-cell ${outside ? 'heat-outside' : 'heat-empty'}`);
	cell.title = `${label} · ${outside ? '筛选范围外' : '无用量记录'}`;
	cell.setAttribute('aria-label',cell.title);
	cell.onpointerenter = () => { readout.textContent = readout.title = cell.title; };
	return cell;
}

let enlargedHeatmaps = false;

function restoreReadout(plot, readout) {
	let text = readout.textContent, title = readout.title;
	plot.addEventListener('focusin', event => {
		if (event.target === plot) return;
		text = readout.textContent;
		title = readout.title;
	});
	plot.onpointerleave = () => {
		readout.textContent = text;
		readout.title = title;
	};
}

// Move to the nearest occupied row or column, preferring the same position within it.
function adjacentCell(cells, index, step) {
	const size = Math.abs(step);
	const offset = index % size;
	for (let start = index - offset + step; start >= 0 && start < cells.length; start += step) {
		const target = start + offset;
		if (cells[target]) return cells[target];
		for (let distance = 1; distance < size; distance++) {
			if (offset >= distance && cells[target - distance]) return cells[target - distance];
			if (offset + distance < size && cells[target + distance]) return cells[target + distance];
		}
	}
}

function navigateHeatmap(grid, cells, title, horizontal, vertical, initial, showInitial = false) {
	grid.setAttribute('role', 'group');
	grid.setAttribute('aria-label', title);
	const position = pages.get(grid.id) ?? {};
	pages.set(grid.id, position);
	if (initial == null) {
		grid.tabIndex = 0;
		grid.setAttribute('aria-label', `${title} · 无用量记录`);
		return;
	}
	grid.tabIndex = -1;
	// Remember deliberate choices only. An untouched calendar follows the latest day.
	const saved = cells[position.index];
	let current = saved ?? cells[initial];
	current.tabIndex = 0;
	if (saved || showInitial) current.onfocus();
	const steps = { ArrowLeft: -horizontal, ArrowRight: horizontal, ArrowUp: -vertical, ArrowDown: vertical };
	cells.forEach((cell, index) => {
		if (cell !== current) cell.tabIndex = -1;
		// Pointer focus and focus restored after a refresh must also move the Tab stop.
		cell.addEventListener('focus', () => {
			position.index = index;
			current.tabIndex = -1;
			current = cell;
			current.tabIndex = 0;
			if (enlargedHeatmaps) {
				// Reveal a restored target without moving the page on live updates.
				const left = cell.offsetLeft - grid.firstElementChild.offsetWidth - 8;
				const right = cell.offsetLeft + cell.offsetWidth + 4;
				if (left < grid.scrollLeft) grid.scrollLeft = left;
				else if (right > grid.scrollLeft + grid.clientWidth) grid.scrollLeft = right - grid.clientWidth;
			}
		});
		cell.onkeydown = event => {
			if (event.altKey || event.ctrlKey || event.metaKey) return;
			const step = steps[event.key];
			if (!step && event.key !== 'Home' && event.key !== 'End') return;
			event.preventDefault();
			if (!step) {
				cells[event.key === 'Home' ? cells.findIndex(Boolean) : cells.length - 1].focus();
				return;
			}
			adjacentCell(cells, index, step)?.focus();
		};
	});
}

function hourMap(year,scope) {
	const from = Math.max(scope.from,new Date(year.year,0,1).getTime());
	const to = Math.min(scope.to,new Date(year.year+1,0,1).getTime());
	const covered = new Set();
	const clock = new Date(from);
	// Walk only until every weekday/hour has occurred, respecting local clock changes.
	while (clock.getTime() < to && covered.size < 168) {
		covered.add(((clock.getDay()+6)%7)*24 + clock.getHours());
		clock.setHours(clock.getHours()+1,0,0,0);
	}
	const grid = el('div', 'hour-map', el('span'));
	grid.id = `hours-${year.year}`;
	const cells = [];
	const info = el('p','readout',year.count ? '选择有用量的时段查看明细' : '无用量记录');
	const peak = Math.max(...year.weekdays.flatMap(day => day.hours.map(bin => bin[activityUnit] ?? 0)));
	for (const label of hourLabels) grid.append(el('span','',label.slice(0,2)));
	year.weekdays.forEach(({hours}, weekday) => {
		grid.append(el('span','',weekLabels[weekday]));
		hours.forEach((bin,hour) => {
			const label = `${weekLabels[weekday]} ${hourLabels[hour]}–${hourLabels[hour].slice(0,2)}:59`;
			if (!bin.count) return grid.append(emptyCell(label,!covered.has(weekday*24+hour),info));
			const cell = button('', () => {
				const rows = [];
				const clock = new Date(0);
				for (const day of year.days.values()) {
					clock.setTime(day.events[0].time);
					if ((clock.getDay()+6)%7 !== weekday) continue;
					for (const row of day.events) {
						clock.setTime(row.time);
						if (clock.getHours() === hour) rows.push(row);
					}
				}
				openRecords(label,rows);
			}, `heat-cell heat-${heatLevel(bin[activityUnit],peak)}`);
			const index = weekday * 24 + hour;
			cell.id = `hour-${year.year}-${index}`;
			cells[index] = cell;
			cell.title = activityText(label,bin);
			cell.setAttribute('aria-label',cell.title);
			cell.onpointerenter = cell.onfocus = () => { info.textContent = activityText(label,bin,shortTokens); info.title = cell.title; };
			grid.append(cell);
		});
	});
	navigateHeatmap(grid, cells, '每周时段热力图', 1, 24, cells.length ? cells.findIndex(Boolean) : null);
	restoreReadout(grid, info);
	return el('section','hour-heatmap',heading('每周时段热力图',info),grid,heatLegend(peak,covered.size < 168));
}

function heatmap(year, scope) {
	const peak = Math.max(0,...Array.from(year.days.values(), day => day[activityUnit] ?? 0));
	let hasOutside = false;
	const first = new Date(year.year, 0, 1);
	const pad = (first.getDay() + 6) % 7;
	const grid = el('div', 'heatmap');
	grid.id = `days-${year.year}`;
	const weekdays = el('div', 'heat-week heat-labels', el('span'));
	for (const label of weekLabels) weekdays.append(el('span', '', label));
	grid.append(weekdays);
	const readout = el('span', 'readout');
	const cells = [];
	let week;
	for (let ordinal = -pad; ; ordinal++) {
		const date = new Date(year.year, 0, ordinal + 1);
		if (date.getFullYear() > year.year) break;
		if ((ordinal + pad) % 7 === 0) {
			week = el('div', 'heat-week', el('span', 'heat-month'));
			grid.append(week);
		}
		if (ordinal < 0) { week.append(el('span')); continue; }
		if (date.getDate() === 1) week.firstChild.textContent = `${date.getMonth() + 1}月`;
		const day = year.days.get(ordinal);
		if (!day) {
			const outside = date.getTime() >= scope.to || new Date(year.year,0,ordinal+2).getTime() <= scope.from;
			hasOutside ||= outside;
			week.append(emptyCell(`${year.year}年${date.getMonth()+1}月${date.getDate()}日`,outside,readout));
			continue;
		}
		const value = day[activityUnit];
		const level = heatLevel(value,peak);
		const cell = button('', () => openRecords(day.key, day.events, true), `heat-cell heat-${level}`);
		cell.id = `day-${day.key}`;
		cell.title = activityText(day.key, day);
		cell.setAttribute('aria-label', cell.title);
		cell.onpointerenter = cell.onfocus = () => { readout.textContent = activityText(day.key, day, shortTokens); readout.title = cell.title; };
		cells[ordinal + pad] = cell;
		week.append(cell);
	}
	navigateHeatmap(grid, cells, '每日用量热力图', 7, 1, cells.length ? cells.length - 1 : null, true);
	if (!cells.length) readout.textContent = '无用量记录';
	restoreReadout(grid, readout);
	return el('div', 'timeline calendar', grid, el('div', 'line', readout, heatLegend(peak,hasOutside)));
}

function distribution(title, bins, labels) {
	const max = Math.max(...bins.map(bin => bin[activityUnit] ?? 0));
	const peak = bins.findIndex(bin => bin[activityUnit] === max && bin.count);
	const hint = el('p', 'readout', bins.some(bin => bin.count) ? '缺少已知总量' : '无用量记录');
	const plot = el('div', 'distribution');
	bins.forEach((bin, i) => {
		const value = bin[activityUnit];
		const height = value && max ? Math.max(1, value / max * 100) : 0;
		const svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
		svg.setAttribute('viewBox', '0 0 10 100');
		svg.setAttribute('preserveAspectRatio', 'none');
		svg.setAttribute('aria-hidden', 'true');
		const rect = document.createElementNS(svg.namespaceURI, 'rect');
		rect.setAttribute('y', 100 - height);
		rect.setAttribute('width', 10);
		rect.setAttribute('height', height);
		svg.append(rect);
		const tick = bins.length === 7 ? labels[i] : i % 3 ? '' : labels[i].slice(0, 2);
		const slot = el('div', i === peak ? 'peak' : '', svg, el('span', '', tick));
		slot.title = bin.count ? activityText(labels[i], bin) : `${labels[i]} · 无用量记录`;
		slot.setAttribute('aria-label', slot.title);
		if (bin.count) {
			slot.id = `distribution-${activityYear}-${bins.length === 7 ? 'weekday' : 'hour'}-${i}`;
			slot.tabIndex = 0;
		}
		slot.onpointerenter = slot.onfocus = () => {
			hint.textContent = bin.count ? activityText(labels[i], bin, shortTokens) : slot.title;
			hint.title = slot.title;
		};
		if (i === peak) slot.onfocus();
		plot.append(slot);
	});
	restoreReadout(plot, hint);
	return el('section', '', heading(title), el('div', 'timeline', hint, plot));
}

export function activityView(result, spanText) {
	const { years, metadata } = result;
	const root = el('section', 'usage-activity');
	const zoom = button('', () => {
		enlargedHeatmaps = !enlargedHeatmaps;
		applyZoom();
		if (enlargedHeatmaps) {
			positionGrids();
			body.querySelector('.heatmap')?.scrollIntoView({ block: 'nearest' });
		}
	}, 'heat-zoom');
	zoom.id = 'activity-zoom';
	function applyZoom() {
		zoom.textContent = enlargedHeatmaps ? '缩小网格' : '放大网格';
		zoom.setAttribute('aria-pressed', String(enlargedHeatmaps));
		root.classList.toggle('heat-enlarged', enlargedHeatmaps);
	}
	applyZoom();
	const scope = note(`${spanText} · ${metadata.timeZone} · 仅统计用量记录，按本地日期归属。`);
	const all = metadata.to === range('all').to;
	const current = new Date().getFullYear();
	const first = all ? years.keys().next().value ?? current : new Date(metadata.from).getFullYear();
	const last = all ? Math.max(current,...years.keys()) : new Date(metadata.to-1).getFullYear();
	const choices = {};
	for (let y=first;y<=last;y++) choices[y] = `${y} 年`;
	if (!Object.hasOwn(choices,activityYear)) activityYear = years.size ? Math.max(...years.keys()) : last;
	const body = el('div');
	function positionGrids(days, hours) {
		requestAnimationFrame(() => {
			if (!root.isConnected || !enlargedHeatmaps) return;
			for (const [selector, previous] of [['.heatmap', days], ['.hour-map', hours]]) {
				const grid = body.querySelector(selector);
				if (grid.contains(document.activeElement) && document.activeElement.id !== previous?.focus) continue;
				if (previous) grid.scrollLeft = previous.left;
				else {
					const cell = grid.querySelector('button[tabindex="0"]') ?? grid.querySelector('.heat-empty');
					if (cell) grid.scrollLeft = cell.offsetLeft + (cell.offsetWidth - grid.clientWidth) / 2;
				}
			}
		});
	}
	function previousGrid(id, hasUsage) {
		// A new filter clears pages even if the old grid is still attached.
		if (!enlargedHeatmaps || !pages.has(id)) return;
		const grid = document.getElementById(id);
		if (!grid || !!grid.querySelector('button') !== hasUsage) return;
		return { left: grid.scrollLeft, focus: grid.contains(document.activeElement) ? document.activeElement.id : null };
	}
	function draw() {
		const year = years.get(activityYear) ?? activityYearBins(activityYear);
		const days = previousGrid(`days-${activityYear}`, year.count > 0);
		const hours = previousGrid(`hours-${activityYear}`, year.count > 0);
		body.replaceChildren(pairs([
			['已知 Token', tokenValue(year.total)], ['用量记录', num(year.count)], ['活跃天数', `${year.days.size} 天`],
			['最长连续', `${year.longest} 天`], ['最近连续', `${year.latest} 天`], ['最后活跃', year.lastDate],
		], 'metrics compact'), activityHighlights(year,metadata), heatmap(year, metadata),
			note('方向键切换有用量的日期或时段，按 Enter 查看明细。连续天数限所选年份和筛选范围，最近连续计算到最后活跃日。'),
			hourMap(year,metadata),
			el('div', 'profiles', distribution('小时分布', year.hours, hourLabels), distribution('星期分布', year.weekdays, weekLabels)));
		if (enlargedHeatmaps) positionGrids(days, hours);
	}
	root.append(heading('用量热力图', control('activity-year', '年份', choices, activityYear, value => { activityYear = Number(value); draw(); }),
		control('activity-unit', '按', { total: '已知 Token', count: '用量记录' }, activityUnit, value => { activityUnit = value; draw(); }), zoom), scope, body);
	draw();
	return root;
}

function timeline(rows) {
	const root = el('div', 'timeline');
	const size = 60;
	const last = Math.ceil(rows.length / size) - 1;
	const position = pages.get('trend') ?? {};
	pages.set('trend', position);
	function draw(page, selectedRow) {
		const end = rows.length - page * size;
		const start = Math.max(0, end - size);
		const points = rows.slice(start, end);
		const max = Math.max(...points.map(item => item.total ?? 0));
		const svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
		svg.setAttribute('viewBox', '0 0 900 108');
		svg.setAttribute('preserveAspectRatio', 'none');
		svg.setAttribute('aria-hidden', 'true');
		const step = 900 / points.length;
		const width = Math.min(48, step * 0.68);
		const inspect = (point, format) => `${point.key} · 已知 Token ${format(point.total)} · 请求 ${num(point.requests)}`;
		const readout = el('span', 'readout');
		const plot = el('div', 'trend-plot', svg);
		plot.id = 'trend-plot';
		plot.tabIndex = 0;
		plot.setAttribute('role', 'slider');
		plot.setAttribute('aria-label', 'Token 趋势，左右键查看时段');
		plot.setAttribute('aria-valuemin', '1');
		plot.setAttribute('aria-valuemax', String(points.length));
		let selected;
		function select(index) {
			if (index === selected || !points[index]) return;
			svg.children[selected]?.classList.remove('current');
			selected = index;
			// Follow new data at the live edge, otherwise keep the inspected time bucket.
			position.key = points[index] === rows.at(-1) ? undefined : points[index].key;
			plot.style.setProperty('--cursor-x', `${(index + 0.5) * 100 / points.length}%`);
			svg.children[index].classList.add('current');
			readout.textContent = inspect(points[index], shortTokens);
			readout.title = inspect(points[index], num);
			plot.setAttribute('aria-valuenow', String(index + 1));
			plot.setAttribute('aria-valuetext', readout.title);
		}
		plot.onkeydown = event => {
			const index = {ArrowLeft:selected-1, ArrowDown:selected-1, ArrowRight:selected+1, ArrowUp:selected+1, Home:0, End:points.length-1}[event.key];
			if (index == null) return;
			event.preventDefault();
			select(index);
		};
		svg.onpointermove = event => select(Math.floor(event.offsetX / svg.clientWidth * points.length));
		points.forEach((point, i) => {
			const rect = document.createElementNS(svg.namespaceURI, 'rect');
			const height = point.total && max ? Math.max(1, point.total / max * 108) : 0;
			rect.setAttribute('rx', Math.min(3, width / 5, height / 2));
			rect.setAttribute('x', step * (i + 0.5) - width / 2);
			rect.setAttribute('y', 108 - height);
			rect.setAttribute('width', width);
			rect.setAttribute('height', height);
			svg.append(rect);
		});
		const line = el('div', 'line', readout);
		line.append(el('span', 'muted', rows.length === 1 ? '仅 1 个时段有记录' : '仅列有记录的时段'));
		if (last) {
			function move(next) {
				draw(next);
				root.querySelector('.trend-plot').focus({ preventScroll: true });
			}
			const older = button('更早', () => move(page + 1));
			const newer = button('较新', () => move(page - 1));
			older.id = 'trend-older';
			newer.id = 'trend-newer';
			older.disabled = page === last;
			newer.disabled = page === 0;
			line.append(older, newer);
		}
		const scale = el('div', 'scale');
		const hourly = points[0].key.includes(' ');
		const sameDay = points[0].key.slice(0,10) === points.at(-1).key.slice(0,10);
		const sameYear = points[0].key.slice(0,4) === points.at(-1).key.slice(0,4);
		const limit = (hourly && !sameDay) || !sameYear ? 5 : 8;
		const ticks = Math.min(points.length, limit);
		if (points.length > limit) scale.classList.add('dense');
		scale.style.gridTemplateColumns = `repeat(${points.length},minmax(0,1fr))`;
		for (let i = 0; i < ticks; i++) {
			const index = ticks === 1 ? 0 : Math.round(i * (points.length - 1) / (ticks - 1));
			const key = points[index].key;
			const label = hourly ? key.slice(sameDay ? 11 : 5,16) : sameYear && key.length === 10 ? key.slice(5) : key;
			const tick = el('span', '', label);
			tick.style.gridColumn = String(index + 1);
			tick.title = key;
			scale.append(tick);
		}
		select(selectedRow == null ? points.length - 1 : selectedRow - start);
		const axis = el('div','trend-axis',tokenValue(max),tokenValue(max/2),el('span','','0'));
		root.replaceChildren(line, el('div','trend-chart',axis,plot,scale));
	}
	const index = position.key == null ? -1 : rows.findLastIndex(row => row.key === position.key);
	if (index < 0) draw(0);
	else draw(Math.floor((rows.length - 1 - index) / size), index);
	return root;
}
let showModels = false;
export function trend(result, change, periodModels) {
	const { trend: rows, metadata } = result;
	const section = el('section', '', heading('Token 趋势', control('bucket', '按', { hour: '小时', day: '天', week: '周', month: '月' }, metadata.bucket, change)));
	if (!rows.length) return section;
	if (rows.some(row => row.total > 0)) section.append(timeline(rows));
	else section.append(note(result.totals.known ? '已知用量为零。' : '当前范围没有已知用量。'));
	const details = disclosure('trend-details', '查看各时段明细');
	details.ontoggle = () => {
		if (!details.isConnected || !details.open || details.childElementCount !== 1) return;
		const showNet = result.totals.cacheCosts.length > 0;
		const headers = ['时段', ...measures.map(([, label]) => label), cacheTitle];
		if (showNet) headers.push('缓存净节省');
		details.append(list('时段明细', [...headers, ...costHeaders], rows, row => {
			const cells = [row.key, ...measures.map(([key]) => numeric(measureValue(row, key))), cacheCell(row)];
			if (showNet) cells.push(cacheNet(row));
			return [...cells, ...costCells(row)];
		}));
	};
	section.append(details);
	if (result.totals.count) {
		const models = el('details', '', el('summary', '', '按时段查看模型用量与费用'));
		models.id = 'model-trend';
		models.open = showModels;
		models.ontoggle = () => {
			if (!models.isConnected) return;
			showModels = models.open;
			if (!showModels || models.childElementCount !== 1) return;
			models.append(list('时段模型明细', ['时段', '模型', '工具', '供应商', '已知 Token', '费用', '输入', '输出',
				'缓存读', '缓存写', '已知 / 记录', '未计价'], periodModels(result), row => {
				const costs = numeric(row.costs.length ? '' : '—');
				for (const cost of row.costs) costs.append(el('span','model-cost',
						display('amountType',cost.amountType) + ' ' + cost.currency + ' ' + amountText(cost.amount)));
				return [row.key, clipped(row.model), display('tool', row.tool), clipped(row.provider), numeric(tokenValue(row.total)), costs,
					...['input','output','cacheRead','cacheWrite'].map(key => numeric(tokenValue(row[key]))), numeric(coverage(row)), numeric(num(row.unpriced))];
			}));
		};
		section.append(models);
	}
	return section;
}
let preferredProjectCurrency = '';
export function projectView({ groups, totals }, drill) {
	const title = '项目成本';
	const currencies = [...new Set(totals.costs.filter(c => c.amountType !== 'subscription').map(c => c.currency))].sort();
	let currency = currencies.includes(preferredProjectCurrency) ? preferredProjectCurrency : currencies[0];
	const headers = ['项目'];
	if (currency) headers.push('合计', '费用占比', '实际金额', '估算金额');
	headers.push('已知 Token', '未计价 / 用量');
	const head = heading(title);
	const body = el('div');
	function draw() {
		const entries = projectCosts(groups, currency);
		body.replaceChildren(list(title, headers, entries, item => {
			const link = drillLink(title, item.key, { project: item.key }, drill, other => other.key === item.key);
			link.title = `查看会话 · ${item.key}`;
			const tokens = numeric(tokenValue(item.total));
			const unpriced = numeric(`${num(item.unpriced)} / ${num(item.count)}`);
			if (!currency) return [link, tokens, unpriced];
			const share = numeric(briefRate(item.share));
			if (item.share != null) {
				const bar = el('progress', 'input-bar');
				bar.value = item.share;
				bar.setAttribute('aria-label', `费用占比 ${rate(item.share)}`);
				share.append(bar);
			}
			return [link, numeric(briefCost(item.spent)), share,
				...['actual', 'estimated'].map(key => numeric(item.spent == null ? '—' : briefCost(item[key]))),
				tokens, unpriced];
		}, 8));
	}
	if (currency) head.append(control('project-currency', '费用币种', Object.fromEntries(currencies.map(c => [c, c])), currency, value => {
		preferredProjectCurrency = currency = value;
		pages.delete(title);
		draw();
	}));
	draw();
	return el('section', 'ranking projects', head, body,
		note(currency ? '按所选币种的实际与估算合计排序，不含订阅等价。Token 和未计价条数覆盖筛选内的全部币种。点击项目查看会话。'
			: '当前范围没有实际或估算金额，按已知 Token 总量排序。点击项目查看会话。'));
}

export function groups(result, full, change, drill) {
	const key = result.metadata.groupBy;
	const occupied = !full && result.metadata.currentWindow && !result.metadata.filters.status && !result.metadata.search;
	const headers = [dimensions[key], 'Token 总量', '请求', occupied ? '仍打开的会话' : '会话记录', '其中子任务', '用量覆盖', '请求错误率'];
	const showNet = full && result.totals.cacheCosts.length > 0;
	if (full) headers.push(...measures.slice(2).map(([, label]) => label), cacheTitle);
	if (showNet) headers.push('缓存净节省');
	if (full) headers.push(...costHeaders);
	return el('section', '', heading('分组明细', control('groupBy', '分组依据', dimensions, key, change)),
		list('分组明细', headers, result.groups, row => {
			const link = drillLink('分组明细', display(key, row.key), { [key]: row.key }, drill, other => other.key === row.key);
			link.title = `查看会话 · ${link.textContent}`;
			link.dataset.group = row.key;
			const cells = [link, numeric(tokenValue(row.total)), numeric(num(row.requests)),
				numeric(num(occupied ? row.occupied : row.sessionCount)), numeric(num(occupied ? row.occupiedChildren : row.children)),
				numeric(coverage(row)), numeric(briefRate(row.errorRate))];
			if (full) cells.push(...measures.slice(2).map(([field]) => numeric(measureValue(row, field))), cacheCell(row));
			if (showNet) cells.push(cacheNet(row));
			if (full) cells.push(...costCells(row));
			return cells;
		}));
}

function sessionLink(row, open) {
	const node = button(row.session, () => open(row), 'link clip');
	node.title = row.session;
	node.dataset.session = row.session;
	return node;
}
function eventTime(value, kind) {
	const stamp = time(value);
	if (value == null || (value % 1000 === 0 && kind !== 'error' && kind !== 'tool_error')) return stamp;
	return `${stamp}.${String(new Date(value).getMilliseconds()).padStart(3, '0')}`;
}
function eventKind(row) {
	return row.failedUsage ? '失败请求用量' : display('kind', row.kind);
}
export function eventLink(row, rows) {
	const node = button(eventTime(row.time, row.kind), () => openEvent(row, rows));
	node.dataset.event = row.id;
	node.title = '查看事件详情';
	return node;
}
export function failedSessions(count, open, label = `异常会话 ${num(count)}`) {
	if (!count) return label;
	const action = button(label,open);
	action.id = 'failed-sessions';
	action.title = '查看所选范围内最后一次状态为异常的会话';
	return action;
}
export function sessions(result, open, showExited, showRecords, openFailed, toggle) {
	const stats = result.totals;
	const canSwitch = result.metadata.currentWindow && !result.metadata.filters.status && !result.metadata.search;
	const occupied = canSwitch && !showRecords;
	const switchView = canSwitch ? button(occupied ? `查看会话记录（${num(stats.sessionCount)}）` : `只看仍打开的会话（${num(stats.occupied)}）`,()=>toggle('records')) : '';
	if (switchView) switchView.id = 'toggle-records';
	if (occupied) {
		const held = result.sessions.filter(row=>row.occupied);
		return el('section','session-list',heading(`仍打开的会话 · ${num(held.length)} 个，其中子任务 ${num(stats.occupiedChildren)} 个`,
			stats.failed ? failedSessions(stats.failed,openFailed,'查看区间异常（'+num(stats.failed)+'）') : '',switchView),
			note('只列出能核实仍由工具打开的会话，包括跨日运行和已完成但尚未关闭的会话。',
				!result.metadata.filters.tool || result.metadata.filters.tool === 'antigravity' ? 'Antigravity 还需有写入证据，空闲会话可能未计入。' : ''),
			held.length ? sessionTable(held,open) : note('当前未查到仍打开的会话。可查看会话记录，或筛选待处理、异常等状态。'));
	}
	const canToggle = stats.exited && !result.metadata.filters.status;
	const hide = canToggle && !showExited;
	const control = canToggle ? button(showExited ? '隐藏已退出' : `显示已退出（${num(stats.exited)}）`,()=>toggle('exited')) : '';
	if (control) control.id = 'toggle-exited';
	if (hide && stats.exited === result.sessions.length) {
		return el('section','session-list',heading('会话记录',switchView,control),
			note('符合条件的会话均已退出，点「显示已退出」可查看历史记录。'));
	}
	let newSessions = stats.newSessions;
	const rows = hide ? result.sessions.filter(row => {
		if (row.status !== 'exited') return true;
		newSessions -= row.newSessions;
		return false;
	}) : result.sessions;
	const main = stats.sessions - (hide ? stats.exitedMain : 0);
	const children = stats.children - (hide ? stats.exitedChildren : 0);
	const waiting = result.metadata.filters.status === 'waiting', uncertain = result.metadata.filters.status === 'unverified';
	const failed = result.metadata.filters.status === 'failed', active = result.metadata.filters.status === 'active';
	const title = waiting ? '待处理会话' : uncertain ? '待核实会话' : failed ? '异常会话' : active ? '运行中会话' : '会话记录';
	const failure = failed ? num(stats.failed) : failedSessions(stats.failed,openFailed,num(stats.failed));
	const counts = pairs([['主会话', num(main)], ['确认新开的主会话', num(newSessions)], ['子任务', num(children)], ['类型未知', num(rows.length-main-children)], ['运行中', num(stats.active)], ['异常', failure]], 'metrics compact');
	const guidance = active && result.metadata.currentWindow ? '包含区间开始前启动、仍能核实在运行的会话。用量和请求只统计所选区间。'
		: failed ? '区间结束时仍为异常。点会话查看最后一次失败和后续记录。'
		: uncertain ? '上次记录仍在等待。请检查工具是否在线，或到监控设置查看数据源健康。'
		: waiting ? result.metadata.currentWindow ? '请回到对应工具回答或授权。收到后续状态后，这里会自动更新。' : '所选区间结束时仍在等待。切换到全部历史查看最新状态。'
		: '状态按所选区间结束时的记录判断。已退出会话的用量和费用保留在历史统计中。';
	const records = sessionTable(rows,open);
	const head = heading(`${title} · 共 ${num(rows.length)} 个`,switchView,control);
	if (active || failed || waiting || uncertain || result.metadata.search) {
		return el('section','session-list',head,records,note(guidance),disclosure('session-stats', '会话统计', counts));
	}
	return el('section','session-list',head,counts,note(guidance),records);
}
function sessionCost({ costs, unpriced }, compact = false) {
	const node = el('span', 'session-cost');
	function add(currency, amount, label) {
		const type = compact ? el('span', 'muted', label) : `（${label}）`;
		node.append(el('span', '', currency + ' ', compact ? briefCost(amount) : amountText(amount), type));
	}
	if (costs.length === 1) {
		const { currency, amount, amountType } = costs[0];
		add(currency, amount, display('amountType', amountType));
	} else if (costs.length) {
		for (const { currency, spent } of intervalCosts(costs)) {
			// Each entry represents one currency and pricing type, including zero amounts.
			let type;
			for (const cost of costs) {
				if (cost.currency !== currency || cost.amountType === 'subscription') continue;
				if (type) {
					type = '含估算';
					break;
				}
				type = display('amountType', cost.amountType);
			}
			add(currency, spent, type);
		}
		for (const cost of costs) {
			if (cost.amountType === 'subscription') add(cost.currency, cost.amount, display('amountType', cost.amountType));
		}
	}
	if (unpriced) node.append(`${num(unpriced)} 条未计价`);
	else if (!costs.length) node.append('—');
	return node;
}
function scrollRecords(event) {
	const { deltaX, deltaY, currentTarget: container } = event;
	if (event.ctrlKey || event.shiftKey || Math.abs(deltaY) <= Math.abs(deltaX)) return;
	const grid = container.firstElementChild;
	const remaining = grid.scrollHeight - grid.clientHeight - grid.scrollTop;
	if (deltaY > 0 ? remaining < 1 : grid.scrollTop < 1) return;
	// Reveal the rows and pager before scrolling past an unread first row.
	if (deltaY > 0 && container.getBoundingClientRect().bottom > innerHeight + 1) {
		event.preventDefault();
		container.scrollIntoView({ block: 'start' });
	} else if (event.clientY >= grid.getBoundingClientRect().top + grid.clientHeight) {
		// After alignment Chromium can still target a cell under the scrollbar or pager.
		event.preventDefault();
		grid.scrollTop += deltaY;
	}
}
function recordList(title, headers, rows, cells, options) {
	const container = list(title, headers, rows, cells, 30, options);
	container.onwheel = scrollRecords;
	return container;
}
const clockTime = new Intl.DateTimeFormat('zh-CN',{hour:'2-digit',minute:'2-digit',hourCycle:'h23'});
function sessionTable(rows,open) {
	const today = new Date();
	today.setHours(0,0,0,0);
	const yesterday = new Date(today).setDate(today.getDate()-1);
	const tomorrow = new Date(today).setDate(today.getDate()+1);
	function activity(ms) {
		if (ms == null) return '—';
		const date = new Date(ms);
		const label = ms >= yesterday && ms < tomorrow ? (ms < today ? '昨天' : '今天')
			: `${date.getFullYear() === today.getFullYear() ? '' : date.getFullYear()+'/'}${date.getMonth()+1}/${date.getDate()}`;
		return reading(`${label} ${clockTime.format(date)}`, time(ms));
	}
	return recordList('会话记录', ['会话 / 项目', '工具', '最后状态', '已知 Token', '费用', '最后活动'], rows,
		row => [el('div','session-name',sessionLink(row,open),groupLabel(row.project ?? '未知', true)),
			reading(display('tool',row.tool), `${display('tool',row.tool)} · ${row.instance} · ${display('sessionType',row.sessionType)}`), sessionState(row),
			numeric(tokenValue(row.total)), numeric(sessionCost(row,true)), activity(row.lastTime)], { same: sameSession });
}
function sessionState(row) {
	const label = state('status',row.status);
	if (row.status === 'failed') label.append(' · ',row.failureClass ? display('errorClass',row.failureClass) : '未记录原因');
	return label;
}
export function errors(result, open, openFailed) {
	const stats = result.totals;
	const title = '错误记录';
	const head = heading(title);
	const toolErrors = result.errors.length - stats.errorCount;
	const root = el('section', 'error-list', head,
		pairs([['请求错误率', briefRate(stats.errorRate)], ['请求错误 / 尝试', `${num(stats.errorCount)} / ${num(stats.requests)}`],
			['工具错误', num(toolErrors)], ['重试已恢复', num(stats.recovered)],
			['最终失败', num(stats.finalFailures)], ['结果未知', num(stats.unresolved)]], 'metrics compact'));
	if (stats.failed) head.append(failedSessions(stats.failed, openFailed));
	if (!result.errors.length) return root;
	const choices = { all: `全部错误（${num(result.errors.length)}）` };
	for (const [key, count] of Object.entries({ failed: stats.finalFailures, unknown: stats.unresolved, recovered: stats.recovered, tool_error: toolErrors })) {
		if (!count && key !== errorScope) continue;
		const label = key === 'tool_error' ? '工具错误' : display('outcome', key);
		choices[key] = `${label}（${num(count)}）`;
	}
	const body = el('div');
	function draw() {
		const rows = errorScope === 'all' ? result.errors : result.errors.filter(row =>
			(row.kind === 'tool_error' ? row.kind : row.outcome) === errorScope);
		if (!rows.length) {
			body.replaceChildren(note('当前分类已无记录，可切换到“全部错误”查看其他结果。'));
			return;
		}
		const summary = el('div','error-summary');
		const groups = errorGroups(rows);
		if (errorScope === 'all') {
			const priority = stats.finalFailures ? 'failed' : stats.unresolved ? 'unknown' : toolErrors ? 'tool_error' : null;
			if (priority) summary.append(button(`先看${choices[priority]}`, () => {
				const scope = head.querySelector('#error-scope');
				scope.value = priority;
				scope.onchange();
				scope.focus({preventScroll:true});
			}));
			else summary.append(el('span','good','这些请求错误均已重试恢复'));
		}
		if (groups.length) {
			const top = groups.slice(0,3).map(({key,count,failed,top,hits}) => {
				const details = [];
				if (hits > count/2) details.push(`${display('tool',top)} ${num(hits)} 次`);
				if (failed && errorScope === 'all') details.push(`最终失败 ${num(failed)} 次`);
				return `${display('errorClass',key)} ${num(count)} 次` + (details.length ? `（${details.join('，')}）` : '');
			});
			summary.append(el('span','',`${groups.length > 3 ? '最常见的三类请求错误' : '请求错误分类'} · ${top.join('、')}`));
		} else if (errorScope === 'tool_error') summary.append('工具执行出错。点击会话查看出错前后的记录。');
		body.replaceChildren(summary,recordList(title, ['时间（最新在前）', '请求结果', '会话', '分类', '工具', '类型', '请求', '尝试序号', '结果证据时间'], rows,
			row => [eventLink(row, result.events), row.kind === 'tool_error' ? '—' : state('outcome', row.outcome),
				sessionLink(row, open), display('errorClass', row.errorClass), display('tool', row.tool), display('kind', row.kind),
				clipped(row.request), num(row.attempt), eventTime(row.evidenceTime, row.kind)], { newestFirst: true, same: sameEvent }),
			note('工具错误单独统计，不计入请求错误率和重试结果。点击时间查看事件详情，点击会话定位到这条错误。'));
	}
	head.append(control('error-scope', '查看', choices, errorScope, value => {
		errorScope = value;
		pages.delete(title);
		draw();
	}));
	draw();
	root.append(body);
	return root;
}
const rankOrder = { model: 'total', context: 'growth', currency: '' };
const signed = (value, format = tokenValue, className = '') => el('span', className, value > 0 ? '+' : '', format(value));
function reading(text, detail) {
	const value = el('span', '', text);
	if (detail) {
		value.title = detail;
		value.setAttribute('aria-label', detail);
	}
	return value;
}
const briefRate = n => reading(shortPercent(n), n == null ? '' : `${amountText(n * 100)}%`);
const briefCost = n => reading(shortAmount(n), amountText(n));

function withSample(value, count, all, label = '') {
	const cell = numeric(value);
	if (all) cell.append(el('small', 'sample', `${label}${num(count)} / ${num(all)}`));
	return cell;
}
function rankLink(text, source, action) {
	const link = button(text, action, 'link clip');
	link.title = text;
	const detail = clipped(source);
	detail.classList.add('sample');
	return el('div', 'rank-link', link, detail);
}
function unitCost(cost) {
	if (!cost) return '—';
	return briefCost(cost.perMillion);
}
function modelEvidence(rows, item) {
	const title = '模型请求明细';
	pages.delete(title);
	const breakdown = Array.from(item.costs, ([currency, cost]) => [currency, numeric(amountText(cost.amount)),
		numeric(tokenValue(cost.tokens)), numeric(unitCost(cost)), numeric(num(cost.count)), numeric(num(cost.estimated))]);
	showRecords(title, note(`${display('tool', item.tool)} · ${item.provider ?? '未知供应商'} · ${item.model ?? '未知模型'}`),
		breakdown.length ? table('单位费用依据', ['币种', '匹配金额', '匹配 Token', '每百万费用', '样本数', '其中估算'], breakdown) : note('缺少可计算单位费用的金额或 Token 总量。'),
		list(title, ['时间', '类型', '会话', '完整输入', '缓存读', '输出', '耗时（ms）', '金额', '费用类型'], rows,
			row => [eventLink(row), display('kind', row.kind), clipped(row.session), numeric(tokenValue(inputSize(row))), numeric(tokenValue(row.cacheRead)),
				numeric(tokenValue(row.output)), numeric(num(row.durationMs)), numeric(row.amount == null ? '—' : `${row.currency ?? ''} ${amountText(row.amount)}`),
				display('amountType', row.amountType)], 20));
}
function contextEvidence(rows, item) {
	const title = '会话输入明细';
	pages.delete(title);
	showRecords(title, note(`${display('tool', item.tool)} · ${item.instance} · ${item.session}`),
		list(title, ['时间', '模型', '完整输入', '相对本会话峰值', '缓存读', '缓存读取占比', '输出'], rows, row => {
			const input = inputSize(row);
			let bar = '—';
			if (input != null && item.peak > 0) {
				bar = el('progress', 'input-bar');
				bar.max = item.peak;
				bar.value = input;
				bar.title = rate(input / item.peak);
				bar.setAttribute('aria-label', `相对峰值 ${bar.title}`);
			}
			return [eventLink(row), clipped(row.model), numeric(tokenValue(input)), bar, numeric(tokenValue(row.cacheRead)),
				numeric(input && row.cacheRead != null ? rate(row.cacheRead / input) : '—'), numeric(tokenValue(row.output))];
		}, 20));
}

function ranking(kind, entries, currencies, events) {
	const model = kind === 'model';
	const title = model ? '模型效率' : '会话输入变化';
	const body = el('div');
	const choices = model ? { total: '总 Token', requests: '请求次数', average: '平均输入', speed: '输出速度', cacheRate: '缓存读取占比', errorRate: '请求错误率' }
		: { growth: '净增长', peak: '输入峰值', input: '累计输入', cacheRate: '缓存读取占比' };
	const hasCost = model && currencies.length > 0;
	if (hasCost) choices.cost = '每百万费用（从低到高）';
	// A temporary filter can hide a currency or the entire cost column.
	let currency = currencies.includes(rankOrder.currency) ? rankOrder.currency : currencies[0];
	let order = Object.hasOwn(choices, rankOrder[kind]) ? rankOrder[kind] : 'total';
	const label = (first, second) => el('span', '', first, el('wbr'), second);
	const cacheHeader = label('缓存读取', '占比');
	const headers = model ? ['模型 · 工具 / 供应商', '请求', '总 Token', label('平均', '输入'), '输出 Token/s', cacheHeader, label('请求', '错误率')]
		: ['会话 · 工具 / 实例', '已知 / 用量', label('首次', '输入'), label('末次', '输入'), '净增长', label('输入', '峰值'), label('累计', '输入'), cacheHeader];
	if (hasCost) headers.push('费用 / 百万\u00a0Token');
	function cells(item) {
		const source = display('tool', item.tool);
		const cache = withSample(briefRate(item.cacheRate), item.cacheSamples, item.count);
		if (!model) return [rankLink(item.session, `${source} · ${item.instance}`, () => contextEvidence(efficiencyRows(events, item), item)),
			numeric(`${num(item.samples)} / ${num(item.count)}`), numeric(tokenValue(item.first)), numeric(tokenValue(item.last)), numeric(signed(item.growth,tokenValue)),
			numeric(tokenValue(item.peak)), numeric(tokenValue(item.input)), cache];
		const row = [rankLink(item.model ?? '未知模型', `${source} · ${item.provider ?? '未知供应商'}`, () => modelEvidence(efficiencyRows(events, item), item)),
			numeric(num(item.requests)), withSample(tokenValue(item.total), item.known, item.count), withSample(tokenValue(item.average), item.samples, item.count),
			withSample(tokenValue(item.speed), item.timed, item.count), cache, withSample(briefRate(item.errorRate), item.errors, item.requests, '错误 ')];
		if (hasCost) {
			const cost = item.costs.get(currency);
			row.push(withSample(unitCost(cost), cost?.count ?? 0, item.count));
		}
		return row;
	}
	function draw() {
		body.replaceChildren(list(title, headers, entries, cells, 8, { same: model ? sameModel : sameSession }));
	}
	function sortRows() {
		const value = item => order === 'cost' ? item.costs.get(currency)?.perMillion : item[order];
		entries.sort((a, b) => {
			const x = value(a), y = value(b);
			if (x !== y) {
				if (x == null || y == null) return x == null ? 1 : -1;
				return order === 'cost' ? x - y : y - x;
			}
			// Ties must not inherit the previous sort when the next live snapshot arrives.
			return model ? (a.model ?? '').localeCompare(b.model ?? '') || a.tool.localeCompare(b.tool) || (a.provider ?? '').localeCompare(b.provider ?? '')
				: a.session.localeCompare(b.session) || a.tool.localeCompare(b.tool) || a.instance.localeCompare(b.instance);
		});
		draw();
	}
	const head = heading(title, control(`${kind}-order`, '排序', choices, order, value => {
		rankOrder[kind] = order = value;
		pages.delete(title);
		sortRows();
	}));
	if (hasCost) head.append(control('model-currency', '费用币种', Object.fromEntries(currencies.map(c => [c, c])), currency, value => {
		rankOrder.currency = currency = value;
		if (order !== 'cost') return draw();
		pages.delete(title);
		sortRows();
	}));
	sortRows();
	const section = el('section', 'ranking', head, body);
	if (model) {
		section.append(note('点击模型查看请求。小字为样本数 / 用量条数，错误率下方为错误 / 请求。速度按有耗时的输出总量除以对应总秒数。'));
		if (hasCost) section.append(note('每百万 Token 费用按所选币种的匹配金额与总量折算，含估算。排除订阅等价、总量为零或未知的记录，无匹配样本显示 —。'));
	} else section.append(note('点击会话查看逐次输入。完整输入含缓存读写，反映请求规模。净增长按筛选范围内最后与最早的已知输入之差计算，时序不明时显示 —。'));
	return section;
}

const changeOptions = { dimension: 'project', unit: null, order: 'increase' };


function showChange(history, metadata, dimension, unit, item, label) {
	const evidence = changeEvidence(history, metadata, dimension, item.key);
	const metric = unit || '已知 Token';
	function period(name, span, rows, stats) {
		const title = `${name}用量`;
		pages.delete(title);
		const total = unit ? amountText(stats.value) : num(stats.value);
		return el('section', '', heading(`${name} · ${metric} ${total}`),
			note(`计入 ${num(stats.samples)} / ${num(stats.count)} 条 · ${time(span.from)} 至 ${time(span.to - 1)}`),
			list(title, ['时间', `计入 ${unit || 'Token'}`, '工具', '会话', '模型', '供应商', '记录金额', '费用类型', ...(unit ? ['Token 总量'] : [])], rows, row => [
				eventLink(row), numeric(unit ? amountText(changeValue(row, unit)) : tokenValue(row.total)),
				display('tool', row.tool), clipped(row.session), clipped(row.model), clipped(row.provider),
				numeric(row.amount == null ? '—' : `${row.currency ?? ''} ${amountText(row.amount)}`), display('amountType', row.amountType),
				...(unit ? [numeric(tokenValue(row.total))] : []),
			], 12));
	}
	function jump(name, section, count) {
		return button(`${name} ${num(count)} 条`, () => {
			const target = section.querySelector('h2');
			target.tabIndex = -1;
			target.focus({ preventScroll: true });
			section.scrollIntoView({ block: 'start' });
		});
	}
	const current = period('本期', metadata, evidence.current, item.current);
	const previous = period('对比期', metadata.comparisonRange, evidence.previous, item.previous);
	showRecords('变化明细', el('div', 'line period-links', groupLabel(label, dimension === 'project'),
		jump('本期', current, item.current.count), jump('对比期', previous, item.previous.count)),
		note('“计入”列的 — 表示该条未计入所选指标。点时间查看原始事件。'), current, previous);
}

export function changeView(history, { metadata, totals, comparison }) {
	const title = '消耗变化归因';
	const units = { '': '已知 Token' };
	for (const period of [totals, comparison]) for (const cost of period.costs) {
		if (cost.amountType !== 'subscription') units[cost.currency] = cost.currency;
	}
	// Keep the selected unit when a filter removes every charge for that currency.
	changeOptions.unit ??= Object.keys(units)[1] ?? '';
	if (changeOptions.unit) units[changeOptions.unit] = changeOptions.unit;
	const body = el('div');
	let data;
	function draw() {
		const { dimension, unit, order } = changeOptions;
		if (!data) data = changes(history, metadata, dimension, unit);
		const { items, increase, decrease, net } = data;
		const format = unit ? briefCost : tokenValue;
		const figure = value => signed(value, format, value > 0 ? 'warning' : '');
		if (order !== data.order) {
			const orderBy = order === 'increase' ? -1 : 1;
			items.sort((a, b) => a.delta == null || b.delta == null ? Number(a.delta == null) - Number(b.delta == null) : orderBy * (a.delta - b.delta));
			data.order = order;
		}
		const summary = pairs([[`已知净变化 · ${unit || 'Token'}`, figure(net)], ['增加合计', format(increase)], ['减少合计', format(decrease)]], 'metrics compact');
		const missing = net == null && unit ? note(`两期都没有可计入 ${unit} 的金额。`, button('查看已知 Token', () => {
			const select = head.querySelector('#change-unit');
			select.value = '';
			update('unit', '');
			select.focus();
		})) : '';
		body.replaceChildren(summary, missing, list(title, [dimensions[dimension], '对比期', '本期', '已知变化', '样本情况'], items, item => {
			const { current, previous } = item;
			const model = dimension === 'model';
			const label = model ? item.model || '未知模型' : display(dimension, item.key);
			const source = model ? `${display('tool', item.tool)} · ${item.provider || '未知供应商'}` : '';
			const open = () => showChange(history, metadata, dimension, unit, item, source ? `${label} · ${source}` : label);
			const link = model ? rankLink(label, source, open) : groupLabel(label, dimension === 'project', open);
			const status = !current.samples && !previous.samples ? '两期无样本' : !previous.samples ? '仅本期有样本'
				: !current.samples ? '仅对比期有样本' : current.samples < current.count || previous.samples < previous.count ? '部分匹配' : '两期完整';
			return [link, withSample(format(previous.value), previous.samples, previous.count),
				withSample(format(current.value), current.samples, current.count), numeric(figure(item.delta)), status];
		}, 8, { same: (a, b) => a.key === b.key }));
	}
	function update(key, value) {
		changeOptions[key] = value;
		if (key !== 'order') data = null;
		pages.delete(title);
		draw();
	}
	const head = heading(title, control('change-dimension', '按', { project: '项目', tool: '工具', model: '模型' }, changeOptions.dimension, v => update('dimension', v)),
		control('change-unit', '指标', units, changeOptions.unit, v => update('unit', v)),
		control('change-order', '排序', { increase: '增加最多', decrease: '减少最多' }, changeOptions.order, v => update('order', v)));
	draw();
	return el('section', 'ranking', head, body,
		note('小字为匹配样本 / 用量条数。只计算已知项，费用含估算，不含订阅等价。单侧缺样本只计另一侧的贡献，不能据此认定实际消费从零开始或降至零。'));
}

function compressionInterval(ms) {
	if (ms == null) return '—';
	if (ms < 60000) return reading(ms > 0 && ms < 1000 ? '不到 1 秒' : `${Math.floor(ms / 1000)} 秒`, `${num(ms)} 毫秒`);
	const minutes = Math.floor(ms / 60000), seconds = Math.floor(ms % 60000 / 1000);
	return `${num(minutes)} 分${seconds ? ` ${seconds} 秒` : ''}`;
}
function showContext(rows, item) {
	const title = '上下文记录';
	pages.delete(title);
	showRecords(title, note(`${display('tool', item.tool)} · ${item.instance} · ${item.session}`),
		list(title, ['时间', '事件', '距上次压缩', '压缩前输入', '压缩后输入'], contextEvents(rows), entry => [
			eventLink(entry.row, rows), entry.row.kind === 'compaction' ? '上下文压缩' : `${eventKind(entry.row)} · 上下文`,
			numeric(compressionInterval(entry.interval)), numeric(tokenValue(entry.before)), numeric(tokenValue(entry.after)),
		], 10),
		note('输入取当前范围内压缩前后相邻请求的完整输入 Token。缺少数据或先后不明时显示“—”。两次输入之差不能直接当作节省量。'),
		item.repeats || item.errors ? note('建议把独立任务分到新会话，只带入必要的结论和文件片段。长日志可以先筛出相关行。') : '');
}
function contextView(events, {items, compressions, compressedSessions, repeatedSessions, errorSessions}) {
	const section = el('section', 'ranking', heading('上下文使用', el('span', 'muted', compressions
		? `${num(compressedSessions)} 个会话共压缩 ${num(compressions)} 次` : '未见压缩记录')));
	if (!items.length) {
		section.append(note('当前筛选内没有压缩或上下文报错记录。部分工具不提供压缩标记。'));
		return section;
	}
	const findings = [];
	if (repeatedSessions) findings.push(`${num(repeatedSessions)} 个会话在 ${repeatMinutes} 分钟内重复压缩`);
	if (errorSessions) findings.push(`${num(errorSessions)} 个会话出现上下文报错`);
	if (findings.length) section.append(note(findings.join('，') + '。点会话查看时间和前后输入。'));
	section.append(list('上下文使用', ['会话 · 工具 / 实例', '压缩次数', `${repeatMinutes} 分钟内再压缩`, '报错记录', '最近记录'], items, item => [
		rankLink(item.session, `${display('tool', item.tool)} · ${item.instance}`, () => showContext(events.filter(row => sameSession(row,item)), item)),
		numeric(num(item.compressions)), numeric(num(item.repeats)), numeric(num(item.errors)), time(item.time),
	], 5, {same:sameSession}), note('只统计日志明确标记的压缩。工具可能自动压缩，次数本身不能判断会话质量。'));
	return section;
}

function reasons(item) {
	const lines = [];
	if (item.attempts >= 3) lines.push(`同一请求最多 ${num(item.attempts)} 次尝试`);
	if (item.frequentErrors) lines.push(`请求错误 ${num(item.errors)} / ${num(item.requests)}（${shortPercent(item.errors / item.requests)}）`);
	if (item.toolErrors >= 3) lines.push(`工具错误 ${num(item.toolErrors)} 次`);
	if (item.input) lines.push(el('span', '', '平均输入 ', tokenValue(item.input[0]), ' → ', tokenValue(item.input[1]), ' Token'));
	if (item.cache) lines.push(el('span', '', '缓存读取占比 ', briefRate(item.cache[0]), ' → ', briefRate(item.cache[1])));
	if (item.cost) lines.push(el('span', '', `单次平均费用 ${item.currency} `, briefCost(item.cost[0]), ' → ', briefCost(item.cost[1])));
	return el('div', 'reasons', ...lines.map(text => el('div', '', text)));
}
function showDiagnosis(events, item) {
	const rows = diagnosticRows(events, item);
	let usage = 0;
	const windows = new Map();
	if (item.input || item.cache || item.cost) for (const row of rows) {
		if (row.kind !== 'usage') continue;
		usage++;
		if (usage <= 3 || usage > item.count - 3) windows.set(row, usage <= 3 ? '开头' : '结尾');
	}
	const choices = { all: `全部记录（${num(rows.length)}）` };
	if (windows.size) choices.samples = '首尾各 3 条用量';
	if (item.retryRequests) choices.retries = `多次尝试（${num(item.retryRequests.size)} 个请求）`;
	if (item.frequentErrors) choices.error = `请求错误（${num(item.errors)}）`;
	if (item.toolErrors >= 3) choices.tool_error = `工具错误（${num(item.toolErrors)}）`;
	const title = '诊断事件';
	const body = el('div');
	const cells = {
		时间: row => eventLink(row, rows),
		请求: row => eventField(row.request),
		事件: eventKind,
		尝试序号: row => numeric(num(row.attempt)),
		错误分类: row => row.errorClass ? display('errorClass', row.errorClass) : '—',
		模型: row => clipped(row.model),
		样本: row => windows.get(row) ?? '—',
		完整输入: row => numeric(tokenValue(inputSize(row))),
		缓存读: row => numeric(tokenValue(row.cacheRead)),
		'Token 总量': row => numeric(tokenValue(row.total)),
		金额: row => numeric(row.amount == null ? '—' : `${row.currency ?? ''} ${amountText(row.amount)}`),
		费用类型: row => display('amountType', row.amountType),
	};
	function draw(scope) {
		let visible = rows;
		if (scope === 'samples') visible = [...windows.keys()];
		else if (scope === 'retries') visible = rows.filter(row => row.kind !== 'tool_error' && !row.failedUsage && item.retryRequests.has(row.request));
		else if (scope !== 'all') visible = rows.filter(row => row.kind === scope);
		pages.delete(title);
		const headers = scope === 'samples' ? ['时间', '样本', '完整输入', '缓存读', '金额', '费用类型', 'Token 总量', '请求']
			: scope === 'retries' ? ['时间', '请求', '事件', '尝试序号', '错误分类']
			: scope === 'error' || scope === 'tool_error' ? ['时间', '事件', '错误分类', '请求', '尝试序号', '模型']
			: ['时间', '请求', '事件', '尝试序号', '错误分类', '样本', '完整输入', '缓存读', 'Token 总量', '金额', '费用类型'];
		body.replaceChildren(list(title, headers, visible, row => headers.map(name => cells[name](row)), 12));
	}
	const filter = control('diagnostic-filter', '查看', choices, 'all', draw);
	draw('all');
	const tips = [];
	if (item.attempts >= 3 || item.frequentErrors) tips.push('重试前先检查错误分类，遇到限流时延长重试间隔。');
	if (item.toolErrors >= 3) tips.push('检查工具的路径、权限和参数，避免重复执行同一条失败命令。');
	if (item.input) tips.push('只保留任务所需的文件片段，切换任务时考虑新建会话。');
	if (item.cache) tips.push('检查是否频繁改动开头的长指令或切换模型。');
	if (item.cost) tips.push('对比首尾请求的模型和输入量，确认费用增长的来源。');
	showRecords('会话诊断依据', note(`${display('tool', item.tool)} · ${item.instance} · ${item.session}`), reasons(item),
		note(tips.join('')), el('div', 'line diagnostic-controls', filter, note('费用含估算。点时间查看原始事件。')), body);
}
function diagnosticView(events, items) {
	const section = el('section', 'ranking', heading('会话诊断', el('span', 'muted', `${num(items.length)} 个会话触发排查规则`)));
	if (items.length) {
		const counts = [['多次尝试', i=>i.attempts >= 3], ['频繁报错', i=>i.frequentErrors], ['工具错误', i=>i.toolErrors >= 3],
			['输入翻倍', i=>i.input], ['缓存占比下降', i=>i.cache], ['费用翻倍', i=>i.cost]];
		const summary = counts.map(([name, test]) => {
			const count = items.reduce((n, item) => test(item) ? n + 1 : n, 0);
			return count ? `${name} ${num(count)} 个` : '';
		});
		section.append(note(summary.filter(Boolean).join(' · ')),
			list('会话诊断', ['会话 · 工具 / 实例', '排查依据', '最近记录'], items, item => [
				rankLink(item.session, `${display('tool', item.tool)} · ${item.instance}`, () => showDiagnosis(events, item)), reasons(item), time(item.time)], 5, { same: sameSession }));
	}
	section.append(disclosure('diagnostic-rules', '查看排查规则与样本要求',
		note('同一请求至少 3 次尝试，已知尝试序号去重。请求错误至少 3 次且占比达到 20%，或工具错误至少 3 次。'),
		note('至少 6 条用量时比较开头和结尾各 3 条。平均完整输入翻倍且增加至少 4,096 Token、缓存读取占比下降至少 20 个百分点、同币种单次平均费用翻倍，分别提示。'),
		note('字段缺失、时间并列影响分组或倍数基数为零时跳过对应判断。按触发规则数量排序，结果供排查，不能证明发生故障。')));
	return section;
}

function showHabitTrend(events, span) {
	const title = '使用习惯趋势';
	const bucket = span <= 86400000 ? 'hour' : span <= 31*86400000 ? 'day' : span <= 120*86400000 ? 'week' : 'month';
	const body = el('div', 'ranking');
	function draw(unit) {
		const rows = habitTrend(events, unit);
		pages.delete(title);
		body.replaceChildren(list(title, [unit === 'week' ? '周一日期' : '时段', '可统计压缩的请求', '压缩次数', '压缩频率', '每 1K 输出所需输入', cacheTitle],
			rows, item => [item.key, numeric(num(item.requests)), numeric(num(item.compressions)), frequency(item),
				numeric(tokenValue(item.inputPerK)), numeric(briefRate(item.cacheRate))], 10, {newestFirst:true}));
	}
	draw(bucket);
	showRecords(title, el('div', 'line diagnostic-controls', control('habit-bucket', '按', {hour:'小时',day:'天',week:'周',month:'月'}, bucket, draw),
		note('仅展示有请求或压缩记录的时段，最新在前。')), body);
}
function showRetries({retries, all}, events) {
	const title = '重试前的失败消耗';
	pages.delete(title);
	showRecords(title, note(`已确认 ${num(all.retried)} 次失败后又发起尝试，其中 ${num(all.measured)} 次有 Token 总量。只累加失败用量，后续成功的用量不计入。`),
		list(title, ['失败时间','工具','会话','失败原因','失败 Token','下一次尝试'], retries, ({error, usage, next}) => [
			eventLink(error, events), display('tool',error.tool), clipped(error.session), display('errorClass',error.errorClass),
			numeric(tokenValue(usage?.total)), eventLink(next, events),
		], 10), note('按工具、实例、会话和请求标识匹配。缺少尝试编号时，只认其后同一请求的成功记录。'));
}
function trackUsage(result, rows, report) {
	const {from,split,to} = report;
	const items = trackFindings(result,rows,report);
	const ratio = (count,total) => total ? `${num(count)} / ${num(total)}` : '—';
	showRecords('跟踪变化', note(`${time(from)} 至 ${time(to-1)}，以 ${time(split)} 为分界。两段分别诊断，跨分界的连续行为可能只在整体报告中出现。`),
		items.length ? table('跟踪变化', ['检查项','前半段','后半段','涉及会话占比'], items.map(item=>[
			item.label,numeric(ratio(item.before,item.a)),numeric(ratio(item.after,item.b)),item.trend,
		])) : note('两个时段都没有独立触发检查项。可以扩大时间范围再看。'),
		note('数字为涉及会话数 / 可观察会话数。每段至少需要 5 个样本才比较占比。任务类型和记录覆盖率变化也会影响结果。'),
		note('压缩只看有压缩标记的会话，工具只看有工具记录的会话，重试要求请求标识，输出效率要求有输出记录。历史对比只看有可比样本的会话。'));
}
function showFinding(events, group, item) {
	const rows = evidenceRows(events,item);
	const {row,reason,from,time:end} = item;
	const columns = [
		['时间',event=>eventLink(event,rows)],['事件',eventKind],
		['会话',event=>clipped(event.session),!!item.children],
		['错误分类',event=>event.errorClass ? display('errorClass',event.errorClass) : '—',rows.some(r=>r.errorClass)],
		['请求',event=>eventField(event.request),group.key === 'retry'],
		['尝试序号',event=>numeric(num(event.attempt)),group.key === 'retry' && rows.some(r=>r.attempt != null)],
		['模型',event=>eventField(event.model),rows.some(r=>r.model)],
		['完整输入',event=>numeric(tokenValue(inputSize(event))),rows.some(r=>inputSize(r) != null)],
		['缓存读',event=>numeric(tokenValue(event.cacheRead)),rows.some(r=>r.cacheRead != null)],
		['输出',event=>numeric(tokenValue(event.output)),rows.some(r=>r.output != null)],
		['Token 总量',event=>numeric(tokenValue(event.total)),rows.some(r=>r.total != null)],
		['金额',event=>numeric(event.amount == null ? '—' : `${event.currency ?? ''} ${amountText(event.amount)} · ${display('amountType',event.amountType)}`),rows.some(r=>r.amount != null)],
	].filter(([, , visible])=>visible !== false);
	pages.delete('诊断依据');
	showRecords(group.label, note(`${display('tool',row.tool)} · ${row.instance} · ${row.session}`),
		note(`${time(from)} 至 ${time(end)} · ${reason}`),note(group.tip),
		note('下表列出证据时段内的相关会话记录。点时间查看事件。'),
		list('诊断依据',columns.map(([title])=>title),rows,event=>columns.map(([,cell])=>cell(event)),12));
}
function findingView(events,group) {
	const {key,label,tip,items,tokens} = group;
	const impact = tokens == null ? '' : ` · ${key === 'retry' ? '已知失败消耗' : key === 'children' ? '子任务用量' : '涉及用量'} ${shortTokens(tokens)} Token`;
	const summary = el('span','habit-advice',el('strong','',label),
		el('span','finding-impact',`${num(items.length)} 个${key === 'children' ? '主' : ''}会话${impact}`),
		el('span','finding-reason',items.length > 1 ? '典型记录 · ' : '',items[0].reason), el('span','muted',tip));
	const details = disclosure(`habit-${key}`,summary);
	function expand() {
		if (!details.open || details.childElementCount > 1) return;
		details.append(list(`检查项 · ${label}`,['会话 · 工具 / 实例','判断依据','证据截至'],items, item => [
			rankLink(item.row.session,`${display('tool',item.row.tool)} · ${item.row.instance}`,()=>showFinding(events,group,item)),
			el('div','reasons',item.reason,el('span','sample',item.source,' · ',item.confidence === 'high' ? '证据较充分' : '建议核实',
				item.tokens == null ? '' : ` · 已知 ${shortTokens(item.tokens)} Token`)),time(item.time),
		],5,{same:(a,b)=>sameSession(a.row,b.row)}));
	}
	details.ontoggle = expand;
	expand();
	return details;
}
function priorityView(result,rows,{groups,coverage,report}) {
	const track = button('跟踪变化',()=>trackUsage(result,rows,report));
	track.id = 'track-findings';
	const method = button('如何判断',()=>showRecords('诊断依据与范围',
		note('只分析本地事件时间、计量、错误分类和会话关系。模型自动行为、服务故障和任务类型都可能影响结果。'),
		note('按出现频率、持续时间、已知用量和证据强度综合排序，每类每个会话展示一组代表性证据。不同项可能涉及同一批记录，请勿相加。'),
		note('涉及用量包含正常消耗，不能直接当作浪费。重试只计算有对应失败记录的已知用量。'),
		note('分析时按当前筛选回看区间前 14 天，并使用区间内较早的样本。缓存、费用、用量突增和子任务扩张需要可比历史。'),
		note(`满足计量条件的 ${num(coverage.samples)} 个会话中，${num(coverage.comparable)} 个有可比历史。按工具、实例、供应商、模型和项目分组，至少需要 5 个更早的有效样本。`),
		note(`可比会话 · 缓存 ${num(coverage.eligible.cache)} · 费用 ${num(coverage.eligible.cost)} · 用量 ${num(coverage.eligible.burst)} · 子任务 ${num(coverage.eligible.children)}。`),
		note('筛选可能排除部分事件。连续行为和错误次数仅针对筛选后可见的记录。')));
	method.id = 'diagnosis-method';
	const root = el('section','habit-actions ranking',heading('优先检查',track,method));
	if (!groups.length) root.append(note('当前筛选内没有发现达到提示条件的重复行为或用量异常。'));
	for (const group of groups.slice(0,3)) root.append(findingView(result.events,group));
	if (groups.length > 3) root.append(disclosure('other-findings',`查看其余 ${num(groups.length-3)} 项`,
		...groups.slice(3).map(group=>findingView(result.events,group))));
	if (!coverage.comparable) root.append(note('可比历史不足，暂不判断缓存、费用、用量和子任务是否偏离个人水平。'));
	return root;
}
function frequency(bin) {
	return reading(compressionFrequency(bin), bin.requests
		? `${num(bin.requests)} 次请求，压缩 ${num(bin.compressions)} 次，平均每百次请求压缩 ${amountText(bin.perHundred)} 次` : '');
}
function habits(result, context, report) {
	const {events,totals} = result;
	if (!totals.requests && !totals.count && !context.compressions) return '';
	const {first, last, all, split, from, to} = report;
	const trend = button('分时趋势', () => showHabitTrend(events,to-from));
	trend.id = 'habit-trend';
	const section = el('section','habits ranking',heading('使用习惯',trend));
	const retry = all.retried ? button('重试前的失败消耗',()=>showRetries(report,events)) : '重试前的失败消耗';
	const retryCoverage = all.retried ? `${num(all.measured)} / ${num(all.retried)} 次有总量` : !report.failureCount ? '未见请求错误'
		: !report.identified ? '缺少请求标识' : '未确认后续尝试';
	const retryTokens = b => b.retryTokens == null ? '—' : el('span','',tokenValue(b.retryTokens),' Token');
	const input = b => b.inputPerK == null ? '—' : el('span','',tokenValue(b.inputPerK),' Token');
	const retryChange = !all.retried ? retryCoverage : !all.measured ? '缺少用量记录' : all.measured !== all.retried ? '部分失败用量未知'
		: !first.retried ? '仅后半段确认重试' : !last.retried ? '仅前半段确认重试' : habitChange(first.retryTokens,last.retryTokens);
	const compressionChange = first.perHundred === 0 && last.perHundred > 0 ? '仅后半段有压缩'
		: first.perHundred > 0 && last.perHundred === 0 ? '后半段未见压缩' : habitChange(first.perHundred,last.perHundred);
	const compare = (label, value, change) => [label, el('strong','',value), el('span',change === '数据不足' ? 'muted' : '',change)];
	const basis = (label, render, sample) => [label, render(first), render(last), el('span','muted',sample)];
	section.append(table('使用习惯', ['指标','所选时段','后半段相比前半段'], [
		compare('上下文压缩频率',frequency(all),compressionChange),
		compare('每输出 1K Token 所需输入',input(all),habitChange(first.inputPerK,last.inputPerK)),
		compare(cacheTitle,briefRate(all.cacheRate),habitChange(first.cacheRate,last.cacheRate,true)),
		compare(retry, all.retryTokens == null ? (report.failureCount ? '无法确认' : '—')
			: all.measured < all.retried ? el('span','','已知 ',retryTokens(all)) : retryTokens(all), retryChange),
	]), disclosure('habit-method','查看前后段数据和统计口径',
		note(`${time(from)} 至 ${time(to-1)}，以 ${time(split)} 为分界。变化按原始数值计算。`),
		table('分段数据', ['指标','前半段','后半段','全段样本'], [
			basis('压缩频率',frequency,`${num(all.compressions)} 次压缩 / ${num(all.requests)} 次请求`),
			basis('每 1K 输出所需输入',input,`${num(all.paired)} / ${num(totals.count)} 条用量`),
			basis(cacheTitle,b=>briefRate(b.cacheRate),`${num(all.cacheSamples)} / ${num(totals.count)} 条用量`),
			basis('重试前的失败消耗',retryTokens,retryCoverage),
		]),
		note('压缩频率只计能识别压缩标记的工具。输入量按完整输入和输出均已知的记录计算，任务类型会影响比例。缓存占比按输入量加权。'),
		note('只计后续确有重试的失败 Token，按失败时间归段。“—”表示缺少依据或分母为零。'),
		report.failureCount ? note(`${num(report.failureCount)} 条请求错误中，${num(report.identified)} 条有请求标识。缺少标识或后续记录时无法确认重试。`) : ''));
	return section;
}
export function evaluation(result, rows, open) {
	const { models, contexts, currencies } = efficiency(result.events);
	const context = contextSummary(result.events), flagged = diagnostics(result.events);
	const diagnosis = diagnose(result,rows);
	return el('section', '', priorityView(result,rows,diagnosis), habits(result,context,diagnosis.report), contextView(result.events,context), diagnosticView(result.events,flagged), models.length ? ranking('model', models, currencies, result.events) : '',
		contexts.length ? ranking('context', contexts, currencies, result.events) : '', heading('会话指标'),
		pairs(result.evaluation.map(item => [item.title, item.detail]), 'evaluation'),
		heading('指标依据', button('查看相关会话', open)), events(result.events, '指标事件'));
}
function eventField(value) {
	return value == null || value === '' ? el('span', 'muted', '—') : clipped(value);
}
export function events(rows, title, reading) {
	const headers = reading ? ['时间', '事件', 'Token 总量', '模型', '请求', '供应商', '计量口径']
		: ['时间', '事件', '模型', 'Token 总量', '请求', '会话', '供应商', '计量口径'];
	const error = reading?.error;
	return list(title, headers, rows, row => {
		const link = eventLink(row, rows);
		if (error && sameEvent(row, error)) link.setAttribute('aria-current', 'true');
		const kind = eventKind(row);
		const cause = row.errorClass && display('errorClass', row.errorClass);
		const label = cause && cause !== '未知' && cause !== kind && kind !== `${cause}错误` ? `${kind} · ${cause}` : kind;
		const total = numeric(tokenValue(row.total));
		const cells = reading ? [link, label, total, eventField(row.model), eventField(row.request)]
			: [link, label, eventField(row.model), total, eventField(row.request), clipped(row.session)];
		cells.push(eventField(row.provider), eventField(row.metering));
		return cells;
	}, 20, { same: sameEvent });
}
export function sessionDetails(row, rows, reading = {}) {
	const previous = reading.events;
	if (previous) {
		const anchor = previous.row(0);
		previous.position.locate = event => sameEvent(event, anchor);
		pages.set('会话事件', previous.position);
	} else if (reading.error) {
		pages.set('会话事件', { page: 0, left: 0, locate: event => sameEvent(event, reading.error) });
	} else pages.delete('会话事件');
	const records = events(rows, '会话事件', reading);
	reading.events = rows.length ? lists.get(records) : undefined;
	const context = contextSummary(rows).items[0];
	return el('section', '', pairs([
		['会话', row.session], ['工具', display('tool', row.tool)], ['Token 总量', tokenValue(row.total)], ['费用', sessionCost(row)],
		['请求', num(row.requests)], ['计价覆盖率', rate(row.pricingRate)], ['状态', sessionState(row)], ['状态证据时间', time(row.statusTime)],
		['上下文', context ? button(`压缩 ${num(context.compressions)} 次 · 报错 ${num(context.errors)} 条 · 查看明细`, () => showContext(rows, context)) : '未见压缩或报错记录'],
		['实例', row.instance], ['项目', row.project ?? '未知'], ['类型', display('sessionType', row.sessionType)], ['父会话', row.parent ?? '—'],
		['首次记录', time(row.startTime)], ['最后活动', time(row.lastTime)],
		[cacheTitle, rate(row.cacheReadRate)], ['占比样本', `${num(row.cacheSamples)} / ${num(row.count)} 条`],
	]), cacheEconomics(row), sessionFlow(rows, event => openEvent(event, rows), reading), heading(`会话事件 · ${num(rows.length)} 条`, clipped(row.session)), records);
}
function rateDetails(rate, tool) {
	if (!rate) return [];
	let origin = ['本地单价生效日', rate.effectiveFrom ?? '基础价'];
	if (rate.source === 'official' || rate.source === 'models.dev') {
		const info = [rate.source === 'official' ? '官方标准 API' : 'models.dev', rate.provider,
			rate.observedFrom ? time(rate.observedFrom) : '首次下载价'];
		if (rate.checked) info.push(`核对时间 ${time(rate.checked)}`);
		if (rate.peakFactor) info.push(rate.peak ? '高峰价' : '低峰价');
		if (rate.conflict) info.push('与补充报价不一致，采用官方价');
		if (rate.above) info.push(`输入超过 ${num(rate.above)}`);
		origin = ['公开参考价', info.join(' · ')];
	}
	const prices = [`${rate.currency}`, `输入 ${rate.input}`, `输出 ${rate.output}`, `缓存读 ${rate.cacheRead ?? '—'}`];
	if (!inclusiveInput(tool)) prices.push(`缓存写 ${rate.cacheWrite ?? '—'}`);
	if (rate.cacheWriteLong != null) prices.push(`${rate.provider === 'anthropic' ? '1 小时' : '12 小时'}缓存写 ${rate.cacheWriteLong}`);
	return [origin, ['每百万 Token 单价', prices.join(' · ')]];
}
function openEvent(row, rows) {
	const dialog = document.getElementById('event-dialog');
	// A measured failure has separate error and usage rows with the same source ID.
	const usage = row.kind === 'error' && rows?.find(item => item.failedUsage && sameSource(item, row));
	const measured = usage || row;
	const fields = [['事件类型', eventKind(row)], ['时间', eventTime(row.time, row.kind)]];
	function add(label, value) {
		if (value != null && value !== '') fields.push([label, value]);
	}
	function dimension(key) {
		const value = row[key] ?? measured[key];
		if (value) add(dimensions[key], display(key, value));
	}
	dimension('errorClass');
	if (measured.kind === 'usage' || measured.total != null) add('Token 总量', num(measured.total));
	if (measured.amount != null) add('金额', `${measured.currency ?? '未知币种'} ${amountText(measured.amount)}`);
	else dimension('currency');
	dimension('amountType');
	if (measured.kind === 'usage') add('计价状态', display('pricing', pricingStatus(measured)));
	dimension('model');
	add('请求', row.request);
	if (row.attempt != null) add('尝试序号', num(row.attempt));
	for (const [key, label] of measures) {
		if (key !== 'total' && key !== 'requests' && key !== 'speed' && measured[key] != null) add(label, num(measured[key]));
	}
	if (measured.cacheWriteLong != null) add('其中长时缓存写入', num(measured.cacheWriteLong));
	if (measured.durationMs != null) add('耗时（毫秒）', num(measured.durationMs));
	for (const key of ['provider', 'metering', 'tool', 'instance']) dimension(key);
	add('会话', row.session);
	add('事件标识', row.id);
	add('父会话', row.parent);
	for (const key of ['project', 'access', 'protocol', 'origin', 'entry']) dimension(key);
	fields.push(...rateDetails(measured.localRate, row.tool));
	document.getElementById('event-body').replaceChildren(pairs(fields),
		measured.cacheEstimate ? cacheEconomics({ count: 1, cacheCosts: [cacheCostSummary(measured.cacheEstimate)] }) : '');
	showDetail(dialog);
}

const sourceStates = { active: '正在采集', empty: '暂无记录', scanning: '扫描中', missing: '未发现目录', failed: '读取失败' };
export function sources(rows, remove, rescan) {
	if (!rows.length) return note(remove ? '未发现工具目录。选择工具后点击「添加目录」可接入本机历史。' : '未发现可用的授权目录。请联系管理员检查采集服务配置。');
	const scopes = {full:'常规检查', forced:'强制复查', watch:'变动检查'};
	return table('数据源状态', ['工具 / 实例', '状态 / 最近成功', '最近检查 · 文件数', '目录 / 采集能力', '操作'], rows.map(source => {
		const action = remove && source.custom ? button('移除', () => remove(source)) : el('span', 'muted', remove ? '自动发现' : '服务授权');
		if (remove && source.custom) action.dataset.remove = source.instance;
		return [el('div', '', display('tool', source.tool), note(source.instance)),
			el('div', '', el('span', source.status === 'failed' ? 'bad' : source.status === 'active' ? 'good' : '', sourceStates[source.status] ?? '未知'), note(time(source.lastSuccess))),
			el('div', '', scopes[source.scope] ?? '检查中', note(time(source.checkedAt)), source.filesRead == null ? '' :
				note(`读取 ${source.filesRead} · 跳过 ${source.filesSkipped} · 失败 ${source.filesFailed}`),
				source.duplicateFiles ? note(`跳过中含 ${source.duplicateFiles} 个重复文件`) : ''),
			el('div', 'path', source.root, note(source.capabilities.join('、') || '尚无能力信息'), source.error ? el('p', 'bad', source.error) : ''),
			el('div', '', button('复查', () => rescan(source)), action)];
	}));
}
