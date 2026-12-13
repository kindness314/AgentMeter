import { closeSync, createReadStream, openSync, readSync } from 'node:fs';
import { pipeline } from 'node:stream/promises';
import { setImmediate } from 'node:timers/promises';
import { createGunzip } from 'node:zlib';
import type { UsageEvent } from '../events';

export const roots: Record<string, string[]> = {
	omp: ['.omp/agent/sessions'], pi: ['.pi/agent/sessions'],
	codex: ['.codex/sessions', '.codex/archived_sessions'],
	claude: ['.claude/projects', '.claude/transcripts'],
};

export function matches(tool: string, relative: string): boolean {
	if (tool === 'omp' && /(?:^|\/)changes\.jsonl(?:\.gz)?$/i.test(relative)) return false;
	if (!Object.hasOwn(roots, tool) || !/\.jsonl(?:\.gz)?$/i.test(relative)) return false;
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
	previous?: Row;
	recent?: [string, boolean][];
}
// Cold resume replays metadata only. Keep hot append cursors bounded and free of message content.
const cursors = new Map<string, State>();
const split = '输入、输出、缓存读写分列';
function claudeCacheWrite(value: unknown) {
	if (value == null) return;
	const { ephemeral_5m_input_tokens: short, ephemeral_1h_input_tokens: long } = object(value);
	if (short === undefined) return count(long);
	if (long === undefined) return count(short);
	const fiveMinutes = count(short), oneHour = count(long);
	return fiveMinutes != null && oneHour != null ? count(fiveMinutes + oneHour) : undefined;
}
function tokens(u: Row, tool: string) {
	const codex = tool === 'codex';
	const input = count(u.input ?? u.input_tokens);
	const output = count(u.output ?? u.output_tokens);
	const cacheRead = count(u.cacheRead ?? u.cache_read_input_tokens ?? u.cached_input_tokens);
	// Claude's TTL buckets describe cache creation, never an additional charge on top of its aggregate.
	const cacheWrite = count(u.cacheWrite ?? u.cache_creation_input_tokens ?? (tool === 'claude' ? claudeCacheWrite(u.cache_creation) : undefined));
	let total = count(u.totalTokens ?? u.total_tokens);
	if (total == null && input != null && output != null) {
		const sum = input + output + (codex ? 0 : (cacheRead ?? 0) + (cacheWrite ?? 0));
		total = tool === 'claude' ? count(sum) : sum;
	}
	return { input, output, cacheRead, cacheWrite, total, metering: codex ? '输入包含缓存读取，输出包含推理' : split };
}

function codexUsage(state: State, info: Row) {
	const last = object(info.last_token_usage);
	const current = object(info.total_token_usage);
	const total = count(current.total_tokens);
	if (total == null) return Object.keys(last).length ? tokens(last, 'codex') : undefined;
	const before = state.previous;
	const prior = count(before?.total_tokens);
	const delta: Row = {};
	const snapshot: Row = {};
	for (const key of ['input_tokens','cached_input_tokens','output_tokens','total_tokens']) {
		const value = count(current[key]);
		const previous = count(before?.[key]);
		snapshot[key] = value;
		if (value != null && previous != null) delta[key] = count(value - previous);
	}
	state.previous = snapshot;
	if (total === prior || total === 0) return;
	if (count(last.total_tokens) != null) return tokens(last, 'codex');
	return tokens(prior == null || total < prior ? current : delta, 'codex');
}

function decode(tool: string, relative: string, state: State, row: Row, position: number): UsageEvent[] {
	const p = object(row.payload);
	const m = row.type === 'model_usage' ? row : object(row.message);
	const stamp = row.timestamp ?? p.timestamp ?? m.timestamp;
	const time = typeof stamp === 'number' ? stamp : Date.parse(String(stamp));
	const codex = tool === 'codex';
	const claude = tool === 'claude';
	const header = codex ? row.type === 'session_meta' : !claude && row.type === 'session';
	if (header) {
		const h = codex ? p : row;
		const source = object(h.source);
		const spawn = object(object(source.subagent).thread_spawn);
		const parent = text(spawn.parent_thread_id ?? h.parentSessionId ?? h.parentSession ?? h.forked_from_id ?? h.branchOf);
		state.parent = parent?.split(/[\\/]/).pop()?.replace(/^\d{4}-\d\d-\d\dT[^_]+_/, '').replace(/\.jsonl(?:\.gz)?$/, '');
		state.origin = source.subagent || h.forkTrigger === 'task' || (parent && !h.forkTrigger && !h.forked_from_id) ? 'child' : 'main';
		const session = text(h.id);
		if (session !== state.session) {
			state.previous = undefined;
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
	const inherited = state.parent && state.start != null && time < state.start;
	const request = text(row.requestId ?? m.requestId ?? p.request_id);
	const id = text(row.id ?? row.uuid ?? p.event_id) ?? `line-${position}`;
	const event: UsageEvent = { session: state.session, id, time, kind: 'unknown', parent: state.parent, origin: state.origin,
		project: state.project, provider: state.provider, model: state.model, entry: state.entry, request };
	if (header) return [{ ...event, id: 'session', kind: 'session' }];
	if (codex && row.type === 'event_msg' && p.type === 'token_count') {
		const usage = codexUsage(state, object(p.info));
		if (!usage || inherited) return [];
		return [{ ...event, ...usage, id: request ?? `tokens-${time}-${count(state.previous?.total_tokens) ?? usage.total}`, kind: 'usage', model: text(p.model) ?? state.model }];
	}
	if (inherited) return [];
	if (codex && row.type === 'event_msg') {
		switch (p.type) {
			case 'task_started': case 'turn_started': case 'user_message': event.kind = 'active'; break;
			case 'task_complete': case 'turn_complete': {
				// This resolves the turn. An independent request error may already have been emitted.
				const error = object(p.error);
				event.kind = typeof error.message === 'string' ? 'failed' : 'completed';
				if (event.kind === 'failed') event.errorClass = codexFailure(error);
				event.durationMs = count(p.duration_ms);
				break;
			}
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
		if (results.length) return results.map((item, index) => ({ ...event, id: `${id}:${index}`, kind: item.is_error ? 'tool_error' : 'tool', errorClass: item.is_error ? '工具' : undefined }));
		return [{ ...event, kind: 'active' }];
	}
	if (role === 'toolResult') return [{ ...event, kind: m.isError ? 'tool_error' : 'tool', errorClass: m.isError ? '工具' : undefined }];
	if (role !== 'assistant' && row.type !== 'model_usage') return [];
	const u = object(m.usage);
	// Older Claude transcripts may store a per-response estimate outside message.usage.
	const error = row.isApiErrorMessage || m.stopReason === 'error' || m.stopReason === 'aborted' || m.errorMessage;
	const recorded = claude && !error && row.type === 'assistant' && typeof row.costUSD === 'number'
		&& Number.isFinite(row.costUSD) && row.costUSD >= 0 ? row.costUSD : undefined;
	const nested = object(u.cost).total;
	const cost = recorded ?? (typeof nested === 'number' && Number.isFinite(nested) && nested > 0 ? nested : undefined);
	if (claude) event.id = text(m.id) ?? request ?? id;
	event.kind = error ? 'error' : (recorded != null || Object.keys(u).length) ? 'usage' : 'unknown';
	if (error) event.errorClass = classify(m.errorMessage ?? row.error ?? m.stopReason);
	if (cost != null) Object.assign(event, { amount: cost, amountType: 'estimated', currency: 'USD' });
	Object.assign(event, tokens(u, tool), { model: text(m.model) ?? state.model, provider: text(m.provider) ?? state.provider,
		protocol: text(m.api), durationMs: count(m.duration ?? m.durationMs) });
	const stop = m.stopReason ?? m.stop_reason;
	if (!error && row.type !== 'model_usage' && (stop === 'stop' || stop === 'end_turn')) return [event, { ...eventBase(event), id: `${event.id}:end`, kind: 'completed' }];
	return [event];
}

function eventBase({ session, time, project, parent, origin }: UsageEvent) {
	return { session, time, project, parent, origin };
}

export async function read(input: { tool: string; file: string; relative: string; offset: number; modified: number; size: number }) {
	const { tool, file, relative, offset, size } = input;
	if (!matches(tool, relative)) throw Error('unsupported');
	const events: UsageEvent[] = [];
	if (offset === size) return { next: offset, events };
	const compressed = /\.gz$/i.test(relative);
	const key = `${tool}:${file}`;
	const cached = cursors.get(key);
	const state: State = !compressed && offset && cached?.next === offset ? { ...cached } : { next: 0 };
	// False means the first measured Claude segment still lacks a price.
	const seen = new Map(state.recent);
	let records = 0;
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
		for (const event of decode(tool, relative, state, row, position)) {
			if (!Number.isSafeInteger(event.time)) throw Error('malformed');
			const identity = `${event.session}\0${event.id}`;
			const complete = seen.get(identity);
			if (complete === true) continue;
			if (complete === false) {
				if (event.kind !== 'usage' || event.amount == null) continue;
				seen.set(identity,true);
			} else if (tool === 'claude' && (event.kind === 'unknown' || event.kind === 'usage')) {
				// Text and price-only fragments can precede the first measured usage.
				if (event.total != null) seen.set(identity,event.amount != null);
			} else seen.set(identity,true);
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
		if (compressed) {
			const stream = createReadStream(file, { end: size - 1, highWaterMark: Math.min(block, size) });
			await pipeline(stream, createGunzip(), async (chunks: AsyncIterable<Buffer>) => {
				for await (const chunk of chunks) scan(chunk);
			});
		} else {
			// Avoid a stream pipeline per transcript. Keep the original stat boundary even during appends.
			const fd = openSync(file, 'r');
			try {
				let position = state.next;
				while (position < size) {
					const buffer = Buffer.allocUnsafe(Math.min(block, size - position));
					const n = readSync(fd, buffer, 0, buffer.length, position);
					if (!n) throw Error('malformed');
					scan(n === buffer.length ? buffer : buffer.subarray(0, n));
					position += n;
					if (position < size) await setImmediate();
				}
			} finally { closeSync(fd); }
		}
		if (pending) consume(parts.length === 1 ? parts[0] : Buffer.concat(parts, pending), pending, !compressed);
	} catch (error) {
		if (error instanceof Error && error.message === 'unsupported') throw error;
		throw Error(['EPERM','EACCES','EBUSY','ENOENT'].includes((error as NodeJS.ErrnoException).code ?? '') ? 'locked' : 'malformed');
	}
	if (records && !state.session) throw Error('unsupported');
	if (!compressed && state.next) {
		cursors.delete(key);
		if (cursors.size >= 256) cursors.delete(cursors.keys().next().value!);
		// Segments of a streamed reply can straddle polls and have different timestamps.
		if (tool === 'claude') {
			state.recent = [];
			let skip = seen.size - 64;
			for (const identity of seen.keys()) if (skip-- <= 0) state.recent.push([identity,seen.get(identity)!]);
		}
		cursors.set(key, state);
	}
	return { next: compressed ? size : state.next, events };
}
