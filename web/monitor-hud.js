import { shortTokens, shortPercent } from './token-format.js';
import { budgetPercent, shortAmount, spendText } from './amount.js';

const api = window.surface;
api.onAccent(({key,seed,secondary,tertiary}) => {
	const root = document.documentElement;
	root.dataset.theme = key;
	root.style.setProperty('--seed',seed);
	root.style.setProperty('--secondary',secondary ?? '');
	root.style.setProperty('--tertiary',tertiary ?? '');
});
const $ = id => document.getElementById(id);
const footer = document.querySelector('footer');
const names = {omp:'omp',codex:'Codex',claude:'Claude',opencode:'OpenCode',gemini:'Gemini',cursor:'Cursor',antigravity:'Antigravity',pi:'Pi',dsh:'dsh'};
const precise = new Intl.NumberFormat('zh-CN',{maximumSignificantDigits:17});
const exact = n => n == null ? '未知' : precise.format(n);
const number = n => n == null ? '未知' : shortTokens(n);
const health = (r,format = exact) => `运行中 ${format(r.active)}` + (r.failed ? ` · 异常 ${format(r.failed)}` : '');
function sessionIndicator() {
	if (data.waiting) return ['待处理',data.waiting];
	if (data.unverified) return ['待核实',data.unverified];
	if (data.failed) return ['异常',data.failed];
	return ['运行中',data.active];
}
function waitingTitle(tools) {
	return tools.filter(row=>row.waiting).map(row=>`${names[row.tool]} ${exact(row.waiting)}`).join(' · ');
}
let selected = '', detail = false, ordering = false, data, last = '', scroll = 0;
let percent = localStorage.getItem('surfacePercent') === '1';
let order = (localStorage.getItem('surfaceOrder') || '').split(',').filter(Boolean);
function element(tag,text,action) {
	const node = document.createElement(tag);
	node.textContent = text;
	if (action) node.onclick = action;
	return node;
}
function shareOfToday(total) {
	return data.total && total != null ? shortPercent(total/data.total) : '—';
}
function shareTitle(total,share) {
	return share === '—' ? '用量未知或合计为零，无法计算占比' : `占今日已知 Token ${share}（${exact(total)} / ${exact(data.total)}）`;
}
function state(row) {
	if (row.status === 'failed') return '采集异常';
	if (row.status === 'scanning') return '扫描中';
	if (row.status === 'missing') return '来源缺失';
	if (row.stale) return '数据过期';
	if (row.status === 'empty') return '暂无数据';
	return '';
}
function renderBudget(cost) {
	const button = $('budget');
	button.hidden = !cost;
	if (!cost) return;
	const { currency, limit, remaining, spent, warnings, label, unpriced, estimated } = cost;
	const known = remaining != null;
	const usage = budgetPercent(cost, true);
	const amount = known ? shortAmount(Math.abs(remaining)) : '';
	const state = !known || warnings ? label : '剩余';
	const detail = warnings && remaining > 0 ? ` · 余 ${amount}` : remaining === 0 || !known ? '' : ` ${amount}`;
	$('spent').textContent = `本月 ${currency} ${usage}`;
	$('remaining').textContent = `${state}${detail}${warnings > 1 ? ` (+${warnings - 1})` : ''}`;
	button.className = warnings ? 'warning' : '';
	button.title = [`本月全部工具 · ${currency} · ${label}`, known ? `已用 ${spent} / ${limit}，剩余 ${remaining}` : `限额 ${limit}`,
		cost.hasEstimate ? `含估算 ${estimated}` : '', unpriced ? `另有 ${exact(unpriced)} 条未计价` : '',
		warnings > 1 ? `${warnings} 个币种有提醒` : '', '点击查看全部预算'].filter(Boolean).join('\n');
}
function renderMetrics(current) {
	const {live,quick,layout,mode,budget} = data;
	const {metrics,locked} = layout;
	$('handle').title = quick ? '本地时间' : locked ? '已锁定拖动' : '按住拖动可换屏，靠近桌面左右外缘停靠';
	$('handle').dataset.locked = String(locked);
	for (const id of ['total','health','rate','alerts','budget','tools']) {
		const node = $(id === 'tools' ? 'rows' : id === 'total' ? 'today' : id);
		const index = metrics.indexOf(id);
		node.hidden = index < 0;
		node.style.order = index;
	}
	const heading = $('usage-title');
	heading.hidden = $('rows').hidden || !!current || !data.tools.length || (!quick && mode === 0);
	heading.style.order = $('rows').style.order;
	$('rows').setAttribute('aria-label',current ? `${names[current.tool]} 今日用量明细` : heading.hidden ? '各工具今日用量' : heading.textContent);
	if (metrics.includes('budget')) {
		renderBudget(budget);
		if (!budget && metrics.length === 1) {
			$('budget').hidden = false;
			$('budget').className = '';
			$('budget').title = '查看预算';
			$('spent').textContent = '暂无月预算数据';
			$('remaining').textContent = '查看预算';
		}
	}
	const rate = $('rate'), alerts = $('alerts');
	rate.hidden ||= !!current;
	alerts.hidden ||= !!current;
	if (current) return;
	const detail = quick || mode === 2 || mode === 5 || !!direction;
	const outputOnly = live?.speed == null && live?.fiveOutput != null;
	const outputLabel = outputOnly ? '5分输出' : '输出/秒';
	const tooltip = [outputOnly ? `近5分已知输出 ${exact(live.fiveOutput)} Token，缺少有效请求耗时` : live?.speed == null ? '近5分暂无输出记录' : `近5分平均输出 ${exact(live.speed)} Token/秒（仅计有输出量和有效耗时的请求）`,
		`近5分平均消耗 ${exact(live?.perMinute)} Token/分`, `近5分 ${exact(live?.five)} Token`,
		`近1小时 ${exact(live?.hour)} Token`, `近24小时 ${exact(live?.day)} Token`];
	const text = [];
	function addDetail(line) {
		if (detail) text.push(line);
		tooltip.push(line);
	}
	if (live?.top) addDetail(`5分消耗最多 ${names[live.top]}`);
	if (live?.count > live?.known) addDetail(`近1小时已知 ${live.known}/${live.count}`);
	for (const {currency,amount} of live?.costs ?? []) tooltip.push(`近1小时费用（含估算）${currency} ${amount}`);
	if (mode === 0 && !quick) {
		rate.textContent = `${outputText(live)} · 5分消耗 ${number(live?.five)}`;
	} else {
		rate.replaceChildren();
		for (const [label,value,day] of [[outputLabel,live?.speed ?? live?.fiveOutput],['5分消耗',live?.five],['1小时消耗',live?.hour],['24小时消耗',live?.day,true]]) {
			const metric = day ? element('button','',()=>api.open('24h')) : element('div','');
			if (day) {
				metric.id = 'rolling';
				metric.title = `打开近 24 小时趋势 · ${exact(value)} Token`;
			}
			metric.append(element('small',label),element('b',shortTokens(value)));
			if (label === outputLabel) metric.title = tooltip[0];
			rate.append(metric);
		}
		if (text.length) rate.append(element('small',text.join(' · ')));
	}
	rate.title = tooltip.join('\n');
	const warnings = live?.alerts ?? [];
	$('observed').textContent = warnings.length ? `实测 ${warnings.join(' · ')}` : live ? '暂无实时提醒' : '暂无实时数据';
	$('thresholds').hidden = !warnings.length;
	alerts.className = warnings.length ? 'warning' : '';
	alerts.hidden ||= !warnings.length && metrics.some(id => id !== 'alerts' && (id !== 'budget' || budget));
}
function outputText(live) {
	if (live?.speed != null) return `输出 ${number(live.speed)} Token/秒`;
	return live?.fiveOutput != null ? `5分输出 ${number(live.fiveOutput)} Token` : '暂无输出记录';
}
function labelIcon(button, label, alternate = false) {
	const explanation = button.getAttribute('aria-description');
	button.title = explanation ? `${label} · ${explanation}` : label;
	button.setAttribute('aria-label',label);
	button.classList.toggle('alternate',alternate);
}
for (const button of document.querySelectorAll('.hud-icon[title]')) labelIcon(button,button.title);
const canHover = () => data?.mode === 4 && !data.quick && !data.docked;
const taskbarMode = () => data?.mode === 5 && !data.quick;
let direction = '', hoverTimer, drawerInside = false;
function scheduleDropdown(expand) {
	clearTimeout(hoverTimer);
	if (taskbarMode()) {
		if (press || drawerInside === expand) return;
		drawerInside = expand;
		api.over(expand);
		return;
	}
	if (!canHover() || !!direction === expand || press || (expand && !modes.hidden)) return;
	hoverTimer = setTimeout(() => {
		if (!expand) closeModes();
		api.dropdown(expand);
	},expand ? 160 : 320);
}
// Listen at the window boundary so traversing the menu never counts as leaving it.
const root = document.documentElement;
root.addEventListener('pointerenter',() => scheduleDropdown(true));
root.addEventListener('pointerleave',() => scheduleDropdown(false));
api.onDropdown(next => {
	clearTimeout(hoverTimer);
	direction = next;
	if (!next) closeModes();
	if (data) render();
});
const shortNames = {codex:'Cod',claude:'Cla',opencode:'OC',gemini:'Gem',cursor:'Cur',antigravity:'AG'};
function renderQueue(current,strip,sorted) {
	const queue = $('queue'), mini = $('strip-tools');
	const uncertain = (current || data).unverified;
	const focus = document.activeElement.id;
	queue.replaceChildren();
	mini.replaceChildren();
	if (!current && !ordering) for (const row of sorted) {
		if (!row.waiting) continue;
		const button = element('button',`${names[row.tool]} `,()=>api.open(`waiting:${row.tool}`));
		if (strip && shortNames[row.tool]) button.dataset.short = shortNames[row.tool];
		button.append(element('b',number(row.waiting)));
		button.id = `queue-${row.tool}`;
		button.title = `${names[row.tool]} 待处理 ${exact(row.waiting)}，点击查看全部日期`;
		button.setAttribute('aria-label',button.title);
		(strip ? mini : queue).append(button);
	}
	if (uncertain) {
		const button = element('button','待核实 ',()=>api.open(current ? `unverified:${current.tool}` : 'unverified'));
		button.append(element('b',number(uncertain)));
		if (strip) button.dataset.short = '?';
		button.id = 'unverified';
		button.title = `待核实 ${exact(uncertain)}，查看来源失联或长时间没有新状态的会话`;
		button.setAttribute('aria-label',button.title);
		(strip ? mini : queue).append(button);
	}
	mini.hidden = !mini.childElementCount;
	queue.hidden = !queue.childElementCount;
	if (!mini.hidden) mini.style.gridTemplateColumns = `repeat(${Math.ceil(mini.childElementCount/2)},1fr)`;
	if (focus && (focus.startsWith('queue-') || focus === 'unverified')) $(focus)?.focus({preventScroll:true});
}
function renderStrip(hover) {
	const {layout,live,budget,tools} = data;
	const metric = layout.metrics[0];
	const button = $('strip');
	if (data.waiting || data.unverified) {
		button.hidden = !data.waiting;
		button.textContent = `待处理 ${number(data.waiting)}`;
		button.classList.add('warning');
		button.title = `待处理会话 ${exact(data.waiting)} · ${waitingTitle(tools)}\n${hover ? '悬停或点击展开明细' : '查看全部待处理会话（含跨日）'}`;
		button.setAttribute('aria-label',button.title);
		button.onclick = hover ? () => api.dropdown(true) : () => api.open('waiting');
		// Measure only after the total and header controls have taken their space.
		const mini = $('strip-tools');
		if (mini.scrollWidth > mini.clientWidth) {
			const width = mini.clientWidth / Math.ceil(mini.childElementCount/2);
			const cramped = [...mini.children].filter(item=>item.dataset.short && item.scrollWidth > width);
			for (const item of cramped) item.firstChild.textContent = `${item.dataset.short} `;
		}
		return;
	}
	const alerts = layout.metrics.includes('alerts') ? live?.alerts ?? [] : [];
	const details = [$('status').textContent];
	if (alerts.length) details.push($('observed').textContent);
	if (budget?.warnings && layout.metrics.includes('budget')) details.push($('budget').title);
	const showHealth = metric === 'health' || (metric === 'total' && layout.metrics.includes('health') && (data.active || data.failed));
	button.classList.toggle('warning',details.some(Boolean) || !!(showHealth && data.failed));
	let label, detail, target = '';
	switch (showHealth ? 'health' : metric) {
		case 'total': label = `今日 ${number(data.total)} Token`; detail = `今日已知 Token ${exact(data.total)}`; break;
		case 'rate': label = outputText(live); detail = $('rate').title; break;
		case 'health':
			label = health(data,number);
			detail = health(data);
			target = data.failed ? 'failed' : 'active';
			if (metric === 'total') {
				detail += ` · 今日已知 Token ${exact(data.total)}`;
				if (!data.failed && data.total != null) label += ` · 今日 ${number(data.total)}`;
			}
			break;
		case 'alerts':
			label = alerts.length ? `${alerts.length} 条提醒${hover ? '' : ' · 查看阈值'}` : $('observed').textContent;
			target = 'budget';
			break;
		case 'budget':
			label = budget ? budget.remaining == null ? budget.label : $('spent').textContent : '暂无月预算';
			if (budget && !budget.warnings) detail = $('budget').title;
			target = 'budget';
			break;
		case 'tools': {
			let top;
			for (const row of tools) if (row.total != null && (!top || row.total > top.total)) top = row;
			label = top ? `${names[top.tool]} ${number(top.total)}` : '暂无已知用量';
			if (top) {
				target = top.tool;
				detail = `今日用量最高 · ${names[target]} ${exact(top.total)} Token`;
			}
			break;
		}
	}
	button.textContent = label;
	const action = {budget:'查看预算',active:'查看运行中会话',failed:'查看异常会话'}[target];
	button.title = [detail ?? label,...details,hover ? '悬停或点击展开明细' : action || '打开完整统计'].filter(Boolean).join('\n');
	button.setAttribute('aria-label',button.title);
	button.onclick = hover ? () => api.dropdown(true) : () => api.open(target);
}
function renderTaskbar() {
	const pin = $('taskbar');
	pin.hidden = false;
	pin.dataset.locked = String(data.layout.locked);
	pin.style.opacity = data.layout.opacity/100;
	const unavailable = data.status === 'stopped' || data.status === 'scanning';
	const [label,count] = sessionIndicator();
	const issue = data.status === 'failed' ? '采集异常' : data.status === 'empty' ? '无来源' : '';
	const pending = data.tools.filter(row=>row.waiting).sort((a,b)=>b.waiting-a.waiting);
	const tools = $('taskbar-tools');
	tools.hidden = !pending.length || !!issue || unavailable;
	$('taskbar-today').hidden = $('taskbar-total').hidden = !tools.hidden;
	if (!tools.hidden) {
		const preview = pending.slice(0,2);
		const summary = compact => preview.map(({tool,waiting})=>{
			const label = compact ? shortNames[tool] ?? names[tool] : names[tool];
			return `${label} ${number(waiting)}`;
		}).join(' · ') + (pending.length > preview.length ? ' …' : '');
		tools.textContent = summary(false);
		if (tools.scrollWidth > tools.clientWidth) tools.textContent = summary(true);
		if (preview.length > 1 && tools.scrollWidth > tools.clientWidth) {
			preview.pop();
			tools.textContent = summary(true);
		}
	}
	$('taskbar-total').textContent = issue || shortTokens(data.total);
	$('taskbar-total').classList.toggle('warning',!!issue);
	$('taskbar-label').textContent = unavailable ? (data.status === 'stopped' ? '已停止' : '扫描中') : label;
	$('taskbar-count').textContent = unavailable ? '—' : number(count);
	pin.classList.toggle('pending',!!(data.waiting || data.unverified || data.failed || unavailable));
	pin.title = [issue,unavailable && $('taskbar-label').textContent,data.waiting && `待处理 ${exact(data.waiting)}`,waitingTitle(pending),
		data.unverified && `待核实 ${exact(data.unverified)}`,health(data),`今日 ${exact(data.total)} Token`,
		'悬停或点击向上展开',data.layout.locked ? '已锁定拖动' : '左右拖动调整位置'].filter(Boolean).join(' · ');
	pin.setAttribute('aria-label',`AgentMeter · ${pin.title}`);
}
$('taskbar').onclick = () => api.dropdown(true);
function renderEdge(alerts) {
	const button = $('restore');
	const {metrics,locked} = data.layout;
	const [label,count] = sessionIndicator();
	const status = data.waiting || data.unverified || data.failed || (data.active && metrics.includes('health'));
	button.title = ['AgentMeter',status && `${label} ${exact(count)}`,waitingTitle(data.tools),
		alerts && data.live.alerts.join(' · '),metrics.includes('total') && `今日 ${exact(data.total)} Token`,
		'点击展开浮窗',locked ? '已锁定拖动' : '拖动可换边或换屏'].filter(Boolean).join(' · ');
	button.setAttribute('aria-label',button.title);
}
function render() {
	if (data.trigger) return renderTaskbar();
	const {quick,mode,docked,tools} = data;
	const current = detail && tools.find(t => t.tool === selected);
	if (!current) detail = false;
	const summary = current || data;
	const tiny = !quick && mode === 0;
	const hover = canHover();
	const strip = !quick && (mode === 3 || (hover && !direction));
	document.body.className = quick ? 'quick' : strip ? 'strip' : hover || taskbarMode() ? 'expanded' : ['tiny','standard','expanded'][mode];
	if (taskbarMode()) document.body.dataset.hover = 'up';
	else if (hover) document.body.dataset.hover = direction || 'closed';
	else delete document.body.dataset.hover;
	$('restore').hidden = quick || !docked;
	document.querySelector('main').hidden = !quick && docked;
	document.body.style.fontSize = `${data.layout.fontSize}px`;
	document.body.style.opacity = data.layout.opacity / 100;
	const alertCount = data.layout.metrics.includes('alerts') && data.live?.alerts.length;
	if (!quick && docked) return renderEdge(alertCount);
	const waiting = $('waiting');
	waiting.hidden = strip || !summary.waiting;
	waiting.textContent = `${tiny ? '待处理' : '待处理会话'} ${number(summary.waiting)}`;
	waiting.title = `待处理 ${exact(summary.waiting)} · ${waitingTitle(current ? [current] : tools)}，查看全部待处理会话（含跨日）`;
	const sorted = current ? [current] : [...tools];
	const ids = order.length ? [...new Set([...order,...tools.map(t=>t.tool)])] : [];
	if (order.length) sorted.sort((a,b)=>ids.indexOf(a.tool)-ids.indexOf(b.tool));
	else sorted.sort((a,b)=>b.waiting-a.waiting || b.active-a.active || b.failed-a.failed || (b.total ?? -1)-(a.total ?? -1));
	renderQueue(current,strip,sorted);
	waiting.onclick = () => api.open(current ? `waiting:${current.tool}` : 'waiting');
	renderMetrics(current);
	$('strip').hidden = !strip;
	$('metrics').hidden = $('status').hidden = strip;
	$('handle').textContent = strip ? '' : current ? names[selected] : data.carried ? `含跨日 ${number(data.carried)}` : quick ? '今日速览' : '今日用量';
	$('mode').hidden = quick;
	$('dock').hidden = quick || taskbarMode();
	if (taskbarMode()) {
		$('handle').title = '拖动任务栏上的入口调整位置';
		$('handle').dataset.locked = 'true';
	}
	if (!strip && !current && data.carried) $('handle').title += ` · 含跨日待处理 ${exact(data.carried)}`;
	$('unit').hidden = !quick;
	$('back').hidden = !detail;
	footer.hidden = !quick;
	if (quick) {
		labelIcon($('close'),'关闭速览');
		labelIcon($('unit'),percent ? '切换为 Token' : '切换为占比',percent);
		$('order').hidden = detail || tools.length < 2;
		labelIcon($('order'),ordering ? '完成排序' : '调整顺序',ordering);
	} else labelIcon($('mode'),`切换浮窗模式，当前为${modes.children[mode].getAttribute('aria-label')}`);
	const showShare = quick && percent;
	const total = $('total');
	total.textContent = showShare ? shareOfToday(summary.total) : number(summary.total);
	if (!showShare) total.append(element('span',' Token'));
	total.title = `今日已知 Token ${exact(summary.total)}${showShare ? `\n${shareTitle(summary.total,total.textContent)}` : ''}，打开完整统计`;
	const daily = $('daily');
	daily.hidden = !!current || tiny || !data.daily;
	if (!daily.hidden) {
		const {costs,unpriced,subscriptions} = data.daily;
		daily.textContent = spendText(costs,unpriced,subscriptions,true);
		daily.title = ['今日费用 · 点击查看计价明细',...costs.map(c=>`${c.currency} ${c.spent}（估算 ${c.estimated}）`),
			unpriced ? `${unpriced} 条未计价` : '',subscriptions ? `不含 ${subscriptions} 条订阅等价` : ''].filter(Boolean).join('\n');
	}
	const status = $('sessions');
	status.replaceChildren(element('span',`今日 ${number(summary.requests)} 次请求`),element('b',`运行中 ${number(summary.active)}`));
	status.onclick = () => api.open(current ? `active:${current.tool}` : 'active');
	const failed = $('failed');
	failed.hidden = !summary.failed;
	failed.textContent = `异常 ${number(summary.failed)}`;
	failed.title = `查看今日异常会话 ${exact(summary.failed)} 个`;
	failed.onclick = () => api.open(current ? `failed:${current.tool}` : 'failed');
	status.title = `今日 ${exact(summary.requests)} 次请求\n查看${current ? names[current.tool] : ''}运行中会话（${exact(summary.active)}），含已核实的跨日任务`;
	status.classList.toggle('active',summary.active > 0);
	const warning = data.status === 'stopped' ? '采集已停止' : data.status === 'failed' ? '采集异常' : data.status === 'empty' ? '无可用来源' : data.status === 'scanning' ? '扫描中' : state(summary);
	const note = showShare ? (data.total && summary.total != null ? '占今日已知用量' : '用量未知或合计为零，无法计算占比') : summary.known < summary.count ? `已知 ${summary.known}/${summary.count}` : '';
	$('status').textContent = [warning,note].filter(Boolean).join(' · ');
	if (strip) return renderStrip(hover);
	const list = $('rows');
	if (list.hidden) return;
	const focused = list.contains(document.activeElement) ? document.activeElement.id : '';
	const offset = detail ? list.scrollTop : scroll;
	list.replaceChildren();
	if (current) {
		for (const [label,value] of [['已知 Token',current.total],['输入',current.input],['输出',current.output],['今日请求错误',current.errors]]) {
			const line = element('div',label);
			line.append(element('b',exact(value)));
			list.append(line);
		}
	} else {
		if (!tools.length) list.append(element('div','今日暂无工具数据'));
		if (ordering && !order.length) for (const row of sorted) ids.push(row.tool);
		for (const [index,row] of sorted.entries()) {
			const tool = row.tool;
			const label = names[tool];
			const line = element('div','');
			const button = element('button','',()=>{
				if (!quick) return api.open(tool);
				selected = tool;
				detail = true;
				ordering = false;
				scroll = list.scrollTop;
				render();
				list.scrollTop = 0;
				$('back').focus();
			});
			button.id = `tool-${tool}`;
			button.className = 'tool';
			button.setAttribute('aria-pressed',String(tool === selected));
			button.title = `${label} · ${exact(row.total)} Token · ${health(row)} ${state(row)}`;
			const share = shareOfToday(row.total);
			const fraction = shareTitle(row.total,share);
			const usageRow = element('div','');
			usageRow.className = 'tool-usage';
			usageRow.append(button);
			if (row.active && !ordering) {
				const running = element('button',`运行中 ${number(row.active)}`,()=>api.open(`active:${tool}`));
				running.id = `active-${tool}`;
				running.className = 'running';
				running.title = `查看 ${label} 运行中会话（${exact(row.active)}）`;
				running.setAttribute('aria-label',running.title);
				usageRow.append(running);
			}
			button.append(element('b',label));
			if (!tiny && !quick) {
				const ratio = element('span',share);
				ratio.className = 'share';
				button.append(ratio);
			}
			button.append(element('strong',showShare ? share : number(row.total)));
			button.title += `\n${fraction} · ${quick ? '查看工具明细' : '打开该工具的今日统计'}`;
			if (!tiny && state(row)) usageRow.append(element('small',state(row)));
			if ((quick || !tiny) && data.total && row.total != null) {
				const bar = element('progress','');
				bar.max = data.total;
				bar.value = row.total;
				bar.title = fraction;
				bar.setAttribute('aria-label',`${label} 占今日已知用量`);
				bar.setAttribute('aria-valuetext',fraction);
				usageRow.append(bar);
			}
			line.append(usageRow);
			if (!ordering && (row.failed || row.unverified)) {
				const states = element('div','');
				states.className = 'tool-states';
				for (const [key,text] of [['failed','异常'],['unverified','待核实']]) {
					if (!row[key]) continue;
					const link = element('button',`${text} ${row[key]}`,()=>api.open(`${key}:${tool}`));
					link.id = `${key}-${tool}`;
					link.title = `${label} · ${text} ${row[key]}`;
					states.append(link);
				}
				line.append(states);
			}
			if (ordering && quick) for (const shift of [-1,1]) {
				const neighbor = sorted[index+shift];
				const arrow = element('button',shift<0?'↑':'↓',()=>{
					const a = ids.indexOf(tool), b = ids.indexOf(neighbor.tool);
					[ids[a],ids[b]] = [ids[b],ids[a]];
					order = ids;
					localStorage.setItem('surfaceOrder',ids.join(','));
					render();
					const moved = $(arrow.id);
					(moved.disabled ? $(`${tool}-${-shift}`) : moved).focus();
				});
				arrow.id = `${tool}-${shift}`;
				arrow.title = `${shift<0?'上移':'下移'} ${label}`;
				arrow.setAttribute('aria-label',arrow.title);
				arrow.disabled = !neighbor;
				line.append(arrow);
			}
			list.append(line);
		}
		list.scrollTop = offset;
	}
	if (focused) $(focused)?.focus({preventScroll:true});
}
function overview() {
	detail = ordering = false;
	if (data) render();
	$(`tool-${selected}`)?.focus();
}
$('rows').onscroll = () => { if (!detail) scroll = $('rows').scrollTop; };
$('total').onclick = $('daily').onclick = $('all').onclick = () => api.open(detail ? selected : '');
$('budget').onclick = $('thresholds').onclick = () => api.open('budget');
const modes = $('modes');
function closeModes() {
	if (modes.hidden) return;
	modes.hidden = true;
	$('mode').setAttribute('aria-expanded','false');
	$('mode').focus({preventScroll:true});
}
for (const [index,item] of modes.querySelectorAll('button').entries()) {
	item.onclick = () => {
		closeModes();
		if (index !== data.mode) api.mode(index);
	};
	item.onkeydown = event => {
		let target;
		switch (event.key) {
			case 'ArrowLeft': target = item.previousElementSibling ?? modes.lastElementChild; break;
			case 'ArrowRight': target = item.nextElementSibling ?? modes.firstElementChild; break;
			case 'Home': target = modes.firstElementChild; break;
			case 'End': target = modes.lastElementChild; break;
			default: return;
		}
		event.preventDefault();
		target.focus({preventScroll:true});
	};
}
$('mode').onclick = () => {
	clearTimeout(hoverTimer);
	for (const item of modes.children) item.setAttribute('aria-pressed',String(item === modes.children[data.mode]));
	$('mode').setAttribute('aria-expanded','true');
	modes.hidden = false;
	modes.children[data.mode].focus({preventScroll:true});
};
window.addEventListener('blur', closeModes);
$('dock').onclick = () => api.dock();
$('restore').onclick = () => api.restore();
$('close').onclick = () => api.hide();
$('back').onclick = overview;
$('unit').onclick = () => {
	percent = !percent;
	localStorage.setItem('surfacePercent',percent?'1':'0');
	render();
};
$('order').onclick = () => {ordering = !ordering; render();};
window.onkeydown = e => {
	if (e.key !== 'Escape') return;
	if (!modes.hidden) closeModes();
	else if (direction || taskbarMode()) api.dropdown(false);
	else if (detail || ordering) overview();
	else api.hide();
};
// Chromium sends click even after a stationary hold. Only a short tap may
// activate a control, including the mode switch directly beside the title.
let press, blockClick = false;
document.addEventListener('pointerdown', e => {
	if (!e.isPrimary || e.button !== 0) return;
	blockClick = false;
	clearTimeout(hoverTimer);
	if (!data || data.quick) return;
	if (!modes.contains(e.target)) closeModes();
	const target = e.target.closest('button') || e.target;
	const movable = !data.layout.locked && (!taskbarMode() || data.trigger);
	press = {id:e.pointerId, x:e.screenX, y:e.screenY, at:e.timeStamp, movable};
	target.setPointerCapture(e.pointerId);
	if (movable) api.start();
});
document.addEventListener('pointermove', e => {
	// A re-shown window can retain :hover and receive a move without pointerenter.
	if (!press && !drawerInside && taskbarMode()) scheduleDropdown(true);
	if (press?.id !== e.pointerId) return;
	if (!blockClick && Math.max(Math.abs(e.screenX-press.x),Math.abs(e.screenY-press.y)) < 4) return;
	blockClick = true;
	if (press.movable) api.move();
});
function release(e) {
	if (press?.id !== e.pointerId) return;
	blockClick ||= e.type !== 'pointerup' || e.timeStamp-press.at >= 500;
	if (press.movable) api.end();
	press = null;
	if ((direction || taskbarMode()) && !root.matches(':hover')) scheduleDropdown(false);
}
for (const type of ['pointerup','pointercancel','lostpointercapture']) document.addEventListener(type,release);
document.addEventListener('click', e => {
	if (!blockClick || !e.detail) return;
	e.preventDefault();
	e.stopPropagation();
},true);
let request = 0, glassVersion = 0, visible = false, timer;
function setGlass(value) {
	if (document.body.dataset.glass !== value) document.body.dataset.glass = value;
}
api.onGlass(value => {
	glassVersion++;
	setGlass(value);
});
async function refresh() {
	if (!visible) return;
	const token = ++request;
	const version = glassVersion;
	try {
		const result = await api.read();
		if (token !== request) return;
		const {glass,...summary} = result;
		if (version === glassVersion) setGlass(glass ?? '');
		const key = JSON.stringify(summary);
		if (key === last) return;
		const first = !data;
		summary.tools = summary.tools.filter(row=>row.active || row.waiting || row.failed || row.unverified || row.count || row.errors || row.total > 0);
		data = summary;
		render();
		if (first && taskbarMode() && root.matches(':hover')) scheduleDropdown(true);
		last = key;
	} catch {
		if (token !== request) return;
		last = '';
		$('status').textContent = '读取失败，正在重试';
		if (!$('taskbar').hidden) {
			$('taskbar-tools').hidden = true;
			$('taskbar-today').hidden = $('taskbar-total').hidden = false;
			$('taskbar-total').textContent = '读取失败';
			$('taskbar-total').classList.add('warning');
			$('taskbar').title = $('status').textContent;
			$('taskbar').setAttribute('aria-label',$('taskbar').title);
		}
		if (!$('strip').hidden) {
			$('strip').textContent = '读取失败';
			$('strip').classList.add('warning');
			$('strip').title = $('status').textContent;
			$('strip').setAttribute('aria-label',$('strip').title);
		}
	}
}
// Resize and redraw from the current snapshot, independent of the next usage query.
api.onLayout(({glass,...layout}) => {
	glassVersion++;
	setGlass(glass ?? '');
	if (!data) return;
	Object.assign(data,layout);
	last = JSON.stringify(data);
	render();
});
api.onOverview(overview);
api.onRefresh(refresh);
api.onVisibility(next => {
	if (next === visible) return;
	visible = next;
	if (!visible) {
		clearTimeout(hoverTimer);
		drawerInside = false;
		clearInterval(timer);
		request++;
		return;
	}
	timer = setInterval(refresh,3000);
	void refresh();
});
