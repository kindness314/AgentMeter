import { button, display, el, outputSpeed, time } from './monitor-panel.js';
import { tokenValue } from './token-format.js';
import { shortAmount } from './amount.js';

const {monitor} = window;
const byId = id => document.getElementById(id);
const keys = ['monitorPeriod', 'monitorBudget', 'monitorPrices', 'monitorDashboard'];
const dashboardKey = 'monitorDashboard';
const widgets = { live:'实时用量', summary:'用量总计', activity:'会话状态', budget:'预算与提醒', trend:'Token 趋势', groups:'分组明细', costs:'用量与费用' };
const standard = ['summary','live','activity','budget','trend','groups'];
const metrics = {total:'今日 Token 与费用',health:'请求与会话状态',rate:'实时速率',alerts:'实时提醒',budget:'月度预算',tools:'工具明细'};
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

export function formWarning(id, message) {
	const warning = byId(id);
	warning.textContent = message;
	warning.scrollIntoView({ block: 'nearest' });
}

function orderList(list, labels, enabled, error) {
	function updateMoves() {
		for (const row of list.children) {
			const [up, down] = row.querySelectorAll('button');
			up.disabled = !row.previousElementSibling;
			down.disabled = !row.nextElementSibling;
		}
	}
	list.onchange = () => { error.textContent = ''; };
	list.replaceChildren();
	for (const id of new Set([...enabled,...Object.keys(labels)])) {
		const input = el('input');
		input.type = 'checkbox';
		input.value = id;
		input.checked = enabled.includes(id);
		const row = el('div','line',el('label','',input,labels[id]));
		for (const up of [true,false]) {
			const move = button(up ? '上移' : '下移', () => {
				if (up) row.previousElementSibling.before(row);
				else row.nextElementSibling.after(row);
				updateMoves();
				(move.disabled ? row.querySelector('button:enabled') : move).focus();
			},'plain');
			move.type = 'button';
			move.setAttribute('aria-label',`${move.textContent}${labels[id]}`);
			row.append(move);
		}
		list.append(row);
	}
	updateMoves();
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
		orderList(list,widgets,keys,error);
	}
	byId('default-dashboard').onclick = () => fill(standard);
	byId('cancel-dashboard').onclick = () => dialog.close();
	byId('save-dashboard').onclick = () => {
		const next = Array.from(list.querySelectorAll('input:checked'), input => input.value);
		if (!next.length) return formWarning('dashboard-error', '请至少选择一个栏目。');
		try { localStorage.setItem(dashboardKey, JSON.stringify(next)); }
		catch { return formWarning('dashboard-error', '无法保存概览布局，请检查本机存储空间。'); }
		selected = next;
		dialog.close();
		changed();
	};
	return { get items() { return selected; }, edit() { fill(selected); dialog.showModal(); } };
}

export const liveSection = byId('live');
let lastLive, lastWindows;
const usageWindows = byId('usage-windows');
const windowLength = minutes => minutes % 1440 === 0 ? `${minutes / 1440} 天` : minutes % 60 === 0 ? `${minutes / 60} 小时` : `${minutes} 分钟`;
const remaining = (end, now) => {
	const minutes = Math.ceil((end - now) / 60000);
	return minutes < 60 ? `${minutes} 分钟` : `${Math.floor(minutes/60)} 小时 ${minutes%60} 分钟`;
};
function costText(costs, factor = 1) {
	const label = el('span','',costs.map(c => `${c.currency}\u00a0${shortAmount(c.amount * factor)}`).join(' · '));
	label.title = costs.map(c => `${c.currency} ${c.amount * factor}`).join(' · ');
	return label;
}
function showWindows(quotas, blocks) {
	const now = Date.now();
	const signature = JSON.stringify([quotas,blocks,Math.floor(now/60000)]);
	if (signature === lastWindows) return;
	lastWindows = signature;
	usageWindows.replaceChildren();
	for (const {instance,limitId,time:observed,primary,secondary} of quotas) {
		const name = ['Codex', instance === 'default' ? '' : instance, limitId === 'codex' ? '' : limitId].filter(Boolean).join(' · ');
		const source = el('div','quota-source',el('strong','',`${name} 额度`),el('span','muted',`日志快照 ${time(observed)}`));
		for (const window of [primary,secondary]) {
			if (!window || window.resetAt <= now) continue;
			const label = windowLength(window.windowMinutes);
			const used = `${label}已用 ${window.usedPercent}%`;
			const bar = el('progress');
			bar.max = 100;
			bar.value = Math.min(100,window.usedPercent);
			bar.setAttribute('aria-valuetext',used);
			bar.setAttribute('aria-label',`${name} ${used}`);
			source.append(el('div','quota-row',el('span',window.usedPercent >= 100 ? 'warning' : '',used),bar,
				el('span','muted',`${time(window.resetAt)} 重置 · 剩 ${remaining(window.resetAt,now)}`)));
		}
		if (source.childElementCount > 2) usageWindows.append(source);
	}
	for (const block of blocks) {
		const {instance,from,to,known,count,total,costs,priced} = block;
		if (now < from || now >= to) continue;
		const name = instance === 'default' ? 'Claude Code' : `Claude Code · ${instance}`;
		const source = el('div','block-source',el('strong','',`${name} · 5 小时用量估算`),
			el('span','muted',`${time(from)} 起 · ${remaining(to,now)} 后结束`));
		const usage = el('p','',`已知用量（${known}/${count} 条） `,tokenValue(total),' Token');
		if (priced) usage.append(` · ${priced < count ? '部分' : ''}费用（含估算） `,costText(costs));
		source.append(usage);
		const minutes = (now - from)/60000;
		if (minutes >= 1 && known === count) {
			const factor = (to-from)/(now-from);
			const pace = el('p','muted','按当前均速 ',tokenValue(total/minutes),' Token/分，预计本段共 ',tokenValue(Math.round(total*factor)),' Token');
			if (priced === count) pace.append(' · 预计费用 ',costText(costs,factor));
			source.append(pace);
		}
		usageWindows.append(source);
	}
	usageWindows.hidden = !usageWindows.childElementCount;
}
export function showLive(live, active, quotas = []) {
	const section = liveSection;
	section.hidden = !active || !live;
	if (section.hidden) {
		usageWindows.hidden = true;
		lastWindows = undefined;
		return;
	}
	showWindows(quotas, live.blocks ?? []);
	const signature = JSON.stringify(live);
	if (signature === lastLive) return;
	lastLive = signature;
	if (!live.count && live.day == null && !live.alerts.length) {
		section.replaceChildren(el('div','line',el('h2','','实时用量'),el('span','muted','全部工具 · 近 24 小时暂无已知用量，不随筛选变化')));
		return;
	}
	const value = (label, content) => el('div','',el('dt','',label),el('dd','',content));
	const day = el('button','live-day',tokenValue(live.day));
	day.dataset.period = '24h';
	day.title = '查看近 24 小时用量趋势';
	day.setAttribute('aria-label', `查看近 24 小时用量趋势，${live.day == null ? '暂无已知用量' : live.day.toLocaleString('zh-CN') + ' Token'}`);
	const output = value('近 5 分钟输出量',live.fiveOutput == null ? '未记录' : tokenValue(live.fiveOutput));
	output.querySelector('dd').id = 'live-output';
	const rate = value('近 5 分钟输出 Token/s',outputSpeed(live.speed,live.fiveOutput));
	rate.querySelector('dd').id = 'live-speed';
	rate.title = live.speed == null ? '近 5 分钟缺少有效输出耗时' : '近 5 分钟有耗时的请求，按输出总量除以对应总秒数计算';
	const line = el('dl','live-values',value('近 24 小时',day),value('近 1 小时',tokenValue(live.hour)),
		value('近 5 分钟',tokenValue(live.five)),value('近 5 分钟用量最高',live.top ? display('tool',live.top) : '—'),output,rate);
	const pace = el('p','muted','近 5 分钟平均消耗 ',tokenValue(live.perMinute),' Token/分');
	if (live.five != null) pace.title = `按完整 300 秒计算，平均 ${live.five/300} Token/秒`;
	section.replaceChildren(el('div','line',el('h2','','实时用量'),el('span','muted','全部工具 · Token · 不随筛选变化')),line,pace,
		el('p','muted',`近 1 小时总量已知 ${live.known} / ${live.count} 条`,el('span','live-priced',`已计价 ${live.priced} / ${live.count} 条`)),
		live.costs.length ? el('p','muted',`近 1 小时${live.priced < live.count ? '部分' : ''}费用 `,costText(live.costs),'（含估算）') : el('p','muted','近 1 小时暂无计价'));
	if (live.alerts.length) section.append(el('p','warning',live.alerts.join(' · ')));
}

export function healthReport(sources) {
	// Only controlled labels and counters. Source paths, instance IDs and events stay local.
	return JSON.stringify(sources.map(({tool,status,error,scope,checkedAt,lastSuccess,filesRead,filesSkipped,filesFailed,duplicateFiles}) =>
		({tool,status,error,scope,checkedAt,lastSuccess,filesRead,filesSkipped,filesFailed,duplicateFiles})), null, 2);
}

export function setupControls(runAction, notify) {
	const layout = byId('layout-dialog'), list = byId('hud-metrics');
	const mode = byId('hud-mode'), display = byId('hud-display'), position = byId('taskbar-position');
	position.oninput = () => {
		const percent = `${position.valueAsNumber/10}%`;
		byId('taskbar-percent').value = percent;
		position.setAttribute('aria-valuetext',percent);
	};
	mode.onchange = () => {
		const pinned = mode.value === '5';
		byId('taskbar-control').hidden = !pinned;
		byId('hud-help').textContent = [
			'压缩行距并简写速率，适合常驻在屏幕角落。',
			'常驻显示所选指标和各工具用量。悬停可看精确值。',
			'常驻显示所选指标，展开速率、分时用量和费用。',
			'只显示一行。优先提示待处理和待核实会话，平时显示下方排在最前的指标。',
			'平时收成一行，优先提示待处理会话。移入展开明细，移开或按 Esc 收起。',
			'在任务栏空白处显示用量和会话数，优先提示待处理。悬停或点击向上展开，可拖动换屏。各屏分别记住位置。',
		][mode.value];
	};
	byId('cancel-layout').onclick = () => layout.close();
	byId('edit-layout').onclick = () => runAction(async () => {
		const config = await monitor.layout();
		display.replaceChildren(...config.displays.map(({label,id}) => new Option(label, id, false, id === config.display)));
		display.onchange = () => {
			position.value = Math.round(config.displays[display.selectedIndex].taskbarX*1000);
			position.oninput();
		};
		display.onchange();
		mode.value = config.mode;
		mode.onchange();
		byId('hud-size').value = config.fontSize;
		byId('hud-opacity').value = config.opacity;
		byId('hud-lock').checked = config.locked;
		byId('layout-error').textContent = '';
		orderList(list,metrics,config.metrics,byId('layout-error'));
		layout.showModal();
	});
	byId('layout-form').onsubmit = event => {
		event.preventDefault();
		const selected = Array.from(list.querySelectorAll('input:checked'),input => input.value);
		if (!selected.length) return formWarning('layout-error', '请至少选择一项内容。');
		void runAction(async () => {
			try {
				await monitor.configureLayout({metrics:selected,display:Number(display.value),locked:byId('hud-lock').checked,
					mode:Number(mode.value),taskbarX:mode.value === '5' ? position.valueAsNumber/1000 : undefined,
					fontSize:byId('hud-size').valueAsNumber,opacity:byId('hud-opacity').valueAsNumber});
				layout.close();
				notify('已保存浮窗布局', 'saved');
			} catch { formWarning('layout-error', '无法保存布局，请重新打开并检查显示器与设置。'); }
		});
	};

	const dialog = byId('backup-dialog'), status = byId('backup-status'), message = byId('backup-result');
	let confirming;
	function clearConfirmation() {
		if (!confirming) return;
		confirming.textContent = '恢复';
		confirming = undefined;
		message.textContent = '';
	}
	dialog.onclose = clearConfirmation;
	let generation = 0;
	async function load(open = false) {
		const request = ++generation;
		const data = await monitor.backups();
		if (request !== generation) return;
		if (!data) { status.textContent = '备份信息不可用，请检查采集状态和存储权限。'; return; }
		const {root,items,scheduled,autoFailed,copyRoot,copyFailed,settingsInvalid} = data;
		status.textContent = `历史库 ${size(data.size)} · ${items.length} 份备份` + (items.length ? ` · 最近备份 ${time(items[0].createdAt)}` : '')
			+ (autoFailed ? ' · 自动备份失败，请检查磁盘空间和权限' : '') + (scheduled ? ' · 下次启动将恢复备份' : '');
		if (copyFailed) status.textContent += ' · 独立副本不可用，请检查目录和磁盘';
		if (settingsInvalid) status.textContent += ' · 单价或预算配置损坏，已保留原始设置，损坏项暂用默认值。可在管理备份中恢复。';
		status.classList.toggle('warning',!!(scheduled || autoFailed || copyFailed || settingsInvalid));
		if (!open && !dialog.open) return;
		byId('backup-directory').textContent = root;
		byId('disable-backup-copy').hidden = !copyRoot && !copyFailed;
		byId('choose-backup-copy').textContent = copyRoot || copyFailed ? '更换目录' : '选择目录';
		byId('backup-destination').textContent = copyFailed ? '独立副本不可用。本地备份仍保留，请检查磁盘和写入权限。' :
			copyRoot ? copyRoot + ' · 新备份将复制到这里。副本不会自动删除。' : '建议选择另一块磁盘。新备份会同时保存到所选目录，旧备份保留在原处。';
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
			const protection = item.encrypted ? '已加密' : '未加密';
			const info = el('div','readout',label,el('p','muted',`${item.count.toLocaleString()} 条事件 · ${size(item.size)} · ${protection}${item.external ? ' · 独立副本' : ''}`));
			const check = button('校验', () => runAction(async () => {
				clearConfirmation();
				message.textContent = '正在核对文件和数据库…';
				message.textContent = await monitor.verify(item.id) ? `${label} 校验通过` : '校验失败，请勿使用这份备份。';
			}));
			const restore = button('恢复', () => runAction(async () => {
				const confirmed = confirming === restore;
				clearConfirmation();
				if (!confirmed) {
					message.textContent = '正在核对文件和数据库…';
					if (!await monitor.verify(item.id)) { message.textContent = '校验失败，无法恢复。'; return; }
					if (!dialog.open || !restore.isConnected) return;
					confirming = restore;
					restore.textContent = '确认恢复';
					message.textContent = `将恢复 ${label} 的 ${item.count.toLocaleString()} 条事件和设置。再次点击确认，关闭窗口可放弃。`;
					return;
				}
				message.textContent = '正在安排恢复…';
				message.textContent = await monitor.restore(item.id) ? `已安排恢复 ${label}` : '未能安排恢复，当前数据未替换。';
				await load();
			}));
			restore.dataset.restore = item.id;
			rows.append(el('div','line',info,check,scheduled ? item.id === scheduled ? '等待恢复' : '' : restore));
		}
		if (open && !dialog.open) { message.textContent = ''; dialog.showModal(); }
	}
	byId('choose-backup-copy').onclick = () => runAction(async () => {
		clearConfirmation();
		const saved = await monitor.chooseBackupCopy();
		if (saved === null) return;
		message.textContent = saved ? '已设置独立副本目录。下次备份时开始复制。' : '未能设置。请选择历史目录以外、可写入的本地文件夹。';
		await load();
	});
	byId('disable-backup-copy').onclick = () => runAction(async () => {
		clearConfirmation();
		message.textContent = await monitor.disableBackupCopy() ? '已停止复制，已有副本仍保留在原处。' : '停止复制失败，请检查权限。';
		await load();
	});
	byId('create-backup').onclick = () => runAction(async () => {
		status.textContent = '正在备份并校验…';
		let saved;
		try { saved = await syncPreferences() && await monitor.backup(); }
		finally { await load(); }
		notify(saved?.copyFailed ? '本地备份已保存，独立副本写入失败。' : saved ? `已备份 ${saved.count.toLocaleString()} 条事件` : '未能备份，请检查设置、磁盘空间和权限。');
	});
	byId('show-backups').onclick = () => runAction(() => load(true));
	byId('close-backups').onclick = () => dialog.close();
	return () => load().catch(() => { status.textContent = '无法读取本地备份。'; });
}
