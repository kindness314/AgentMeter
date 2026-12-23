import { Amount } from './amount.js';
import { cacheCostSummary, cacheInput, inclusiveInput } from './pricing.js';

const unknown = '未知';
const endOfTime = 8640000000000000;
const textFields = ['tool', 'instance', 'session', 'id', 'kind', 'project', 'parent', 'request', 'model',
	'provider', 'access', 'protocol', 'origin', 'entry', 'errorClass', 'metering', 'amountType', 'currency', 'status', 'sessionType'];
const searchFields = [...textFields, 'attempt', 'time', 'input', 'output', 'cacheRead', 'cacheWrite', 'total', 'durationMs', 'amount'];
const dimensions = new Set([...searchFields, 'pricing']);
const states = new Set(['active', 'waiting', 'completed', 'exited', 'failed', 'unknown']);

const statuses = { active: '运行中', waiting: '待处理', unverified: '待核实', completed: '已完成', failed: '异常', exited: '已退出', unknown: '未知' };
const sessionType = { main: '主会话', child: '子任务' };
export const fieldLabels = {
	tool: {
		omp: 'omp', codex: 'Codex', claude: 'Claude Code', opencode: 'OpenCode', gemini: 'Gemini CLI',
		cursor: 'Cursor', antigravity: 'Antigravity', pi: 'Pi', dsh: 'dsh',
	},
	status: statuses, origin: sessionType, sessionType,
	kind: { ...statuses, usage: '用量', session: '会话记录', compaction: '上下文压缩', error: '请求错误', tool: '工具调用', tool_error: '工具错误' },
	errorClass: { rate_limit: '限流', quota: '配额', auth: '认证', network: '网络', context: '上下文', model: '模型', service: '服务', tool: '工具', interrupted: '中断', unknown: '未知' },
	amountType: { actual: '实际金额', estimated: '来源估算', subscription: '订阅等价', local: '本地估算' },
	entry: { terminal: '终端', ide: 'IDE', desktop: '桌面应用', cli: '命令行' },
};
const errorCodes = new Map(Object.entries(fieldLabels.errorClass).map(([code,label])=>[label,code]));
export function errorCode(value) {
	return errorCodes.get(value) ?? (value || 'unknown');
}
// The raw value remains searchable. Resolve display names once per query, not once per event.
const searchLabels = Object.entries(fieldLabels).flatMap(([field, names]) =>
	Object.entries(names).map(([value, name]) => ({ index: textFields.indexOf(field), value, label: name.toLowerCase() }))
		.filter(item => item.value !== item.label));

// A turn can be left active indefinitely when the owning application is closed.
export function requiresOwner({tool,instance,session}) {
	return tool === 'antigravity' || (instance === 'default' && (tool === 'claude' ||
		((tool === 'omp' || tool === 'codex') && /^[\da-f]{8}-(?:[\da-f]{4}-){3}[\da-f]{12}$/i.test(session))));
}
// Match the history query for tied timestamps, including legacy rows without source order.
function stateOrder(row) { return row.stateOrder ?? 0; }
function laterState(row,prior) {
	if (!prior || row.time !== prior.time) return !prior || row.time > prior.time;
	return stateOrder(row) !== stateOrder(prior) ? stateOrder(row) > stateOrder(prior) : row.id >= prior.id;
}
const measures = ['input', 'output', 'cacheRead', 'cacheWrite', 'total'];
const zone = Intl.DateTimeFormat().resolvedOptions().timeZone;

export function range(preset, now = Date.now()) {
	const date = new Date(now);
	const y = date.getFullYear(), m = date.getMonth(), d = date.getDate();
	const monday = d - (date.getDay() + 6) % 7;
	const day = n => new Date(y, m, n).getTime();
	switch (preset) {
		case '5h': return { from: now + 1 - 18000000, to: now + 1 };
		case '24h': return { from: now + 1 - 86400000, to: now + 1 };
		case 'today': return { from: day(d), to: day(d + 1) };
		case 'yesterday': return { from: day(d - 1), to: day(d) };
		case '7d': return { from: day(d - 6), to: day(d + 1) };
		case '30d': return { from: day(d - 29), to: day(d + 1) };
		case 'week': return { from: day(monday), to: day(monday + 7) };
		case 'lastWeek': return { from: day(monday - 7), to: day(monday) };
		case 'month': return { from: day(1), to: new Date(y, m + 1, 1).getTime() };
		case 'lastMonth': return { from: new Date(y, m - 1, 1).getTime(), to: day(1) };
		case 'year': return { from: new Date(y, 0, 1).getTime(), to: new Date(y + 1, 0, 1).getTime() };
		case 'all': return { from: 0, to: endOfTime };
		default: throw new RangeError('未知统计周期');
	}
}

export function comparisonPeriod(from, to, compare, preset) {
	if (!compare || to === endOfTime || to <= from) return null;
	const a = new Date(from), b = new Date(to);
	if (preset === '5h' || preset === '24h') {
		const width = to - from;
		if (compare !== 'year') return { from: from - width, to: from };
		const month = b.getMonth();
		b.setFullYear(b.getFullYear() - 1);
		if (b.getMonth() !== month) b.setDate(0);
		return { from: b.getTime() - width, to: b.getTime() };
	}
	const calendarDay = date => Date.UTC(date.getFullYear(), date.getMonth(), date.getDate());
	const days = (calendarDay(b) - calendarDay(a)) / 86400000;
	if (compare === 'year') {
		// Clamp a leap-day start to February 28. An exclusive February 29 advances to March 1.
		const month = a.getMonth();
		a.setFullYear(a.getFullYear() - 1);
		if (a.getMonth() !== month) a.setDate(0);
		if (days === 1 && a.getHours() === b.getHours() && a.getMinutes() === b.getMinutes() &&
			a.getSeconds() === b.getSeconds() && a.getMilliseconds() === b.getMilliseconds()) {
			b.setFullYear(a.getFullYear(), a.getMonth(), a.getDate() + 1);
		} else b.setFullYear(b.getFullYear() - 1);
		return { from: a.getTime(), to: b.getTime() };
	}
	if (preset !== '30d' && a.getDate() === 1 && b.getDate() === 1 && days > 0) {
		const months = (b.getFullYear() - a.getFullYear()) * 12 + b.getMonth() - a.getMonth();
		a.setMonth(a.getMonth() - months);
	} else if (days && a.getHours() === b.getHours() && a.getMinutes() === b.getMinutes()) {
		a.setDate(a.getDate() - days);
	} else return { from: from - (to - from), to: from };
	return { from: a.getTime(), to: from };
}

export function dateLabel(d, bucket) {
	if (bucket === 'week') d.setDate(d.getDate() - (d.getDay() + 6) % 7);
	const pad = n => String(n).padStart(2, '0');
	const month = `${d.getFullYear()}-${pad(d.getMonth() + 1)}`;
	if (bucket === 'month') return month;
	const day = `${month}-${pad(d.getDate())}`;
	if (bucket !== 'hour') return day;
	const offset = -d.getTimezoneOffset();
	return `${day} ${pad(d.getHours())}:00 ${offset < 0 ? '-' : '+'}${pad(Math.floor(Math.abs(offset) / 60))}:${pad(Math.abs(offset) % 60)}`;
}

export function pricingStatus(row) {
	if (row.kind !== 'usage') return 'na';
	return row.amount != null && row.currency && row.amountType ? 'priced' : 'unpriced';
}

function accumulator(from, to = endOfTime) {
	return {
		from, to, seen: new Set(), output: 0, milliseconds: 0, stats: {
			count: 0, known: 0, total: null, input: null, output: null, cacheRead: null, cacheWrite: null,
			cacheSamples: 0, cacheSampleRead: null, cacheSampleInput: null,
			requests: 0, active: 0, waiting: 0, unverified: 0, failed: 0, sessions: 0, children: 0, newSessions: 0, unknownSessions: 0,
			exited: 0, exitedMain: 0, exitedChildren: 0, occupied: 0, occupiedChildren: 0,
			speed: null, errorRate: null, errorCount: 0, recovered: 0, finalFailures: 0, unresolved: 0,
			costs: [], unpriced: 0, unpricedKnown: 0, unpricedTokens: null,
		},
	};
}

function countState(stats, session, status, delta) {
	if (status === 'active' || status === 'waiting' || status === 'unverified' || status === 'failed') stats[status] += delta;
	if (status !== 'exited') {
		if (session.held) {
			stats.occupied += delta;
			if (session.sessionType === 'child') stats.occupiedChildren += delta;
		}
		return;
	}
	stats.exited += delta;
	if (session.sessionType === 'main') stats.exitedMain += delta;
	if (session.sessionType === 'child') stats.exitedChildren += delta;
}

function addUsage(stats, row, pricing) {
	stats.count++;
	if (row.total != null) stats.known++;
	// Source totals already encode each adapter's cache and reasoning conventions.
	for (const field of measures) {
		const value = row[field];
		if (value != null) stats[field] = (stats[field] ?? 0) + value;
	}
	if (pricing === 'unpriced') stats.unpriced++;
	else {
		const { amount, amountType, currency } = row;
		let cost = stats.costs.find(c => c.currency === currency && c.amountType === amountType);
		if (!cost) stats.costs.push(cost = { currency, amountType, amount: new Amount() });
		cost.amount.add(amount);
	}
}

function add(target, row, session, outcome, promptTokens, pricing, status = session.status) {
	const s = target.stats;
	if (!target.seen.has(session)) {
		target.seen.add(session);
		if (session.sessionType === 'main') {
			s.sessions++;
			if (session.createdAt >= target.from && session.createdAt < target.to) s.newSessions++;
		} else if (session.sessionType === 'child') s.children++;
		else s.unknownSessions++;
		countState(s,session,status,1);
	}
	if (row.kind !== 'error' && row.kind !== 'usage') return;
	if (!row.failedUsage) s.requests++;
	if (row.kind === 'error') {
		s.errorCount++;
		if (outcome === 'recovered') s.recovered++;
		else if (outcome === 'failed') s.finalFailures++;
		else s.unresolved++;
	}
	s.errorRate = s.requests ? s.errorCount / s.requests : null;
	if (row.kind !== 'usage') return;
	addUsage(s, row, pricing);
	if (promptTokens > 0) {
		s.cacheSamples++;
		s.cacheSampleRead = (s.cacheSampleRead ?? 0) + row.cacheRead;
		s.cacheSampleInput = (s.cacheSampleInput ?? 0) + promptTokens;
	}
	if (row.output != null && row.durationMs > 0) {
		target.output += row.output;
		target.milliseconds += row.durationMs;
		s.speed = target.output * 1000 / target.milliseconds;
	}
	if (row.cacheEstimate) {
		const estimate = row.cacheEstimate;
		const entries = target.cacheCosts ??= new Map();
		let sum = entries.get(estimate.currency);
		if (!sum) entries.set(estimate.currency, sum = { currency: estimate.currency, count: 0,
			withoutCache: new Amount(), withCache: new Amount(), readSavings: new Amount(), writePremium: new Amount() });
		sum.count++;
		sum.withoutCache.add(estimate.withoutCache);
		sum.withCache.add(estimate.withCache);
		sum.readSavings.add(estimate.readSavings);
		sum.writePremium.add(estimate.writePremium);
	}
	if (pricing === 'unpriced' && row.total != null) {
		s.unpricedKnown++;
		s.unpricedTokens = (s.unpricedTokens ?? 0) + row.total;
	}
}

// A packed column has fewer entries than rows. Only its [length, value] runs need expansion.
function expandColumns(count, encoded, varying) {
	let columns = encoded;
	for (const key of varying) {
		const column = encoded[key];
		if (column.length === count) continue;
		if (columns === encoded) columns = { ...encoded };
		const values = new Array(count);
		let i = 0;
		for (const item of column) {
			if (Array.isArray(item)) {
				values.fill(item[1], i, i + item[0]);
				i += item[0];
			} else values[i++] = item;
		}
		columns[key] = values;
	}
	return columns;
}

// Keep a single copy of each scalar per page. Only materialize rows that need
// own properties (local repricing, error details or explicit serialization).
class HistoryRow {
	constructor(columns, index) {
		this.columns = columns;
		this.index = index;
	}
	toJSON() {
		const row = {};
		for (const key of Object.keys(this.columns)) {
			const value = this[key];
			if (value != null) row[key] = value;
		}
		return row;
	}
}
for (const key of ['tool','instance','session','id','time','kind','project','parent','request','model','provider',
	'access','protocol','origin','entry','errorClass','metering','amountType','currency','attempt','input','output',
	'cacheRead','cacheWrite','cacheWriteLong','total','durationMs','amount','stateOrder','partial','failedUsage']) {
	Object.defineProperty(HistoryRow.prototype, key, { get() {
		const column = this.columns[key];
		return Array.isArray(column) ? column[this.index] ?? undefined : column;
	} });
}

export function decodeHistoryPage([count, encoded, timeBase]) {
	const columns = expandColumns(count, {...encoded}, Object.keys(encoded).filter(key => Array.isArray(encoded[key])));
	if (timeBase !== undefined) columns.time = columns.time.map(offset => offset + timeBase);
	const rows = new Array(count);
	for (let i = 0; i < count; i++) {
		const row = new HistoryRow(columns, i);
		rows[i] = row.kind === 'error' || row.kind === 'tool_error' ? row.toJSON() : row;
	}
	return rows;
}

export function decodePage([count, encoded, timeBase]) {
	const keys = Object.keys(encoded);
	const varying = keys.filter(key => Array.isArray(encoded[key]));
	const columns = expandColumns(count, encoded, varying);
	const sparse = varying.filter(key => columns[key].includes(null));
	const shapes = new Map();
	const rows = new Array(count);
	for (let i = 0; i < count; i++) {
		// One bit per nullable column in the worker schema. Clone a complete
		// shape so wide events avoid V8's dictionary storage and missing fields stay absent.
		let mask = 0;
		for (const key of sparse) mask = mask * 2 + Number(columns[key][i] === null);
		let shape = shapes.get(mask);
		if (!shape) {
			shape = {};
			for (const key of keys) {
				const column = columns[key];
				if (!Array.isArray(column)) shape[key] = column;
				else if (column[i] != null) shape[key] = undefined;
			}
			shapes.set(mask, shape);
		}
		const row = { ...shape };
		for (const key of varying) {
			const value = columns[key][i];
			if (value != null) row[key] = value;
		}
		if (timeBase !== undefined) row.time += timeBase;
		rows[i] = row;
	}
	return rows;
}

// Keep one record per session. Adjacent events usually share it in database order.
function sessionFor(histories, row, last) {
	if (last && last.session === row.session && last.instance === row.instance && last.tool === row.tool) return last;
	let instances = histories.get(row.tool);
	if (!instances) histories.set(row.tool, instances = new Map());
	let sessions = instances.get(row.instance);
	if (!sessions) instances.set(row.instance, sessions = new Map());
	let session = sessions.get(row.session);
	if (!session) {
		session = { tool: row.tool, instance: row.instance, session: row.session, startTime: row.time, lastTime: row.time,
			project: null, parent: null, sessionType: unknown, status: 'unknown', statusTime: null };
		sessions.set(row.session, session);
	}
	return session;
}

function fieldValue(row, session, name) {
	if (name === 'status' || name === 'sessionType') return session[name];
	const value = row[name];
	if (name === 'errorClass' && value) return errorCode(value);
	return value == null && (name === 'project' || name === 'parent') ? session[name] : value;
}
function field(row, session, name) {
	if (name === 'pricing') return pricingStatus(row);
	if (name === 'errorClass') return errorCode(row.errorClass);
	const value = fieldValue(row, session, name);
	return value == null || value === '' ? unknown : String(value);
}

const eventKeys = ['tool', 'instance', 'session', 'id'];
function eventOrder(a, b) {
	for (const key of eventKeys) {
		if (a[key] !== b[key]) return a[key] < b[key] ? -1 : 1;
	}
	return 0;
}

// Keep database order for timestamp ties and the first non-null session metadata.
function mergeRows(rows, batch) {
	batch.sort(eventOrder);
	if (batch.length <= 128) {
		let low = 0;
		for (const row of batch) {
			let high = rows.length;
			while (low < high) {
				const mid = Math.floor((low + high) / 2);
				if (eventOrder(rows[mid], row) < 0) low = mid + 1;
				else high = mid;
			}
			rows.splice(low, 0, row);
			low++;
		}
		return;
	}
	// Merge a large backfill in place, leaving the unchanged prefix alone.
	let i = rows.length, j = batch.length;
	rows.length = i + j;
	while (j) {
		if (i && eventOrder(rows[i - 1], batch[j - 1]) > 0) rows[i + j - 1] = rows[--i];
		else rows[i + j - 1] = batch[--j];
	}
}

// A changed end date can change status and parent evidence. Retain only the two displayed periods.
export function prepareHistory(rows, uncertain = [], occupied) {
	const unavailable = new Set(uncertain.map(key=>JSON.stringify(key)));
	const owners = occupied && new Set(occupied.map(key=>JSON.stringify(key)));
	const evidence = owners || unavailable.size ? {unavailable,owners} : undefined;
	let current, comparison;
	function period(previous, from, to, health) {
		return previous?.from === from && previous.to === to && previous.health === health
			? previous : indexPeriod(rows, from, to, undefined, health);
	}
	function periods({ from, to, comparisonRange, currentWindow }) {
		current = period(current, from, to, currentWindow ? evidence : undefined);
		comparison = comparisonRange && period(comparison, comparisonRange.from, comparisonRange.to);
	}
	return {
		// Match the worker's session selection. Keep earlier metadata, attempts and
		// state transitions for every matching session, including live owners.
		sessionRows([span, compare], live, membership = new Set()) {
			const blocks = [];
			for (let start = 0; start < rows.length;) {
				const {tool,instance,session} = rows[start];
				const key = JSON.stringify([tool,instance,session]);
				let end = start, include = false, state;
				const held = live && owners?.has(key);
				while (end < rows.length) {
					const row = rows[end];
					if (row.session !== session || row.tool !== tool || row.instance !== instance) break;
					if (!include) {
						const time = row.time;
						if ((time >= span.from && time < span.to) || (compare && time >= compare.from && time < compare.to)) include = true;
						else if (held && time < span.from && states.has(row.kind) && laterState(row,state)) state = row;
					}
					end++;
				}
				if (include || state?.kind === 'active') membership.add(key);
				blocks.push({start,end,key});
				start = end;
			}
			// Owner-only sessions may be appended after the ordered database rows.
			const selected = [];
			for (const {start,end,key} of blocks) {
				if (membership.has(key)) for (let i=start;i<end;i++) selected.push(rows[i]);
			}
			return selected;
		},
		append(batch) {
			if (!batch.length) return;
			mergeRows(rows, batch);
			if (current) current = indexPeriod(batch, current.from, current.to, current, current.health);
			if (comparison) comparison = indexPeriod(batch, comparison.from, comparison.to, comparison);
		},
		visitUsage(metadata, visitCurrent, visitPrevious) {
			periods(metadata);
			select(current, metadata, 'usage', visitCurrent);
			if (comparison) select(comparison, metadata, 'usage', visitPrevious);
		},
		query(metadata, mode = 'detail') {
			periods(metadata);
			const result = select(current, metadata, mode);
			result.comparison = comparison && comparisonTotals(comparison, metadata);
			return result;
		},
	};
}

// Current-period arrivals leave the comparison index untouched. Keep just its last summary.
function comparisonTotals(index, metadata) {
	const scope = JSON.stringify([metadata.search, metadata.filters]);
	if (index.summary?.scope !== scope) {
		index.summary = { scope, totals: select(index, metadata, 'totals') };
	}
	const { totals } = index.summary;
	return { ...totals, costs: totals.costs.map(cost => ({ ...cost })), cacheCosts: totals.cacheCosts.map(cost => ({ ...cost })) };
}

// A dsh blocked turn has ended. A later call means a new turn started.
// Other tools can log the previous call's token counters while a question is open.
function resumedByUsage(tool, status) {
	return status === 'exited' || (tool === 'dsh' && (status === 'waiting' || status === 'unverified'));
}

function indexPeriod(rows, from, to, previous, health) {
	const latest = previous?.latest ?? new Map();
	const histories = previous?.histories ?? new Map(), priorStates = previous?.priorStates ?? new Map();
	const candidates = [], parents = [];
	const last = previous?.candidates.at(-1)?.time ?? -Infinity;
	let session, rollup = previous?.rollup;
	for (const row of rows) {
		if (row.time >= to) continue;
		// Late records and ties may change the order or evidence of earlier buckets.
		if (previous && (row.time <= last || row.time < from)) return;
		session = sessionFor(histories, row, session);
		if (health?.owners && session.held === undefined) session.held = health.owners.has(JSON.stringify([row.tool,row.instance,row.session]));
		if (previous && (session.startTime <= last || session.startTime < from)) {
			// Earlier rows may inherit this metadata, including under filters and drilldown.
			if (row.kind === 'session' || (row.project != null && row.project !== session.project) ||
				(row.parent != null && row.parent !== session.parent) ||
				((row.origin === 'main' || row.origin === 'child') && row.origin !== session.sessionType)) return;
		}
		session.startTime = Math.min(session.startTime, row.time);
		session.lastTime = Math.max(session.lastTime, row.time);
		session.project ??= row.project ?? null;
		if (session.parent == null && row.parent != null) {
			session.parent = row.parent;
			if (row.parent && session.sessionType === unknown) parents.push(session);
		}
		if (row.kind === 'session' && !row.id.startsWith('modified:')) session.createdAt = Math.min(session.createdAt ?? row.time, row.time);
		if (row.origin === 'child') session.sessionType = 'child';
		else if (row.origin === 'main' && session.sessionType !== 'child') session.sessionType = 'main';
		// Database rows may arrive in ID order. Later usage proves a session resumed even without a start marker.
		if (row.kind === 'usage') session.lastUsage = Math.max(session.lastUsage ?? row.time,row.time);
		const state = states.has(row.kind) && laterState(row,latest.get(session));
		if (state || (resumedByUsage(row.tool,session.status) && session.lastUsage > session.statusTime)) {
			if (state) { session.statusTime = row.time; latest.set(session,row); }
			let status = !state || (resumedByUsage(row.tool,row.kind) && session.lastUsage > row.time) ? 'unknown' : row.kind;
			if (status === 'waiting' && health?.unavailable.has(JSON.stringify([row.tool,row.instance,row.session]))) status = 'unverified';
			if (status === 'active' && session.held === false && requiresOwner(session)) status = 'unknown';
			if (previous?.search && session.status !== status) previous.search = undefined;
			if (rollup?.total.seen.has(session) && session.status !== status) {
				for (const target of [rollup.total, rollup.groups.get(field(row, session, 'tool')), rollup.sessions?.get(session)]) {
					if (!target) continue;
					countState(target.stats,session,session.status,-1);
					countState(target.stats,session,status,1);
				}
			}
			session.status = status;
		}
		if (row.time >= from) candidates.push(row);
		else if (states.has(row.kind) && laterState(row,priorStates.get(session))) {
			priorStates.set(session, row);
		}
	}
	if (previous && !candidates.length) return previous;
	// Explicit origin later in this batch takes precedence over inferred lineage.
	for (const session of parents) if (session.sessionType === unknown) session.sessionType = 'child';
	candidates.sort((a, b) => a.time - b.time || stateOrder(a) - stateOrder(b));
	// Index outcomes before filtering: an error-only drilldown must retain recovery evidence.
	const outcomes = previous?.outcomes ?? new Map(), pending = previous?.pending ?? new Map();
	for (const row of candidates) {
		if (row.failedUsage || !row.request || (!pending.size && row.kind !== 'error')) continue;
		if (row.kind !== 'error' && row.kind !== 'usage' && row.kind !== 'failed') continue;
		const key = JSON.stringify([row.tool, row.instance, row.session, row.request]);
		if (row.kind === 'error') {
			if (!pending.has(key)) pending.set(key, []);
			pending.get(key).push(row);
		} else if (pending.has(key)) {
			const attempts = pending.get(key);
			let remaining = 0;
			for (const error of attempts) {
				const sameAttempt = row.kind === 'usage' && row.attempt != null && error.attempt != null && row.attempt <= error.attempt;
				if (row.time <= error.time || sameAttempt) attempts[remaining++] = error;
				else {
					outcomes.set(error, row);
					if (error.time <= last) rollup = undefined;
				}
			}
			if (remaining) attempts.length = remaining;
			else pending.delete(key);
		}
	}
	if (previous) {
		for (const entry of candidates) previous.candidates.push(entry);
		previous.rollup = rollup;
		previous.summary = undefined;
		return previous;
	}
	// Carry state only for sessions still held by a live process. A late in-range
	// event will take over the same session without copying yesterday's charges.
	const carried = [];
	if (health?.owners?.size) for (const [session,row] of priorStates) {
		if (session.held && session.status === 'active' && session.lastTime < from) carried.push([session,row]);
	}
	return { from, to, health, candidates, outcomes, priorStates, histories, pending, latest, carried };
}

function searchMatcher(query) {
	// Finite numbers can only match decimal/exponent fragments or the missing-value label.
	const missing = unknown.includes(query);
	const fields = missing || /^[-0-9e+.]+$/.test(query) ? searchFields : textFields;
	const matches = [];
	for (const { index, value, label } of searchLabels) {
		if (label.includes(query)) (matches[index] ??= new Set()).add(value);
	}
	const misses = [];
	return (row, session) => {
		for (let i = 0; i < fields.length; i++) {
			const value = fieldValue(row, session, fields[i]);
			if (value == null || value === '') {
				if (missing) return true;
			} else if (value !== misses[i]) {
				if (matches[i]?.has(value) || String(value).toLowerCase().includes(query)) return true;
				// Adjacent rows often share a project, model and provider.
				misses[i] = value;
			}
		}
		return false;
	};
}

function searchSelection(index, search, filters) {
	if (!search) {
		index.search = undefined;
		return;
	}
	const query = search.toLowerCase(), scope = JSON.stringify(filters);
	const previous = index.search;
	// A longer substring cannot match a row excluded by its shorter substring.
	const covered = previous?.scope === scope && query.includes(previous.query) ? previous.length : 0;
	const length = index.candidates.length;
	let hits = previous?.hits;
	if (!hits || hits.length < length) {
		// Grow geometrically so repeated small appends don't recopy the full history every page.
		hits = new Uint8Array(length + (covered ? Math.max(512, Math.ceil(length / 8)) : 512));
		if (covered) hits.set(previous.hits);
	}
	const exact = previous?.query === query;
	index.search = { query, scope, hits, length };
	return { hits, covered, exact, match: exact && covered === length ? null : searchMatcher(query) };
}

// Keep distinct hosts separate even when their model identifiers are identical.
function modelsFor(tools, tool, provider) {
	let providers = tools.get(tool);
	if (!providers) tools.set(tool, providers = new Map());
	let models = providers.get(provider);
	if (!models) providers.set(provider, models = new Map());
	return models;
}
function addUnpricedModel(tools, row) {
	const tool = row.tool, provider = row.provider || unknown, model = row.model || unknown;
	const models = modelsFor(tools, tool, provider);
	let item = models.get(model);
	if (!item) {
		item = { tool, provider, model, count: 0, known: 0, total: null };
		models.set(model, item);
	}
	item.count++;
	if (row.total != null) {
		item.known++;
		item.total = (item.total ?? 0) + row.total;
	}
}

function rankedModels(tools, live) {
	const rows = [];
	if (!tools) return rows;
	for (const providers of tools.values()) {
		for (const models of providers.values()) {
			for (const item of models.values()) rows.push(live ? { ...item } : item);
		}
	}
	return rows.sort((a, b) => (b.total ?? -1) - (a.total ?? -1) || b.count - a.count
		|| a.tool.localeCompare(b.tool) || a.provider.localeCompare(b.provider) || a.model.localeCompare(b.model));
}

// The caller supplies the filtered stream. Keep only usage counters and charges per model.
export function modelTrend(rows, bucket) {
	const periods = new Map(), clock = new Date(0);
	let period, from, to, offset;
	function addRow(row) {
		if (row.kind !== 'usage') return;
		const time = row.time;
		if (bucket === 'hour') clock.setTime(time);
		if (!period || time < from || time >= to || (bucket === 'hour' && clock.getTimezoneOffset() !== offset)) {
			if (bucket === 'hour') {
				offset = clock.getTimezoneOffset();
				from = time - (clock.getMinutes() * 60000 + clock.getSeconds() * 1000 + clock.getMilliseconds());
				to = from + 3600000;
			} else {
				clock.setTime(time);
				({ from, to } = range(bucket === 'day' ? 'today' : bucket, time));
			}
			const key = dateLabel(clock, bucket);
			period = periods.get(key);
			if (!period) periods.set(key, period = { key, time, tools: new Map() });
		}
		const tool = row.tool, provider = row.provider || unknown, model = row.model || unknown;
		const models = modelsFor(period.tools, tool, provider);
		let item = models.get(model);
		if (!item) {
			item = { key: period.key, tool, provider, model, count: 0, known: 0, total: null,
				input: null, output: null, cacheRead: null, cacheWrite: null, costs: [], unpriced: 0 };
			models.set(model, item);
		}
		addUsage(item, row, pricingStatus(row));
	}
	// A filtered history can stream matches directly without copying the full selection.
	if (typeof rows === 'function') rows(addRow);
	else for (const row of rows) addRow(row);
	// Actual timestamps distinguish the two occurrences of a local hour on fall-back days.
	const result = [];
	for (const { tools } of [...periods.values()].sort((a, b) => b.time - a.time)) {
		for (const item of rankedModels(tools, false)) {
			for (const cost of item.costs) cost.amount = cost.amount.number();
			result.push(item);
		}
	}
	return result;
}

const activityBin = () => ({ count: 0, known: 0, total: null });
export function activityYearBins(year) {
	return { ...activityBin(), year, days: new Map(), hours: Array.from({ length: 24 }, activityBin),
		weekdays: Array.from({ length: 7 }, () => ({ ...activityBin(), hours: Array.from({ length: 24 }, activityBin) })),
		latest: 0, longest: 0, lastDate: '—' };
}
function recordUsage(bin, row) {
	bin.count++;
	if (row.total != null) {
		bin.known++;
		bin.total = (bin.total ?? 0) + row.total;
	}
}

// Candidates arrive in time order. Local clock hours repeat on fall-back days,
// while consecutive dates are measured in calendar days, not elapsed hours.
function activityCollector() {
	const years = new Map();
	const clock = new Date(0);
	let year, day, weekday, previous, midnight = -Infinity, eventCount = 0;
	return {
		add(row) {
			clock.setTime(row.time);
			if (row.time >= midnight) {
				const y = clock.getFullYear(), m = clock.getMonth(), d = clock.getDate();
				const ordinal = (Date.UTC(y, m, d) - Date.UTC(y, 0, 1)) / 86400000;
				midnight = new Date(y, m, d + 1).getTime();
				if (year?.year !== y) {
					year = activityYearBins(y);
					years.set(y, year);
				}
				weekday = year.weekdays[(clock.getDay() + 6) % 7];
				day = { ...activityBin(), key: dateLabel(clock, 'day'), events: [] };
				year.days.set(ordinal, day);
				year.latest = previous === ordinal - 1 ? year.latest + 1 : 1;
				year.longest = Math.max(year.longest, year.latest);
				year.lastDate = day.key;
				previous = ordinal;
			}
			eventCount++;
			day.events.push(row);
			recordUsage(day, row);
			recordUsage(year, row);
			recordUsage(weekday, row);
			const hour = clock.getHours();
			recordUsage(year.hours[hour], row);
			recordUsage(weekday.hours[hour], row);
		},
		result: () => ({ years, eventCount }),
	};
}

// A diagnostic reference needs the same inherited metadata and filters, without
// building costs, trend buckets or a second dashboard for the earlier period.
export function diagnosticSample(rows, { filters, search }, from, to) {
	if (from >= to) return { events:[], sessions:[] };
	const { candidates, histories } = indexPeriod(rows, from, to);
	const criteria = Object.entries(filters), matches = search && searchMatcher(search.toLowerCase());
	const sessions = new Set();
	let session, kept = 0;
	for (const row of candidates) {
		session = sessionFor(histories,row,session);
		if ((criteria.length && criteria.some(([key,value]) => field(row,session,key) !== value)) || (matches && !matches(row,session))) continue;
		sessions.add(session);
		candidates[kept++] = row;
	}
	candidates.length = kept;
	return { events:candidates, sessions:[...sessions] };
}

function select(index, options, mode, visit) {
	const activity = mode === 'activity' ? activityCollector() : null;
	const totalsOnly = mode === 'totals' || !!activity || !!visit, detail = mode === 'detail';
	const { from, to, candidates, outcomes, priorStates } = index;
	const { groupBy, bucket, filters, search } = options;
	const criteria = Object.entries(filters);
	// Only the unfiltered tool view has stable membership when session status changes.
	const live = !totalsOnly && groupBy === 'tool' && !criteria.length && !search;
	// A detailed result can supply aggregates, but drilldown needs the full matching rows.
	const saved = live && index.rollup?.bucket === bucket && (!detail || index.rollup.sessions) ? index.rollup : undefined;
	const stateAtBucket = totalsOnly ? null : saved?.stateAtBucket ?? new Map(priorStates);
	const total = activity || visit ? null : saved?.total ?? accumulator(from, to);
	const groups = totalsOnly ? null : saved?.groups ?? new Map();
	const trend = totalsOnly ? null : saved?.trend ?? new Map();
	let unpriced = saved?.unpriced;
	const sessions = detail ? saved?.sessions ?? new Map() : null;
	const events = detail && !live ? [] : null;
	const errors = detail ? saved?.errors.slice() ?? [] : null;
	let eventCount = saved?.length ?? 0;
	const selection = searchSelection(index, search, filters);
	const hour = !totalsOnly && bucket === 'hour' ? new Date(0) : null;
	// These rows establish session membership, never a new event or a trend point.
	if (!saved && !activity && !visit && index.carried.length) {
		const match = search && searchMatcher(search.toLowerCase());
		for (const [held,row] of index.carried) {
			if (held.lastTime >= from || held.status !== 'active') continue;
			if (criteria.some(([name,value])=>field(row,held,name) !== value) || (match && !match(row,held))) continue;
			add(total,row,held);
			if (totalsOnly) continue;
			const key = field(row,held,groupBy);
			if (!groups.has(key)) groups.set(key,accumulator(from));
			add(groups.get(key),row,held);
			if (detail) {
				const item = accumulator(from);
				add(item,row,held);
				sessions.set(held,item);
			}
		}
	}
	let point, offset, date, session;
	for (let i = saved?.length ?? 0; i < candidates.length; i++) {
		const row = candidates[i];
		if (activity && !criteria.length && !selection) {
			if (row.kind === 'usage') activity.add(row);
			continue;
		}
		const state = !totalsOnly && states.has(row.kind);
		const covered = selection && i < selection.covered;
		let matches = !covered || selection.hits[i] === 1;
		if (!matches && !state) continue;
		session = sessionFor(index.histories, row, session);
		if (matches && !(covered && selection.exact)) {
			matches = (!criteria.length || !criteria.some(([name, value]) => field(row, session, name) !== value))
				&& (!selection || selection.match(row, session));
			if (selection) selection.hits[i] = Number(matches);
		}
		if (!matches && !state) continue;
		if (activity) {
			if (row.kind === 'usage') activity.add(row);
			continue;
		}
		if (visit) {
			if (row.kind === 'usage') visit(row, field(row, session, 'project'));
			continue;
		}
		// Sorted rows can share the current interval. An offset change can split a local hour early.
		if (!totalsOnly) {
			if (hour) hour.setTime(row.time);
			if (!point || row.time >= point.to || (hour && hour.getTimezoneOffset() !== offset)) {
				if (hour) offset = hour.getTimezoneOffset();
				date = dateLabel(hour ?? new Date(row.time), bucket);
				point = trend.get(date);
			}
		}
		const prior = stateAtBucket?.get(session);
		if (state || (row.kind === 'usage' && prior && resumedByUsage(row.tool,prior.kind) && row.time > prior.time)) {
			if (point?.seen.has(session)) {
				countState(point.stats,session,prior?.kind,-1);
				countState(point.stats,session,row.kind,1);
			}
			if (state) stateAtBucket.set(session,row);
			else stateAtBucket.delete(session);
		}
		if (!matches) continue;
		const evidence = outcomes.get(row);
		const outcome = evidence?.kind === 'usage' ? 'recovered' : evidence?.kind === 'failed' ? 'failed' : 'unknown';
		const promptTokens = cacheInput(row);
		const pricing = pricingStatus(row);
		add(total, row, session, outcome, promptTokens, pricing);
		if (totalsOnly) continue;
		if (pricing === 'unpriced') addUnpricedModel(unpriced ??= new Map(), row);
		eventCount++;
		const key = field(row, session, groupBy);
		if (!groups.has(key)) groups.set(key, accumulator(from));
		add(groups.get(key), row, session, outcome, promptTokens, pricing);
		if (!point) {
			if (hour) {
				const start = row.time - (hour.getMinutes() * 60000 + hour.getSeconds() * 1000 + hour.getMilliseconds());
				point = accumulator(Math.max(from, start), start + 3600000);
			} else {
				const span = range(bucket === 'day' ? 'today' : bucket, row.time);
				point = accumulator(Math.max(from, span.from), span.to);
			}
			trend.set(date, point);
		}
		add(point, row, session, outcome, promptTokens, pricing, stateAtBucket.get(session)?.kind ?? 'unknown');
		if (detail) {
			if (events) events.push(row);
			if (row.kind === 'error' || row.kind === 'tool_error') {
				errors.push({ ...row, recovered: outcome === 'recovered', outcome, evidenceTime: evidence?.time ?? null });
			}
			if (!sessions.has(session)) sessions.set(session, accumulator(from));
			add(sessions.get(session), row, session, outcome, promptTokens, pricing);
		}
	}
	// A later append must not mutate an already displayed report or its currency amounts.
	function snapshot({stats, cacheCosts}, fields) {
		const result = live || fields ? { ...fields, ...stats } : stats;
		result.sessionCount = stats.sessions + stats.children + stats.unknownSessions;
		if (live) result.costs = stats.costs.map(({ currency, amountType, amount }) => ({ currency, amountType, amount: amount.number() }));
		else for (const cost of result.costs) cost.amount = cost.amount.number();
		result.cacheReadRate = stats.cacheSampleInput ? stats.cacheSampleRead / stats.cacheSampleInput : null;
		result.cacheCosts = cacheCosts ? Array.from(cacheCosts.values(), sum => cacheCostSummary({
			currency: sum.currency, count: sum.count, withoutCache: sum.withoutCache.number(), withCache: sum.withCache.number(),
			readSavings: sum.readSavings.number(), writePremium: sum.writePremium.number(),
		})) : [];
		result.pricingRate = stats.count ? (stats.count - stats.unpriced) / stats.count : null;
		if (stats.count && !stats.unpriced) result.unpricedTokens = 0;
		return result;
	}
	if (visit) return;
	if (activity) return activity.result();
	if (totalsOnly) return snapshot(total);
	if (live) index.rollup = { bucket, length:candidates.length, total, groups, trend, unpriced, sessions, stateAtBucket, errors };
	const series = map => Array.from(map, ([key, value]) => snapshot(value, {key}));
	const result = { totals: snapshot(total), groups: series(groups), trend: series(trend), unpricedModels: rankedModels(unpriced, live) };
	if (!detail) result.eventCount = eventCount;
	else {
		// Unfiltered detail already has the complete ordered stream in the period index.
		result.events = events ?? candidates.slice();
		result.errors = errors;
		result.sessions = Array.from(sessions, ([session, value]) => {
			const row = snapshot(value, session);
			if (session.status === 'failed') row.failureClass = index.latest.get(session).errorClass ?? null;
			return row;
		}).sort((a, b) => b.lastTime - a.lastTime);
	}
	return result;
}

// Inclusive counters still measure the full prompt when the cached part is unknown.
export function inputSize(row) {
	if (row.kind === 'usage' && inclusiveInput(row.tool) && row.cacheRead == null) return row.input ?? null;
	return cacheInput(row);
}

function inputMetrics() {
	return { samples: 0, input: null, cacheSamples: 0, cacheTokens: 0, read: 0 };
}
function addInput(target, input, read) {
	target.samples++;
	target.input = (target.input ?? 0) + input;
	if (input > 0 && read != null) {
		target.cacheSamples++;
		target.cacheTokens += input;
		target.read += read;
	}
}

function addContext(context, row, input) {
	context.count++;
	if (input == null) return;
	addInput(context, input, row.cacheRead);
	context.peak = Math.max(context.peak ?? 0, input);
	// Different prompt sizes at the same timestamp have no reliable first/last order.
	if (context.samples === 1) {
		context.firstAt = row.time;
		context.first = input;
	} else if (context.firstAt === row.time && context.first !== input) context.first = null;
	if (context.lastAt !== row.time) context.last = input;
	else if (context.last !== input) context.last = null;
	context.lastAt = row.time;
}

// Only the evaluation page needs these groups. Use its already filtered, time-ordered events.
export function efficiency(events) {
	const tools = new Map(), histories = new Map(), currencies = new Set();
	const models = [], contexts = [];
	let session;
	for (const row of events) {
		if (row.kind !== 'usage' && row.kind !== 'error') continue;
		const provider = row.provider || null, model = row.model || null;
		const hosts = modelsFor(tools, row.tool, provider);
		let item = hosts.get(model);
		if (!item) {
			item = { ...activityBin(), ...inputMetrics(), tool: row.tool, provider, model, requests: 0, errors: 0,
				timed: 0, output: 0, milliseconds: 0, costs: new Map() };
			hosts.set(model, item);
			models.push(item);
		}
		if (!row.failedUsage) item.requests++;
		if (row.kind === 'error') { item.errors++; continue; }
		recordUsage(item, row);
		const input = inputSize(row);
		if (input != null) addInput(item, input, row.cacheRead);
		if (row.durationMs > 0 && row.output != null) {
			item.timed++;
			item.output += row.output;
			item.milliseconds += row.durationMs;
		}
		if (row.total > 0 && row.amountType !== 'subscription' && pricingStatus(row) === 'priced') {
			let cost = item.costs.get(row.currency);
			if (!cost) {
				currencies.add(row.currency);
				item.costs.set(row.currency, cost = { count: 0, tokens: 0, amount: new Amount(), estimated: 0 });
			}
			cost.count++;
			cost.tokens += row.total;
			cost.amount.add(row.amount);
			if (row.amountType !== 'actual') cost.estimated++;
		}
		session = sessionFor(histories, row, session);
		if (!session.context) {
			session.context = { ...inputMetrics(), tool: row.tool, instance: row.instance, session: row.session,
				count: 0, first: null, last: null, peak: null };
			contexts.push(session.context);
		}
		addContext(session.context, row, input);
	}
	for (const item of models) {
		item.average = item.samples ? item.input / item.samples : null;
		item.cacheRate = item.cacheTokens ? item.read / item.cacheTokens : null;
		item.speed = item.timed ? item.output * 1000 / item.milliseconds : null;
		item.errorRate = item.requests ? item.errors / item.requests : null;
		for (const cost of item.costs.values()) {
			cost.amount = cost.amount.number();
			cost.perMillion = cost.amount / cost.tokens * 1e6;
		}
	}
	for (const context of contexts) {
		context.cacheRate = context.cacheTokens ? context.read / context.cacheTokens : null;
		context.growth = context.first != null && context.last != null && context.firstAt < context.lastAt
			? context.last - context.first : null;
	}
	return { models, contexts, currencies: [...currencies].sort() };
}

// Keep event references out of the ranking. Materialize only the group opened by the user.
export function efficiencyRows(events, item) {
	if ('session' in item) return events.filter(row => row.kind === 'usage' && row.tool === item.tool
		&& row.instance === item.instance && row.session === item.session);
	return events.filter(row => (row.kind === 'usage' || row.kind === 'error') && row.tool === item.tool
		&& (row.provider || null) === item.provider && (row.model || null) === item.model);
}

function evaluate({ totals, events, sessions }, from) {
	let toolFailures = 0, tools = 0, timed = 0, speedSamples = 0, cached = 0, cacheSamples = 0;
	let busyMs = 0, coveredFrom = Infinity, retries = 0, identified = 0;
	const requests = new Set(), attempts = new Set();
	let missingRequest = 0;
	// Walk backwards so overlapping request intervals from concurrent sessions count once.
	for (let i = events.length - 1; i >= 0; i--) {
		const row = events[i];
		if (row.kind === 'tool_error') toolFailures++;
		if (row.kind === 'tool' || row.kind === 'tool_error') tools++;
		if (row.kind !== 'usage' && row.kind !== 'error') continue;
		if (!row.failedUsage && row.request) {
			const key = JSON.stringify([row.tool, row.instance, row.session, row.request]);
			const attempt = row.attempt == null ? null : `${key}:${row.attempt}`;
			if (!attempt || !attempts.has(attempt)) {
				identified++;
				if (requests.has(key)) retries++;
				requests.add(key);
				if (attempt) attempts.add(attempt);
			}
		} else if (!row.failedUsage) missingRequest++;
		if (row.durationMs > 0) {
			timed++;
			const start = Math.max(from, row.time - row.durationMs);
			busyMs += Math.max(0, Math.min(row.time, coveredFrom) - start);
			coveredFrom = Math.min(coveredFrom, start);
			if (row.kind === 'usage' && row.output != null) speedSamples++;
		}
		if (row.kind === 'usage' && row.cacheRead != null) {
			cacheSamples++;
			if (row.cacheRead > 0) cached++;
		}
	}
	const ratio = (n, d) => d ? `${n}/${d}（${(100 * n / d).toFixed(1)}%）` : '未知（分母为 0）';
	const peak = sessions.reduce((best, s) => s.total != null && (!best || s.total > best.total) ? s : best, null);
	return [
		{ title: '请求活跃时长', detail: `${timed ? (busyMs / 1000).toFixed(1) + ' 秒' : unknown}，按结束时间和耗时合并重叠区间，覆盖 ${timed}/${totals.requests} 次尝试` },
		{ title: '重试率', detail: `同一会话重复请求标识的额外尝试 ${ratio(retries, identified)}，已知尝试编号去重，缺少请求标识 ${missingRequest} 条` },
		{ title: '请求错误率', detail: `错误尝试占全部请求尝试 ${ratio(totals.errorCount, totals.requests)}，恢复 ${totals.recovered}，确认失败 ${totals.finalFailures}，结果未知 ${totals.unresolved}` },
		{ title: '计价覆盖率', detail: `有金额、币种和费用类型的用量记录占 ${ratio(totals.count - totals.unpriced, totals.count)}，含来源估算、本地估算与订阅等价。未计价 ${totals.unpriced} 条，其中 ${totals.unpriced - totals.unpricedKnown} 条缺少 Token 总量` },
		{ title: '缓存读取占比', detail: `从缓存读取的 Token 占完整输入 ${totals.cacheSamples ? ratio(totals.cacheSampleRead, totals.cacheSampleInput) : unknown}，覆盖 ${totals.cacheSamples}/${totals.count} 条用量记录` },
		{ title: '缓存读取频率', detail: `有缓存读取的用量记录占已知记录 ${ratio(cached, cacheSamples)}，缺失 ${totals.count - cacheSamples} 条` },
		{ title: '工具失败率', detail: `工具错误占工具结果 ${ratio(toolFailures, tools)}` },
		{ title: '输出速度', detail: `${totals.speed == null ? unknown : totals.speed.toFixed(2) + ' Token/秒'}，已知输出总数除以对应耗时，覆盖 ${speedSamples}/${totals.count} 条` },
		{ title: '子任务占比', detail: `子任务占类型已知的会话 ${ratio(totals.children, totals.sessions + totals.children)}，未知 ${totals.unknownSessions} 个` },
		{ title: '异常消耗排查', detail: peak ? `最高用量会话 ${peak.tool} · ${peak.instance} · ${peak.session}，占已知总量 ${ratio(peak.total, totals.total)}，缺失 ${totals.count - totals.known} 条` : '未知，缺少总量记录' },
	];
}

function queryHistory(rows, options, mode) {
	const { from = 0, to = endOfTime, filters = {}, search = '', groupBy = 'tool', bucket = 'day', compare = null } = options;
	const comparisonRange = comparisonPeriod(from, to, compare, options.preset);
	// A rolling window remains current while its snapshot is transferred and rendered.
	let currentWindow = options.currentWindow;
	if (currentWindow === undefined) {
		const now = Date.now();
		currentWindow = options.preset === '5h' || options.preset === '24h' || (from <= now && now < to);
	}
	const metadata = { from, to, currentWindow, timeZone: zone, filters: Object.fromEntries(Object.entries(filters).filter(([k, v]) => dimensions.has(k) && v)),
		groupBy: dimensions.has(groupBy) ? groupBy : 'tool', bucket, compare, comparisonRange, search: search.trim() };
	if (metadata.filters.errorClass) metadata.filters.errorClass = errorCode(metadata.filters.errorClass);
	const history = Array.isArray(rows) ? prepareHistory(rows) : rows;
	const result = history.query(metadata, mode);
	result.metadata = metadata;
	return result;
}

export function activityHistory(rows, options = {}) {
	return queryHistory(rows, { ...options, compare: null }, 'activity');
}

export function summarizeHistory(rows, options = {}) {
	return queryHistory(rows, options, 'summary');
}

export function analyze(rows, options = {}) {
	const result = queryHistory(rows, options, 'detail');
	let evaluation;
	return { ...result, get evaluation() { return evaluation ??= evaluate(result, result.metadata.from); } };
}

const columns = {
	count: '用量记录', known: '总量已知', total: '总 Token', input: '输入', output: '输出', cacheRead: '缓存读', cacheWrite: '缓存写',
	requests: '请求尝试', errorCount: '请求错误', recovered: '恢复', finalFailures: '确认失败', unresolved: '结果未知', errorRate: '错误率（比例）',
	active: '活跃', failed: '异常', sessionCount: '会话总数', sessions: '主会话', children: '子任务', newSessions: '新主会话', unknownSessions: '类型未知',
	speed: '输出 Token/秒', unpriced: '费用未覆盖', costs: '分币种费用',
	cacheSamples: '缓存占比样本数', cacheSampleRead: '样本缓存读取 Token', cacheSampleInput: '样本完整输入 Token', cacheReadRate: '缓存读取占比（比例）',
	unpricedKnown: '总量已知的未计价记录', unpricedTokens: '已知未计价 Token', pricingRate: '计价覆盖率（比例）',
};

const cacheColumns = {
	count: '缓存费用样本数', withoutCache: '无缓存估算', withCache: '有缓存估算', readSavings: '读取节省',
	writePremium: '写入差额', netSavings: '缓存净节省', savingsRate: '缓存净节省率（比例）',
};

const identifiers = new Set(['session', 'parent', 'request', 'id']);

export function report(result, format, modelRows = []) {
	const { metadata, totals, trend, comparison, unpricedModels } = result;
	const scope = { ...metadata, search: metadata.search ? '已应用（隐藏关键词）' : '无', missing: '未知（JSON 为 null），数值仅合计已知项，区间不含结束时间' };
	// Export aggregate tables only. No event payloads, session details or free-text queries.
	for (const field of identifiers) {
		if (!(field in metadata.filters)) continue;
		if (scope.filters === metadata.filters) scope.filters = { ...metadata.filters };
		scope.filters[field] = '已隐藏';
	}
	const groups = identifiers.has(scope.groupBy) ? result.groups.map((group, i) => ({ ...group, key: `已隐藏 ${i + 1}` })) : result.groups;
	if (format === 'json') return JSON.stringify({ metadata: scope, totals, comparison, groups, trend, unpricedModels,
		modelTrend: modelRows.length ? modelRows : undefined }, null, 2);
	const span = ({ from, to }) => to === endOfTime && !from ? '全部历史' : `${new Date(from).toLocaleString('zh-CN')} 至 ${new Date(to).toLocaleString('zh-CN')}`;
	const info = [['区间', span(scope)], ['时区', zone], ['筛选', JSON.stringify(scope.filters)], ['搜索', scope.search],
		['分组', scope.groupBy], ['粒度', scope.bucket], ['说明', scope.missing]];
	if (scope.comparisonRange) info.push([scope.compare === 'year' ? '同比' : '环比', span(scope.comparisonRange)]);
	const hasCacheCosts = totals.cacheCosts.length || comparison?.cacheCosts.length;
	if (hasCacheCosts) {
		info.push(['缓存费用', '按本地单价对同一批记录估算，含输出费用。净节省等于读取节省减去写入差额，负数表示多花费。']);
	}
	const types = { actual: '实际', estimated: '估算', subscription: '订阅等价', local: '本地估算' };
	function value(stats, key) {
		if (key === 'costs') return stats.costs.map(c => `${types[c.amountType]} ${c.currency} ${c.amount}`).join(' / ') || unknown;
		return stats[key] ?? unknown;
	}
	function eachStats(visit) {
		visit('合计', totals);
		if (comparison) visit('对比', comparison);
		for (const group of groups) visit('分组', group);
		for (const point of trend) visit('趋势', point);
	}
	if (format === 'csv') {
		const keys = Object.keys(columns);
		const cacheKeys = hasCacheCosts ? Object.keys(cacheColumns) : [];
		const header = ['统计项', '名称', ...Object.values(columns), ...cacheKeys.map(k => cacheColumns[k])];
		const data = [];
		eachStats((label, stats) => {
			const line = [label, stats.key ?? '全部', ...keys.map(k => value(stats, k))];
			for (const key of cacheKeys) line.push(stats.cacheCosts.map(c => `${c.currency} ${c[key] ?? unknown}`).join(' / ') || unknown);
			data.push(line);
		});
		// Keep a single rectangular data table. Model details are a subset of the current total.
		header.push('工具', '供应商');
		for (const line of data) line.push('', '');
		for (const { tool, provider, model, count, known, total } of unpricedModels) {
			const stats = { count, known, total, unpriced: count, unpricedKnown: known, unpricedTokens: total, pricingRate: 0 };
			data.push(['未计价明细', model, ...keys.map(key => stats[key] ?? unknown), ...cacheKeys.map(() => ''), tool, provider]);
		}
		if (modelRows.length) {
			header.push('时段');
			for (const line of data) line.push('');
			for (const row of modelRows) {
				data.push(['时段模型明细', row.model, ...keys.map(k => value(row, k)), ...cacheKeys.map(() => ''), row.tool, row.provider, row.key]);
			}
		}
		const cell = value => {
			const text = String(value).replaceAll('"', '""');
			return `"${/^\s*[=+@-]/.test(text) ? "'" : ''}${text}"`;
		};
		return '\uFEFF' + [...info, header, ...data].map(line => line.map(cell).join(',')).join('\r\n');
	}
	if (format !== 'md') throw new RangeError('未知报告格式');
	const escape = value => String(value).replace(/[\r\n]/g, ' ').replace(/[\\|`*[\]<>]/g, '\\$&');
	const lines = ['# 用量报告', '', ...info.map(([label, value]) => `- ${label}　${escape(value)}`)];
	const percent = new Intl.NumberFormat('zh-CN', { style: 'percent', maximumSignificantDigits: 17, useGrouping: false });
	const rate = n => n == null ? unknown : percent.format(n);
	function row(...cells) {
		lines.push(`| ${cells.map(cell => escape(cell ?? unknown)).join(' | ')} |`);
	}
	function table(title, headers, labels, note) {
		lines.push('', title, '');
		if (note) lines.push(note, '');
		row(...headers);
		row(...headers.map((_, i) => i < labels ? '---' : '---:'));
	}
	function summary(label, s) {
		row(label, s.total, s.count, s.requests, s.errorCount, s.unpriced, value(s, 'costs'));
	}
	table('## 摘要', ['区间', '已知 Token', '用量记录', '请求尝试', '请求错误', '未计价记录', '分币种费用'], 1);
	summary('本期', totals);
	if (comparison) summary('对比期', comparison);

	function topic(title, headers, cells, note) {
		table(`## ${title}`, ['统计项', '名称', ...headers], 2, note);
		eachStats((label, s) => row(label, s.key ?? '全部', ...cells(s)));
	}
	topic('用量与输出速度', ['用量记录', '总量已知的记录', '已知 Token', '输出 Token/秒'],
		s => [s.count, s.known, s.total, s.speed]);
	topic('输入与输出', ['输入', '输出', '缓存读取', '缓存写入'], s => [s.input, s.output, s.cacheRead, s.cacheWrite],
		'单位为 Token。各工具统计缓存的方式不同，总量以工具记录为准。');
	topic('请求与错误', ['请求尝试', '请求错误', '错误率', '重试已恢复', '确认失败', '结果未知'],
		s => [s.requests, s.errorCount, rate(s.errorRate), s.recovered, s.finalFailures, s.unresolved],
		'错误率为请求错误次数占全部请求尝试的比例。');
	topic('会话构成', ['会话总数', '主会话', '其中新增', '子任务', '类型未知'],
		s => [s.sessionCount, s.sessions, s.newSessions, s.children, s.unknownSessions]);
	topic('会话状态', ['运行中', '异常'], s => [s.active, s.failed]);
	topic('费用与计价覆盖', ['未计价记录', '其中总量已知', '已知未计价 Token', '计价覆盖率', '分币种费用'],
		s => [s.unpriced, s.unpricedKnown, s.unpricedTokens, rate(s.pricingRate), value(s, 'costs')],
		'计价覆盖率为已计价记录占全部用量记录的比例。');
	topic('缓存读取占比', ['样本数', '样本缓存读取 Token', '样本完整输入 Token', '缓存读取占比'],
		s => [s.cacheSamples, s.cacheSampleRead, s.cacheSampleInput, rate(s.cacheReadRate)],
		'缓存读取占比按同一批样本的缓存读取量除以完整输入量计算。');
	if (hasCacheCosts) {
		function cacheTable(title, headers, cells, note) {
			table(`## ${title}`, ['统计项', '名称', '币种', ...headers], 3, note);
			eachStats((label, s) => {
				if (!s.cacheCosts.length) row(label, s.key ?? '全部', unknown, ...headers.map(() => unknown));
				for (const cost of s.cacheCosts) row(label, s.key ?? '全部', cost.currency, ...cells(cost));
			});
		}
		cacheTable('缓存费用估算', ['样本数', '无缓存估算', '有缓存估算'], c => [c.count, c.withoutCache, c.withCache]);
		cacheTable('缓存净节省', ['读取节省', '写入差额', '净节省', '净节省率'],
			c => [c.readSavings, c.writePremium, c.netSavings, rate(c.savingsRate)], '净节省率为净节省除以无缓存估算费用。');
	}
	if (modelRows.length) {
		lines.push('', '## 当前区间时段模型明细');
		function models(title, headers, cells) {
			table(`### ${title}`, ['时段', '工具', '供应商', '模型', ...headers], 4);
			for (const s of modelRows) row(s.key, s.tool, s.provider, s.model, ...cells(s));
		}
		models('用量', ['用量记录', '总量已知的记录', '已知 Token'], s => [s.count, s.known, s.total]);
		models('输入与输出（Token）', ['输入', '输出', '缓存读取', '缓存写入'], s => [s.input, s.output, s.cacheRead, s.cacheWrite]);
		models('费用', ['未计价记录', '分币种费用'], s => [s.unpriced, value(s, 'costs')]);
	}
	if (unpricedModels.length) {
		table('## 当前区间未计价明细', ['工具', '供应商', '模型', '已知 Token', '总量已知的记录', '未计价记录'], 3);
		for (const s of unpricedModels) row(s.tool, s.provider, s.model, s.total, s.known, s.count);
	}
	return lines.join('\n');
}
