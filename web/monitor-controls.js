import { button, display, el, time } from './monitor-panel.js';

const {monitor} = window;
const byId = id => document.getElementById(id);
const keys = ['monitorPeriod', 'monitorBudget', 'monitorPrices', 'monitorDashboard'];
const dashboardKey = 'monitorDashboard';
const widgets = { live:'实时用量', summary:'用量总计', activity:'会话状态', budget:'预算与提醒', trend:'Token 趋势', groups:'分组明细', costs:'用量与费用' };
const standard = ['live','summary','activity','budget','trend','groups'];
const metrics = {total:'今日 Token',health:'会话状态',rate:'实时速率',alerts:'实时提醒',budget:'月度预算',tools:'工具明细'};
const types = {auto:'自动', manual:'手动', upgrade:'升级前', restore:'恢复前'};
const size = bytes => `${(bytes / 1048576).toLocaleString('zh-CN',{maximumFractionDigits:3})} MiB`;

export async function restorePreferences() {
	const restored = await monitor.restored();
	if (!restored) return;
	for (const key of keys) {
		if (!Object.hasOwn(restored,key)) continue;
		if (restored[key] === null) localStorage.removeItem(key);
		else localStorage.setItem(key, restored[key]);
	}
}
export function syncPreferences() {
	return monitor.preferences(Object.fromEntries(keys.map(key => [key, localStorage.getItem(key)])));
}

function orderList(list, labels, enabled) {
	list.replaceChildren();
	for (const id of new Set([...enabled,...Object.keys(labels)])) {
		const input = el('input');
		input.type = 'checkbox';
		input.value = id;
		input.checked = enabled.includes(id);
		const row = el('div','line',el('label','',input,labels[id]));
		for (const up of [true,false]) {
			const move = button(up ? '上移' : '下移', () => {
				if (up) row.previousElementSibling?.before(row);
				else row.nextElementSibling?.after(row);
				move.focus();
			},'plain');
			move.type = 'button';
			move.setAttribute('aria-label',`${move.textContent}${labels[id]}`);
			row.append(move);
		}
		list.append(row);
	}
}

export function setupDashboard(changed) {
	const dialog = byId('dashboard-dialog'), list = byId('dashboard-items'), error = byId('dashboard-error');
	let selected = standard;
	try {
		const stored = JSON.parse(localStorage.getItem(dashboardKey));
		if (Array.isArray(stored) && stored.length && new Set(stored).size === stored.length &&
			stored.every(id => typeof id === 'string' && Object.hasOwn(widgets,id))) selected = stored;
	} catch { /* Keep the original setting until the user saves a new layout. */ }
	function fill(keys) {
		error.textContent = '';
		orderList(list,widgets,keys);
	}
	byId('default-dashboard').onclick = () => fill(standard);
	byId('cancel-dashboard').onclick = () => dialog.close();
	byId('save-dashboard').onclick = () => {
		const next = Array.from(list.querySelectorAll('input:checked'), input => input.value);
		if (!next.length) { error.textContent = '请至少选择一个栏目。'; return; }
		try { localStorage.setItem(dashboardKey, JSON.stringify(next)); }
		catch { error.textContent = '无法保存概览布局，请检查本机存储空间。'; return; }
		selected = next;
		dialog.close();
		changed();
	};
	return { get items() { return selected; }, edit() { fill(selected); dialog.showModal(); } };
}

export const liveSection = byId('live');
let lastLive;
export function showLive(live, active) {
	const section = liveSection;
	section.hidden = !active || !live;
	if (section.hidden) return;
	const signature = JSON.stringify(live);
	if (signature === lastLive) return;
	lastLive = signature;
	const value = (label, n) => el('div','',el('dt','',label),el('dd','',n?.toLocaleString('zh-CN') ?? '—'));
	const line = el('dl','live-values',value('近 5 分钟 Token',live.five),value('平均 Token / 分',live.perMinute),
		value('近 1 小时 Token',live.hour),value('近 5 分钟用量最高的工具',live.top ? display('tool',live.top) : null));
	const costs = live.costs.map(c => `${c.currency} ${c.amount.toLocaleString('zh-CN',{maximumFractionDigits:12})}`).join(' · ');
	section.replaceChildren(el('div','line',el('h2','','实时用量'),el('span','muted','全部工具 · 按最近 5 分钟取平均')),line,
		el('p','muted',`近 1 小时已知 Token ${live.known} / ${live.count} 条`,
		costs ? ` · 费用含估算 ${costs}（${live.priced} / ${live.count} 条）` : ' · 无可计费用量'));
	if (live.alerts.length) section.append(el('p','warning',live.alerts.join(' · ')));
}

export function healthReport(sources) {
	// Only controlled labels and counters. Source paths, instance IDs and events stay local.
	return JSON.stringify(sources.map(({tool,status,error,scope,checkedAt,lastSuccess,filesRead,filesSkipped,filesFailed,duplicateFiles}) =>
		({tool,status,error,scope,checkedAt,lastSuccess,filesRead,filesSkipped,filesFailed,duplicateFiles})), null, 2);
}

export function setupControls(runAction, notify) {
	const layout = byId('layout-dialog'), list = byId('hud-metrics');
	byId('cancel-layout').onclick = () => layout.close();
	byId('edit-layout').onclick = () => runAction(async () => {
		const config = await monitor.layout();
		byId('hud-display').replaceChildren(...config.displays.map(({label,id}) => new Option(label, id, false, id === config.display)));
		byId('hud-mode').value = config.mode;
		byId('hud-size').value = config.fontSize;
		byId('hud-opacity').value = config.opacity;
		byId('hud-lock').checked = config.locked;
		byId('layout-error').textContent = '';
		orderList(list,metrics,config.metrics);
		layout.showModal();
	});
	byId('layout-form').onsubmit = event => {
		event.preventDefault();
		const selected = Array.from(list.querySelectorAll('input:checked'),input => input.value);
		const error = byId('layout-error');
		if (!selected.length) { error.textContent = '请至少选择一项内容。'; return; }
		void runAction(async () => {
			try {
				await monitor.configureLayout({metrics:selected,display:Number(byId('hud-display').value),locked:byId('hud-lock').checked,
					mode:Number(byId('hud-mode').value),fontSize:byId('hud-size').valueAsNumber,opacity:byId('hud-opacity').valueAsNumber});
				layout.close();
				notify('已保存浮窗布局');
			} catch { error.textContent = '无法保存布局，请重新打开并检查显示器与设置。'; }
		});
	};

	const dialog = byId('backup-dialog'), status = byId('backup-status'), message = byId('backup-result');
	let generation = 0;
	async function load(open = false) {
		const request = ++generation;
		const data = await monitor.backups();
		if (request !== generation) return;
		if (!data) { status.textContent = '备份信息不可用，请检查采集状态和存储权限。'; return; }
		const {root,items,scheduled,autoFailed} = data;
		status.textContent = `历史库 ${size(data.size)} · ${items.length} 份备份` + (items.length ? ` · 最近备份 ${time(items[0].createdAt)}` : '')
			+ (autoFailed ? ' · 自动备份失败，请检查磁盘空间和权限' : '') + (scheduled ? ' · 下次启动将恢复备份' : '');
		status.classList.toggle('warning',!!scheduled || autoFailed);
		if (!open && !dialog.open) return;
		byId('backup-directory').textContent = root;
		const pending = byId('backup-pending');
		pending.replaceChildren();
		if (scheduled) pending.append(el('span','warning','请从托盘退出后重新启动以应用恢复。'), button('取消恢复', () => runAction(async () => {
			message.textContent = await monitor.cancelRestore() ? '已取消恢复' : '未能取消，请检查采集状态。';
			await load();
		})));
		const rows = byId('backup-list');
		rows.replaceChildren();
		if (!items.length) rows.append('还没有备份。');
		for (const item of items) {
			const label = `${types[item.kind]} · ${time(item.createdAt)}`;
			const info = el('div','readout',label,el('p','muted',`${item.count.toLocaleString()} 条事件 · ${size(item.size)}`));
			const check = button('校验', () => runAction(async () => {
				message.textContent = '正在核对文件和数据库…';
				message.textContent = await monitor.verify(item.id) ? `${label} 校验通过` : '校验失败，请勿使用这份备份。';
			}));
			const restore = button('恢复', () => runAction(async () => {
				if (restore.textContent === '恢复') {
					for (const action of rows.querySelectorAll('[data-restore]')) action.textContent = '恢复';
					if (!await monitor.verify(item.id)) { message.textContent = '校验失败，无法恢复。'; return; }
					restore.textContent = '确认恢复';
					message.textContent = `将恢复 ${label} 的 ${item.count.toLocaleString()} 条事件和设置。再次点击确认，关闭窗口可放弃。`;
					return;
				}
				message.textContent = await monitor.restore(item.id) ? `已安排恢复 ${label}` : '未能安排恢复，当前数据未替换。';
				await load();
			}));
			restore.dataset.restore = item.id;
			rows.append(el('div','line',info,check,scheduled ? item.id === scheduled ? '等待恢复' : '' : restore));
		}
		if (open && !dialog.open) { message.textContent = ''; dialog.showModal(); }
	}
	byId('create-backup').onclick = () => runAction(async () => {
		status.textContent = '正在备份并校验…';
		const saved = await syncPreferences() && await monitor.backup();
		await load();
		notify(saved ? `已备份 ${saved.count.toLocaleString()} 条事件` : '未能备份，请检查设置、磁盘空间和权限。');
	});
	byId('show-backups').onclick = () => runAction(() => load(true));
	byId('close-backups').onclick = () => dialog.close();
	return () => load().catch(() => { status.textContent = '无法读取本地备份。'; });
}
