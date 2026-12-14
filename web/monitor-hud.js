import { formatTokens } from './token-format.js';
import { spendText } from './amount.js';

const api = window.surface;
const $ = id => document.getElementById(id);
const footer = document.querySelector('footer');
const names = {omp:'omp',codex:'Codex',claude:'Claude',opencode:'OpenCode',gemini:'Gemini',cursor:'Cursor',antigravity:'Antigravity',pi:'Pi',dsh:'dsh'};
const exact = n => n == null ? '未知' : n.toLocaleString('zh-CN');
const number = n => n == null ? '未知' : formatTokens(n);
const health = r => `活跃 ${r.active} · 异常 ${r.failed}`;
const waitingTools = new Set(['omp','pi','claude','codex','opencode','dsh']);
function waitingTitle(tools) {
	return tools.filter(row=>row.waiting).map(row=>`${names[row.tool]} ${row.waiting}`).join(' · ');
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
function usage(row) {
	if (!data.quick || !percent) return number(row.total);
	if (row.total == null) return '未知';
	if (!data.total) return '—';
	return `${+(100*row.total/data.total).toFixed(1)}%`;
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
	const percent = 100 * spent / limit;
	const rounded = +percent.toFixed(1);
	let usage = known ? `${rounded}%` : '';
	if (rounded === 100 && remaining) usage = remaining < 0 ? '>100%' : '<100%';
	const amount = known ? Number(Math.abs(remaining).toPrecision(5)).toString() : '';
	const state = !known || warnings ? label : '剩余';
	const detail = warnings && remaining > 0 ? ` · 余 ${amount}` : remaining === 0 || !known ? '' : ` ${amount}`;
	$('spent').textContent = `本月 ${currency} ${usage}`;
	$('remaining').textContent = `${state}${detail}${warnings > 1 ? ` (+${warnings - 1})` : ''}`;
	button.className = warnings ? 'warning' : '';
	button.title = [`本月全部工具 · ${currency} · ${label}`, known ? `已用 ${spent} / ${limit}，剩余 ${remaining}` : `限额 ${limit}`,
		estimated ? `含估算 ${estimated}` : '', unpriced ? `另有 ${exact(unpriced)} 条未计价` : '',
		warnings > 1 ? `${warnings} 个币种有提醒` : '', '点击查看全部预算'].filter(Boolean).join('\n');
}
function renderMetrics(current) {
	const {live,quick,layout,mode,budget} = data;
	const {metrics,fontSize,opacity,locked} = layout;
	document.body.style.fontSize = `${fontSize}px`;
	document.body.style.opacity = opacity / 100;
	$('handle').title = quick ? '本地时间' : locked ? '已锁定拖动' : '按住拖动，靠近左右边缘停靠';
	$('handle').dataset.locked = String(locked);
	for (const id of ['total','health','rate','alerts','budget','tools']) {
		const node = $(id === 'tools' ? 'rows' : id === 'total' ? 'today' : id);
		const index = metrics.indexOf(id);
		node.hidden = index < 0;
		node.style.order = index;
	}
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
	const detail = quick || mode === 2 || !!direction;
	const outputOnly = live?.speed == null && live?.fiveOutput != null;
	const outputLabel = outputOnly ? '5分输出' : '输出/秒';
	const tooltip = [outputOnly ? `近5分已知输出 ${exact(live.fiveOutput)} Token，缺少有效请求耗时` : live?.speed == null ? '近5分暂无输出记录' : `近5分平均输出 ${exact(live.speed)} Token/秒`,
		`平均消耗 ${exact(live?.perMinute)} Token/分`, `近5分 ${exact(live?.five)}`,
		`近1小时 ${exact(live?.hour)}`, `近24小时 ${exact(live?.day)}`];
	const text = [];
	function addDetail(line) {
		if (detail) text.push(line);
		tooltip.push(line);
	}
	if (live?.top) addDetail(`近5分最高 ${names[live.top]}`);
	if (live?.count > live?.known) addDetail(`近1小时已知 ${live.known}/${live.count}`);
	for (const {currency,amount} of live?.costs ?? []) tooltip.push(`近1小时费用（含估算）${currency} ${amount}`);
	if (mode === 0 && !quick) {
		const output = outputOnly ? `5分输出 ${number(live.fiveOutput)}` : `输出 ${number(live?.speed)} Token/秒`;
		rate.textContent = `${output} · 近5分 ${number(live?.five)}`;
	} else {
		rate.replaceChildren();
		for (const [label,value] of [[outputLabel,live?.speed ?? live?.fiveOutput],['近5分',live?.five],['近1小时',live?.hour],['近24小时',live?.day]]) {
			const day = label === '近24小时';
			const metric = day ? element('button','',()=>api.open('24h')) : element('div','');
			if (day) {
				metric.id = 'rolling';
				metric.title = `打开近 24 小时趋势 · ${exact(value)} Token`;
			}
			metric.append(element('small',label),element('b',formatTokens(value)));
			if (label === outputLabel) metric.title = tooltip[0];
			rate.append(metric);
		}
		if (text.length) rate.append(element('small',text.join(' · ')));
	}
	rate.title = tooltip.join('\n');
	const warnings = live?.alerts ?? [];
	alerts.textContent = warnings.length ? warnings.join(' · ') : live ? '暂无实时提醒' : '暂无实时数据';
	alerts.className = warnings.length ? 'warning' : '';
	alerts.hidden ||= !warnings.length && metrics.some(id => id !== 'alerts' && (id !== 'budget' || budget));
}
function labelIcon(button, label, alternate = false) {
	button.title = label;
	button.setAttribute('aria-label',label);
	button.classList.toggle('alternate',alternate);
}
for (const button of document.querySelectorAll('.hud-icon[title]')) labelIcon(button,button.title);
const canHover = () => data?.mode === 4 && !data.quick && !data.docked;
let direction = '', hoverTimer;
function scheduleDropdown(expand) {
	clearTimeout(hoverTimer);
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
const shortNames = {omp:'omp',codex:'CX',claude:'CC',opencode:'OC',pi:'Pi',dsh:'dsh'};
function renderQueue(current,strip,tiny,sorted) {
	const queue = $('queue'), mini = $('strip-tools');
	const pending = sorted.filter(row=>row.waiting || (!strip && !tiny && data.layout.metrics.includes('tools') && waitingTools.has(row.tool)));
	const uncertain = (current || data).unverified;
	const focus = document.activeElement.id;
	queue.replaceChildren();
	mini.replaceChildren();
	if (!current && !ordering) for (const row of pending) {
		const label = (strip && pending.length > 2) || (tiny && pending.length >= 4) ? shortNames[row.tool] : names[row.tool];
		const button = element('button',`${label} `,()=>api.open(`waiting:${row.tool}`));
		button.append(element('b',!row.waiting && state(row) ? '—' : number(row.waiting)));
		button.id = `queue-${row.tool}`;
		button.disabled = !row.waiting;
		button.title = `${names[row.tool]} ` + (row.waiting ? `待处理 ${exact(row.waiting)}，点击查看全部日期` : state(row) || '未发现待处理记录');
		button.setAttribute('aria-label',button.title);
		(strip ? mini : queue).append(button);
	}
	if (uncertain) {
		const button = element('button',`${strip && pending.length ? '?' : '待核实'} ${uncertain}`,()=>api.open(current ? `unverified:${current.tool}` : 'unverified'));
		button.id = 'unverified';
		button.title = '查看来源失联或长时间没有新状态的会话';
		button.setAttribute('aria-label',`待核实 ${uncertain}`);
		(strip ? mini : queue).append(button);
	}
	mini.hidden = !mini.childElementCount;
	queue.hidden = !queue.childElementCount;
	const group = strip ? mini : queue;
	const count = group.childElementCount;
	if (count) {
		const columns = strip || count > 4 ? Math.ceil(count/2) : count;
		group.style.gridTemplateColumns = `repeat(${columns},minmax(0,1fr))`;
	}
	if (focus && (focus.startsWith('queue-') || focus === 'unverified')) $(focus)?.focus({preventScroll:true});
}
function renderStrip() {
	const {layout,live,budget,tools} = data;
	const metric = layout.metrics[0];
	const button = $('strip');
	if (data.waiting || data.unverified) {
		const pending = tools.filter(row=>row.waiting);
		button.hidden = !data.waiting;
		button.textContent = pending.length > 2 ? `共${data.waiting}` : `待处理 ${data.waiting}`;
		button.classList.add('warning');
		button.title = `${waitingTitle(pending)}，查看待处理会话`;
		button.setAttribute('aria-label',button.title);
		button.onclick = () => api.open('waiting');
		return;
	}
	const alerts = layout.metrics.includes('alerts') ? live?.alerts ?? [] : [];
	const details = [$('status').textContent,...alerts];
	if (budget?.warnings && layout.metrics.includes('budget')) details.push($('budget').title);
	button.classList.toggle('warning',details.some(Boolean));
	let label, detail, target = '';
	switch (metric) {
		case 'total': label = `${number(data.total)} Token`; detail = `今日已知 Token ${exact(data.total)}`; break;
		case 'rate': label = live?.speed == null && live?.fiveOutput != null ? `5分输出 ${number(live.fiveOutput)}` : `${number(live?.speed)} Token/秒`; detail = $('rate').title; break;
		case 'health': label = health(data); break;
		case 'alerts': label = alerts.length ? `${alerts.length} 条实时提醒` : $('alerts').textContent; break;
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
	button.title = [detail ?? label,...details,target === 'budget' ? '查看预算' : '打开完整统计'].filter(Boolean).join('\n');
	button.setAttribute('aria-label',button.title);
	button.onclick = () => api.open(target);
}
function render() {
	const {quick,mode,docked,tools} = data;
	const current = detail && tools.find(t => t.tool === selected);
	if (!current) detail = false;
	const summary = current || data;
	const tiny = !quick && mode === 0;
	const hover = canHover();
	const strip = !quick && (mode === 3 || (hover && !direction));
	document.body.className = quick ? 'quick' : strip ? 'strip' : hover ? 'expanded' : ['tiny','standard','expanded'][mode];
	if (hover) document.body.dataset.hover = direction || 'closed';
	else delete document.body.dataset.hover;
	$('restore').hidden = quick || !docked;
	document.querySelector('main').hidden = !quick && docked;
	const alert = data.layout.metrics.includes('alerts') && data.live?.alerts.length;
	const showTotal = data.layout.metrics.includes('total');
	$('restore').textContent = alert ? `提醒\n${alert}` : showTotal ? `今日\n${number(data.total)}` : '展开';
	$('restore').title = alert ? data.live.alerts.join('\n') : showTotal ? `今日已知 Token ${exact(data.total)}，展开浮窗` : '展开浮窗';
	$('restore').classList.toggle('pending',data.waiting > 0);
	if (data.waiting) {
		$('restore').textContent = `待处理\n${data.waiting}`;
		$('restore').title = `${waitingTitle(tools)}，展开浮窗`;
	}
	const waiting = $('waiting');
	waiting.disabled = !summary.waiting;
	waiting.textContent = `待处理 ${number(summary.waiting)}`;
	waiting.title = summary.waiting ? `${waitingTitle(current ? [current] : tools)}，查看全部未处理会话（含跨日）` : '当前没有已确认的待处理会话';
	const sorted = current ? [current] : [...tools];
	const ids = order.length ? [...new Set([...order,...tools.map(t=>t.tool)])] : [];
	if (order.length) sorted.sort((a,b)=>ids.indexOf(a.tool)-ids.indexOf(b.tool));
	else sorted.sort((a,b)=>b.waiting-a.waiting || (b.total ?? -1)-(a.total ?? -1));
	renderQueue(current,strip,tiny,sorted);
	waiting.hidden = strip || (!summary.waiting && !$('queue').querySelector('[id^="queue-"]'));
	waiting.onclick = () => api.open(current ? `waiting:${current.tool}` : 'waiting');
	renderMetrics(current);
	if (!quick && docked) return;
	$('strip').hidden = !strip;
	$('metrics').hidden = $('status').hidden = strip;
	$('handle').textContent = strip ? '' : current ? names[selected] : data.carried ? `含跨日 ${number(data.carried)}` : quick ? '今日速览' : '今日用量';
	$('mode').hidden = $('dock').hidden = quick;
	$('unit').hidden = !quick;
	$('back').hidden = !detail;
	footer.hidden = !quick;
	if (quick) {
		labelIcon($('close'),'关闭速览');
		labelIcon($('unit'),percent ? '切换为 Token' : '切换为占比',percent);
		$('order').hidden = detail || tools.length < 2;
		labelIcon($('order'),ordering ? '完成排序' : '调整顺序',ordering);
	} else labelIcon($('mode'),`切换浮窗模式，当前为${modes.children[mode].title}`);
	$('total').textContent = usage(summary);
	if (!quick || !percent) $('total').append(element('span',' Token'));
	$('total').title = `今日已知 Token ${exact(summary.total)}，打开完整统计`;
	const daily = $('daily');
	daily.hidden = !!current || tiny || !data.daily;
	if (!daily.hidden) {
		const {costs,unpriced,subscriptions} = data.daily;
		daily.textContent = spendText(costs,unpriced,subscriptions,true);
		daily.title = ['今日费用 · 点击查看计价明细',...costs.map(c=>`${c.currency} ${c.spent}（估算 ${c.estimated}）`),
			unpriced ? `${unpriced} 条未计价` : '',subscriptions ? `不含 ${subscriptions} 条订阅等价` : ''].filter(Boolean).join('\n');
	}
	const status = $('sessions');
	status.replaceChildren(element('span',`今日 ${number(summary.requests)} 次请求 · ${summary.sessionCount} 会话`),
		element('b',`运行中 ${summary.active}`));
	const failed = $('failed');
	failed.hidden = !summary.failed;
	failed.textContent = `异常 ${number(summary.failed)}`;
	failed.title = `查看今日异常会话 ${exact(summary.failed)} 个`;
	failed.onclick = () => api.open(current ? `failed:${current.tool}` : 'failed');
	status.title = '今日未退出会话，包括状态未知的会话。点击查看今日会话明细';
	status.disabled = !!current;
	status.classList.toggle('active',summary.active > 0);
	const warning = data.status === 'stopped' ? '采集已停止' : data.status === 'failed' ? '采集异常' : data.status === 'empty' ? '无可用来源' : data.status === 'scanning' ? '扫描中' : state(summary);
	const note = quick && percent ? (data.total ? '占今日已知用量' : '今日无正数用量，无法计算占比') : summary.known < summary.count ? `已知 ${summary.known}/${summary.count}` : '';
	$('status').textContent = [warning,note].filter(Boolean).join(' · ');
	if (strip) {
		renderStrip();
		if (hover && !$('strip').hidden) {
			const trigger = $('strip');
			trigger.title = `${trigger.textContent}，悬停或点击展开明细`;
			trigger.setAttribute('aria-label',trigger.title);
			trigger.onclick = () => api.dropdown(true);
		}
		return;
	}
	const list = $('rows');
	if (list.hidden) return;
	const focused = list.contains(document.activeElement) ? document.activeElement.id : '';
	const offset = detail ? list.scrollTop : scroll;
	list.replaceChildren();
	if (current) {
		for (const [label,value] of [['会话总数',current.sessionCount],['主会话',current.sessions],['子会话',current.children],['类型未知的会话',current.unknown],['已知 Token',current.total],['输入',current.input],['输出',current.output],['错误事件',current.errors]]) {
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
			button.title = `${label} · 主会话 ${row.sessions} · 子任务 ${row.children} · 类型未知 ${row.unknown} · ${exact(row.total)} Token · ${health(row)} ${state(row)}`;
			const share = data.total && row.total != null ? `${+(100*row.total/data.total).toFixed(1)}%` : '—';
			const sessions = element('span',`${number(row.sessionCount)} 会话`);
			sessions.title = `今日未退出会话 ${exact(row.sessionCount)}`;
			button.append(element('b',label),sessions);
			if (!tiny && !quick) {
				const ratio = element('span',share);
				ratio.className = 'share';
				button.append(ratio);
			}
			button.append(element('strong',usage(row)));
			button.title += `\n占今日已知 Token ${share} · ${quick ? '查看工具明细' : '打开该工具的今日统计'}`;
			if (!tiny && state(row)) button.append(element('small',state(row)));
			if ((quick || !tiny) && data.total && row.total != null) {
				const bar = element('progress','');
				bar.max = data.total;
				bar.value = row.total;
				bar.setAttribute('aria-label','占今日已知用量');
				button.append(bar);
			}
			line.append(button);
			if (!ordering && (quick || mode === 2 || hover)) {
				const states = element('div','');
				states.className = 'tool-states';
				for (const [key,text] of [['active','运行中'],['failed','异常'],['unverified','待核实']]) {
					if (key === 'unverified' && !row[key]) continue;
					const link = element('button',`${text} ${row[key]}`,()=>api.open(`${key}:${tool}`));
					link.id = `${key}-${tool}`;
					link.disabled = !row[key];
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
				});
				arrow.id = `${tool}-${shift}`;
				arrow.title = `${shift<0?'上移':'下移'} ${label}`;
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
$('sessions').onclick = () => api.open('sessions');
$('budget').onclick = () => api.open('budget');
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
	else if (direction) api.dropdown(false);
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
	const movable = !data.layout.locked && !data.docked;
	press = {id:e.pointerId, x:e.screenX, y:e.screenY, at:e.timeStamp, movable};
	target.setPointerCapture(e.pointerId);
	if (movable) api.start();
});
document.addEventListener('pointermove', e => {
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
	if (direction && !root.matches(':hover')) scheduleDropdown(false);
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
		data = summary;
		render();
		last = key;
	} catch {
		if (token !== request) return;
		last = '';
		$('status').textContent = '读取失败，正在重试';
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
		clearInterval(timer);
		request++;
		return;
	}
	timer = setInterval(refresh,3000);
	void refresh();
});
