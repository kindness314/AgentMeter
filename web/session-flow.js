import { pricingStatus } from './analytics.js';
import { Amount } from './amount.js';
import { el, options, time } from './monitor-panel.js';
import { formatTokens, tokenValue } from './token-format.js';

const number = new Intl.NumberFormat('zh-CN', { maximumFractionDigits: 12 });
const format = value => value == null ? '—' : value > 0 && value < 1e-12 ? String(value) : number.format(value);
const validTime = ms => Number.isInteger(ms) && Math.abs(ms) <= 8640000000000000;

function interval(from, to) {
	return { from, to, events: 0, count: 0, known: 0, total: null, priced: 0, costs: new Map(), subscriptions: new Map(),
		errors: 0, toolErrors: 0, failures: 0, retries: 0, first: null, firstError: null, firstRetry: null, largest: null };
}

function addUsage(bin, row) {
	bin.count++;
	if (Number.isFinite(row.total) && row.total >= 0) {
		bin.known++;
		bin.total = (bin.total ?? 0) + row.total;
		if (!bin.largest || row.total > bin.largest.total) bin.largest = row;
	}
	if (pricingStatus(row) !== 'priced' || !Number.isFinite(row.amount) || row.amount < 0) return;
	bin.priced++;
	const amounts = row.amountType === 'subscription' ? bin.subscriptions : bin.costs;
	let item = amounts.get(row.currency);
	if (!item) amounts.set(row.currency, item = { value: new Amount(), samples: 0, largest: row });
	item.value.add(row.amount);
	item.samples++;
	if (row.amount > item.largest.amount) item.largest = row;
}

// A filtered session can start on attempt 2. With no attempt number, only a later
// event for the same failed request supplies evidence of another attempt.
function isRetry(row, pending, attempts) {
	const { request, attempt, time } = row;
	const previous = request && pending.get(request);
	const numbered = Number.isInteger(attempt) && attempt > 0;
	const inferred = previous && time > previous.time && !numbered;
	if (request) {
		if (row.kind === 'error') pending.set(request, row);
		else if (previous && time > previous.time && (!numbered || previous.attempt == null || attempt > previous.attempt)) pending.delete(request);
	}
	if (!numbered || attempt === 1) return !!inferred;
	if (!request) return true;
	let seen = attempts.get(request);
	if (!seen) attempts.set(request, seen = new Set());
	if (seen.has(attempt)) return false;
	seen.add(attempt);
	return true;
}

// Preserve gaps in elapsed time. Store only the rows needed for drilldown,
// even when all events share one timestamp. Both displayed endpoints are inclusive.
export function flowBins(rows) {
	let first = Infinity, last = -Infinity, skipped = 0;
	for (const row of rows) {
		if (!validTime(row.time)) { skipped++; continue; }
		first = Math.min(first, row.time);
		last = Math.max(last, row.time);
	}
	if (first > last) return { bins: [], skipped };
	const span = last - first;
	const limit = Math.min(24, Math.ceil(2 * Math.sqrt(rows.length - skipped)));
	const step = Math.max(1, Math.ceil(span / limit));
	const length = span < limit ? span + 1 : Math.ceil(span / step);
	const bins = Array.from({ length }, (_, i) =>
		interval(first + i * step, i === length - 1 ? last : first + (i + 1) * step - 1));
	const pending = new Map(), attempts = new Map();
	for (const row of rows) {
		if (!validTime(row.time)) continue;
		const bin = bins[Math.min(bins.length - 1, Math.floor((row.time - first) / step))];
		bin.first ??= row;
		bin.events++;
		if (row.kind === 'error' || row.kind === 'tool_error' || row.kind === 'failed') {
			bin.firstError ??= row;
			if (row.kind === 'error') bin.errors++;
			else if (row.kind === 'tool_error') bin.toolErrors++;
			else bin.failures++;
		}
		if (row.kind !== 'usage' && row.kind !== 'error') continue;
		if (!row.failedUsage && isRetry(row, pending, attempts)) {
			bin.retries++;
			bin.firstRetry ??= row;
		}
		if (row.kind === 'usage') addUsage(bin, row);
	}
	for (const bin of bins) {
		for (const item of bin.costs.values()) item.value = item.value.number();
		for (const item of bin.subscriptions.values()) item.value = item.value.number();
	}
	return { bins, skipped };
}

function clock(ms, date) {
	const stamp = time(ms);
	const label = date ? stamp : stamp.slice(stamp.lastIndexOf(' ') + 1);
	const fraction = new Date(ms).getMilliseconds();
	return fraction ? `${label}.${String(fraction).padStart(3, '0')}` : label;
}

function rangeText({ from, to }) {
	if (from === to) return clock(from, true);
	return `${clock(from, true)} 至 ${clock(to, new Date(from).toDateString() !== new Date(to).toDateString())}`;
}

function signals(bin) {
	const text = [];
	if (bin.errors) text.push(`请求错误 ${format(bin.errors)}`);
	if (bin.toolErrors) text.push(`工具错误 ${format(bin.toolErrors)}`);
	if (bin.failures) text.push(`会话异常 ${format(bin.failures)}`);
	if (bin.retries) text.push(`重试 ${format(bin.retries)}`);
	return text.join(' · ');
}

function showInterval(bin, metric, openEvent) {
	const head = el('div', 'line', el('strong', '', rangeText(bin)), `${format(bin.events)} 条事件`,
		el('span', 'warning', signals(bin)));
	const details = el('div', 'flow-details', head);
	if (bin.count) {
		const count = format(bin.count);
		details.append(el('p', '', '已知 Token ', tokenValue(bin.total), ` · 总量已知 ${format(bin.known)} / ${count} · 已计价 ${format(bin.priced)} / ${count}`));
		for (const [label, amounts] of [['费用（含估算）', bin.costs], ['订阅等价', bin.subscriptions]]) {
			if (!amounts.size) continue;
			const values = Array.from(amounts, ([unit, item]) => `${unit} ${format(item.value)}（${format(item.samples)} 条）`);
			details.append(el('p', '', `${label} ${values.join(' · ')}`));
		}
	} else details.append(el('p', 'muted', '该时段无用量记录'));
	const actions = el('div', 'line flow-actions');
	const largest = metric.field ? bin[metric.field].get(metric.currency)?.largest : bin.largest;
	const links = new Map();
	if (largest) links.set(largest, `单次最高 ${metric.label} ${metric.field ? format(largest.amount) : formatTokens(largest.total)}`);
	if (bin.firstError) links.set(bin.firstError, '首条异常');
	if (bin.firstRetry) links.set(bin.firstRetry, links.has(bin.firstRetry) ? `${links.get(bin.firstRetry)} · 重试` : '首次重试');
	if (!links.size) links.set(bin.first, '首条事件');
	for (const [row, label] of links) {
		const input = el('input', 'flow-open');
		input.type = 'button';
		input.value = `查看${label}`;
		if (row === largest && !metric.field) input.title = `${format(row.total)} Token`;
		input.onclick = () => openEvent(row);
		actions.append(input);
	}
	details.append(actions);
	return details;
}

let sequence = 0;
export function sessionFlow(rows, openEvent, reading = {}) {
	const { bins, skipped } = flowBins(rows);
	const title = el('div', 'heading', el('h2', '', '会话消耗时间线'));
	const root = el('section', 'session-flow', title);
	if (skipped) root.append(el('p', 'warning', `${format(skipped)} 条事件缺少有效时间，未计入时间线。`));
	if (!bins.length) {
		root.append(el('p', 'muted', '当前范围内没有可按时间展示的事件。'));
		return root;
	}
	const metrics = [{ label: 'Token' }];
	for (const field of ['costs', 'subscriptions']) {
		const currencies = new Set();
		for (const bin of bins) for (const currency of bin[field].keys()) currencies.add(currency);
		for (const currency of currencies) metrics.push({ field, currency, label: `${field === 'costs' ? '费用（含估算）' : '订阅等价'} ${currency}` });
	}
	const select = el('select', 'flow-metric');
	if (metrics.length > 1) {
		const prior = metrics.findIndex(item => item.label === reading.metric);
		options(select, metrics.map(item => item.label), prior >= 0 ? String(prior) : bins.some(bin => bin.known) ? '0' : '1');
		title.append(el('label', '', '指标', select));
	}
	const group = `flow-${++sequence}`;
	const plot = el('div', 'flow-plot');
	plot.setAttribute('role', 'radiogroup');
	plot.setAttribute('aria-label', '选择时段');
	const start = bins[0].from, end = bins.at(-1).to;
	const crossDay = new Date(start).toDateString() !== new Date(end).toDateString();
	const scale = el('div', 'scale', el('span', '', clock(start, crossDay)));
	if (bins.length > 2) scale.append(el('span', 'flow-mid', clock(start + Math.floor((end - start) / 2), crossDay)));
	if (start !== end) scale.append(el('span', '', clock(end, crossDay)));
	const summary = el('div', 'line flow-summary');
	const detail = el('div');
	detail.setAttribute('aria-live', 'polite');
	const totals = { count: 0, errors: 0, toolErrors: 0, failures: 0, retries: 0 };
	for (const key of Object.keys(totals)) for (const bin of bins) totals[key] += bin[key];
	const legend = ['选择时段查看明细'];
	if (totals.errors || totals.toolErrors || totals.failures) legend.push('错 表示异常');
	if (totals.retries) legend.push('重 表示重试');
	const axis = el('div', 'flow-axis', plot, scale);
	const hint = el('p', 'muted');
	root.append(el('div', 'timeline', summary, axis, hint, detail));
	function revealSelection() {
		if (axis.scrollWidth <= axis.clientWidth) return;
		const slot = plot.querySelector(':checked').parentElement;
		const left = slot.offsetLeft - 3, right = slot.offsetLeft + slot.offsetWidth + 3;
		if (left < axis.scrollLeft) axis.scrollLeft = left;
		else if (right > axis.scrollLeft + axis.clientWidth) axis.scrollLeft = right - axis.clientWidth;
	}
	const prior = bins.findIndex(bin => bin.first && bin.from <= reading.time && reading.time <= bin.to);
	let picked = prior >= 0 ? prior : undefined;
	function draw() {
		const metric = metrics[metrics.length > 1 ? Number(select.value) : 0];
		const values = bins.map(bin => metric.field ? bin[metric.field].get(metric.currency)?.value ?? null : bin.total);
		const max = Math.max(...values.map(value => value ?? -1));
		const peak = max > 0 ? values.indexOf(max) : -1;
		const tied = peak >= 0 && values.lastIndexOf(max) !== peak;
		hint.textContent = legend.join(' · ') + (values.some((v,i) => v == null && bins[i].count) ? ' · — 无匹配样本' : '');
		let selected = picked ?? (peak >= 0 ? peak : bins.findIndex(bin => bin.firstError || bin.firstRetry));
		if (selected < 0) selected = Math.max(0, values.indexOf(0));
		const samples = bins.reduce((sum, bin) => sum + (metric.field ? bin[metric.field].get(metric.currency)?.samples ?? 0 : bin.known), 0);
		const maximum = el('strong', '', metric.label);
		if (max < 0) maximum.append(' 无已知样本');
		else maximum.append(tied ? ' 并列峰值 ' : ' 峰值 ', metric.field ? format(max) : tokenValue(max));
		const coverage = totals.count ? `匹配样本 ${format(samples)} / ${format(totals.count)} 条用量` : '无用量记录';
		summary.replaceChildren(maximum, el('span', 'muted', coverage), el('span', 'warning', signals(totals)));
		plot.replaceChildren();
		const show = bin => detail.replaceChildren(showInterval(bin, metric, openEvent));
		bins.forEach((bin, i) => {
			const value = values[i];
			const slot = el('label', 'flow-slot');
			plot.append(slot);
			if (!bin.events) {
				slot.title = `${rangeText(bin)} · 无事件`;
				return;
			}
			const radio = el('input');
			radio.type = 'radio';
			radio.name = group;
			radio.checked = i === selected;
			// A click on the current peak also pins that interval across metric changes.
			const pin = () => { picked = i; reading.time = bin.first.time; };
			radio.onclick = pin;
			radio.onchange = () => { pin(); show(bin); revealSelection(); };
			const isPeak = max > 0 && value === max;
			const text = !bin.count ? '无用量' : value == null ? '无匹配样本' : `${metric.label} ${format(value)}`;
			slot.title = [rangeText(bin), isPeak ? '峰值' : '', text, signals(bin)].filter(Boolean).join(' · ');
			radio.setAttribute('aria-label', slot.title);
			const marks = el('span', 'flow-marks', bin.firstError ? el('span', 'bad', '错') : '', bin.firstRetry ? el('span', 'warning', '重') : '');
			const bar = el('span', isPeak ? 'flow-bar flow-peak' : 'flow-bar');
			if (value > 0) bar.style.height = `${value / max * 100}%`;
			else bar.textContent = value === 0 ? '0' : bin.count ? '—' : '';
			slot.append(radio, marks, el('span', 'flow-track', bar));
		});
		show(bins[selected]);
		if (axis.isConnected) revealSelection();
	}
	select.onchange = () => {
		reading.metric = metrics[Number(select.value)].label;
		draw();
	};
	draw();
	new ResizeObserver(revealSelection).observe(axis);
	return root;
}
