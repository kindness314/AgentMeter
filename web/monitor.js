const messages = {
	empty: ["无可用来源", "当前没有接入数据源。下方仅显示本机已保存的历史。"],
	active: ["正在采集", "统计包含本机历史库中已保存的全部事件。"],
	failed: ["来源读取失败", "部分数据可能尚未更新。下方显示已保存的历史。"],
	stopped: ["采集已停止", "无法连接采集进程。请从托盘退出后重新启动。"],
};
const format = new Intl.NumberFormat("zh-CN");
const display = value => value == null ? "—" : format.format(value);
let timer;
async function refresh() {
	clearTimeout(timer);
	if (document.hidden) return;
	const { status, count, known, total } = await window.monitor.snapshot().catch(() => ({ status: "stopped" }));
	document.body.dataset.state = status;
	const [heading, detail] = messages[status];
	document.getElementById("status").textContent = heading;
	document.getElementById("detail").textContent = detail;
	document.getElementById("count").textContent = display(count);
	document.getElementById("total").textContent = display(total);
	document.getElementById("coverage").textContent = count ? display(known) + " / " + display(count) : "—";
	if (!document.hidden && status !== "stopped") timer = setTimeout(refresh, 2000);
}
document.addEventListener("visibilitychange", refresh);
void refresh();
