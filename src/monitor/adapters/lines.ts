import { createHash } from 'node:crypto';
import { closeSync, createReadStream, fstatSync, openSync, readSync, type Stats } from 'node:fs';
import { pipeline } from 'node:stream/promises';
import { setImmediate } from 'node:timers/promises';
import { createGunzip } from 'node:zlib';
import { scanArchive } from './zstd';
import { native } from '../native';
import { fillsClaudeCache, type PendingUsage, type QuotaReading, type UsageEvent } from '../events';

export const roots: Record<string, string[]> = {
	omp: ['.omp/agent/sessions'], pi: ['.pi/agent/sessions'],
	codex: ['.codex/sessions', '.codex/archived_sessions'],
	claude: ['.claude/projects', '.claude/transcripts'],
};

export function matches(tool: string, relative: string): boolean {
	if (tool === 'omp' && /(?:^|\/)changes\.jsonl(?:\.gz)?$/i.test(relative)) return false;
	if (!Object.hasOwn(roots, tool)) return false;
	if (!/\.jsonl(?:\.gz)?$/i.test(relative) && !(tool === 'codex' && /\.jsonl\.zst$/i.test(relative))) return false;
	return relative.split('/').every(part => part && !/^[.]|[\\:]|(?:^|[._-])(?:auth|oauth|credentials?|api[_-]?keys?|secrets?|tokens?|settings|config|history|debug|telemetry|cookies?)(?:[._-]|$)/i.test(part));
}

type Row = Record<string, unknown>;
function object(value: unknown): Row {
	return value && typeof value === 'object' && !Array.isArray(value) ? value as Row : {};
}
function text(value: unknown) {
	return typeof value === 'string' && value.length && value.length <= 1024 && !/[\x00-\x1f]/.test(value) ? value : undefined;
}
function count(value: unknown) {
	return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0 ? value : undefined;
}
function classify(value: unknown) {
	const reason = typeof value === 'string' ? value : '';
	if (/quota|credit|billing|balance/i.test(reason)) return '配额';
	if (/429|rate.limit|too many requests/i.test(reason)) return '限流';
	if (/401|403|auth|api.key|forbidden/i.test(reason)) return '认证';
	if (/network|timeout|timed.out|econn|dns|fetch failed/i.test(reason)) return '网络';
	if (/context|too.long|token.limit/i.test(reason)) return '上下文';
	if (/model/i.test(reason)) return '模型';
	if (/abort|cancel|interrupt/i.test(reason)) return '中断';
	if (/5\d\d|server|overload|unavailable/i.test(reason)) return '服务';
	return '未知';
}

function codexFailure(error: Row) {
	const info = error.codex_error_info;
	switch (info) {
		case 'session_budget_exceeded': case 'usage_limit_exceeded': case 'api_key_spend_limit_exceeded':
		case 'project_spend_limit_exceeded': case 'organization_spend_limit_exceeded': case 'gateway_spend_limit_exceeded': return '配额';
		case 'rate_limit_exceeded': return '限流';
		case 'context_window_exceeded': return '上下文';
		case 'unauthorized': return '认证';
		case 'model_not_found': return '模型';
		case 'flex_unavailable': case 'server_overloaded': case 'policy_capacity_unavailable': case 'internal_server_error': return '服务';
	}
	const details = object(info);
	const connection = details.http_connection_failed ?? details.response_stream_connection_failed ?? details.response_stream_disconnected;
	const status = count(object(connection ?? details.response_too_many_failed_attempts).http_status_code);
	if (status === 429) return '限流';
	if (status === 401 || status === 403) return '认证';
	if (status != null && status >= 500 && status < 600) return '服务';
	return connection ? '网络' : classify(error.message);
}

function measured(usage: PendingUsage, amount = usage.amount, cache = usage): PendingUsage | true {
	const {cacheWrite, cacheWriteLong} = cache;
	if (cacheWriteLong != null && amount != null) return true;
	const {time, request, input, output, cacheRead} = usage;
	return {time, request, input, output, cacheRead, cacheWrite, cacheWriteLong, amount};
}

interface State {
	next: number;
	session?: string;
	parent?: string;
	origin?: string;
	project?: string;
	provider?: string;
	model?: string;
	entry?: string;
	start?: number;
	forkedAt?: string;
	embeddedParent?: boolean;
	inheritedTurn?: boolean;
	previous?: Row;
	reported?: Row;
	previousUsageId?: string;
	counterTime?: number;
	counterIds?: Map<number, number>;
	questions?: Set<string>;
	recent?: [string, true | PendingUsage][];
}
// Cold resume replays metadata only. Keep hot append cursors bounded and free of message content.
const cursors = new Map<string, {state: State; anchor: string}>();
const split = '输入、输出、缓存读写分列';
function tokens(u: Row, tool: string) {
	const codex = tool === 'codex';
	const input = count(u.input ?? u.input_tokens);
	const output = count(u.output ?? u.output_tokens);
	const cacheRead = count(u.cacheRead ?? u.cache_read_input_tokens ?? u.cached_input_tokens);
	// Claude's TTL buckets describe cache creation, never an additional charge on top of its aggregate.
	const aggregate = u.cacheWrite ?? u.cache_creation_input_tokens;
	let cacheWrite = count(aggregate), cacheWriteLong: number | undefined;
	if (tool === 'claude' && u.cache_creation != null) {
		const {ephemeral_5m_input_tokens: short, ephemeral_1h_input_tokens: long} = object(u.cache_creation);
		const fiveMinutes = count(short), oneHour = count(long);
		if (aggregate == null) {
			if (short === undefined) cacheWrite = oneHour;
			else if (long === undefined) cacheWrite = fiveMinutes;
			else if (fiveMinutes != null && oneHour != null) cacheWrite = count(fiveMinutes + oneHour);
		}
		if (oneHour != null && cacheWrite != null && oneHour <= cacheWrite &&
			(short === undefined || fiveMinutes === cacheWrite - oneHour)) cacheWriteLong = oneHour;
	}
	let total = count(u.totalTokens ?? u.total_tokens);
	if (total == null && input != null && output != null) {
		const sum = input + output + (codex ? 0 : (cacheRead ?? 0) + (cacheWrite ?? 0));
		total = tool === 'claude' ? count(sum) : sum;
	}
	return { input, output, cacheRead, cacheWrite, cacheWriteLong, total, metering: codex ? '输入包含缓存读取，输出包含推理' : split };
}

function codexStep(snapshot: Row, before: Row | undefined, total: number) {
	const prior = count(before?.total_tokens);
	if (total === prior || total === 0) return;
	if (!before || prior == null || total < prior) return tokens(snapshot,'codex');
	const delta: Row = {};
	for (const key of ['input_tokens','cached_input_tokens','output_tokens','total_tokens']) {
		const value = count(snapshot[key]), previous = count(before[key]);
		if (value != null && previous != null) delta[key] = count(value - previous);
	}
	return tokens(delta,'codex');
}

function codexUsage(state: State, info: Row) {
	const last = object(info.last_token_usage);
	const current = object(info.total_token_usage);
	// Codex includes cache reads in input and reasoning in output. A cumulative
	// snapshot can omit its total while still supplying both complete components.
	const reported = count(current.total_tokens);
	const total = reported ?? (current.total_tokens == null ? count(tokens(current,'codex').total) : undefined);
	if (total == null) return Object.keys(last).length ? {usage:tokens(last,'codex')} : undefined;
	const before = state.previous, legacy = state.reported;
	const snapshot = {input_tokens:count(current.input_tokens),output_tokens:count(current.output_tokens),
		cached_input_tokens:count(current.cached_input_tokens),total_tokens:total};
	state.previous = snapshot;
	if (reported != null) state.reported = snapshot;
	const step = codexStep(snapshot,before,total);
	// v4 tracked explicit cumulative totals only. In their absence it persisted
	// the last components, even when those components omitted total_tokens.
	const single = count(last.total_tokens) != null;
	const old = reported == null ? (Object.keys(last).length ? tokens(last,'codex') : undefined)
		: before !== legacy && total !== legacy?.total_tokens && total > 0
			? (single ? tokens(last,'codex') : codexStep(snapshot,legacy,total)) : undefined;
	if (!step) {
		if (old && total > 0 && state.previousUsageId) return {usage:old, duplicateOf:state.previousUsageId};
		return;
	}
	if (!single) return old ? {usage:step,total,codexLegacy:old} : {usage:step,total};
	const usage = tokens(last,'codex');
	// Never assign a multi-request delta to one response or replace an explicit zero.
	if (usage.total === step.total && (usage.input == null || usage.input === step.input)
		&& (usage.output == null || usage.output === step.output)) {
		usage.input ??= step.input;
		usage.output ??= step.output;
		if (step.cacheRead != null && usage.input != null && step.cacheRead <= usage.input) usage.cacheRead ??= step.cacheRead;
	}
	return {usage,total};
}

// Keep only call IDs. Several questions can be outstanding in a single session.
function ask(state: State, id: unknown) {
	const key = text(id);
	if (!key) return false;
	const questions = state.questions ??= new Set();
	questions.add(key);
	return true;
}
function answered(state: State, id: unknown) {
	const key = text(id);
	return key && state.questions?.delete(key) && !state.questions.size;
}

function quotaWindow(value: unknown, time: number, now: number) {
	const {used_percent:usedPercent,window_minutes:windowMinutes,resets_at} = object(value);
	// The upstream RateLimitWindow permits usage above 100 percent.
	if (typeof usedPercent !== 'number' || !Number.isFinite(usedPercent) || usedPercent < 0) return;
	if (typeof windowMinutes !== 'number' || !Number.isSafeInteger(windowMinutes) || windowMinutes <= 0 || windowMinutes > 31*1440) return;
	const resetAt = (count(resets_at) ?? 0)*1000;
	if (resetAt <= now || resetAt > time + windowMinutes*60000 + 1000) return;
	return {usedPercent,windowMinutes,resetAt};
}

function decode(tool: string, relative: string, state: State, row: Row, position: number,
	collectQuota?: (limits: Row, time: number) => void): UsageEvent[] {
	const p = object(row.payload);
	const m = row.type === 'model_usage' ? row : object(row.message);
	const stamp = row.timestamp ?? p.timestamp ?? m.timestamp;
	const time = typeof stamp === 'number' ? stamp : Date.parse(String(stamp));
	const codex = tool === 'codex';
	const claude = tool === 'claude';
	const header = codex ? row.type === 'session_meta' : !claude && row.type === 'session';
	if (header) {
		const h = codex ? p : row;
		state.embeddedParent = state.inheritedTurn = undefined;
		const source = object(h.source);
		const spawn = object(object(source.subagent).thread_spawn);
		const parent = text(spawn.parent_thread_id ?? h.parentSessionId ?? h.parentSession ?? h.forked_from_id ?? h.branchOf);
		state.parent = parent?.split(/[\\/]/).pop()?.replace(/^\d{4}-\d\d-\d\dT[^_]+_/, '').replace(/\.jsonl(?:\.gz)?$/, '');
		state.origin = source.subagent || h.forkTrigger === 'task' || (parent && !h.forkTrigger && !h.forked_from_id) ? 'child' : 'main';
		const session = text(h.id);
		if (session !== state.session) {
			state.previous = undefined;
			state.reported = undefined;
			state.previousUsageId = undefined;
			state.counterIds = undefined;
			state.questions = undefined;
			state.model = undefined;
		}
		state.session = session;
		state.project = text(h.cwd);
		state.provider = text(h.model_provider);
		state.entry = text(h.source);
		state.start = time;
		state.forkedAt = text(h.forkedAt);
		if (!state.session || !Number.isFinite(time)) throw Error('malformed');
	} else if (claude && text(row.sessionId)) {
		const agent = text(row.agentId) ?? relative.match(/(?:^|\/)agent-([^/]+)\.jsonl(?:\.gz)?$/)?.[1];
		const base = text(row.sessionId)!;
		const session = agent ? `${base}:${agent}` : base;
		if (session !== state.session) {
			state.questions = undefined;
			state.project = undefined;
			state.entry = undefined;
		}
		state.session = session;
		state.parent = agent ? base : text(row.parentSessionId);
		state.origin = agent || row.isSidechain || state.parent ? 'child' : 'main';
		state.project = text(row.cwd) ?? state.project;
		state.entry = text(row.entrypoint) ?? state.entry;
	}
	if (!state.session) {
		if (claude || (tool === 'omp' && row.type === 'title')) return [];
		throw Error('unsupported');
	}
	if (row.type === 'turn_context' || row.type === 'model_change') {
		state.model = text(p.model ?? row.modelId);
		state.provider = text(row.provider ?? p.model_provider) ?? state.provider;
		state.project = text(p.cwd) ?? state.project;
	}
	if (!header && state.forkedAt) {
		if (row.id === state.forkedAt) state.forkedAt = undefined;
		return [];
	}
	// Codex can rewrite outer timestamps when copying an ancestor's transcript.
	// Native turn times are in whole seconds, so keep the entire fork second.
	if (codex && state.embeddedParent && row.type === 'event_msg' && state.start != null) {
		const started = count(p.started_at);
		if (p.type === 'task_started' || p.type === 'turn_started') {
			state.inheritedTurn = started != null && started < Math.floor(state.start/1000);
			if (!state.inheritedTurn) state.embeddedParent = false;
		} else if (started != null && (p.type === 'task_complete' || p.type === 'turn_complete')) {
			state.inheritedTurn = started < Math.floor(state.start/1000);
		}
	}
	const inherited = state.inheritedTurn || (state.parent && state.start != null && time < state.start);
	// Codex emits several notifications for the same rewrite. Only the durable
	// rollout record counts, and an embedded parent can precede its first turn.
	const compaction = codex ? row.type === 'compacted' : claude ? row.type === 'system' && row.subtype === 'compact_boundary'
		: row.type === 'compaction';
	if (compaction && (state.embeddedParent || !Number.isSafeInteger(time) ||
		(typeof stamp !== 'string' && typeof stamp !== 'number'))) return [];
	const request = text(row.requestId ?? m.requestId ?? p.request_id);
	const sourceId = text(row.id ?? row.uuid ?? p.event_id);
	const id = compaction ? (sourceId ? `compaction:id:${sourceId}` : `compaction:time:${time}`) : sourceId ?? `line-${position}`;
	const event: UsageEvent = { session: state.session, id, time, kind: 'unknown', parent: state.parent, origin: state.origin,
		project: state.project, provider: state.provider, model: state.model, entry: state.entry, request };
	if (header) return [{ ...event, id: 'session', kind: 'session' }];
	if (codex && row.type === 'event_msg' && p.type === 'token_count') {
		if (!inherited && p.rate_limits && (typeof stamp === 'string' || typeof stamp === 'number')) {
			collectQuota?.(object(p.rate_limits),time);
		}
		const info = object(p.info);
		const result = codexUsage(state, info);
		if (!result || inherited) return [];
		const {usage} = result;
		let usageId = request;
		if (!usageId) {
			const previous = Object.keys(object(info.last_token_usage)).length ? state.reported : state.previous;
			const counter = count(previous?.total_tokens) ?? usage.total;
			usageId = `tokens-${time}-${counter}`;
			// The first observation owns the v4/v7 key. Later equal responses at the
			// same instant are identified by their distinct cumulative snapshots.
			if ('total' in result && result.total != null && counter != null) {
				if (state.counterTime !== time) {
					state.counterTime = time;
					state.counterIds?.clear();
				}
				const ids = state.counterIds ??= new Map();
				const first = ids.get(counter);
				if (first == null) ids.set(counter,result.total);
				else if (first !== result.total) usageId += `-${result.total}`;
			}
		}
		const measured: UsageEvent = { ...event, ...usage, id:usageId, kind:'usage', model:text(p.model) ?? state.model };
		if ('duplicateOf' in result && result.duplicateOf) {
			if (usageId === result.duplicateOf) return [];
			measured.codexDuplicateOf = result.duplicateOf;
		} else if ('total' in result && result.total != null) state.previousUsageId = usageId;
		if ('codexLegacy' in result) measured.codexLegacy = result.codexLegacy;
		return [measured];
	}
	if (inherited) return [];
	if (compaction) {
		event.kind = 'compaction';
		return [event];
	}
	if (codex && row.type === 'response_item') {
		if (p.type === 'function_call' && (p.name === 'request_user_input' || p.name === 'request_permissions') && ask(state,p.call_id))
			return [{...event,kind:'waiting'}];
		if ((p.type === 'function_call_output' || p.type === 'custom_tool_call_output') && answered(state,p.call_id)) return [{...event,kind:'active'}];
		return [];
	}
	if (!claude && !codex && row.type === 'custom' && row.customType === 'tool_execution_start') {
		const data = object(row.data);
		if (data.toolName === 'ask' && typeof data.toolCallId === 'string' && !state.questions?.has(data.toolCallId) && ask(state,data.toolCallId))
			return [{...event,kind:'waiting'}];
		return [];
	}
	if ((tool === 'pi' || tool === 'omp') && row.type === 'session_shutdown' && Number.isFinite(time)) {
		state.questions = undefined;
		return [{...event,kind:'exited'}];
	}
	if (codex && row.type === 'event_msg') {
		switch (p.type) {
			case 'request_user_input': case 'request_permissions': case 'exec_approval_request': case 'apply_patch_approval_request':
				if (!ask(state,p.call_id ?? p.id)) return [];
				return [{...event,kind:'waiting'}];
			case 'exec_command_begin': case 'patch_apply_begin':
				return answered(state,p.call_id ?? p.id) ? [{...event,kind:'active'}] : [];
			case 'user_message': return [{...event,kind:state.questions?.size ? 'waiting' : 'active'}];
			case 'task_started': case 'turn_started': event.kind = 'active'; break;
			case 'task_complete': case 'turn_complete': {
				// This resolves the turn. An independent request error may already have been emitted.
				const error = object(p.error);
				event.kind = typeof error.message === 'string' ? 'failed' : 'completed';
				if (event.kind === 'failed') event.errorClass = codexFailure(error);
				event.durationMs = count(p.duration_ms);
				break;
			}
			case 'shutdown_complete': event.kind = 'exited'; break;
			case 'turn_aborted': event.kind = 'exited'; event.errorClass = '中断'; break;
			case 'error': case 'stream_error': event.kind = 'error'; event.errorClass = classify(p.message); break;
			case 'patch_apply_end': {
				const failed = p.success === false || p.status === 'failed' || p.status === 'declined';
				if (!failed && p.success !== true && p.status !== 'completed') return [];
				const call = text(p.call_id);
				if (call) event.id = `patch:${JSON.stringify([text(p.turn_id),call])}`;
				event.kind = failed ? 'tool_error' : 'tool';
				if (failed) event.errorClass = '工具';
				break;
			}
			case 'exec_command_end': case 'mcp_tool_call_end': {
				const failed = p.status === 'failed' || (typeof p.exit_code === 'number' && p.exit_code !== 0) || object(p.result).Err != null;
				event.kind = failed ? 'tool_error' : 'tool';
				if (failed) event.errorClass = '工具';
				break;
			}
			default: return [];
		}
		if (event.kind === 'tool' || event.kind === 'tool_error') {
			if (answered(state,p.call_id)) return [event,{...eventBase(event),id:`${id}:resume`,kind:'active'}];
		} else if (event.kind !== 'error') state.questions = undefined;
		return [event];
	}
	if (codex) return [];
	if (claude && row.type === 'system' && row.subtype === 'api_error') {
		return [{ ...event, kind: 'error', attempt: count(row.retryAttempt), errorClass: classify(String(object(row.error).status ?? object(row.error).message)) }];
	}
	if (row.type !== 'message' && row.type !== 'model_usage' && !(claude && ['assistant','user'].includes(String(row.type)))) return [];
	const role = m.role ?? row.type;
	if (role === 'user') {
		const results = Array.isArray(m.content) ? m.content.filter(item => item?.type === 'tool_result') : [];
		if (results.length) {
			const events: UsageEvent[] = results.map((item, index) => ({ ...event, id: `${id}:${index}`, kind: item.is_error ? 'tool_error' : 'tool', errorClass: item.is_error ? '工具' : undefined }));
			if (results.some(item => answered(state,item.tool_use_id))) events.push({...eventBase(event),id:`${id}:resume`,kind:'active'});
			return events;
		}
		return [{ ...event, kind: state.questions?.size ? 'waiting' : 'active' }];
	}
	if (role === 'toolResult') {
		const events: UsageEvent[] = [{ ...event, kind: m.isError ? 'tool_error' : 'tool', errorClass: m.isError ? '工具' : undefined }];
		if (answered(state,m.toolCallId)) events.push({...eventBase(event),id:`${id}:resume`,kind:'active'});
		return events;
	}
	if (role !== 'assistant' && row.type !== 'model_usage') return [];
	const u = object(m.usage);
	// Older Claude transcripts may store a per-response estimate outside message.usage.
	const stop = m.stopReason ?? m.stop_reason;
	const error = row.isApiErrorMessage || stop === 'error' || stop === 'aborted' || m.errorMessage;
	const recorded = claude && !row.isApiErrorMessage && row.type === 'assistant' && typeof row.costUSD === 'number'
		&& Number.isFinite(row.costUSD) && row.costUSD >= 0 ? row.costUSD : undefined;
	const nested = object(u.cost).total;
	const cost = recorded ?? (typeof nested === 'number' && Number.isFinite(nested) && nested > 0 ? nested : undefined);
	if (claude) event.id = text(m.id) ?? request ?? id;
	event.kind = error ? 'error' : (recorded != null || Object.keys(u).length) ? 'usage' : 'unknown';
	if (error) event.errorClass = classify(m.errorMessage ?? row.error ?? stop);
	if (cost != null) Object.assign(event, { amount: cost, amountType: 'estimated', currency: 'USD' });
	Object.assign(event, tokens(u, tool), { model: text(m.model) ?? state.model, provider: text(m.provider) ?? state.provider,
		protocol: text(m.api), durationMs: count(m.duration ?? m.durationMs) });
	// Only an explicit assistant stop ends a turn. Helper usage and retryable API
	// failures can occur while the parent is still executing or awaiting input.
	if (row.type !== 'model_usage' && (stop === 'aborted' || stop === 'error')) {
		state.questions = undefined;
		return [event,{...eventBase(event),id:`${event.id}:end`,kind:stop === 'aborted' ? 'exited' : 'failed',errorClass:event.errorClass}];
	}
	if (!error && row.type !== 'model_usage') {
		let waiting = false;
		if (Array.isArray(m.content)) for (const block of m.content) {
			if (claude ? block?.type === 'tool_use' && (block.name === 'AskUserQuestion' || block.name === 'ExitPlanMode')
				: block?.type === 'toolCall' && block.name === 'ask') {
				if (ask(state,block.id)) waiting = true;
			}
		}
		if (waiting) return [event,{...eventBase(event),id:`${event.id}:waiting`,kind:'waiting'}];
		if (stop === 'stop' || stop === 'end_turn') {
			state.questions = undefined;
			return [event, { ...eventBase(event), id: `${event.id}:end`, kind: 'completed' }];
		}
	}
	if (state.questions?.size && event.kind === 'unknown')
		return [event,{...eventBase(event),id:`${event.id}:waiting`,kind:'waiting'}];
	return [event];
}

function orderState(event:UsageEvent, position:number) {
	if (event.kind === 'active' || event.kind === 'waiting' || event.kind === 'completed' || event.kind === 'failed' || event.kind === 'exited')
		event.stateOrder = position + 1;
}

function eventBase({ session, time, project, parent, origin }: UsageEvent) {
	return { session, time, project, parent, origin };
}

function logAnchor(fd: number, end: number, decoded?: Buffer) {
	const length = Math.min(end,4096);
	const buffer = Buffer.allocUnsafe(length);
	if (readSync(fd,buffer,0,length,end-length) !== length) throw Error('malformed');
	if (decoded && !buffer.subarray(length-decoded.length).equals(decoded)) throw Error('malformed');
	return createHash('sha256').update(buffer).digest('hex');
}

export async function read(input: { tool: string; file: string; relative: string; offset: number; modified: number; size: number; checkParentReplay?:boolean; logInfo?:Stats; previousAnchor?:string }) {
	const { tool, file, relative, offset, size } = input;
	if (!matches(tool, relative)) throw Error('unsupported');
	if (native) return native.read(1,input);
	const events: UsageEvent[] = [];
	if (offset === size) return { next: offset, events };
	const zstd = /\.zst$/i.test(relative);
	const compressed = zstd || /\.gz$/i.test(relative);
	const key = `${tool}:${file}`;
	let state: State = { next: 0 };
	let anchor: string | undefined;
	let seen = new Map<string,true | PendingUsage>();
	let records = 0;
	let quotas: Map<string,QuotaReading> | undefined;
	function collectQuota(limits: Row, time: number) {
		const now = Date.now();
		if (!Number.isSafeInteger(time) || time <= 0 || time > now) return;
		// Codex uses the legacy codex meter when the optional limit ID is absent.
		const limitId = text(limits.limit_id ?? 'codex');
		if (!limitId?.trim() || (quotas?.get(limitId)?.time ?? 0) > time) return;
		const primary = quotaWindow(limits.primary,time,now), secondary = quotaWindow(limits.secondary,time,now);
		if (!primary && !secondary) return;
		quotas ??= new Map();
		quotas.set(limitId,{limitId,time,primary,secondary});
	}
	let legacy: State | undefined, parentReplay: UsageEvent[] | undefined;
	function consume(line: Buffer, length: number, pendingTail = false) {
		const position = state.next;
		const raw = line.toString('utf8').trim();
		if (!raw) { state.next += length; return; }
		let row: Row;
		try { row = object(JSON.parse(raw)); } catch {
			if (pendingTail) return;
			throw Error('malformed');
		}
		state.next += length;
		records++;
		// A fork can embed the parent's session_meta immediately after its own.
		// A genuinely unrelated session_meta still starts a new transcript.
		const header = tool === 'codex' && row.type === 'session_meta';
		const embedded = header && !!state.parent && object(row.payload).id === state.parent;
		if (header) {
			legacy = embedded && input.checkParentReplay && !parentReplay ? {next:0} : undefined;
			if (legacy) parentReplay = [];
		}
		// The old parent replay never emitted compactions. It cannot retire one.
		if (legacy && row.type !== 'compacted') for (const event of decode(tool,relative,legacy,row,position)) {
			orderState(event,position);
			parentReplay!.push(event);
		}
		if (embedded) { state.embeddedParent = true; return; }
		for (const event of decode(tool, relative, state, row, position, position >= offset ? collectQuota : undefined)) {
			orderState(event,position);
			if (!Number.isSafeInteger(event.time)) throw Error('malformed');
			const identity = `${event.session}\0${event.id}`;
			const prior = seen.get(identity);
			if (prior === true) continue;
			if (prior) {
				if (event.kind !== 'usage' || (prior.request && event.request && prior.request !== event.request)) continue;
				const price = prior.amount == null && event.amount != null;
				const cache = fillsClaudeCache(prior,event);
				if (!price && !cache) continue;
				if (prior.amount != null) Object.assign(event, {amount: prior.amount, amountType: 'estimated', currency: 'USD'});
				seen.set(identity, measured(prior, event.amount, cache ? event : prior));
			} else if (tool === 'claude' && (event.kind === 'unknown' || event.kind === 'usage')) {
				// Text and price-only fragments can precede the first measured usage.
				if (event.total != null) seen.set(identity, measured(event));
			} else {
				seen.set(identity,true);
				// Claude already retains recent identities for streamed replies.
				if (event.kind === 'compaction' && tool !== 'claude') {
					state.recent ??= [];
					if (state.recent.length === 64) state.recent.shift();
					state.recent.push([identity,true]);
				}
			}
			if (position >= offset) events.push(event);
		}
	}
	const parts: Buffer[] = [];
	let pending = 0;
	function scan(chunk: Buffer) {
		let start = 0;
		while (start < chunk.length) {
			const end = chunk.indexOf(10, start);
			const piece = chunk.subarray(start, end < 0 ? chunk.length : end);
			pending += piece.length;
			if (pending > 64 * 1024 * 1024) throw Error('malformed');
			if (end < 0) { parts.push(piece); break; }
			if (parts.length) {
				parts.push(piece);
				consume(Buffer.concat(parts, pending), pending + 1);
				parts.length = 0;
			} else consume(piece, pending + 1);
			pending = 0;
			start = end + 1;
		}
	}
	const block = 512 * 1024;
	try {
		if (zstd) {
			await scanArchive(file,size,scan);
		} else if (compressed) {
			const stream = createReadStream(file, { end: size - 1, highWaterMark: Math.min(block, size) });
			await pipeline(stream, createGunzip(), async (chunks: AsyncIterable<Buffer>) => {
				for await (const chunk of chunks) scan(chunk);
			});
		} else {
			// Avoid a stream pipeline per transcript. Keep the original stat boundary even during appends.
			const fd = openSync(file, 'r');
			try {
				const before = input.logInfo ?? fstatSync(fd);
				const cached = offset && cursors.get(key);
				if (cached && cached.state.next === offset && cached.anchor === (input.previousAnchor ?? logAnchor(fd,offset))) {
					state = {...cached.state};
					if (state.questions) state.questions = new Set(state.questions);
					if (state.counterIds) state.counterIds = new Map(state.counterIds);
					if (state.recent) {
						seen = new Map(state.recent);
						if (tool !== 'claude') state.recent = state.recent.slice();
					}
				}
				const resumed = state.next;
				let position = resumed;
				let last: Buffer | undefined;
				while (position < size) {
					const buffer = Buffer.allocUnsafe(Math.min(block, size - position));
					const n = readSync(fd, buffer, 0, buffer.length, position);
					if (!n) throw Error('malformed');
					last = n === buffer.length ? buffer : buffer.subarray(0, n);
					scan(last);
					position += n;
					if (position < size) await setImmediate();
				}
				if (pending) consume(parts.length === 1 ? parts[0] : Buffer.concat(parts,pending),pending,true);
				// Bind progress to the same open file even if the path is rotated before commit.
				const start = Math.max(0,state.next-4096), base = size - (last?.length ?? 0);
				if (state.next) anchor = last && start >= base
					? createHash('sha256').update(last.subarray(start-base,state.next-base)).digest('hex')
					: logAnchor(fd,state.next,last?.subarray(0,Math.max(0,state.next-base)));
				const after = fstatSync(fd);
				if (before.ino !== after.ino || after.size < before.size) throw Error('malformed');
				if (after.size === before.size) {
					if (before.mtimeMs !== after.mtimeMs || before.ctimeMs !== after.ctimeMs) throw Error('malformed');
				} else {
					// Growth is safe only while both the resumed prefix and decoded boundary still agree.
					if (start < base && base !== resumed) throw Error('malformed');
					if (input.previousAnchor && input.previousAnchor !== logAnchor(fd,offset)) throw Error('malformed');
					if (anchor && anchor !== logAnchor(fd,state.next)) throw Error('malformed');
				}
			} finally { closeSync(fd); }
		}
		if (compressed && pending) consume(parts.length === 1 ? parts[0] : Buffer.concat(parts, pending), pending);
	} catch (error) {
		if (error instanceof Error && error.message === 'unsupported') throw error;
		throw Error(['EPERM','EACCES','EBUSY','ENOENT'].includes((error as NodeJS.ErrnoException).code ?? '') ? 'locked' : 'malformed');
	}
	if (records && !state.session) throw Error('unsupported');
	if (anchor) {
		cursors.delete(key);
		if (cursors.size >= 256) cursors.delete(cursors.keys().next().value!);
		// Segments of a streamed reply can straddle polls and have different timestamps.
		if (tool === 'claude') {
			state.recent = [];
			let skip = seen.size - 64;
			for (const identity of seen.keys()) if (skip-- <= 0) state.recent.push([identity,seen.get(identity)!]);
		}
		cursors.set(key, {state,anchor});
	}
	return { next: compressed ? size : state.next, anchor, events, parentReplay, quotas: quotas && Array.from(quotas.values()) };
}
