import { diagnosticSample, errorCode } from './analytics.js';
import { habitReport, repeatMinutes } from './insights.js';
import { personalBaseline } from './personal-baseline.js';
import { sessionPatterns } from './session-patterns.js';

export const referenceStart = from => from > 0 ? Math.max(0, from - 14 * 86400000) : from;
const advice = {
	rebound: ['压缩后输入反复回升', '另开会话处理独立任务，把长日志换成必要片段。'],
	extended: ['会话越聊越长，输出效率下降', '先整理结论和待办，再开新会话继续。'],
	retry: ['同一请求反复重试', '先看失败原因，再决定是否继续重试。'],
	tools: ['工具连续报错', '检查工作目录、权限和参数，再重跑失败命令。'],
	cache: ['缓存读取占比偏低', '检查固定指令是否频繁变化，尽量把变化的内容放在末尾。'],
	cost: ['单位输出费用偏高', '对比同模型的输入规模、计价方式和任务类型。'],
	burst: ['短时间用量激增', '核对并行任务和反复调用，确认这波用量符合预期。'],
	children: ['子任务数量和用量占比偏高', '检查子任务分工，合并重复的工作。'],
	stall: ['持续报错，输出很少', '检查最近的错误，确认任务仍有进展再继续运行。'],
	limits: ['频繁遇到限流或配额限制', '检查可用额度。遇到限流时降低并发，延长重试间隔。'],
	service: ['服务端多次报错', '查看服务状态，等服务恢复后再试。'],
	model: ['模型请求多次报错', '核对模型名称、可用权限和请求参数。'],
	network: ['网络请求多次失败', '检查网络连接和代理设置。'],
	context: ['多次触及上下文限制', '减少一次读入的文件和日志，拆开独立任务。'],
	repeats: ['短时间内多次压缩', '检查是否反复加载大文件。自动压缩也会留下记录。'],
};
const causes = {rate_limit:'limits',quota:'limits',service:'service',model:'model',network:'network',context:'context'};
const origins = {limits:'服务额度',service:'服务端',model:'模型请求',network:'连接',context:'上下文'};
const sessionId = row => JSON.stringify([row.tool,row.instance,row.session]);

// Count classified failures independently of retry attempts. A retry may be
// automatic and the error class is evidence about the request, not the user.
function signals(events, emit, rebounds) {
	const runs = new Map(), failed = new Map();
	for (const row of events) {
		if (row.kind === 'compaction') {
			const id = sessionId(row);
			if (rebounds.has(id)) continue;
			let run = runs.get(id);
			if (!run) runs.set(id, run = {row, last:row.time, count:0});
			else if (row.time - run.last <= repeatMinutes * 60000) {
				run.from ??= run.last;
				run.time = row.time;
				run.count++;
			}
			run.last = row.time;
		} else if (row.kind === 'error') {
			const code = errorCode(row.errorClass);
			if (!Object.hasOwn(causes,code)) continue;
			const key = causes[code], id = key + sessionId(row);
			let item = failed.get(id);
			if (!item) failed.set(id,item = {key,times:[],start:0,count:0});
			const {times} = item;
			times.push(row.time);
			while (row.time - times[item.start] > 15 * 60000) item.start++;
			const count = times.length - item.start;
			if (count >= item.count) Object.assign(item,{row,from:times[item.start],time:row.time,count});
		}
	}
	for (const run of runs.values()) if (run.count) emit('repeats', {
		...run,tokens:null,source:'上下文',confidence:'medium',reason:`${run.count} 次压缩距上一次不超过 ${repeatMinutes} 分钟`,
	});
	for (const item of failed.values()) if (item.count >= 3) emit(item.key, {
		row:item.row,from:item.from,time:item.time,count:item.count,tokens:null,source:origins[item.key],confidence:'high',
		reason:`15 分钟内有 ${item.count} 次请求因${origins[item.key]}相关问题报错。`,
	});
}

function impact({confidence,count,from,time,tokens}) {
	// Saturate volume and elapsed time so one long session cannot dominate by size alone.
	const frequency = Math.min(4,Math.log2(1 + count));
	const volume = tokens == null ? 0 : Math.min(3,Math.log10(1 + tokens / 10000));
	const duration = Math.min(2,(time - from) / 1800000);
	return (1 + frequency + volume + duration) * (confidence === 'high' ? 1 : 0.65);
}

export function diagnose(result, rows) {
	const {events,sessions,metadata} = result, report = habitReport(result);
	const baseline = diagnosticSample(rows,metadata,referenceStart(metadata.from),metadata.from);
	const findings = new Map(), rebounds = new Set();
	function emit(key,item) {
		let group = findings.get(key);
		if (!group) {
			const [label,tip] = advice[key];
			findings.set(key,group = {key,label,tip,items:[],score:0,tokens:null});
		}
		if (key === 'rebound') rebounds.add(sessionId(item.row));
		if (item.tokens != null) group.tokens = (group.tokens ?? 0) + item.tokens;
		item.score = impact(item);
		group.score += item.score;
		group.items.push(item);
	}
	sessionPatterns({events,sessions,retries:report.retries,emit});
	const coverage = personalBaseline({events,sessions,baseline,emit});
	signals(events,emit,rebounds);
	const groups = Array.from(findings.values()).sort((a,b)=>b.score-a.score || a.key.localeCompare(b.key));
	for (const group of groups) group.items.sort((a,b)=>b.score-a.score || b.time-a.time);
	return {groups,report,coverage};
}

export function evidenceRows(events, {row,from,time,children}) {
	const descendants = children && new Set(children);
	return events.filter(event => event.time >= from && event.time <= time && event.tool === row.tool && event.instance === row.instance
		&& (event.session === row.session || descendants?.has(event.session)));
}

// Run each half independently so a pattern spanning the boundary is not
// attributed to either half. Only build these additional indexes on demand.
function observe(rows, metadata, from, to) {
	const sample = diagnosticSample(rows,metadata,from,to);
	const errors = [], requests = new Set(), tools = new Set(), identified = new Set(), compressed = new Set(), measured = new Set();
	for (const row of sample.events) {
		if (row.kind === 'error') errors.push(row);
		if (row.kind === 'usage' || row.kind === 'error') {
			const id = sessionId(row);
			requests.add(id);
			if (row.request) identified.add(id);
			if (row.output != null && !row.failedUsage) measured.add(id);
		} else if (row.kind === 'tool' || row.kind === 'tool_error') tools.add(sessionId(row));
		else if (row.kind === 'compaction') compressed.add(sessionId(row));
	}
	const {groups,coverage} = diagnose({...sample,errors,metadata:{...metadata,from,to}},rows);
	const counts = {...coverage.eligible,tools:tools.size,retry:identified.size,repeats:compressed.size,rebound:compressed.size,
		stall:measured.size,extended:measured.size};
	return {hits:new Map(groups.map(group=>[group.key,group.items.length])),eligible:key=>counts[key] ?? requests.size};
}

export function trackFindings(result, rows, {from,split,to}) {
	const first = observe(rows,result.metadata,from,split), last = observe(rows,result.metadata,split,to);
	const keys = new Set([...first.hits.keys(),...last.hits.keys()]);
	return Array.from(keys, key => {
		const before = first.hits.get(key) ?? 0, after = last.hits.get(key) ?? 0;
		const a = first.eligible(key), b = last.eligible(key);
		const delta = after * a - before * b;
		const trend = Math.min(a,b) < 5 || a < before || b < after ? '样本不足' : !after ? '后半段未再观察到'
			: !before ? '仅后半段观察到' : delta === 0 ? '占比持平' : delta < 0 ? '占比下降' : '占比上升';
		return {key,label:advice[key][0],before,after,a,b,trend};
	});
}
