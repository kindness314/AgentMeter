import { constants, Database } from "bun:sqlite";
import { closeSync, lstatSync, openSync, readFileSync, readSync } from "node:fs";
import { basename, win32 } from "node:path";
import { pathToFileURL } from "node:url";
import { zstdDecompressSync } from "node:zlib";
import { revisedUsage, type UsageEvent } from "../events";
import { native } from '../native';

export const roots: Record<string, string[]> = {
	opencode: [".local/share/opencode"],
	dsh: [".dsh/sessions"],
	omp: [".omp"],
	antigravity: ["antigravity", "antigravity-cli", "antigravity-ide", "antigravity-acp"].map(app => `.gemini/${app}/conversations`),
};

const uuid = /[\da-f]{8}-(?:[\da-f]{4}-){3}[\da-f]{12}$/i;
const legacy = /^(?:storage\/)?message\/(ses_[\w-]+)\/(msg_[\w-]+)\.json$/;
export function matches(tool: string, relative: string): boolean {
	if (/(?:^|[./_-])(?:auth|credentials?|tokens?|secrets?|config|settings|keys?|passwords?)(?:[./_-]|$)/i.test(relative)) return false;
	switch (tool) {
		case "omp": return /^(?:profiles\/[\w.-]+\/)?stats\.db$/i.test(relative) && !relative.includes("..");
		case "dsh": return /^(?:sessions\/)?(?:\.segments\/)?sessions\.sqlite$/.test(relative);
		case "opencode": return /^opencode(?:-[\w.-]+)?\.db$/i.test(relative) || legacy.test(relative);
		case "antigravity": {
			const id = relative.replace(/^(?:conversations|implicit)\//, "");
			return id.length === 39 && id.endsWith(".db") && uuid.test(id.slice(0, -3));
		}
		default: return false;
	}
}

export function exclude(tool: string, dir: string): boolean {
	if (tool === "opencode") return dir !== "storage" && !/^(?:storage\/)?message(?:\/ses_[\w-]+)?$/.test(dir);
	if (tool === "dsh") return /(?:^|\/)\.segments\/sessions\.sqlite\.cold$/.test(dir);
	return false;
}

interface Input {
	tool: string; file: string; relative: string; offset: number; modified: number; size: number;
	ompSessions?: ReadonlyMap<string,string>;
	ompCutoff?: (session: string) => number;
}
type Row = Record<string, unknown>;
function fail(reason: "locked" | "malformed" | "unsupported"): never { throw new Error(reason); }

// Even SQLITE_OPEN_READONLY can create or update -shm on a writable volume. Never
// attach SQLite to a live WAL. Validate its committed prefix per sqlite.org/fileformat.html#walformat
// and overlay it in RAM, keeping the source and all conversation bytes off temporary storage.
function liveSnapshot(file: string, baseSize: number, walSize: number, tool: string): Database {
	const maxBytes = (tool === 'omp' ? 512 : 256) * 1024 * 1024;
	if (walSize > maxBytes) fail("unsupported");
	const wal = readFileSync(`${file}-wal`);
	if (wal.length !== walSize || wal.length < 32) fail("locked");
	const magic = wal.readUInt32BE(0);
	const page = wal.readUInt32BE(8);
	if ((magic !== 0x377f0682 && magic !== 0x377f0683) || wal.readUInt32BE(4) !== 3007000 ||
		page < 512 || page > 65536 || (page & (page - 1))) fail("malformed");
	const data = new DataView(wal.buffer, wal.byteOffset, wal.byteLength);
	const little = magic === 0x377f0682;
	let a = 0, b = 0;
	function checksum(start: number, bytes: number) {
		for (let i = start; i < start + bytes; i += 8) {
			a = (a + b + data.getUint32(i, little)) >>> 0;
			b = (b + a + data.getUint32(i + 4, little)) >>> 0;
		}
	}
	checksum(0, 24);
	if (a !== wal.readUInt32BE(24) || b !== wal.readUInt32BE(28)) fail("locked");
	const stride = page + 24;
	let commit = 0, size = baseSize;
	for (let i = 32; i + stride <= walSize; i += stride) {
		// A reset WAL can have an older tail, and the last transaction can still be open.
		if (wal.readUInt32BE(i+8) !== wal.readUInt32BE(16) || wal.readUInt32BE(i+12) !== wal.readUInt32BE(20)) break;
		checksum(i, 8);
		checksum(i + 24, page);
		if (a !== wal.readUInt32BE(i+16) || b !== wal.readUInt32BE(i+20)) break;
		const pages = wal.readUInt32BE(i + 4);
		if (pages) { commit = i; size = pages * page; }
	}
	if (size > baseSize + walSize || size < page) fail("malformed");
	if (size + walSize > maxBytes) fail("unsupported");
	const image = Buffer.alloc(size);
	const fd = openSync(file, "r");
	try {
		const bytes = Math.min(size, baseSize);
		if (readSync(fd, image, 0, bytes, 0) !== bytes) fail("locked");
	} finally { closeSync(fd); }
	if (image[18] !== 2 || image[19] !== 2 || (image.readUInt16BE(16) === 1 ? 65536 : image.readUInt16BE(16)) !== page) fail("locked");
	for (let i = 32; i <= commit; i += stride) {
		const target = (wal.readUInt32BE(i) - 1) * page;
		if (target < 0) fail("malformed");
		if (target < size) wal.copy(image, target, i + 24, i + stride);
	}
	// sqlite3_deserialize requires rollback mode on its private in-memory image.
	image[18] = image[19] = 1;
	return Database.deserialize(image, { readonly: true });
}

function fingerprint(file: string) {
	const base = lstatSync(file);
	const wal = lstatSync(`${file}-wal`, { throwIfNoEntry: false });
	const journal = lstatSync(`${file}-journal`, { throwIfNoEntry: false });
	if (!base.isFile() || (wal && !wal.isFile()) || (journal && !journal.isFile())) fail("unsupported");
	if (journal?.size) fail("locked");
	return { base: base.size, wal: wal?.size ?? 0, stamp: `${base.ino}:${base.size}:${base.mtimeMs}:${wal?.ino}:${wal?.size}:${wal?.mtimeMs}` };
}

export async function read(input: Input): Promise<{ next: number; events: UsageEvent[] }> {
	const { file, tool, relative } = input;
	if (!matches(tool, relative) || basename(file) !== basename(relative)) fail("unsupported");
	if (native) return native.read(3,input);
	try {
		const old = legacy.exec(relative);
		const before = old ? null : fingerprint(file);
		if (old && !lstatSync(file).isFile()) fail("unsupported");
		const db = !before ? new Database(":memory:") : before.wal ? liveSnapshot(file, before.base, before.wal, tool)
			: new Database(`${pathToFileURL(file).href}?immutable=1`, constants.SQLITE_OPEN_READONLY | constants.SQLITE_OPEN_URI);
		try {
			// A private WAL image is immutable once copied. Later commits belong to the next scan.
			if (before?.wal && before.stamp !== fingerprint(file).stamp) fail("locked");
			db.exec("PRAGMA trusted_schema=OFF; PRAGMA query_only=ON; PRAGMA temp_store=MEMORY;");
			const events = old ? oldMessage(db, old, file) : tool === "opencode" ? openCode(db) : tool === "omp" ? omp(db, input.ompSessions, input.ompCutoff)
				: tool === "dsh" ? dsh(db) : antigravity(db, file);
			if (before && !before.wal && before.stamp !== fingerprint(file).stamp) fail("locked");
			return { next: input.size || 1, events };
		} finally { db.close(); }
	} catch (cause) {
		const code = (cause as NodeJS.ErrnoException).code;
		if (cause instanceof Error && (cause.message === "unsupported" || cause.message === "locked")) throw cause;
		if (code && /^(?:SQLITE_(?:BUSY|LOCKED|CANTOPEN|IOERR)|EACCES|EPERM|EBUSY|ENOENT)/.test(code)) fail("locked");
		if (cause instanceof Error && /no such (column|table)/i.test(cause.message)) fail("unsupported");
		fail("malformed");
	}
}

// All table and column names below are constants. Do not execute source-defined views.
function columns(db: Database, table: string) {
	if (!db.query("SELECT 1 FROM pragma_table_list WHERE schema='main' AND type='table' AND name=?").get(table)) return null;
	return new Set(db.query<{ name: string }, [string]>("SELECT name FROM pragma_table_xinfo(?)").all(table).map(c => c.name));
}
function optional(cols: Set<string>, field: string) { return cols.has(field) ? field : `NULL AS ${field}`; }
function label(value: unknown): string | null {
	return typeof value === "string" && value.length > 0 && value.length <= 256 && !/[\x00-\x1f\x7f]|:\/\/|^(?:sk-|Bearer )/i.test(value) ? value : null;
}
function key(value: unknown) { return label(value) ?? fail("malformed"); }
function count(value: unknown): number | null {
	if (value == null) return null;
	return typeof value === "number" && Number.isSafeInteger(value) && value >= 0 ? value : fail("malformed");
}
function timestamp(value: unknown) {
	return typeof value === "number" && value > 0 && value <= 8640000000000000 ? Math.trunc(value) : fail("malformed");
}
function tokens(row: Row, reasoning = 0) {
	const input = count(row.input_tokens), visible = count(row.output_tokens);
	const output = visible === null ? null : count(visible + reasoning);
	const cacheRead = count(row.cache_read_tokens), cacheWrite = count(row.cache_write_tokens);
	const total = count(row.total_tokens) ?? (input === null || output === null ? null : count(input + output + (cacheRead ?? 0) + (cacheWrite ?? 0)));
	return { input, output, cacheRead, cacheWrite, total };
}
function price(value: unknown) {
	// Both indexes can mix catalog computations and provider-reported charges.
	const amount = typeof value === "number" && Number.isFinite(value) && value >= 0 ? value : null;
	return { amount, amountType: amount == null ? null : "estimated", currency: amount == null ? null : "USD" };
}
function errorClass(name: unknown, status: unknown) {
	const type = typeof name === "string" ? name : "";
	if (/quota|credit|billing/i.test(type) || status === 402) return "配额";
	if (/limit/i.test(type) || status === 429) return "限流";
	if (/auth/i.test(type) || status === 401 || status === 403) return "认证";
	if (/context|overflow/i.test(type)) return "上下文";
	if (/model/i.test(type) || status === 404) return "模型";
	if (/abort|cancel|interrupt/i.test(type)) return "中断";
	if (/network|connect|timeout/i.test(type) || status === 408) return "网络";
	if (typeof status === "number" && status >= 500) return "服务";
	return "未知";
}

type Context = Pick<UsageEvent, "session" | "project" | "origin" | "parent" | "entry">;
// anomalyco/opencode packages/{core/src/session/sql,schema/src/{session-message,token-usage}}.ts
// Project fields in SQL so credentialID, replay metadata, user text and provider error bodies never leave SQLite.
const openFields = `data ->> '$.time.created' AS created, data ->> '$.time.completed' AS completed,
	coalesce(data ->> '$.modelID',data ->> '$.model.id') AS model,
	coalesce(data ->> '$.providerID',data ->> '$.model.providerID') AS provider,
	data ->> '$.path.root' AS project, data ->> '$.cost' AS cost, data ->> '$.outcome' AS outcome,
	(data ->> '$.status' IS NULL OR data ->> '$.status'='completed') AS settled,
	(json_type(data,'$.summary')='true' AND json_type(data,'$.finish')='text'
		AND data ->> '$.finish' NOT IN ('','error')) AS finished_summary,
	data ->> '$.tokens.input' AS input_tokens, data ->> '$.tokens.output' AS output_tokens,
	data ->> '$.tokens.reasoning' AS reasoning, data ->> '$.tokens.cache.read' AS cache_read_tokens,
	data ->> '$.tokens.cache.write' AS cache_write_tokens, data ->> '$.tokens.total' AS total_tokens,
	json_type(data,'$.error')='object' AS failed, coalesce(data ->> '$.error.name',data ->> '$.error.type') AS error_type,
	coalesce(data ->> '$.error.status',data ->> '$.error.data.statusCode') AS status`;

function openMessage(r: Row, context: Context, append: (e: UsageEvent) => void) {
	const id = key(r.id), created = r.created ?? r.time_created;
	if (r.role === "idle") {
		const kind = r.outcome === "failed" ? "failed" : r.outcome === "succeeded" ? "completed" : r.outcome === "interrupted" ? "exited" : "unknown";
		return append({ ...context, id, kind, time: timestamp(created) });
	}
	if (r.role !== "assistant" && r.role !== "compaction") return;
	// Legacy assistant summaries are flagged before generation starts. Wait for a successful finish.
	const compact = !r.failed && r.settled && (r.role === 'compaction' || r.finished_summary);
	const amounts = tokens(r, count(r.reasoning) ?? 0);
	const measured = compact
		? (typeof r.cost === 'number' && r.cost > 0 && Number.isFinite(r.cost)) || amounts.total != null ||
			amounts.input != null || amounts.output != null || amounts.cacheRead != null || amounts.cacheWrite != null
		: r.failed || amounts.total || r.completed != null;
	if (!measured && (!compact || created == null)) return;
	const time = timestamp(created), completed = r.completed == null ? null : timestamp(r.completed);
	const project = context.project ?? label(r.project), model = label(r.model), provider = label(r.provider);
	if (compact) append({...context, id:`compaction:${id}`, time, project, model, provider, kind:'compaction'});
	if (!measured) return;
	append({ ...context, id, time, kind: r.failed ? "error" : "usage", request: id,
		revision: r.failed || completed != null ? 1 : 0, project, model, provider,
		durationMs: completed && completed > time ? completed - time : null,
		errorClass: r.failed ? errorClass(r.error_type, r.status) : null,
		...amounts, ...price(r.cost || null), metering: "输入不含缓存，输出含推理，缓存读写另计" });
}
function oldMessage(db: Database, path: RegExpExecArray, file: string) {
	const row = db.query<Row, [string]>(`SELECT data ->> '$.id' AS id, data ->> '$.sessionID' AS session,
		data ->> '$.role' AS role, ${openFields} FROM (SELECT ? AS data)`).get(readFileSync(file, "utf8"))!;
	if ((row.id != null && row.id !== path[2]) || (row.session != null && row.session !== path[1]) || !row.role) fail("malformed");
	row.id ??= path[2];
	const events: UsageEvent[] = [];
	openMessage(row, { session: path[1]! }, e => events.push(e));
	return events;
}
function openCode(db: Database) {
	const sessions = new Map<string, Context>();
	const events = new Map<string, UsageEvent>();
	const append = (e: UsageEvent) => events.set(`${e.session}\0${e.id}`, e);
	let recognized = false;
	for (const table of ["session", "session_v2"]) {
		const fields = columns(db, table);
		if (!fields) continue;
		const metadata = ["directory", "parent_id", "time_created"].map(name => optional(fields, name));
		for (const row of db.query<Row, []>(`SELECT id, ${metadata.join(",")} FROM ${table}`).iterate()) {
			const session = key(row.id), parent = label(row.parent_id);
			const context = { session, parent, project: label(row.directory), origin: parent ? "child" : fields.has("parent_id") ? "main" : null };
			sessions.set(session, context);
			if (row.time_created) append({ ...context, id: "session", kind: "session", time: timestamp(row.time_created) });
		}
	}
	for (const table of ["message", "session_message"]) {
		const fields = columns(db, table);
		if (!fields) continue;
		recognized = true;
		const role = table === "message" ? "data ->> '$.role'" : "type";
		const sql = `SELECT id, session_id, ${optional(fields, "time_created")}, ${role} AS role, ${openFields}
			FROM ${table} WHERE ${role} IN ('assistant','compaction','idle')`;
		for (const row of db.query<Row, []>(sql).iterate()) {
			const session = key(row.session_id);
			openMessage(row, sessions.get(session) ?? { session }, append);
		}
	}
	if (!recognized) fail("unsupported");
	// A single assistant message can ask several questions in parallel.
	const questions = new Map<string,{pending:boolean;last?:UsageEvent}>();
	for (const table of ["part", "session_part"]) {
		if (!columns(db, table)) continue;
		const fields = table === "part" ? "coalesce(data ->> '$.callID',id) AS id, data ->> '$.state.time.end' AS ended"
			: "call_id AS id, data ->> '$.time.completed' AS ended";
		const sql = `SELECT session_id, message_id, ${fields}, data ->> '$.state.status' AS status,
			CASE WHEN data ->> '$.tool'='question' THEN data ->> '$.state.time.start' END AS asked FROM ${table}
			WHERE ${table === "part" ? "data ->> '$.type'" : "type"}='tool' AND data ->> '$.state.status' IN ('running','completed','error')`;
		for (const row of db.query<Row, []>(sql).iterate()) {
			if (!row.id || (!row.asked && !row.ended)) continue;
			const session = key(row.session_id), request = key(row.message_id), failed = row.status === "error";
			if (row.asked) {
				const id = `question:${request}:${key(row.id)}`;
				append({...sessions.get(session),session,id,time:timestamp(row.asked),kind:'waiting'});
				const group = `${session}\0${request}`;
				let batch = questions.get(group);
				if (!batch) questions.set(group,batch = {pending:false});
				if (!row.ended || row.status === 'running') batch.pending = true;
				else {
					const time = timestamp(row.ended);
					if (!batch.last || time > batch.last.time) batch.last = {...sessions.get(session),session,id:`${id}:end`,time,kind:'active',stateOrder:1};
				}
			}
			if (!row.ended || row.status === 'running') continue;
			append({ ...sessions.get(session), session, request, id: `tool:${request}:${key(row.id)}`, time: timestamp(row.ended),
				kind: failed ? "tool_error" : "tool", errorClass: failed ? "工具" : null });
		}
	}
	for (const {pending,last} of questions.values()) if (!pending && last) append(last);
	return Array.from(events.values());
}

// deepseek-ai/deepseek-harness packages/session/session-persistence-sqlite/resources/sql/schema/v3.sql
// The session_* views repeat each inherited event. Join a derived row only to its owning head segment.
function dsh(db: Database) {
	const fields = columns(db, "sessions");
	if (!fields) fail("unsupported");
	const events: UsageEvent[] = [];
	const sessions = new Map<number, Context>();
	const headers = `SELECT session_id, head_segment_id, created_at, cwd, parent_session, ${optional(fields, "origin")} FROM sessions`;
	for (const row of db.query<Row, []>(headers).iterate()) {
		const parent = label(row.parent_session), session = key(row.session_id);
		const child = fields.has("origin") ? row.origin === "subagent" : !!parent;
		const context = { session, parent, origin: child ? "child" : "main", entry: "CLI", project: row.cwd ? win32.basename(key(row.cwd)) : null };
		sessions.set(count(row.head_segment_id) ?? fail("malformed"), context);
		events.push({ ...context, id: "session", kind: "session", time: timestamp(row.created_at) });
	}
	const owned = "JOIN sessions s ON x.segment_id=s.head_segment_id AND x.seq>=s.inherited_count";
	// The derived index may lag events. Both retain the summary identity even for cold
	// data. Tool pruning can occur many times per summary and isn't a session summary.
	const hasEvents = columns(db, 'events');
	const summaries = new Map<number, Map<number, UsageEvent>>();
	const markers = [];
	if (hasEvents) markers.push(`SELECT x.segment_id,x.seq,x.time FROM events x ${owned} WHERE x.type='compaction/summary'`);
	if (columns(db, 'compactions')) markers.push(`SELECT x.segment_id,x.seq,x.time FROM compactions x ${owned} WHERE x.kind='summary'`);
	if (markers.length) {
		for (const row of db.query<Row, []>(markers.join(' UNION ALL ')).iterate()) {
			const segment = row.segment_id as number, seq = count(row.seq) ?? fail('malformed');
			let bySeq = summaries.get(segment);
			if (!bySeq) summaries.set(segment, bySeq = new Map());
			if (bySeq.has(seq)) continue;
			const marker = {...sessions.get(segment)!, id:`compaction:${seq}`, kind:'compaction', time:timestamp(row.time)};
			bySeq.set(seq, marker);
			events.push(marker);
		}
	}
	if (!columns(db, 'llm_calls')) return summaries.size ? events : fail('unsupported');
	// llm_calls contains settled calls (including archived payloads). Only decode events absent
	// from that index, and only the types needed for usage settlement, retries and turn outcomes.
	const extra = hasEvents ? `UNION ALL
		SELECT x.segment_id, seq, time, NULL,NULL,NULL,NULL,NULL,NULL,NULL,NULL,type,codec,data
		FROM events x ${owned} WHERE x.type IN ('assistant/attempt','llm/retry-started','turn/end','assistant/message')
		AND x.codec<>254 AND NOT EXISTS (SELECT 1 FROM llm_calls l WHERE l.segment_id=x.segment_id AND l.seq=x.seq)` : "";
	const calls = `SELECT x.segment_id, seq, time, turn, step, provider, model, input_tokens, output_tokens,
		cache_read_tokens, cache_write_tokens, NULL AS type, NULL AS codec, NULL AS data
		FROM llm_calls x ${owned} ${extra} ORDER BY 1,2`;
	const attempts = new Map<string, number>();
	const settlements = new Map<string, number>();
	let previous: Context | undefined, bySeq: Map<number, UsageEvent> | undefined;
	for (const row of db.query<Row, []>(calls).iterate()) {
		const context = sessions.get(row.segment_id as number)!;
		if (previous !== context) {
			attempts.clear(); settlements.clear(); previous = context;
			bySeq = summaries.get(row.segment_id as number);
		}
		const seq = count(row.seq) ?? fail("malformed"), time = timestamp(row.time);
		let failure: string | undefined;
		if (row.type) {
			const json = row.codec === 0 && typeof row.data === "string" ? row.data
				: row.codec === 1 && row.data instanceof Uint8Array ? zstdDecompressSync(row.data, { maxOutputLength: 32 * 1024 * 1024 }).toString("utf8")
				: fail("unsupported");
			const data = JSON.parse(json);
			if (row.type === "turn/end") {
				const reason = data.reason?.kind;
				const kind = reason === "completed" ? "completed" : reason === "error" ? "failed" : reason === "blocked" ? "waiting"
					: reason === "aborted" || reason === "interrupted" ? "exited" : "unknown";
				events.push({ ...context, id: `turn:${seq}`, time, kind, stateOrder:seq });
				continue;
			}
			row.turn = data.turn;
			row.step = data.step;
			const source = data.message?.source ?? data;
			row.model = source.model;
			row.provider = source.provider;
			let usage = data.usage;
			for (const item of data.stream ?? []) {
				if (item?.type !== "chunk") continue;
				const chunk = item.chunk;
				if (chunk?.type === "usage" && !data.usage) usage = chunk.usage;
				if (chunk?.type === "finish" && chunk.reason?.kind === "error") failure = errorClass(null, chunk.reason.failure?.status);
			}
			row.input_tokens = usage?.inputTokens;
			row.output_tokens = usage?.outputTokens;
			row.cache_read_tokens = usage?.cacheReadTokens;
			row.cache_write_tokens = usage?.cacheWriteTokens;
		}
		const request = row.turn == null || row.step == null ? null : `${count(row.turn)}:${count(row.step)}`;
		const attempt = request ? attempts.get(request) ?? 1 : null;
		if (row.type === "llm/retry-started") {
			if (request && attempt) attempts.set(request, attempt + 1);
			continue;
		}
		const summary = bySeq?.get(seq);
		const model = label(row.model), provider = label(row.provider);
		if (summary) { summary.model = model; summary.provider = provider; }
		const call = summary && request ? `${summary.id}:${request}` : request;
		const base = { ...context, time, request:call, attempt, model, provider };
		if (failure) events.push({ ...base, id: `error:${seq}`, kind: "error", errorClass: failure });
		const usage = tokens(row);
		if (usage.input == null && usage.output == null && usage.cacheRead == null && usage.cacheWrite == null) continue;
		const event = { ...base, id: `usage:${seq}`, kind: "usage", ...usage, metering: "输入不含缓存，缓存读写另计" };
		const slot = !summary && request && `${request}:${attempt}`;
		const previousIndex = slot ? settlements.get(slot) : undefined;
		if (previousIndex !== undefined) events[previousIndex] = revisedUsage(event, events[previousIndex]);
		else {
			if (slot) settlements.set(slot, events.length);
			events.push(event);
		}
	}
	if (columns(db, "tool_results")) {
		for (const row of db.query<Row, []>(`SELECT x.segment_id, seq, time, is_error FROM tool_results x ${owned}`).iterate()) {
			events.push({ ...sessions.get(row.segment_id as number)!, id: `tool:${count(row.seq)}`, time: timestamp(row.time),
				kind: row.is_error ? "tool_error" : "tool", errorClass: row.is_error ? "工具" : null });
		}
	}
	return events;
}

// can1357/oh-my-pi packages/stats/src/db.ts. Read only derived metrics, never user_messages or prose.
function omp(db: Database, sessions?: ReadonlyMap<string,string>, cutoff?: (session: string) => number) {
	const events = new Map<string, UsageEvent>();
	const resolved = new Map<string,{session:string,ompStream?:string}>();
	function source(file: string) {
		const cached = resolved.get(file);
		if (cached) return cached;
		// Only match paths already observed by the scanner. Never open a path supplied by SQLite.
		const name = win32.basename(file).replace(/\.jsonl$/i, '');
		const stream = win32.normalize(file).toLowerCase();
		const known = sessions?.get(stream);
		const result = { session: known ?? (uuid.exec(name)?.[0] ?? name).toLowerCase(),
			ompStream: !known && win32.isAbsolute(stream) ? stream : undefined };
		resolved.set(file,result);
		return result;
	}
	function rows(table: string, id: string, projection: string) {
		const sql = `SELECT ${projection} FROM ${table}`;
		// Filter before materializing metrics only when a file cannot repeat an ID. Path aliases
		// must still be folded in source order before applying the session cutoff.
		if (!cutoff || !db.query(`SELECT 1 FROM pragma_index_list(?) l JOIN pragma_index_info(l.name) i
			WHERE l.[unique]=1 AND l.partial=0 GROUP BY l.name HAVING count(*)=2
			AND max(i.seqno=0 AND i.name='session_file') AND max(i.seqno=1 AND i.name=?)`).get(table,id)) {
			return db.query<Row, []>(sql).iterate();
		}
		const files = new Map<string,string|null>();
		for (const {session_file} of db.query<Row, []>(`SELECT DISTINCT session_file FROM ${table}`).iterate()) {
			if (typeof session_file !== 'string') continue;
			const {session} = source(session_file);
			files.set(session, files.has(session) ? null : session_file);
		}
		const limits: Record<string,number> = Object.create(null);
		let bounded = false;
		for (const [session,file] of files) {
			if (!file) continue;
			const end = cutoff(session);
			if (Number.isFinite(end)) {
				limits[file] = end;
				bounded = true;
			}
		}
		if (!bounded) return db.query<Row, []>(sql).iterate();
		// Recompute the prefix on every changed snapshot so out-of-order inserts remain visible.
		return db.query<Row,[string]>(`WITH bounds AS MATERIALIZED (SELECT key AS path,value AS stop FROM json_each(?))
			${sql} LEFT JOIN bounds ON session_file=bounds.path COLLATE BINARY
			WHERE bounds.stop IS NULL OR timestamp<bounds.stop`).iterate(JSON.stringify(limits));
	}
	for (const table of ["messages", "tool_calls"]) {
		const cols = columns(db, table);
		const tool = table === "tool_calls";
		if (!cols) { if (tool) continue; fail("unsupported"); }
		const fields = ["folder", "provider", "model", "agent_type"];
		if (!tool) fields.push("api", "duration", "cost_unpriced", "cost_total", "stop_reason", "total_tokens", "cache_read_tokens", "cache_write_tokens");
		const projected = fields.map(f => optional(cols, f));
		if (!tool && cols.has("error_message")) projected.push("length(error_message)>0 AS failed");
		const detail = tool ? "tool_call_id AS id, is_error" : "entry_id AS id, input_tokens, output_tokens";
		const projection = `session_file, timestamp, ${detail}, ${projected.join(",")}`;
		for (const row of rows(table, tool ? 'tool_call_id' : 'entry_id', projection)) {
			if (!row.timestamp || !row.id) continue;
			const {session,ompStream} = source(key(row.session_file));
			const id = tool ? `tool:${key(row.id)}` : key(row.id);
			const agent = row.agent_type;
			const base = { session, id, ompStream, time: timestamp(row.timestamp), model: label(row.model), provider: label(row.provider),
				project: label(row.folder), origin: agent === "main" ? "main" : agent === "sub" || agent === "task" || agent === "advisor" ? "child" : null };
			const identity = `${session}\0${id}`;
			if (events.has(identity) && !(tool && row.is_error)) continue;
			if (tool) {
				events.set(identity, { ...base, kind: row.is_error ? "tool_error" : "tool", errorClass: row.is_error ? "工具" : null });
				continue;
			}
			const failed = row.failed || row.stop_reason === "error" || row.stop_reason === "aborted";
			const unpriced = row.cost_unpriced || (row.cost_total === 0 && row.provider === "xai-oauth");
			events.set(identity, { ...base, kind: failed ? "error" : "usage", request: id, protocol: label(row.api),
				errorClass: failed ? errorClass(row.stop_reason, null) : null,
				durationMs: typeof row.duration === 'number' && row.duration >= 0 ? count(Math.round(row.duration)) : null,
				...tokens(row), ...price(unpriced ? null : row.cost_total), metering: "输入、输出、缓存读写分列" });
		}
	}
	return Array.from(events.values());
}

// Wire numbers from magpie-community/plugins packages/agy-cli/step-usage.mjs and
// junhoyeo/tokscale crates/tokscale-core/src/sessions/antigravity_cli.rs.
// Only descend along known metadata paths. Other length-delimited fields stay opaque.
type Wire = Map<number, number | Uint8Array>;
function varint(data: Uint8Array, at: number) {
	let value = 0;
	for (let n = 0; n < 10 && at < data.length; n++) {
		const byte = data[at++]!;
		if (n === 9 && byte > 1) fail("malformed");
		value += (byte & 127) * 2 ** (7 * n);
		if (byte < 128) return { value, at };
	}
	fail("malformed");
}
function wire(data: unknown): Wire {
	if (!(data instanceof Uint8Array)) fail("malformed");
	const fields: Wire = new Map();
	for (let at = 0; at < data.length;) {
		const tag = varint(data, at);
		if (tag.value < 8 || tag.value > 0xffffffff) fail("malformed");
		const number = tag.value >>> 3, type = tag.value & 7;
		if (type === 1 || type === 5) at = tag.at + (type === 1 ? 8 : 4);
		else if (type === 0 || type === 2) {
			const field = varint(data, tag.at);
			at = field.at + (type === 2 ? field.value : 0);
			fields.set(number, type === 0 ? field.value : data.subarray(field.at, at));
		} else fail("malformed");
		if (at > data.length) fail("malformed");
	}
	return fields;
}
function protoTime(data: unknown) {
	if (!(data instanceof Uint8Array)) return null;
	const stamp = wire(data);
	const seconds = count(stamp.get(1)), nanos = count(stamp.get(2)) ?? 0;
	if (!seconds || nanos >= 1e9) return null;
	return timestamp(seconds * 1000 + Math.floor(nanos / 1e6));
}
function text(field: unknown) {
	return field instanceof Uint8Array && field.length <= 1024 ? label(new TextDecoder().decode(field)) : null;
}
function antigravity(db: Database, file: string) {
	const hasSteps = columns(db, "steps"), hasGenerations = columns(db, "gen_metadata");
	if (!hasSteps && !hasGenerations) fail("unsupported");
	const session = basename(file, ".db");
	const entry = /[\\/]antigravity-cli[\\/]/i.test(file) ? "CLI" : /[\\/]antigravity-ide[\\/]/i.test(file) ? "IDE" : null;
	const context: Context = { session, entry };
	const events: UsageEvent[] = [];
	if (columns(db, "trajectory_metadata_blob")) {
		const row = db.query<Row, []>("SELECT data FROM trajectory_metadata_blob LIMIT 1").get();
		if (row?.data) {
			const meta = wire(row.data), started = protoTime(meta.get(2));
			if (meta.has(1)) {
				const folder = wire(meta.get(1)).get(1);
				if (folder instanceof Uint8Array) {
					const uri = new TextDecoder().decode(folder);
					if (uri.startsWith("file:///")) context.project = label(win32.basename(uri.split(/[?#]/, 1)[0]!));
				}
			}
			if (started) events.push({ ...context, id: "session", kind: "session", time: started });
		}
	}
	const byResponse = new Map<string, number>(), byIndex = new Map<number, number>(), byStep = new Map<number, number>();
	const seen = new Set<string>();
	function add(usage: Wire, time: number | null | undefined, fallback: string, model: string | null) {
		const input = count(usage.get(2)) ?? 0, cacheWrite = count(usage.get(4)) ?? 0, cacheRead = count(usage.get(5)) ?? 0;
		// Field 3 already includes thinking. Fields 9 and 10 are its parts.
		const output = count(usage.get(3)) ?? (count(usage.get(9)) ?? 0) + (count(usage.get(10)) ?? 0);
		const total = count(input + output + cacheRead + cacheWrite);
		const id = text(usage.get(11)) ?? fallback;
		// A later copy of this response may have a timestamp. Only reserve IDs we can date.
		if (!time || !total || seen.has(id)) return;
		seen.add(id);
		events.push({ ...context, id, kind: "usage", request: id, time, model, input, output, cacheRead, cacheWrite, total,
			metering: "输入不含缓存，输出含推理，缓存读写另计" });
	}
	// A generation and its model step describe the same charge. Prefer generations for the whole store.
	const generations = hasGenerations && db.query("SELECT 1 FROM gen_metadata LIMIT 1").get();
	// Archived steps can corroborate generation times but must never produce a charge themselves.
	const archived = new Map<number, {time:number; response:string; generation:number|null; counters:number[]}>();
	const fields = [2,3,4,5,9,10];
	if (hasSteps) {
		// CortexStepStatus RUNNING / GENERATING. Earlier steps may remain marked
		// running after cancellation. Never turn provisional counters into usage.
		if (entry === 'CLI') {
			const latest = db.query<Row, []>('SELECT status, metadata FROM steps ORDER BY idx DESC LIMIT 1').get();
			if ((latest?.status === 2 || latest?.status === 8) && latest.metadata) {
				const meta = wire(latest.metadata);
				const started = protoTime(meta.get(32)) ?? protoTime(meta.get(1));
				if (started && !meta.has(8)) events.push({...context,id:'step:running',kind:'active',time:started});
			}
		}
		const eligible = generations ? "(status=3 OR (step_type=15 AND status IN (5,6,7)))" : "status=3";
		const steps = db.query<Row, []>(`SELECT idx, step_type, status, metadata FROM steps WHERE step_type IN (15,23) AND ${eligible} AND metadata IS NOT NULL ORDER BY idx`);
		for (const row of steps.iterate()) {
			const meta = wire(row.metadata), time = protoTime(meta.get(1));
			const idx = count(row.idx) ?? fail("malformed");
			const usage = meta.has(9) ? wire(meta.get(9)) : null;
			if (!generations || row.step_type === 23) {
				if (usage) add(usage, time, `step:${idx}`, null);
			} else if (time) {
				const response = text(usage?.get(11));
				const gen = meta.has(20) ? count(wire(meta.get(20)).get(3)) : null;
				if (row.status !== 3) {
					if (response && usage) archived.set(idx, {time,response,generation:gen,counters:fields.map(k=>count(usage.get(k)) ?? 0)});
					continue;
				}
				byStep.set(idx, time);
				if (response) byResponse.set(response, time);
				if (gen !== null) byIndex.set(gen, time);
			}
		}
	}
	if (generations) {
		for (const row of db.query<Row, []>("SELECT idx, data FROM gen_metadata ORDER BY idx").iterate()) {
			const generation = wire(row.data);
			if (!generation.has(1)) continue;
			const chat = wire(generation.get(1));
			if (!chat.has(4)) continue; // Pre-send context estimates are not calls.
			const usage = wire(chat.get(4)), idx = count(row.idx) ?? fail("malformed");
			const steps = generation.get(2);
			const first = steps instanceof Uint8Array && steps.length ? varint(steps, 0).value : steps;
			const response = text(usage.get(11));
			let time = (chat.has(9) ? protoTime(wire(chat.get(9)).get(4)) : null) ?? byResponse.get(response ?? "")
				?? byIndex.get(idx) ?? (typeof first === "number" ? byStep.get(first) : null);
			if (!time && response && typeof first === "number") {
				const step = archived.get(first);
				if (step?.response === response && (step.generation === null || step.generation === idx) &&
					fields.every((k,i)=>step.counters[i] === (count(usage.get(k)) ?? 0))) time = step.time;
			}
			add(usage, time, `generation:${idx}`, text(chat.get(19)) ?? text(chat.get(21)));
		}
	}
	return events;
}
