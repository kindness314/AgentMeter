const api = window.surface;
const $ = id => document.getElementById(id);
const footer = document.querySelector('footer');
const names = {omp:'omp',codex:'Codex',claude:'Claude',opencode:'OpenCode',gemini:'Gemini',cursor:'Cursor',antigravity:'Antigravity',pi:'Pi',dsh:'dsh'};
const compact = new Intl.NumberFormat('zh-CN',{notation:'compact',maximumFractionDigits:1});
const exact = n => n == null ? '未知' : n.toLocaleString('zh-CN');
const number = n => n == null ? '未知' : compact.format(n);
const health = r => `活跃 ${r.active} · 异常 ${r.failed}`;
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
		const node = $(id === 'tools' ? 'rows' : id);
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
	const detail = quick || mode === 2;
	const lines = [`${number(live?.perMinute)} Token/分`, `近5分 ${number(live?.five)}`, `近1小时 ${number(live?.hour)}`];
	if (live?.top) lines.push(`用量最高 ${names[live.top]}`);
	if (live?.count > live?.known) lines.push(`已知 ${live.known}/${live.count}`);
	for (const {currency,amount} of live?.costs ?? []) lines.push(`${currency} ${exact(amount)}`);
	rate.textContent = (detail ? lines : lines.slice(0,2)).join(' · ');
	rate.title = lines.join('\n');
	const warnings = live?.alerts ?? [];
	alerts.textContent = warnings.length ? warnings.join(' · ') : live ? '暂无实时提醒' : '暂无实时数据';
	alerts.className = warnings.length ? 'warning' : '';
	alerts.hidden ||= !warnings.length && metrics.some(id => id !== 'alerts' && (id !== 'budget' || budget));
}
const modeNames = ['紧凑','简洁','详细','极简'];
function renderStrip() {
	const {layout,live,budget,tools} = data;
	const metric = layout.metrics[0];
	const button = $('strip');
	const alerts = layout.metrics.includes('alerts') ? live?.alerts ?? [] : [];
	const details = [$('status').textContent,...alerts];
	if (budget?.warnings && layout.metrics.includes('budget')) details.push($('budget').title);
	button.classList.toggle('warning',details.some(Boolean));
	let label, detail, target = '';
	switch (metric) {
		case 'total': label = `${number(data.total)} Token`; detail = `今日已知 Token ${exact(data.total)}`; break;
		case 'rate': label = `${number(live?.perMinute)} Token/分`; detail = $('rate').title; break;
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
	const strip = !quick && mode === 3;
	document.body.className = quick ? 'quick' : ['tiny','standard','expanded','strip'][mode];
	$('restore').hidden = quick || !docked;
	document.querySelector('main').hidden = !quick && docked;
	const alert = data.layout.metrics.includes('alerts') && data.live?.alerts.length;
	$('restore').textContent = alert ? `提醒\n${alert}` : data.layout.metrics.includes('total') ? `今日\n${number(data.total)}` : '展开';
	$('restore').title = alert ? data.live.alerts.join('\n') : '展开浮窗';
	renderMetrics(current);
	if (!quick && docked) return;
	$('strip').hidden = !strip;
	$('metrics').hidden = $('status').hidden = strip;
	$('handle').textContent = strip ? '' : current ? names[selected] : quick ? '今日速览' : '今日用量';
	$('mode').hidden = $('dock').hidden = quick;
	$('mode').textContent = modeNames[mode];
	$('mode').title = `切换至${modeNames[(mode+1)%modeNames.length]}`;
	$('unit').hidden = !quick;
	$('unit').textContent = percent ? '切换为 Token' : '切换为占比';
	$('back').hidden = !detail;
	footer.hidden = !quick;
	$('order').hidden = detail || tools.length < 2;
	$('order').textContent = ordering ? '完成排序' : '调整顺序';
	$('total').textContent = `${usage(summary)}${quick && percent ? '' : ' Token'}`;
	$('total').title = `今日已知 Token ${exact(summary.total)}，打开完整统计`;
	$('health').textContent = health(summary);
	const warning = data.status === 'stopped' ? '采集已停止' : data.status === 'failed' ? '采集异常' : data.status === 'empty' ? '无可用来源' : data.status === 'scanning' ? '扫描中' : state(summary);
	const note = quick && percent ? (data.total ? '占今日已知用量' : '今日无正数用量，无法计算占比') : summary.known < summary.count ? `已知 ${summary.known}/${summary.count}` : '';
	$('status').textContent = [warning,note].filter(Boolean).join(' · ');
	if (strip) return renderStrip();
	const list = $('rows');
	if (list.hidden) return;
	const focused = list.contains(document.activeElement) ? document.activeElement.id : '';
	const offset = detail ? list.scrollTop : scroll;
	list.replaceChildren();
	if (current) {
		for (const [label,value] of [['主会话',current.sessions],['子会话',current.children],['类型未知的会话',current.unknown],['已知 Token',current.total],['输入',current.input],['输出',current.output],['错误事件',current.errors]]) {
			const line = element('div',label);
			line.append(element('b',exact(value)));
			list.append(line);
		}
	} else {
		if (!tools.length) list.append(element('div','今日暂无工具数据'));
		const ids = [...new Set([...order,...tools.map(t=>t.tool)])];
		const sorted = [...tools].sort((a,b)=>ids.indexOf(a.tool)-ids.indexOf(b.tool));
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
			button.title = `${label} · ${row.sessions} 主会话 · ${exact(row.total)} Token · ${health(row)} ${state(row)}`;
			button.append(element('b',label),element('span',`${row.sessions} 会话`),element('strong',usage(row)));
			if (!tiny && (quick || mode === 2 || state(row))) button.append(element('small',[state(row),health(row)].filter(Boolean).join(' · ')));
			if (quick && data.total && row.total != null) {
				const bar = element('progress','');
				bar.max = data.total;
				bar.value = row.total;
				bar.setAttribute('aria-label','占今日已知用量');
				button.append(bar);
			}
			line.append(button);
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
$('total').onclick = $('all').onclick = () => api.open(detail ? selected : '');
$('budget').onclick = () => api.open('budget');
$('mode').onclick = () => api.mode();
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
window.onkeydown = e => { if (e.key === 'Escape') detail || ordering ? overview() : api.hide(); };
const handle = $('handle');
handle.onpointerdown = e => {
	if (!data || data.quick || data.layout.locked || e.button !== 0) return;
	handle.setPointerCapture(e.pointerId);
	api.start();
};
handle.onpointermove = e => { if (handle.hasPointerCapture(e.pointerId)) api.move(); };
handle.onlostpointercapture = () => api.end();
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
api.onOverview(overview);
api.onRefresh(refresh);
api.onVisibility(next => {
	if (next === visible) return;
	visible = next;
	if (!visible) {
		clearInterval(timer);
		request++;
		return;
	}
	timer = setInterval(refresh,3000);
	void refresh();
});
