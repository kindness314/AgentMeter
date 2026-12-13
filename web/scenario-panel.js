import { button, display, el, eventLink, list, options } from './monitor-panel.js';
import { inclusiveInput } from './pricing.js';
import { decimal, simulate, subscription } from './scenarios.js';

const fields = { input: '普通输入', output: '输出', cacheRead: '缓存读取', cacheWrite: '缓存写入' };
const number = new Intl.NumberFormat('zh-CN', { maximumFractionDigits: 12 });
const format = n => !Number.isFinite(n) ? '—' : n && Math.abs(n) < 1e-12 ? String(n) : number.format(n);
const amount = (currency, n) => Number.isFinite(n) ? `${currency} ${format(n)}` : '—';
const note = text => el('p', 'muted', text);
const unit = text => /^[a-z]{3}$/i.test(text.trim()) ? text.trim().toUpperCase() : '';
const version = r => JSON.stringify([r.tool, r.provider, r.model, r.effectiveFrom]);
const title = r => `${display('tool', r.tool)} · ${r.provider || '无供应商'} · ${r.model} · ${r.effectiveFrom ?? '基础价'} · ${r.currency}`;

function evidence(name, rows, currency, model) {
	const details = el('details', '', el('summary', '', `查看${name} · ${rows.length} 条`));
	details.ontoggle = () => {
		if (!details.open || details.childElementCount > 1) return;
		details.append(list(name, ['时间', '工具', '模型', '来源输入', '输出', '缓存读', '缓存写', '原金额', '费用类型', model ? '模拟金额' : '计入金额', '核对'], rows,
		({ event, cost, matched }) => [eventLink(event), display('tool', event.tool), el('span', 'clip', display('model', event.model)),
			format(event.input), format(event.output), format(event.cacheRead), format(event.cacheWrite),
			amount(event.currency, event.amount), display('amountType', event.amountType), amount(currency, cost),
			cost == null ? '未计入' : !model ? '计入' : matched ? '计入差额' : '仅模拟'], 15));
	};
	return details;
}

export function scenarioView(usage, rules, editRate) {
	const versions = new Map(rules.map(rule => [version(rule), rule]));
	const tools = [...new Set(usage.map(row => row.tool))].sort();
	const controls = {};
	function field(id, label, initial, choices) {
		const node = el(choices ? 'select' : 'input');
		node.id = id;
		const key = `monitor.${id}`;
		const saved = sessionStorage.getItem(key);
		const value = saved ?? initial;
		if (saved == null && initial) sessionStorage.setItem(key, initial);
		if (choices) {
			if (value && !Object.hasOwn(choices, value)) choices[value] = '原选择已不可用，请重选';
			options(node, choices, value);
		} else {
			node.value = value;
			if (!id.endsWith('currency') && id !== 'scenario-model') node.inputMode = 'decimal';
		}
		controls[id] = node;
		node[choices ? 'onchange' : 'oninput'] = () => {
			sessionStorage.setItem(key, node.value);
			refresh(id);
		};
		return el('label', '', label, node);
	}
	const value = id => controls[id].value;
	const first = rules[0];
	const chooser = field('scenario-rate', '候选单价', first ? version(first) : 'manual', {
		manual: '手填候选模型', ...Object.fromEntries(rules.map(rule => [version(rule), title(rule)])),
	});
	const manual = el('div', 'scenario-fields', field('scenario-model', '模型名称（选填）', ''),
		field('scenario-currency', '币种', 'USD'), ...Object.entries(fields).map(([key, label]) => field(`scenario-${key}`, label, '')));
	const defaults = usage.find(row => row.amountType === 'subscription');
	const settings = el('div', 'scenario-fields',
		field('subscription-mode', '比较依据', 'reported', { reported: '来源标记的订阅等价', simulated: '假定所选工具全部用量按候选价计费' }),
		field('subscription-tool', '工具', defaults?.tool ?? tools[0] ?? '', Object.fromEntries(tools.map(tool => [tool, display('tool', tool)]))),
		field('subscription-currency', '订阅币种', defaults?.currency ?? first?.currency ?? 'USD'),
		field('subscription-price', '所选期间订阅总价', ''));
	const result = el('div'), recovery = el('div');
	result.id = 'scenario-result';
	recovery.id = 'subscription-result';
	function candidate() {
		if (manual.hidden) return versions.get(value('scenario-rate'));
		const currency = unit(value('scenario-currency'));
		const prices = Object.fromEntries(Object.keys(fields).map(key => [key, decimal(value(`scenario-${key}`))]));
		if (currency && Object.values(prices).every(n => n != null)) return { ...prices, currency, model: value('scenario-model').trim() || '手填模型' };
	}
	function refresh(id = '') {
		manual.hidden = value('scenario-rate') !== 'manual';
		const rate = candidate();
		const currency = rate?.currency;
		const mode = value('subscription-mode');
		if (!id.startsWith('subscription-')) {
			const s = simulate(usage, rate);
			const money = n => amount(currency, n);
			result.replaceChildren(rate ? note(`${manual.hidden ? title(rate) : rate.model} · ${currency} / 百万 Token · `
				+ Object.entries(fields).map(([key, label]) => `${label} ${key === 'cacheWrite' && inclusiveInput(rate.tool) ? '不适用' : format(rate[key])}`).join(' · '))
				: el('p', 'warning', manual.hidden ? '请选择可用的单价版本。' : '请填写三字母币种和四项非负单价。免费项请填 0。'),
				el('p', '', `模拟总额 ${money(s.total)} · 可模拟 ${s.count} / ${s.rows.length} 条 · 已排除订阅等价 ${s.excluded} 条`),
				el('p', '', `同币种可比 ${s.comparable} 条 · 原金额 ${money(s.baseline)} · 同批模拟 ${money(s.paired)} · 差额（模拟 − 原金额）${money(s.delta)}`),
				note('原金额包括实际金额、来源估算和本地估算。异币种或缺少原金额的记录只参与模拟。点击时间核对原事件。'),
				evidence('模型模拟明细', s.rows, currency, true));
			if (id && mode === 'reported') return;
		}
		const tool = value('subscription-tool');
		const code = unit(value('subscription-currency'));
		const price = decimal(value('subscription-price'));
		const s = subscription(usage, tool, code, price, mode, rate);
		const hypothetical = mode === 'simulated';
		const warning = !code ? '请填写三字母币种。' : hypothetical && currency !== code ? '请先选择或填写与订阅同币种的候选单价。'
			: price == null ? '请填写非负订阅总价。' : !s.count ? '没有符合条件的用量。' : '';
		recovery.replaceChildren(note(hypothetical ? '假定该工具全部可模拟用量都属于订阅，忽略原金额和订阅标记，按上方候选单价重新计算。'
			: '只统计同币种且标记为订阅等价的金额。若工具未提供订阅标记，可改选假定计费。'),
			warning ? el('p', 'warning', warning) : '',
			el('p', '', `${hypothetical ? '假定按量费用' : '订阅等价金额'} ${amount(code, s.total)} · 计入 ${s.count} / ${s.rows.length} 条 · 差额（计入金额 − 订阅价）${amount(code, s.delta)} · 回本倍数 ${Number.isFinite(s.ratio) ? `${format(s.ratio)} 倍` : '—'}`),
			note('倍数为计入金额除以订阅总价，1 倍表示持平。订阅价为零时不计算倍数。仅比较当前筛选样本，不代表实际节约。'),
			evidence('订阅回本明细', s.rows, code, false));
	}
	refresh();
	return el('section', '', el('div', 'heading', el('h2', '', '模型成本模拟'), button('管理本地单价', editRate)),
		note(`当前筛选有 ${usage.length} 条用量。固定使用所选版本的每百万 Token 单价，不按事件日期切换，不改写账单。`),
		el('div', 'scenario-fields', chooser), manual,
		note('Codex 和 Gemini CLI 的来源输入已含缓存读取，计价时扣除。其他支持的工具分列缓存。缺少必要字段、口径不明或候选价不支持已记录的缓存写入时跳过。'),
		result, el('div', 'heading', el('h2', '', '订阅回本分析')), settings, recovery);
}
