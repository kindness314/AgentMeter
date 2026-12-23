import { button, display, el, list, options, time } from './monitor-panel.js';
import { tokenValue } from './token-format.js';
import { shortAmount } from './amount.js';

const kinds = {day:'日报', week:'周报', month:'月报'};
const date = ms => {
	const d = new Date(ms);
	return `${d.getFullYear()}-${String(d.getMonth()+1).padStart(2,'0')}-${String(d.getDate()).padStart(2,'0')}`;
};
const span = r => r.kind === 'day' ? date(r.from) : `${date(r.from)} 至 ${date(r.to-1)}`;
const costLabel = c => `${display('amountType',c.amountType)} ${c.currency}`;
const money = stats => stats.costs.map(c => `${costLabel(c)} ${c.amount}`).join(' / ') || '—';
const fields = ['工具','已知 Token','已知条数','用量条数','请求','请求错误','未计价','分币种金额'];
const tool = row => row.tool === 'unknown' ? '未知' : display('tool',row.tool);
const values = row => [row.total ?? '—', row.known, row.count, row.requests, row.errorCount, row.unpriced, money(row)];

// The archive contains only fixed tool identifiers, validated currencies and aggregate counts.
export function digestText(data, format) {
	if (format === 'json') return JSON.stringify(data,null,2);
	const rows = [['全部',...values(data)],...data.tools.map(row => [tool(row),...values(row)])];
	const name = `${kinds[data.kind]} · ${span(data)}`;
	if (format === 'csv') {
		const line = cells => cells.map(c => `"${String(c).replaceAll('"','""')}"`).join(',');
		return '\uFEFF' + [line(['周期','生成时间',...fields]), ...rows.map(row => line([name,time(data.generatedAt),...row]))].join('\r\n');
	}
	const line = cells => `| ${cells.join(' | ')} |`;
	return [`# ${name}`, '', `生成于 ${time(data.generatedAt)} · 本地时间 · 全部工具`,
		'只合计已知用量，— 表示无样本。订阅等价单列。', '',line(fields),line(fields.map(() => '---')),...rows.map(line)].join('\n');
}

function count(n) {
	const node = tokenValue(n);
	node.className = 'numeric';
	return node;
}
function amounts(stats) {
	const result = el('span');
	if (!stats.costs.length) result.append('—');
	for (const c of stats.costs) {
		if (result.firstChild) result.append(' / ');
		const label = costLabel(c);
		const amount = el('span','numeric',`${label} ${shortAmount(c.amount)}`);
		amount.title = `${label} ${c.amount}`;
		amount.setAttribute('aria-label',amount.title);
		result.append(amount);
	}
	return result;
}

function preview(data) {
	const summary = el('dl','metrics');
	const total = el('dd','',count(data.total));
	total.id = 'digest-total';
	summary.append(el('div','',el('dt','','已知 Token'),total));
	const coverage = el('span','',count(data.known),' / ',count(data.count));
	for (const [key,value] of [['总量已知 / 用量记录',coverage],['请求尝试',count(data.requests)],
		['请求错误',count(data.errorCount)],['未计价记录',count(data.unpriced)],['工具数',count(data.tools.length)]]) {
		summary.append(el('div','',el('dt','',key),el('dd','',value)));
	}
	const headers = ['工具','已知 Token','总量已知','用量记录','请求尝试','请求错误','未计价记录','分币种金额'];
	return el('section','',summary,el('p','', '分币种金额　',amounts(data)),
		el('p','muted',`生成于 ${time(data.generatedAt)} · 只合计已知用量，— 表示无样本。订阅等价单列。悬停可查看精确值。`),
		el('div','heading',el('h2','','工具明细')),
		data.tools.length ? list('自动报告工具明细',headers,data.tools,row => [tool(row), count(row.total), count(row.known),
			count(row.count), count(row.requests), count(row.errorCount), count(row.unpriced), amounts(row)]) :
			el('p','muted','该周期没有用量或请求错误记录。'));
}

// Remember explicit choices for this window. Unpinned periods follow the newest archive.
const periods = new Map();
let lastKind = 'day', lastFormat;

export function openDigests(runAction) {
	const byId = id => document.getElementById(id);
	const dialog = byId('digest-dialog'), body = byId('digest-content'), message = byId('digest-message');
	const refresh = byId('refresh-digests');
	const kind = el('select'), period = el('select'), format = el('select'), result = el('div');
	kind.id = 'digest-kind';
	period.id = 'digest-period';
	format.id = 'digest-format';
	options(kind,kinds,lastKind);
	options(format,{md:'Markdown',csv:'CSV',json:'JSON'},lastFormat ?? byId('format').value);
	let items, selected, warning = '';
	function show() {
		selected = items[Number(period.value)];
		message.textContent = warning;
		result.replaceChildren(preview(selected));
	}
	function selectKind() {
		const previous = selected;
		const from = periods.get(kind.value);
		period.replaceChildren();
		items.forEach((item,i) => {
			if (item.kind !== kind.value) return;
			period.add(new Option(span(item),String(i)));
			if (item.from === from) period.value = String(i);
		});
		show();
		if (from != null && selected.from !== from) {
			periods.delete(kind.value);
			message.textContent = '原周期已过期，已显示最新一期';
		} else if (previous?.kind === selected.kind && previous.from !== selected.from) {
			message.textContent = '已切换到最新一期';
		} else return;
		dialog.scrollTop = 0;
	}
	period.onchange = () => {
		show();
		if (period.selectedIndex === 0) periods.delete(kind.value);
		else periods.set(kind.value, selected.from);
	};
	kind.onchange = () => {
		lastKind = kind.value;
		selectKind();
	};
	format.onchange = () => { lastFormat = format.value; message.textContent = warning; };
	const save = button('导出本期', () => runAction(async () => {
		const ok = await window.monitor.save(format.value,digestText(selected,format.value));
		if (warning) message.textContent = ok ? '刷新失败，已导出旧报告' : '刷新失败，未导出';
		else message.textContent = ok ? '报告已导出' : '未导出';
	}),'primary');
	async function load() {
		message.textContent = items ? '正在刷新…' : '正在读取…';
		if (items) warning = '刷新失败，仍显示原报告';
		const reports = await window.monitor.digests();
		if (!dialog.open) return;
		if (!reports?.length) {
			message.textContent = warning || '读取失败，请检查采集状态后刷新';
			return;
		}
		if (!items) body.append(el('div','line',el('label','','类型',kind),el('label','','周期',period),el('label','','格式',format),save),result);
		items = reports;
		warning = '';
		selectKind();
	}
	refresh.onclick = async () => {
		await runAction(load);
		if (dialog.open) {
			if (!message.textContent) message.textContent = '已刷新';
			refresh.focus({preventScroll:true});
		}
	};
	byId('close-digests').onclick = () => dialog.close();
	dialog.onclose = () => {
		if (dialog.open) return;
		refresh.onclick = dialog.onclose = null;
		body.replaceChildren();
	};
	body.replaceChildren();
	dialog.showModal();
	void runAction(load);
}
