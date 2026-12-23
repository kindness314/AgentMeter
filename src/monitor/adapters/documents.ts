import { readFile, readdir } from "node:fs/promises";
import { basename, dirname } from "node:path";
import { revisedUsage, type UsageEvent } from "../events";
import { archiveLimit, decodeFrames } from './zstd';
import { native } from '../native';

export const roots: Record<string, string[]> = {
	gemini: [".gemini/tmp"],
	cursor: [".cursor/projects"],
	antigravity: [".gemini/antigravity-cli/cache"],
	dsh: [".dsh/sessions"],
};

type Input = { tool: string; file: string; relative: string; offset: number; modified: number; size: number };
type RecordData = Record<string, unknown>;
const uuid = "[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}";
const conversation = new RegExp(`^${uuid}$`, "i");
const cursor = new RegExp(`(?:^|/)(?:([^/]+)/)?agent-transcripts/(?:(${uuid})/(subagents/)?)?(${uuid})\\.(?:jsonl|txt)$`, "i");
const generation = /^session(?:\.v([1-9]\d*))?\.jsonl(\.zstd)?$/;

export function matches(tool: string, relativePath: string): boolean {
	if (/(^|\/)\.{1,2}(\/|$)|[\\:]|^\/|\/\//.test(relativePath)) return false;
	switch (tool) {
		case "cursor": return cursor.test(relativePath);
		case "gemini": return /(?:^|\/)chats\/session-[\w.-]+\.jsonl?$/.test(relativePath);
		case "dsh": return generation.test(basename(relativePath));
		case "antigravity": return /^(?:cache\/)?conversation_metadata\.json$/.test(relativePath);
		default: return false;
	}
}

function object(value: unknown): value is RecordData {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}
function label(value: unknown): string | undefined {
	return typeof value === "string" && /^[\p{L}\p{N}_@.\-:/+]{1,256}$/u.test(value) ? value : undefined;
}
function count(value: unknown): number | undefined {
	return typeof value === "number" && Number.isSafeInteger(value) && value >= 0 ? value : undefined;
}
function timestamp(value: unknown): number {
	const time = typeof value === "string" ? Date.parse(value) : value;
	if (typeof time !== "number" || !Number.isFinite(time) || time <= 0 || time > 8.64e15) throw Error("malformed");
	return Math.trunc(time);
}
function parse(text: string): RecordData {
	let row: unknown;
	try { row = JSON.parse(text); } catch { throw Error("malformed"); }
	if (!object(row)) throw Error("malformed");
	return row;
}
function* records(text: string) {
	let start = 0;
	while (start < text.length) {
		const end = text.indexOf("\n", start);
		const line = text.slice(start, end < 0 ? text.length : end).trim();
		if (line) yield parse(line);
		if (end < 0) break;
		start = end + 1;
	}
}

// ChatRecordingService can embed history in metadata or legacy $set checkpoints.
// Rewinding visible history does not undo usage already recorded for a message ID.
function* geminiMessages(header: RecordData, rows: Iterable<RecordData>) {
	if (Array.isArray(header.messages)) yield* header.messages;
	for (const row of rows) {
		if (typeof row.$rewindTo === "string" || object(row.$patch)) continue;
		if (typeof row.id === "string" || row.type !== undefined) {
			yield row;
			continue;
		}
		const metadata = object(row.$set) ? row.$set :
			row.sessionId === header.sessionId && typeof row.projectHash === "string" ? row : undefined;
		if (Array.isArray(metadata?.messages)) yield* metadata.messages;
	}
}

function gemini(text: string, relative: string): UsageEvent[] {
	const log = relative.endsWith(".jsonl");
	const rows = records(text);
	const header = log ? rows.next().value : parse(text);
	const session = label(header?.sessionId);
	if (!header || !session || (!log && !Array.isArray(header.messages))) throw Error("unsupported");
	const common = {session, project: label(header.projectHash) ?? relative.split("/").at(-3), entry: "CLI"};
	const events = new Map<string, UsageEvent>();
	events.set("session", {...common, kind: "session", id: "session", time: timestamp(header.startTime)});
	for (const row of log ? geminiMessages(header, rows) : header.messages as unknown[]) {
		if (!object(row)) throw Error("malformed");
		if (row.type !== "gemini" && row.type !== "error") continue;
		const key = label(row.id);
		if (!key) throw Error("malformed");
		const time = timestamp(row.timestamp);
		const model = label(row.model);
		if (row.type === "error") {
			const id = `error:${key}`;
			events.set(id, {...common, id, time, model, kind: "error"});
			continue;
		}
		const tokens = row.tokens;
		if (!object(tokens)) continue;
		const input = count(tokens.input), visible = count(tokens.output), thoughts = count(tokens.thoughts);
		const output = visible === undefined ? undefined : visible + (thoughts ?? 0);
		const total = count(tokens.total), cacheRead = count(tokens.cached);
		if (input === undefined && output === undefined && total === undefined && cacheRead === undefined) continue;
		const id = `usage:${key}`;
		const previous = events.get(id);
		const event: UsageEvent = {...common, id, time, model, kind: "usage", request: key, input, output, cacheRead, total,
			metering: "输入含缓存，输出含已报告的思考量，总量取原始记录"};
		if (previous) {
			const changed = previous.total !== total || previous.input !== input || previous.output !== output || previous.cacheRead !== cacheRead;
			event.revision = (previous.revision ?? 0) + Number(changed);
		}
		events.set(id, event);
	}
	return Array.from(events.values());
}

// deepseek-ai/deepseek-harness, session-persistence-jsonl and token-meter/usage-projection.
function dsh(text: string, version: number): UsageEvent[] {
	const rows = records(text);
	const header = rows.next().value;
	const session = label(header?.id);
	if (!header || !session || header.type !== "session" || header.version !== version || version > 4) throw Error("unsupported");
	const parent = label(header.parentSession);
	const origin = header.origin === "subagent" ? "child" : "main";
	const common = {session, parent, origin, entry: "CLI", project: typeof header.cwd === "string" ? basename(header.cwd) : undefined};
	const first: UsageEvent = {...common, kind: "session", id: "session", time: timestamp(header.createdAt)};
	const events = new Map<string, UsageEvent>();
	const attempts = new Map<string, number>();
	// Released v0/v1 use a logical event count. Packed chunk runs span multiple sequences.
	const legacy = version < 2;
	const cut = legacy && header.seedLength !== undefined ? count(header.seedLength) : 0;
	if (cut === undefined) throw Error("malformed");
	let seeded = !legacy && header.isSeeded === true;
	for (const row of rows) {
		const data = row.data;
		const seq = count(row.seq);
		if (legacy && (row.type === "text-chunks" || row.type === "reasoning-chunks" || row.type === "tool-call-chunks")) continue;
		if (!object(data) || seq === undefined) throw Error("malformed");
		if (seq < cut) continue;
		if (!legacy && row.type === "session/end-seed" && data.inherited === true) {
			events.clear();
			attempts.clear();
			seeded = false;
			continue;
		}
		if (seeded) continue;
		if (row.type === 'turn/end' && object(data.reason)) {
			const reason = data.reason.kind;
			const kind = reason === 'blocked' ? 'waiting' : reason === 'error' ? 'failed' : reason === 'completed' ? 'completed'
				: reason === 'aborted' || reason === 'interrupted' ? 'exited' : 'unknown';
			const id = `turn:${seq}`;
			events.set(id,{...common,id,kind,time:timestamp(row.time),stateOrder:seq});
			continue;
		}
		if (row.type === "tool/result" && object(data.message)) {
			const id = `tool:${seq}`;
			const failed = data.message.isError === true;
			events.set(id, {...common, id, time: timestamp(row.time), kind: failed ? "tool_error" : "tool", errorClass: failed ? "工具" : null});
			continue;
		}
		const turn = count(data.turn), step = count(data.step);
		const request = turn === undefined || step === undefined ? undefined : `${turn}:${step}`;
		const attempt = request ? attempts.get(request) ?? 1 : undefined;
		if (row.type === "llm/retry-started" && request && attempt) {
			attempts.set(request, attempt + 1);
			continue;
		}
		const chunk = legacy && request && row.type === "assistant/chunk" && object(data.chunk) && data.chunk.type === "usage"
			? data.chunk : undefined;
		if (!chunk && !["assistant/attempt", "assistant/message", "compaction/summary"].includes(String(row.type))) continue;
		const time = timestamp(row.time);
		const source = object(data.message) && object(data.message.source) ? data.message.source : data;
		const model = label(source.model), provider = label(source.provider);
		const compact = row.type === 'compaction/summary';
		if (compact) {
			const id = `compaction:${seq}`;
			events.set(id, {...common, id, time, model, provider, kind:'compaction'});
		}
		// Compaction has its own billable call even when turn and step match a failed assistant attempt.
		const call = compact && request ? `compaction:${seq}:${request}` : request;
		const base = {...common, time, request:call, attempt, model, provider};
		let usage = chunk ? chunk.usage : data.usage;
		if (Array.isArray(data.stream)) {
			for (const item of data.stream) {
				if (!object(item) || item.type !== "chunk" || !object(item.chunk)) continue;
				const { type, reason } = item.chunk;
				if (type === "usage" && data.usage === undefined) usage = item.chunk.usage;
				if (type === "finish" && object(reason) && reason.kind === "error") {
					const status = object(reason.failure) ? reason.failure.status : undefined;
					const errorClass = status === 429 ? "限流" : status === 401 || status === 403 ? "认证" :
						typeof status === "number" && status >= 500 ? "服务" : undefined;
					const id = `error:${seq}`;
					events.set(id, {...base, id, kind: "error", errorClass});
				}
			}
		}
		if (!object(usage)) continue;
		const input = count(usage.inputTokens), output = count(usage.outputTokens);
		const cacheRead = count(usage.cacheReadTokens), cacheWrite = count(usage.cacheWriteTokens);
		if (input === undefined && output === undefined && cacheRead === undefined && cacheWrite === undefined) continue;
		const total = input === undefined || output === undefined ? undefined : input + output + (cacheRead ?? 0) + (cacheWrite ?? 0);
		if (chunk && !total) continue;
		const id = `usage:${seq}`;
		const key = request && !compact ? `usage:${request}:${attempt}` : id;
		events.set(key, revisedUsage({...base, id, kind: "usage", input, output, cacheRead, cacheWrite, total,
			metering: "输入不含缓存，缓存读写另计"}, events.get(key)));
	}
	return [first, ...events.values()];
}

export async function read(input: Input): Promise<{next: number; events: UsageEvent[]}> {
	const {tool, relative, size: next, file} = input;
	if (!matches(tool, relative)) throw Error("unsupported");
	if (native) return native.read(2,input);
	if (tool === "cursor") {
		// Transcript filenames already identify the session. Do not load conversation content.
		const [, project, folder, child, session] = cursor.exec(relative)!;
		const time = timestamp(input.modified);
		return {next, events: [{session, project, parent: child ? folder : undefined, origin: child ? "child" : "main",
			kind: "session", time, id: `modified:${time}`}]};
	}
	const match = generation.exec(basename(relative));
	const version = Number(match?.[1] ?? 0);
	if (match?.[2] && next > archiveLimit) throw Error('malformed');
	let bytes: Buffer;
	try {
		if (tool === "dsh") {
			for (const name of await readdir(dirname(file))) {
				const other = generation.exec(name);
				// No bytes consumed. A later scan may find this generation is current again.
				if (other && Number(other[1] ?? 0) > version) return {next: 0, events: []};
			}
		}
		bytes = match?.[2] ? Buffer.from(await Bun.file(file).slice(0,next+1).arrayBuffer()) : await readFile(file);
	} catch { throw Error("locked"); }
	if (bytes.length !== next) throw Error("locked");
	if (match?.[2]) {
		const chunks = [...decodeFrames(bytes)];
		bytes = chunks.length === 1 ? chunks[0] : Buffer.concat(chunks);
	}
	const text = bytes.toString("utf8");
	if (tool === "gemini") return {next, events: gemini(text, relative)};
	if (tool === "dsh") return {next, events: dsh(text, version)};
	const {conversations} = parse(text);
	if (!object(conversations)) throw Error("unsupported");
	const events: UsageEvent[] = [];
	for (const [session, meta] of Object.entries(conversations)) {
		if (!conversation.test(session) || !object(meta) || meta.is_internal === true) continue;
		const time = timestamp(meta.last_modified_time);
		events.push({session, time, kind: "session", id: `modified:${time}`});
	}
	return {next, events};
}
