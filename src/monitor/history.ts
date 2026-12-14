import { Database, type SQLQueryBindings, type Statement } from "bun:sqlite";
import { dimensions, fillsClaudeCache, historyVersion, measures, type Batch, type StreamKey, type UsageEvent } from "./events";
import { win32 } from "node:path";
import { liveUsage, type LiveConfig } from './live';
import { attempts, failedUsage, hasUsage, measuredFailure, metered } from './attempts';
import { range, requiresOwner } from '../../web/analytics.js';
import type { SessionKey as Occupant } from './occupancy';

const fields = ["time", "kind", ...dimensions, ...measures] as const;
const streamArgs = (s: StreamKey) => [s.tool, s.instance, s.stream, s.generation] as const;

export type Checkpoint = { stamp: string; offset: number; generation: number; anchor: string };
export type Registration = { tool: string; instance: string; root: string };
export type HistoryRow = UsageEvent & Pick<StreamKey, "tool" | "instance"> & {failedUsage?:number};
type TimeRange = { from: number; to: number };

function sameRanges(a?: TimeRange[], b?: TimeRange[]) {
	if (!a || !b) return a === b;
	return a.length === b.length && a.every(({from,to},i) => from === b[i].from && to === b[i].to);
}

export interface History {
	ompSessions(instance: string): ReadonlyMap<string,string>;
	event(key: StreamKey, session: string, id: string): UsageEvent | null;
	firstUsage(key: StreamKey, session: string): number | null;
	checkpoint(key: StreamKey): Checkpoint | null;
	record(key: StreamKey, batch: Batch, stamp: string, anchor: string): boolean;
	recordMany(files: Parameters<History['record']>[], fail: (error: unknown) => void): boolean;
	markSuccess(source: Registration, time: number): void;
}

export interface LeaseHistory {
	ompIds():string[];
	recentOmp(from:number): Iterable<{session:string}>;
}

const stateKinds = "'active','waiting','completed','exited','failed','unknown'";
const newestState = 'time DESC,coalesce(stateOrder,0) DESC,id DESC';

// Derived v4 data. Triggers also cover corrections, savepoint rollbacks and older writers.
// Keep zero separate from unknown and discard the saved day on any event change.
function prepareSummary(db: Database) {
	const known = (row:string) => `(${row}.kind='usage' AND ${row}.total IS NOT NULL)`;
	const tokens = (row:string) => `(CASE WHEN ${known(row)} THEN ${row}.total ELSE 0 END)`;
	db.exec(`CREATE TABLE IF NOT EXISTS usage_summary (
		id INTEGER PRIMARY KEY CHECK(id=1), count INTEGER NOT NULL, known INTEGER NOT NULL,
		tokens INTEGER NOT NULL, revision INTEGER NOT NULL, day_from INTEGER, day_to INTEGER, day TEXT
	) STRICT`);
	if (db.query('SELECT 1 FROM usage_summary').get()) return;
	db.transaction(() => db.exec(`
		INSERT OR IGNORE INTO usage_summary(id,count,known,tokens,revision)
		SELECT 1,count(*),count(total) FILTER (WHERE kind='usage'),
			coalesce(sum(total) FILTER (WHERE kind='usage'),0),0 FROM events;
		CREATE TRIGGER IF NOT EXISTS usage_insert AFTER INSERT ON events BEGIN
			UPDATE usage_summary SET count=count+1, known=known+${known('NEW')},
				tokens=tokens+${tokens('NEW')}, revision=revision+1, day=NULL WHERE id=1;
		END;
		CREATE TRIGGER IF NOT EXISTS usage_delete AFTER DELETE ON events BEGIN
			UPDATE usage_summary SET count=count-1, known=known-${known('OLD')},
				tokens=tokens-${tokens('OLD')}, revision=revision+1, day=NULL WHERE id=1;
		END;
		CREATE TRIGGER IF NOT EXISTS usage_update AFTER UPDATE ON events BEGIN
			UPDATE usage_summary SET known=known-${known('OLD')}+${known('NEW')},
				tokens=tokens-${tokens('OLD')}+${tokens('NEW')}, revision=revision+1, day=NULL WHERE id=1;
		END;
	`))();
}

// The HUD needs per-tool totals and prior state for today's sessions, never the full event stream.
function prepareOverview(prepare: <T, P extends SQLQueryBindings[]>(sql: string) => Statement<T, P>) {
	const counts = ['count','known','requests','errorCount','sessions','children','unknownSessions','active','trackedActive','waiting','failed','exited','exitedMain','exitedChildren'] as const;
	const usage = ['total','input','output','cacheRead','cacheWrite'] as const;
	type Metrics = Record<typeof counts[number], number> & Record<typeof usage[number], number | null>;
	type Key = [string,string,string];
	type Overview = {groups:(Metrics & {key:string})[]; totals:Metrics; pending:Key[]; carried:number[]};
	type Daily = Pick<Metrics,'count'|'known'|'requests'|'errorCount'|typeof usage[number]> & {
		tool:string; instance:string; session:string; first:number; role:number; state:string|null;
	};
	const query = (scope: string) => `
		WITH prior AS (
			SELECT tool,instance,session,max(time) AS lastSignal FROM events ${scope ? '' : 'INDEXED BY pending_sessions'}
			WHERE ${scope ? "kind IN ('waiting','active')" : "kind='waiting'"} AND time<?1 ${scope} GROUP BY tool,instance,session
		), daily AS (
			SELECT tool, instance, session, min(time) AS first,
				count(*) FILTER (WHERE ${metered}) AS count,
				count(total) FILTER (WHERE ${metered}) AS known,
				count(*) FILTER (WHERE kind='error') AS errorCount,
				count(*) FILTER (WHERE kind IN ('usage','error') AND NOT (${failedUsage})) AS requests,
				sum(total) FILTER (WHERE ${metered}) AS total,
				sum(input) FILTER (WHERE ${metered}) AS input,
				sum(output) FILTER (WHERE ${metered}) AS output,
				sum(cacheRead) FILTER (WHERE ${metered}) AS cacheRead,
				sum(cacheWrite) FILTER (WHERE ${metered}) AS cacheWrite
			FROM events WHERE time>=?1 AND time<?2 ${scope} GROUP BY tool,instance,session
			UNION ALL
			-- Only a targeted lookup can carry a running session across midnight.
			SELECT tool,instance,session,lastSignal,0,0,0,0,NULL,NULL,NULL,NULL,NULL FROM prior w
			WHERE NOT EXISTS (SELECT 1 FROM events e WHERE e.tool=w.tool AND e.instance=w.instance AND e.session=w.session
				AND e.time>w.lastSignal AND e.time<?2 AND (e.time>=?1 OR e.kind IN ('active','completed','exited','failed','unknown')))
		)
		SELECT d.*,
				(SELECT max(CASE WHEN origin='child' THEN 3 WHEN origin='main' THEN 2
					WHEN parent IS NOT NULL THEN 1 ELSE 0 END) FROM events e
					WHERE e.tool=d.tool AND e.instance=d.instance AND e.session=d.session AND e.time<?2) AS role,
				(SELECT CASE WHEN (kind='exited' OR (kind='waiting' AND e.tool='dsh')) AND EXISTS (SELECT 1 FROM events u
						WHERE u.tool=e.tool AND u.instance=e.instance AND u.session=e.session AND u.kind='usage' AND u.time>e.time AND u.time<?2)
					THEN 'unknown' ELSE kind END
					FROM events e WHERE e.tool=d.tool AND e.instance=d.instance AND e.session=d.session
					AND e.time<?2 AND kind IN (${stateKinds})
					ORDER BY ${newestState} LIMIT 1) AS state
		FROM daily d`;
	const all = prepare<Daily,[number,number]>(query(''));
	const one = prepare<Daily,[number,number,...Key]>(query('AND tool=?3 AND instance=?4 AND session=?5'));
	let cache: (TimeRange & {sessions:Map<string,Daily>; dirty:Map<string,Key>}) | undefined;
	const limit = 4096;
	function* sessions(from:number,to:number) {
		if (!cache || cache.from !== from || cache.to !== to) {
			cache = undefined;
			const rows = new Map<string,Daily>();
			for (const row of all.iterate(from,to)) {
				if (rows.size <= limit) rows.set(JSON.stringify([row.tool,row.instance,row.session]),row);
				yield row;
			}
			if (rows.size <= limit) cache = {from,to,sessions:rows,dirty:new Map()};
			return;
		}
		for (const [id,key] of cache.dirty) {
			const row = one.get(from,to,...key);
			if (row) cache.sessions.set(id,row);
			else cache.sessions.delete(id);
		}
		cache.dirty.clear();
		yield* cache.sessions.values();
		if (cache.sessions.size > limit) cache = undefined;
	}
	const empty = (): Metrics => ({count:0,known:0,requests:0,errorCount:0,sessions:0,children:0,unknownSessions:0,active:0,trackedActive:0,failed:0,
		waiting:0,exited:0,exitedMain:0,exitedChildren:0,total:null,input:null,output:null,cacheRead:null,cacheWrite:null});
	function read(from:number,to:number) {
		const tools = new Map<string,{first:number; stats:Metrics & {key:string}}>();
		const pending: Key[] = [];
		const carried: number[] = [];
		for (const row of sessions(from,to)) {
			if (row.first < from && row.state !== 'waiting') continue;
			let group = tools.get(row.tool);
			if (!group) {
				group = {first:row.first,stats:{key:row.tool,...empty()}};
				tools.set(row.tool,group);
			}
			group.first = Math.min(group.first,row.first);
			const stats = group.stats;
			if (row.state === 'waiting') {
				stats.waiting++;
				if (row.first < from) carried.push(pending.length);
				pending.push([row.tool,row.instance,row.session]);
			}
			if (row.first < from) continue;
			stats.count += row.count;
			stats.requests += row.requests;
			stats.known += row.known;
			stats.errorCount += row.errorCount;
			stats[row.role === 2 ? 'sessions' : row.role === 0 ? 'unknownSessions' : 'children']++;
			if (row.state === 'active' || row.state === 'failed') stats[row.state]++;
			if (row.state === 'active' && requiresOwner(row)) stats.trackedActive++;
			if (row.state === 'exited') {
				stats.exited++;
				if (row.role === 2) stats.exitedMain++;
				else if (row.role !== 0) stats.exitedChildren++;
			}
			for (const key of usage) if (row[key] != null) stats[key] = (stats[key] ?? 0) + row[key];
		}
		const groups = [...tools.values()].sort((a,b) => a.first-b.first || (a.stats.key < b.stats.key ? -1 : 1)).map(g => g.stats);
		const totals = empty();
		for (const group of groups) {
			for (const key of counts) totals[key] += group[key];
			for (const key of usage) if (group[key] != null) totals[key] = (totals[key] ?? 0) + group[key];
		}
		return {groups,totals,pending,carried};
	}
	function ownedSession(from:number,to:number,key:Key) {
		// The daily scan indexes prior waits only. Probe the exact key for any
		// confirmed owner that had no events during this period.
		const cached = cache?.from === from && cache.to === to && !cache.dirty.size
			? cache.sessions.get(JSON.stringify(key)) : undefined;
		return cached ?? one.get(from,to,...key);
	}
	return {
		read, ownedSession,
		// Ownership is ephemeral. Never write these counts to the saved daily rollup.
		withOwners(day:Overview, from:number, to:number, owners:Occupant[]) {
			const groups = day.groups.map(group=>({...group,active:group.active-group.trackedActive,occupied:0,occupiedChildren:0}));
			const totals = {...day.totals,active:day.totals.active-day.totals.trackedActive,occupied:0,occupiedChildren:0};
			for (const key of owners) {
				const row = ownedSession(from,to,key);
				if (!row || row.state === 'exited' || (row.first < from && row.state !== 'active')) continue;
				let group = groups.find(g=>g.key===key[0]);
				if (!group) {
					group = {key:key[0],...empty(),occupied:0,occupiedChildren:0};
					groups.push(group);
				}
				// Running is a live signal. Daily ownership requires a record today.
				if (row.first < from) {
					group.active++; totals.active++;
					continue;
				}
				group.occupied++; totals.occupied++;
				if (row.role === 1 || row.role === 3) { group.occupiedChildren++; totals.occupiedChildren++; }
				if (row.state === 'active' && requiresOwner(row)) { group.active++; totals.active++; }
			}
			return {...day,groups,totals};
		},
		insert({tool,instance}: StreamKey, {session,time,kind}: UsageEvent) {
			if (!cache || time >= cache.to) return;
			const key: Key = [tool,instance,session];
			const id = JSON.stringify(key);
			// Late pre-period evidence can change a visible session's role and status.
			if (time < cache.from && kind !== 'waiting' && !cache.sessions.has(id)) return;
			cache.dirty.set(id,key);
			if (cache.dirty.size > 256) cache = undefined;
		},
		clear() { cache = undefined; },
	};
}

export function openHistory(path: string) {
	const db = new Database(path);
	// Bun's query cache is bounded. Uncached statements retain the Windows file handle until finalized.
	const statements: { finalize(): void }[] = [];
	// The worker owns the history connection. Cache only persisted cursors, never file metadata reads.
	const checkpoints = new Map<string, { tool: string; instance: string; value: Checkpoint }>();
	function prepare<T = unknown, P extends SQLQueryBindings[] = SQLQueryBindings[]>(sql: string) {
		const statement = db.prepare<T, P>(sql);
		statements.push(statement);
		return statement;
	}
	function close() {
		checkpoints.clear();
		for (const statement of statements) statement.finalize();
		db.close(true);
	}
	try {
		const version = prepare<{ user_version: number }, []>("PRAGMA user_version").get()!.user_version;
		if (version > historyVersion) throw new Error("Unsupported history version");
		if (version === 0) db.transaction(() => db.exec(`
			CREATE TABLE events (
				tool TEXT NOT NULL, instance TEXT NOT NULL, session TEXT NOT NULL, id TEXT NOT NULL,
				time INTEGER NOT NULL, kind TEXT NOT NULL,
				${dimensions.map(k => `${k} TEXT`).join(", ")},
				${measures.map(k => `${k} ${k === "amount" ? "REAL" : "INTEGER"}`).join(", ")},
				PRIMARY KEY(tool, instance, session, id)
			) STRICT, WITHOUT ROWID;
			CREATE TABLE positions (
				tool TEXT NOT NULL, instance TEXT NOT NULL, stream TEXT NOT NULL, generation INTEGER NOT NULL,
				offset INTEGER NOT NULL, PRIMARY KEY(tool, instance, stream, generation)
			) STRICT, WITHOUT ROWID;
			PRAGMA user_version=1;
		`))();
		if (version < 2) db.transaction(() => db.exec(`
			CREATE TABLE roots (tool TEXT, instance TEXT, root TEXT NOT NULL UNIQUE, PRIMARY KEY(tool, instance)) STRICT, WITHOUT ROWID;
			CREATE TABLE checkpoints (
				tool TEXT, instance TEXT, stream TEXT, generation INTEGER NOT NULL, stamp TEXT NOT NULL, anchor TEXT NOT NULL,
				PRIMARY KEY(tool, instance, stream)
			) STRICT, WITHOUT ROWID;
			CREATE TABLE successes (tool TEXT, instance TEXT, time INTEGER NOT NULL, PRIMARY KEY(tool, instance)) STRICT, WITHOUT ROWID;
			PRAGMA user_version=2;
		`))();
		if (version < 3) db.transaction(() => db.exec(`
			CREATE TABLE omp_fallback (instance TEXT, session TEXT, time INTEGER, id TEXT,
				PRIMARY KEY(instance,session,time,id)) STRICT, WITHOUT ROWID;
			PRAGMA user_version=3;
		`))();
		if (version < 4) db.transaction(() => db.exec(`
			CREATE TABLE superseded_usage (tool TEXT, instance TEXT, session TEXT, id TEXT, revision INTEGER NOT NULL,
				PRIMARY KEY(tool,instance,session,id)) STRICT, WITHOUT ROWID;
			PRAGMA user_version=4;
		`))();
		// Summary triggers inside file savepoints use temporary statement journals.
		// Keep those in memory on this connection, while commits still use durable WAL.
		if (version < 5) db.transaction(() => {
			if (!db.query("SELECT 1 FROM pragma_table_info('events') WHERE name='stateOrder'").get())
				db.exec('ALTER TABLE events ADD COLUMN stateOrder INTEGER');
			db.exec('PRAGMA user_version=5');
		})();
		if (version < 6) db.transaction(() => {
			if (!db.query("SELECT 1 FROM pragma_table_info('events') WHERE name='cacheWriteLong'").get())
				db.exec('ALTER TABLE events ADD COLUMN cacheWriteLong INTEGER');
			db.exec('PRAGMA user_version=6');
		})();
		const createWaiting = `CREATE TABLE IF NOT EXISTS waiting_files (
			tool TEXT,instance TEXT,session TEXT,id TEXT,stream TEXT NOT NULL,
			PRIMARY KEY(tool,instance,session,id,stream)) STRICT, WITHOUT ROWID`;
		if (db.query("SELECT 1 FROM pragma_table_info('waiting_files') WHERE name='stream' AND pk=0").get()) {
			db.transaction(() => db.exec(`ALTER TABLE waiting_files RENAME TO old_waiting_files;
				${createWaiting};
				INSERT INTO waiting_files SELECT * FROM old_waiting_files;
				DROP TABLE old_waiting_files`))();
		} else db.exec(createWaiting);
		db.exec("CREATE INDEX IF NOT EXISTS dsh_failures ON events(instance,session,request,attempt) WHERE tool='dsh' AND kind='error'");
		const rememberWait = prepare(`INSERT OR IGNORE INTO waiting_files VALUES (?,?,?,?,?)`);
		db.exec("CREATE INDEX IF NOT EXISTS pending_sessions ON events(tool,instance,session,time) WHERE kind='waiting'");
		const waitingFiles = prepare<{tool:string;instance:string;session:string;stream:string;time:number},[]>(`
			SELECT e.tool,e.instance,e.session,coalesce(w.stream,'') AS stream,e.time FROM events e INDEXED BY pending_sessions
			LEFT JOIN waiting_files w USING(tool,instance,session,id) WHERE e.kind='waiting' AND e.id=(
				SELECT id FROM events s WHERE s.tool=e.tool AND s.instance=e.instance AND s.session=e.session
				AND kind IN (${stateKinds}) ORDER BY ${newestState} LIMIT 1)
			AND (e.tool<>'dsh' OR NOT EXISTS (SELECT 1 FROM events u WHERE u.tool=e.tool AND u.instance=e.instance
				AND u.session=e.session AND u.kind='usage' AND u.time>e.time))`);
		db.exec("PRAGMA journal_mode=WAL; PRAGMA synchronous=FULL; PRAGMA temp_store=MEMORY;");
		db.exec("CREATE INDEX IF NOT EXISTS events_by_time ON events(time)");
		prepareSummary(db);
		// Rebuildable path index for omp transcripts whose filenames are unrelated to the session UUID.
		db.exec(`CREATE TABLE IF NOT EXISTS omp_log_sessions (instance TEXT, stream TEXT, session TEXT NOT NULL,
			PRIMARY KEY(instance,stream)) STRICT, WITHOUT ROWID`);
		const logSessions = prepare<{stream:string,session:string},[string]>("SELECT stream,session FROM omp_log_sessions WHERE instance=?");
		const ompIds = prepare<{session:string},[]>("SELECT DISTINCT session FROM omp_log_sessions WHERE instance='default' ORDER BY session");
		const recentOmp = prepare<{session:string},[number]>(`SELECT DISTINCT session FROM events INDEXED BY events_by_time
			WHERE time>=? AND tool='omp' AND instance='default' ORDER BY time DESC`);
		const rememberLog = prepare("INSERT OR REPLACE INTO omp_log_sessions VALUES (?,?,?)");
		// Only transcript batches contribute. A header-only log has no cutoff yet.
		db.exec(`CREATE TABLE IF NOT EXISTS omp_log_bounds (instance TEXT, session TEXT, first_time INTEGER,
			PRIMARY KEY(instance,session)) STRICT, WITHOUT ROWID`);
		const bound = prepare(`INSERT INTO omp_log_bounds VALUES (?,?,?) ON CONFLICT DO UPDATE
			SET first_time=excluded.first_time WHERE excluded.first_time IS NOT NULL
			AND (first_time IS NULL OR excluded.first_time<first_time)`);
		// Only explicitly superseded usage has a marker. Older copies can reappear after restart.
		const superseded = prepare<{revision:number}, [string,string,string,string]>(
			"SELECT revision FROM superseded_usage WHERE tool=? AND instance=? AND session=? AND id=?");
		const retire = prepare(`INSERT INTO superseded_usage VALUES (?,?,?,?,?) ON CONFLICT DO UPDATE
			SET revision=excluded.revision WHERE excluded.revision > superseded_usage.revision`);
		const remember = prepare("INSERT INTO omp_fallback VALUES (?,?,?,?)");
		const forget = prepare("DELETE FROM omp_fallback WHERE instance=? AND session=? AND time=? AND id=?");
		const latestFallback = prepare<{time:number}, [string,string]>(
			"SELECT time FROM omp_fallback WHERE instance=? AND session=? ORDER BY time DESC LIMIT 1");
		// Probe the fallback primary key first, even when many real events share a timestamp.
		const provisional = prepare<{id:string}, [string,string,number,string,string|null,number|null,number|null,number|null]>(`
			SELECT f.id FROM omp_fallback f CROSS JOIN events e USING(instance,session,time,id)
			WHERE e.tool='omp' AND f.instance=? AND f.session=? AND f.time=? AND e.kind='usage'
			AND (e.id=? OR (e.model IS NULL OR e.model=?) AND e.total=? AND e.input=? AND e.output=?)
			ORDER BY e.id=?4 DESC, e.id LIMIT 1`);
		const restore = prepare(`UPDATE events SET id=?, ${fields.map(k => `${k}=coalesce(?,${k})`).join(",")}
			WHERE tool='omp' AND instance=? AND session=? AND id=?`);
		const cursor = prepare<{ offset: number }, [string, string, string, number]>(
			"SELECT offset FROM positions WHERE tool=? AND instance=? AND stream=? AND generation=?");
		const position = (s: StreamKey) => cursor.get(...streamArgs(s))?.offset ?? 0;
		const advance = prepare("INSERT OR REPLACE INTO positions VALUES (?,?,?,?,?)");
		type SessionKey = [tool: string, instance: string, session: string];
		type EventKey = [...SessionKey, id: string];
		const projection = `SELECT *,nullif(${failedUsage},0) AS failedUsage FROM events`;
		const projectedEvent = prepare<HistoryRow, EventKey>(projection + ' WHERE tool=? AND instance=? AND session=? AND id=?');
		const lookup = prepare<HistoryRow, EventKey>(
			"SELECT * FROM events WHERE tool=? AND instance=? AND session=? AND id=?");
		const event = (s: StreamKey, session: string, id: string) => lookup.get(s.tool, s.instance, session, id);
		// A branch can re-stamp inherited requests. Only its pre-creation index prefix is eligible.
		function inherited(instance: string, row: UsageEvent, header: UsageEvent | null) {
			if (!header?.parent || header.parent === row.session || row.time >= header.time || row.total == null) return false;
			const parent = lookup.get('omp',instance,header.parent,row.id);
			return parent?.kind === 'usage' && parent.time < header.time && parent.total === row.total
				&& parent.input === row.input && parent.output === row.output
				&& (parent.cacheRead ?? 0) === (row.cacheRead ?? 0) && (parent.cacheWrite ?? 0) === (row.cacheWrite ?? 0)
				&& parent.provider === (row.provider ?? null) && parent.model === (row.model ?? null);
		}
		const candidates = prepare<HistoryRow, []>(`SELECT e.* FROM omp_fallback f CROSS JOIN events h CROSS JOIN events e
			WHERE h.tool='omp' AND h.instance=f.instance AND h.session=f.session AND h.id='session'
			AND h.parent IS NOT NULL AND f.time<h.time AND e.tool='omp' AND e.instance=f.instance
			AND e.session=f.session AND e.id=f.id AND e.time=f.time AND e.kind='usage'`);
		const removeCopy = prepare("DELETE FROM events WHERE tool='omp' AND instance=? AND session=? AND id=? AND kind='usage'");
		const reconcileOmp = db.transaction(() => {
			// Also handle an existing history or a parent transcript that arrived after the index.
			const copies = [];
			for (const row of candidates.iterate()) {
				if (inherited(row.instance,row,lookup.get('omp',row.instance,row.session,'session'))) copies.push(row);
			}
			for (const row of copies) {
				removeCopy.run(row.instance,row.session,row.id);
				forget.run(row.instance,row.session,row.time,row.id);
			}
			if (copies.length) invalidate();
		});
		// ALTER TABLE appends new counters, so upgraded databases may have a different physical column order.
		const insert = prepare(`INSERT INTO events (tool,instance,session,id,${fields.join(',')})
			VALUES (?,?,?,?,${fields.map(() => "?").join(",")}) ON CONFLICT DO NOTHING`);
		type Summary = { count: number; known: number; total: number | null };
		// Keep v5 counters and original events intact. The small covering index also
		// recovers metered failures whose source files are no longer available.
		db.exec(`CREATE INDEX IF NOT EXISTS measured_errors ON events(total) WHERE ${measuredFailure} AND total IS NOT NULL`);
		const totals = prepare<Summary, []>(`SELECT count,known+n AS known,CASE WHEN known+n>0 THEN tokens+extra END AS total
			FROM usage_summary CROSS JOIN (SELECT count(*) AS n,coalesce(sum(total),0) AS extra FROM events INDEXED BY measured_errors
			WHERE ${measuredFailure} AND total IS NOT NULL)`);
		const enrich = prepare(`UPDATE events SET ${fields.map(k => `${k}=coalesce(${k},?)`).join(",")}
			WHERE tool=? AND instance=? AND session=? AND id=?`);
		const fillClaudeCache = prepare(`UPDATE events SET cacheWrite=?,cacheWriteLong=?,total=coalesce(?,total)
			WHERE tool='claude' AND instance=? AND session=? AND id=?`);
		const fillClaudeCost = prepare(`UPDATE events SET amount=?, amountType=?, currency=?
			WHERE tool='claude' AND instance=? AND session=? AND id=?`);
		const discardProvisional = prepare(`DELETE FROM events WHERE tool='dsh' AND instance=? AND session=? AND id=?
			AND kind='usage' AND request=? AND attempt=?`);
		const settle = prepare(`UPDATE events SET ${fields.map(k => `${k}=coalesce(?,${k})`).join(",")}
			WHERE tool=? AND instance=? AND session=? AND id=?`);
		// Single renderer. Keep only newly inserted keys between reads. Updates, long absences
		// and lost replies require a complete snapshot rather than an ambiguous merge.
		let additions: (EventKey | SessionKey)[] | undefined;
		let sequence = 0;
		let selection: { ranges: TimeRange[]; firstCursor: Map<string,number> } | undefined;
		function queueAddition(s: StreamKey, row: UsageEvent) {
			if (!additions) return;
			const {tool,instance} = s;
			const {session,id,time} = row;
			let wholeSession = false;
			if (selection) {
				const key = JSON.stringify([tool,instance,session]);
				const first = selection.firstCursor.get(key);
				if (first === undefined) {
					if (!selection.ranges.some(({from,to}) => time >= from && time < to)) return;
					selection.firstCursor.set(key,sequence + 1);
					wholeSession = true;
				} else if (first > sequence) {
					// The queued session read includes every insert up to the next sync.
					return;
				}
			}
			if (additions.length >= 4096) {
				additions = undefined;
				selection = undefined;
			} else additions.push(wholeSession ? [tool,instance,session] : [tool,instance,session,id]);
		}
		// Billing has its own cursor. The panel may be hidden or looking at another period.
		const chargeFields = 'tool,model,provider,input,output,cacheRead,cacheWrite,cacheWriteLong,amount,currency,amountType';
		type Charge = Pick<HistoryRow, 'time'|'kind'|'tool'|'model'|'provider'|'input'|'output'|'cacheRead'|'cacheWrite'|'cacheWriteLong'|'amount'|'currency'|'amountType'>;
		const billableColumns = `time,'usage' AS kind,${chargeFields}`;
		const chargeRange = prepare<Charge,[number,number]>(`SELECT ${billableColumns} FROM events INDEXED BY events_by_time
			WHERE time>=? AND time<? AND ${metered} ORDER BY time`);
		const chargeByKey = prepare<Charge,EventKey>(`SELECT ${billableColumns} FROM events WHERE tool=? AND instance=? AND session=? AND id=?`);
		const nextCharge = prepare<{time:number|null},[number]>(`SELECT min(time) AS time FROM events INDEXED BY events_by_time WHERE time>=? AND ${metered}`);
		const chargeVersion = prepare<{data_version:number},[]>('PRAGMA data_version');
		let billing: (TimeRange & { late: EventKey[]; version: number }) | undefined;
		let billingSequence = 0;
		function* chargeRows(from: number, to: number, late?: EventKey[]) {
			if (late) for (const key of late) yield chargeByKey.get(...key)!;
			if (from < to) yield* chargeRange.iterate(from, to);
		}
		function charges(from: number, to: number, previous?: number) {
			const version = chargeVersion.get()!.data_version;
			const prior = billing && previous === billingSequence && billing.version === version && from === billing.from && to >= billing.to ? billing : undefined;
			billing = { from, to, late: [], version };
			return { cursor: ++billingSequence, append: !!prior, nextAt: nextCharge.get(to)!.time,
				rows: chargeRows(prior?.to ?? from, to, prior?.late) };
		}
		const recent = prepare<Omit<HistoryRow,'id'>,[number,number]>(`SELECT time,kind,${chargeFields},instance,session,total,durationMs,${failedUsage} AS failedUsage
			FROM events INDEXED BY events_by_time WHERE time>? AND time<=? AND kind IN ('usage','error')`);
		const upcoming = prepare<{time:number|null},[number]>(`SELECT min(time) AS time FROM events INDEXED BY events_by_time
			WHERE time>? AND kind IN ('usage','error')`);
		// Slide the day window using only rows entering and leaving it. Keep the
		// hourly pricing and alert calculations independent of this token total.
		const dayMs = 86400000;
		const dayUsage = prepare<{known:number; tokens:number},[number,number]>(`SELECT count(*) AS known,coalesce(sum(total),0) AS tokens
			FROM events INDEXED BY events_by_time WHERE time>? AND time<=? AND ${metered} AND total IS NOT NULL`);
		const oldestUsage = prepare<{time:number},[number,number]>(`SELECT time FROM events INDEXED BY events_by_time
			WHERE time>? AND time<=? AND ${metered} AND total IS NOT NULL ORDER BY time LIMIT 1`);
		let windowDay: {at:number; known:number; tokens:number; expires:number} | undefined;
		function rollingDay(now:number) {
			const start = now - dayMs;
			if (!windowDay || now < windowDay.at || windowDay.at <= start) {
				windowDay = {at:now,...dayUsage.get(start,now)!,expires:Infinity};
			} else if (now > windowDay.at) {
				const arrivals = dayUsage.get(windowDay.at,now)!;
				windowDay.known += arrivals.known;
				windowDay.tokens += arrivals.tokens;
				if (now >= windowDay.expires) {
					const expired = dayUsage.get(windowDay.at-dayMs,start)!;
					windowDay.known -= expired.known;
					windowDay.tokens -= expired.tokens;
					windowDay.expires = Infinity;
				}
				windowDay.at = now;
			}
			if (windowDay.known && windowDay.expires === Infinity) windowDay.expires = oldestUsage.get(start,now)!.time + dayMs;
			return windowDay;
		}
		let pulse: {data:ReturnType<typeof liveUsage>['data'] & {day:number|null}; next:number; asOf:number; config:LiveConfig} | undefined;
		function live(now: number, config: LiveConfig) {
			if (pulse && pulse.config === config && now >= pulse.asOf && now < pulse.next) return pulse.data;
			const reading = liveUsage(attempts(recent.iterate(now - 3600000, now)), now, config);
			const day = rollingDay(now);
			pulse = { data:{...reading.data, day:day.known ? day.tokens : null}, asOf:now, config,
				next:Math.min(reading.next, day.expires, upcoming.get(now)!.time ?? Infinity) };
			return pulse.data;
		}
		const overview = prepareOverview(prepare);
		// Persist only the last requested tool totals at shutdown. No extra commit per HUD refresh.
		const savedDay = prepare<{revision:number;day:string|null;data_version:number},[number,number]>(
			`SELECT revision, CASE WHEN day_from=? AND day_to=? THEN day END AS day, data_version
			 FROM usage_summary, pragma_data_version`);
		const saveDay = prepare("UPDATE usage_summary SET day_from=?, day_to=?, day=json_set(?, '$.recoveryVersion', 2) WHERE id=1 AND revision=?");
		let pendingDay: (TimeRange & {revision:number; day:string}) | undefined;
		let dataVersion: number | undefined;
		function readOverview(from:number,to:number): ReturnType<typeof overview.read> {
			const {revision,day,data_version} = savedDay.get(from,to)!;
			// Other connections bypass the dirty-session list maintained by overview.insert().
			if (dataVersion !== data_version) {
				overview.clear();
				dataVersion = data_version;
			}
			if (day) {
				const saved = JSON.parse(day);
				if (saved.recoveryVersion === 2 && saved.pending !== undefined && saved.totals.cacheWrite !== undefined && saved.totals.requests !== undefined && saved.totals.trackedActive !== undefined) {
					delete saved.recoveryVersion;
					pendingDay = undefined;
					return saved;
				}
			}
			if (pendingDay?.revision === revision && pendingDay.from === from && pendingDay.to === to) {
				return JSON.parse(pendingDay.day);
			}
			const result = overview.read(from,to);
			pendingDay = {revision,from,to,day:JSON.stringify(result)};
			return result;
		}
		// A correction or rollback invalidates all views of this connection's writes.
		function invalidate() {
			overview.clear();
			pulse = undefined;
			windowDay = undefined;
			billing = undefined;
			additions = undefined;
			selection = undefined;
			pendingDay = undefined;
		}
		const discardCodexDuplicate = prepare("DELETE FROM events WHERE tool='codex' AND instance=? AND session=? AND id=? AND kind='usage'");
		const correctCompaction = prepare("UPDATE events SET request=? WHERE tool='dsh' AND instance=? AND session=? AND id=?");
		// A failure can reclassify a usage that was already included in an archived day.
		// Advance revision without advancing count so digest readers detect the correction.
		const reclassify = prepare(`UPDATE usage_summary SET revision=revision+1 WHERE id=1 AND EXISTS (
			SELECT 1 FROM events WHERE tool='dsh' AND instance=? AND session=? AND kind='usage' AND time<?
			AND ((request=? AND attempt=?) OR ((request IS NULL OR attempt IS NULL) AND id=?)))`);
		const correctCodex = prepare(`UPDATE events SET input=?,output=?,cacheRead=?,cacheWrite=?,total=?
			WHERE tool='codex' AND instance=? AND session=? AND id=?`);
		function writeEvents(s: StreamKey, batch: Batch, allowEnrichment = false) {
			// Both cursor advances and stamp-only replacements pass here. A rollback leaves a cache miss.
			checkpoints.delete(s.stream);
			const current = position(s);
			let changed = false;
			if (!Number.isSafeInteger(batch.to) || batch.to <= batch.from || batch.from < 0) throw new Error("Invalid cursor");
			if (batch.from !== current && batch.to > current) throw new Error("Stale cursor");
			const index = s.tool === "omp" && /stats\.db$/i.test(s.stream);
			// A transcript transaction can only remove fallback entries. Its upper bound stays
			// safe for out-of-order lines and is discarded before another file can add entries.
			let checkedSession: string | undefined, fallbackThrough = -Infinity;
			for (const row of batch.events) {
				if (index && row.kind === 'usage' && inherited(s.instance,row,event(s,row.session,'session'))) continue;
				let revised = false;
				const openMessage = allowEnrichment && s.tool === 'opencode' && row.revision != null;
				if (openMessage && !row.revision && superseded.get(s.tool,s.instance,row.session,row.id)) continue;
				if (openMessage && row.revision) revised = !!retire.run(s.tool,s.instance,row.session,row.id,0).changes;
				if (allowEnrichment && row.kind === 'usage' && (s.tool === 'gemini' || s.tool === 'dsh')) {
					const prior = superseded.get(s.tool,s.instance,row.session,row.id);
					if (prior && (row.revision ?? 0) <= prior.revision) continue;
					if (s.tool === 'gemini' && row.revision) {
						revised = !!retire.run(s.tool,s.instance,row.session,row.id,row.revision-1).changes;
					}
				}
				if (row.kind === 'waiting' && rememberWait.run(s.tool,s.instance,row.session,row.id,s.stream).changes) changed = true;
				const values = fields.map(k => row[k] ?? null);
				// A later explicit confirmation was a distinct usage in v4. Remove only
				// the verified old row when the replacement is already in this session.
				if (s.tool === 'codex' && row.codexDuplicateOf) {
					const old = event(s,row.session,row.id);
					if (allowEnrichment && old && row.id !== row.codexDuplicateOf &&
						fields.every((key,i) => old[key] === values[i]) && event(s,row.session,row.codexDuplicateOf)?.kind === 'usage') {
						discardCodexDuplicate.run(s.instance,row.session,row.id);
						invalidate();
						changed = true;
					}
					continue;
				}
				// A final dsh message may follow a provisional attempt in a later scan. Only retire
				// IDs the same source explicitly folded into this request and attempt, in this transaction.
				if (allowEnrichment && s.tool === 'dsh' && row.replaces && row.request && row.attempt != null) {
					for (const id of row.replaces) {
						if (id === row.id) continue;
						retire.run(s.tool,s.instance,row.session,id,0);
						if (discardProvisional.run(s.instance,row.session,id,row.request,row.attempt).changes) {
							invalidate();
							changed = true;
						}
					}
				}
				if (allowEnrichment && s.tool === "omp" && !index && row.kind === "usage") {
					if (checkedSession !== row.session) {
						checkedSession = row.session;
						fallbackThrough = latestFallback.get(s.instance,row.session)?.time ?? -Infinity;
					}
					const match = row.time <= fallbackThrough && provisional.get(s.instance, row.session, row.time, row.id,
						row.model ?? null, row.total ?? null, row.input ?? null, row.output ?? null);
					if (match && (match.id === row.id || !event(s,row.session,row.id))) {
						restore.run(row.id,...values,s.instance,row.session,match.id);
						invalidate();
						forget.run(s.instance,row.session,row.time,match.id);
						changed = true;
						continue;
					}
				}
				if (batch.from === current && insert.run(s.tool, s.instance, row.session, row.id, ...values).changes) {
					if (index && row.kind === "usage") remember.run(s.instance,row.session,row.time,row.id);
					// Late failure evidence changes the classification of an earlier usage.
					if (s.tool === 'dsh' && row.kind === 'error') {
						reclassify.run(s.instance,row.session,row.time,row.request ?? null,row.attempt ?? null,row.id.replace(/^error:/,'usage:'));
						additions = undefined;
						selection = undefined;
						pulse = undefined;
						overview.clear();
					} else queueAddition(s,row);
					const billable = hasUsage(s.tool,row);
					if (windowDay && billable && row.total != null && row.time <= windowDay.at && row.time > windowDay.at-dayMs) {
						windowDay.known++;
						windowDay.tokens += row.total;
						windowDay.expires = Math.min(windowDay.expires,row.time+dayMs);
						pulse = undefined;
					}
					if (pulse && row.time > pulse.asOf - 3600000 && (row.kind === 'usage' || row.kind === 'error')) {
						if (row.time <= pulse.asOf) pulse = undefined;
						else pulse.next = Math.min(pulse.next, row.time);
					}
					// Newer timestamps are already covered by the next indexed range scan.
					if (billing && billable && row.time >= billing.from && row.time < billing.to) {
						if (billing.late.length >= 4096) billing = undefined;
						else billing.late.push([s.tool, s.instance, row.session, row.id]);
					}
					overview.insert(s,row);
					changed = true;
					continue;
				}
				const old = event(s, row.session, row.id);
				// Moving a transcript can rewrite its cwd on every row. Preserve the
				// original project, and still compare identity, time, usage and cost.
				if (allowEnrichment && s.tool === 'omp' && !index && old?.project != null && row.project != null) {
					values[fields.indexOf('project')] = old.project;
				}
				if (allowEnrichment && s.tool === 'dsh' && old?.request && row.request === `compaction:${row.id.split(':')[1]}:${old.request}` &&
					fields.every((key,i) => key === 'request' || old[key] === values[i])) {
					correctCompaction.run(row.request,s.instance,row.session,row.id);
					invalidate();
					changed = true;
					continue;
				}
				if (allowEnrichment && old && row.stateOrder != null) {
					// Replaying a copied archive can change offsets but not the original relative order.
					if (old.stateOrder != null) values[fields.indexOf('stateOrder')] = old.stateOrder;
					if (old.kind === 'active' && old.stateOrder == null && row.kind === 'waiting' && row.time === old.time) {
						settle.run(...values,s.tool,s.instance,row.session,row.id);
						invalidate();
						changed = true;
						continue;
					}
				}
				// A legacy record without a completion time can still carry useful token counts.
				// Accept changes only for the same in-flight request. A terminal snapshot locks it.
				const update = openMessage ? old?.time === row.time && old.durationMs == null && (!row.revision || revised) : revised;
				if (update && old?.kind === 'usage' && old.request === row.request) {
					if (fields.some((k,i) => values[i] != null && old[k] !== values[i])) {
						settle.run(...values,s.tool,s.instance,row.session,row.id);
						invalidate();
						changed = true;
					}
					continue;
				}
				// A v4 step can span several v7 steps. Require the exact old snapshot,
				// including dimensions, before replacing any measured values (even with NULL).
				const legacy = row.codexLegacy;
				if (allowEnrichment && s.tool === 'codex' && row.kind === 'usage' && old && legacy &&
					fields.every((k,i) => old[k] === (k === 'input' || k === 'output' || k === 'cacheRead' || k === 'cacheWrite' || k === 'total'
						? legacy[k] ?? null : values[i])) && fields.some((k,i) => old[k] !== values[i])) {
					correctCodex.run(row.input ?? null,row.output ?? null,row.cacheRead ?? null,row.cacheWrite ?? null,row.total ?? null,
						s.instance,row.session,row.id);
					invalidate();
					changed = true;
					continue;
				}
				if (allowEnrichment && s.tool === 'claude' && old && (!old.request || !row.request || old.request === row.request)) {
					// Replaying a text fragment must never downgrade a terminal response.
					if (old.kind === 'error' && row.kind === 'unknown') continue;
					if (old.kind === 'unknown' && row.kind === 'error' && row.errorClass &&
						fields.every((k,i)=> k==='kind' || k==='time' || old[k]==null || values[i]==null || old[k]===values[i])) {
						settle.run(...values,s.tool,s.instance,row.session,row.id);
						invalidate();
						changed = true;
						continue;
					}
				}
				// A legacy reader only recognized camelCase stopReason. The same
				// response can now carry explicit terminal failure evidence.
				if (allowEnrichment && (s.tool === 'claude' || s.tool === 'omp' || s.tool === 'pi') &&
					(old?.kind === 'usage' || old?.kind === 'unknown') && row.kind === 'error' && row.errorClass &&
					old.time === row.time && fields.every((k,i) => k === 'kind' || old[k] == null || old[k] === values[i])) {
					settle.run(...values,s.tool,s.instance,row.session,row.id);
					invalidate();
					changed = true;
					continue;
				}
				// Earlier Codex readers treated every turn completion as successful.
				if (allowEnrichment && s.tool === 'codex' && old?.kind === 'completed' && row.kind === 'failed'
					&& old.time === row.time && old.request === (row.request ?? null) && row.errorClass
					&& fields.every((k,i) => k === 'kind' || old[k] == null || old[k] === values[i])) {
					settle.run(...values,s.tool,s.instance,row.session,row.id);
					invalidate();
					changed = true;
					continue;
				}
				// Claude can repeat an assistant ID across files and beyond the reader's recent window.
				if (allowEnrichment && s.tool === 'claude' && old?.kind === 'completed' && row.kind === 'completed'
					&& row.id.endsWith(':end')) continue;
				if (allowEnrichment && s.tool === 'claude' && old && (old.kind === 'unknown' || old.kind === 'usage') &&
					(row.kind === 'unknown' || row.kind === 'usage') && (!old.request || !row.request || old.request === row.request)) {
					if (row.kind !== 'usage') continue;
					if (old.kind === 'unknown' || (old.total == null && row.total != null)) {
						// Keep the first reported price, including zero, when tokens arrive later.
						if (old.amount != null) values[fields.indexOf('amount')] = old.amount;
						settle.run(...values, s.tool, s.instance, row.session, row.id);
					} else {
						const price = old.amount == null && row.amount != null;
						const cache = fillsClaudeCache(old,row);
						if (!price && !cache) continue;
						if (price) fillClaudeCost.run(row.amount!,row.amountType ?? null,row.currency ?? null,s.instance,row.session,row.id);
						if (cache) {
							// Only correct a derived total when both versions match the exact component sums.
							const derived = old.cacheWrite == null && old.input != null && old.output != null &&
								old.total === old.input + old.output + (old.cacheRead ?? 0) && row.total === old.total + row.cacheWrite!;
							fillClaudeCache.run(row.cacheWrite!,row.cacheWriteLong ?? null,derived ? row.total! : null,s.instance,row.session,row.id);
						}
					}
					invalidate();
					changed = true;
					continue;
				}
				if (!old || fields.some((k, i) => old[k] !== values[i] && (!allowEnrichment || (old[k] != null && values[i] != null)))) {
					throw new Error("Event conflict");
				}
				if (allowEnrichment && fields.some((k, i) => old[k] == null && values[i] != null)) {
					enrich.run(...values, s.tool, s.instance, row.session, row.id);
					invalidate();
					changed = true;
				}
			}
			if (batch.to > current) advance.run(...streamArgs(s), batch.to);
			return changed;
		}
		const appendBatch = db.transaction(writeEvents);
		const checkpoint = prepare<Checkpoint, [string, string, string]>(`SELECT generation, stamp, anchor, offset
			FROM checkpoints JOIN positions USING(tool,instance,stream,generation) WHERE tool=? AND instance=? AND stream=?`);
		const save = prepare("INSERT OR REPLACE INTO checkpoints VALUES (?,?,?,?,?,?)");
		// The latest CLI step is a mutable snapshot. Retire only our own marker,
		// in the same transaction as the successful re-read and its checkpoint.
		const clearStep = prepare(`DELETE FROM events WHERE tool='antigravity' AND instance=? AND session=?
			AND id='step:running' AND kind='active' AND entry='CLI' AND time IS NOT ?`);
		const removeReplay = prepare("DELETE FROM events WHERE tool='codex' AND instance=? AND session=? AND id=?");
		function retireParentReplay(s:StreamKey, batch:Batch) {
			if (s.tool !== 'codex' || !batch.parentReplay?.length) return false;
			const child = batch.events[0], parent = batch.parentReplay[0];
			if (child?.kind !== 'session' || child.parent !== parent.session || parent.kind !== 'session' ||
				event(s,child.session,'session')?.time !== child.time || event(s,parent.session,'session')?.time !== parent.time) return false;
			// Identical inherited rows can also belong to the original transcript.
			// Require a post-fork replacement actually stored for this child.
			let removed = false;
			for (const row of batch.parentReplay) {
				if (row.session !== parent.session || row.kind === 'session' || row.time <= child.time) continue;
				const replacement = event(s,child.session,row.id);
				if (replacement?.time !== row.time || replacement.kind !== row.kind || replacement.total !== (row.total ?? null)) continue;
				const old = event(s,row.session,row.id);
				if (!old || !fields.every(k=>old[k] === (row[k] ?? null))) continue;
				removeReplay.run(s.instance,row.session,row.id);
				removed = true;
			}
			if (removed) invalidate();
			return removed;
		}
		const saveBatch = db.transaction((s: StreamKey, batch: Batch, stamp: string, anchor: string) => {
			const cli = s.tool === 'antigravity' && /[\\/]antigravity-cli[\\/]conversations[\\/]([\da-f-]{36})\.db$/i.exec(s.stream);
			let retired = false;
			if (cli) {
				const step = batch.events.find(row=>row.kind === 'active');
				retired = !!clearStep.run(s.instance,cli[1],step?.time ?? null).changes;
				if (retired) invalidate();
			}
			const written = writeEvents(s, batch, true);
			const changed = retireParentReplay(s,batch) || written || retired;
			if (s.tool === 'omp' && /\.jsonl(?:\.gz)?$/i.test(s.stream)) {
				const times = new Map<string,number|null>();
				for (const row of batch.events) {
					if (row.kind === 'session' && row.id === 'session') {
						if (!batch.from) rememberLog.run(s.instance,win32.normalize(s.stream).toLowerCase(),row.session);
						if (!times.has(row.session)) times.set(row.session,null);
					} else if (row.kind === 'usage' || row.kind === 'error') {
						if (row.time < (times.get(row.session) ?? Infinity)) times.set(row.session,row.time);
					}
				}
				for (const [session,time] of times) bound.run(s.instance,session,time);
			}
			save.run(...streamArgs(s), stamp, anchor);
			db.run("DELETE FROM positions WHERE tool=? AND instance=? AND stream=? AND generation<>?", streamArgs(s));
			return changed;
		});
		const saveFiles = db.transaction((files: Parameters<History['record']>[], fail: (error: unknown) => void) => {
			let changed = false;
			for (const args of files) {
				// saveBatch is a savepoint here, including this file's checkpoint and cursor.
				try { changed = saveBatch(...args) || changed; }
				catch (error) {
					invalidate();
					fail(error);
				}
			}
			return changed;
		});
		// Older installations may no longer have the transcript to replay. Keep their conservative boundary.
		const earliest = prepare<{ time: number | null }, [string, string, string]>(`
			SELECT first_time AS time FROM omp_log_bounds WHERE instance=?2 AND session=?3
			UNION ALL SELECT min(time) FROM events WHERE tool=?1 AND instance=?2 AND session=?3 AND kind IN ('usage','error') LIMIT 1`);
		const rows = prepare<HistoryRow, []>(projection + " ORDER BY tool,instance,session,id");
		// Scan each time span separately, sorting only the session keys. The primary key
		// then streams all evidence and detail rows for a session in their original order.
		type Session = Pick<HistoryRow, "tool" | "instance" | "session">;
		const activeSessions = prepare<Session, [number, number, number | null, number | null]>(`
			SELECT tool,instance,session FROM events INDEXED BY events_by_time WHERE time>=? AND time<?
			UNION
			SELECT tool,instance,session FROM events INDEXED BY events_by_time WHERE time>=? AND time<?
			ORDER BY tool,instance,session`);
		const sessionRows = prepare<HistoryRow, SessionKey>(
			projection + " WHERE tool=? AND instance=? AND session=? ORDER BY id");
		function selectSessions(ranges: TimeRange[]) {
			const [current,compare] = ranges;
			const firstCursor = new Map<string,number>();
			const keys: SessionKey[] = [];
			const active = activeSessions.iterate(current.from,current.to,compare?.from ?? null,compare?.to ?? null);
			for (const {tool,instance,session} of active) {
				const key: SessionKey = [tool,instance,session];
				firstCursor.set(JSON.stringify(key),sequence);
				keys.push(key);
			}
			selection = {ranges:ranges.map(({from,to}) => ({from,to})),firstCursor};
			return keys;
		}
		function* readKeys(keys: (EventKey | SessionKey)[]) {
			for (const key of keys) {
				if (key.length === 3) yield* sessionRows.iterate(...key);
				else yield projectedEvent.get(...key)!;
			}
		}
		// Pin both views to the same SQLite read transaction and local day. No renderer or billing cursor moves.
		const usageVersion = prepare<{revision:number},[]>('SELECT revision FROM usage_summary WHERE id=1');
		type PeriodRow = {
			tool:string; total:number|null; input:number|null; output:number|null;
			requests:number; errors:number; sessions:number;
		};
		const periodSql = (where: string) => `
			SELECT tool,
				sum(total) FILTER (WHERE ${metered}) AS total,
				sum(input) FILTER (WHERE ${metered}) AS input,
				sum(output) FILTER (WHERE ${metered}) AS output,
				count(*) FILTER (WHERE kind IN ('usage','error') AND NOT (${failedUsage})) AS requests,
				count(*) FILTER (WHERE kind='error') AS errors,
				count(DISTINCT instance || ':' || session) AS sessions
			FROM events ${where} GROUP BY tool`;
		const periodRange = prepare<PeriodRow,[number,number]>(periodSql('WHERE time>=?1 AND time<?2'));
		const periodAll = prepare<PeriodRow,[]>(periodSql(''));
		function summarizePeriod(rows: PeriodRow[], from: number | null, to: number) {
			let total: number | null = null, input: number | null = null, output: number | null = null;
			let requests = 0, errors = 0, sessions = 0;
			const tools: Record<string, Omit<PeriodRow, 'tool'>> = {};
			for (const r of rows) {
				if (r.total !== null) total = (total ?? 0) + r.total;
				if (r.input !== null) input = (input ?? 0) + r.input;
				if (r.output !== null) output = (output ?? 0) + r.output;
				requests += r.requests;
				errors += r.errors;
				sessions += r.sessions;
				tools[r.tool] = { total: r.total, input: r.input, output: r.output, requests: r.requests, errors: r.errors, sessions: r.sessions };
			}
			return { from, to, total, input, output, requests, errors, sessions, tools };
		}
		let cached: (TimeRange & {revision:number} & ReturnType<typeof readOverview>) | undefined;
		let cachedPeriods: {revision:number; from:number; value:{week:ReturnType<typeof summarizePeriod>; month:ReturnType<typeof summarizePeriod>; all:ReturnType<typeof summarizePeriod>}} | undefined;
		let occupants:Occupant[] | undefined;
		const today = db.transaction((generatedAt:number, config:LiveConfig, importing:boolean, occupied?:Occupant[]) => {
			const {from,to} = range('today',generatedAt);
			const {revision} = usageVersion.get()!;
			if (!cached || cached.revision !== revision || cached.from !== from || cached.to !== to || occupants !== occupied) {
				const day = readOverview(from,to);
				cached = {from,to,revision,...(occupied ? overview.withOwners(day,from,to,occupied) : day)};
				occupants = occupied;
			}
			if (!cachedPeriods || cachedPeriods.revision !== revision || cachedPeriods.from !== from) {
				const d7 = from - 6 * 86_400_000;
				const d30 = from - 29 * 86_400_000;
				cachedPeriods = {
					revision, from,
					value: {
						week: summarizePeriod(periodRange.all(d7, to), d7, to),
						month: summarizePeriod(periodRange.all(d30, to), d30, to),
						all: summarizePeriod(periodAll.all(), null, to),
					},
				};
			}
			return {generatedAt, overview:cached, periods:cachedPeriods.value, live:importing ? undefined : live(generatedAt,config)};
		});
		const roots = prepare<Registration, []>("SELECT * FROM roots");
		const success = prepare<{ time: number }, [string, string]>("SELECT time FROM successes WHERE tool=? AND instance=?");
		return {
			appendBatch(s: StreamKey, batch: Batch) {
				try { return appendBatch(s,batch); }
				catch (error) { invalidate(); throw error; }
			},
			event, position, reconcileOmp, events: () => Array.from(attempts(rows.iterate())),
			sessionEvents: (tool:string, instance:string, session:string) => attempts(sessionRows.iterate(tool,instance,session)),
			ompIds: () => ompIds.all().map(row=>row.session),
			recentOmp: (from:number) => recentOmp.iterate(from),
			ompSessions(instance: string) {
				const sessions = new Map<string,string>();
				for (const row of logSessions.iterate(instance)) sessions.set(row.stream,row.session);
				return sessions;
			},
			summary: () => totals.get()!,
			record(s: StreamKey, batch: Batch, stamp: string, anchor: string) {
				try { return saveBatch(s, batch, stamp, anchor); }
				catch (error) { invalidate(); throw error; }
			},
			recordMany(files: Parameters<History['record']>[], fail: (error: unknown) => void) {
				try { return saveFiles(files, fail); }
				// The failure callback can read an earlier savepoint before the outer transaction aborts.
				catch (error) { checkpoints.clear(); invalidate(); throw error; }
			},
			sync(previous?: number, ranges?: TimeRange[], owners?: Occupant[]) {
				const delta = previous === sequence && sameRanges(ranges,selection?.ranges) ? additions : undefined;
				const cursor = ++sequence;
				additions = [];
				if (!delta) selection = undefined;
				const keys = delta ?? (ranges && selectSessions(ranges));
				// A lease can appear after the range was loaded, without any new events.
				if (keys && selection && owners) {
					const {from,to} = selection.ranges[0];
					for (const key of owners) {
						const id = JSON.stringify(key);
						if (selection.firstCursor.has(id) || overview.ownedSession(from,to,key)?.state !== 'active') continue;
						selection.firstCursor.set(id,sequence);
						keys.push(key);
					}
				}
				return {cursor,append:!!delta,rows:attempts(keys ? readKeys(keys) : rows.iterate())};
			},
			overview: readOverview, charges, live, today,
			waitingFiles: () => waitingFiles.all(),
			firstUsage: (s: StreamKey, session: string) => earliest.get(s.tool, s.instance, session)!.time,
			checkpoint({tool,instance,stream}: StreamKey) {
				const cached = checkpoints.get(stream);
				if (cached && cached.tool === tool && cached.instance === instance) return { ...cached.value };
				const value = checkpoint.get(tool,instance,stream);
				// Retain a bounded working set without evicting every entry on larger sequential sweeps.
				if (!value || checkpoints.size >= 8192) return value;
				checkpoints.set(stream,{tool,instance,value});
				return { ...value };
			},
			registrations: () => roots.all(),
			register: (s: Registration) => db.run("INSERT INTO roots VALUES (?,?,?)", [s.tool, s.instance, s.root]),
			unregister: (s: Registration) => db.run("DELETE FROM roots WHERE tool=? AND instance=?", [s.tool, s.instance]),
			lastSuccess: (s: Registration) => success.get(s.tool, s.instance)?.time ?? null,
			markSuccess: (s: Registration, time: number) => db.run("INSERT OR REPLACE INTO successes VALUES (?,?,?)", [s.tool, s.instance, time]),
			close() {
				try {
					if (pendingDay) saveDay.run(pendingDay.from,pendingDay.to,pendingDay.day,pendingDay.revision);
				} finally { close(); }
			},
		};
	} catch (error) {
		close();
		throw error;
	}
}
