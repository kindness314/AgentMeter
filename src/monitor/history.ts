import { Database, type SQLQueryBindings, type Statement } from "bun:sqlite";
import { dimensions, fillsClaudeCache, historyVersion, measures, type Batch, type QuotaReading, type StreamKey, type UsageEvent } from "./events";
import { win32 } from "node:path";
import { liveCosts, liveUsage, type LiveConfig } from './live';
import { attempts, failedUsage, hasUsage, measuredFailure, metered } from './attempts';
import { decodePage, range, requiresOwner } from '../../web/analytics.js';
import type { SessionKey as Occupant } from './occupancy';
import { openPaged, prepareStore, readStore } from './history-store';
import { native } from './native';
import { nativeStatement } from './sqlcipher';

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
	return historyConnection(new Database(path));
}

function restoreHistory(store:Database) {
	return readStore(store,(db,replay)=>{
		const history = historyConnection(db);
		try {
			for (const change of replay) {
				switch (change[0]) {
					case 'record': history.record(change[1],change[2],change[3],change[4]); break;
					case 'append': history.appendBatch(change[1],change[2]); break;
					case 'register': history.register(change[1]); break;
					case 'unregister': history.unregister(change[1]); break;
					case 'success': history.markSuccess(change[1],change[2]); break;
					case 'reconcile': history.reconcileOmp(); break;
					case 'day': db.run('UPDATE usage_summary SET day_from=?,day_to=?,day=? WHERE id=1 AND revision=?',change.slice(1)); break;
					default: throw Error('Unsupported history change');
				}
			}
			return {history,db};
		} catch (error) { history.close(); throw error; }
	});
}
export function readProtectedHistory<T>(store:Database, read:(db:Database)=>T):T {
	const {history,db} = restoreHistory(store);
	try { return read(db); } finally { history.close(); }
}
export function openProtectedHistory(path:string) {
	prepareStore(path,store=>readProtectedHistory(store,db=>db.serialize()),db=>historyConnection(db).close());
	const db = openPaged(path,false);
	return {history:historyConnection(db,true),db};
}
function historyConnection(db:Database, encrypted = false) {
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
		db.exec('PRAGMA temp_store=MEMORY; PRAGMA trusted_schema=OFF');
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
		const firstLog = prepare("INSERT OR IGNORE INTO omp_log_sessions VALUES (?,?,?)");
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
		// Until a transcript identifies itself, its basename is only a guess. Keep exact
		// source evidence separate so a namesake in another directory cannot be moved.
		db.exec(`CREATE TABLE IF NOT EXISTS omp_pending_paths (instance TEXT, stream TEXT, session TEXT, id TEXT, time INTEGER NOT NULL,
			PRIMARY KEY(instance,stream,session,id)) STRICT, WITHOUT ROWID;
			CREATE UNIQUE INDEX IF NOT EXISTS omp_pending_request ON omp_pending_paths(instance,session,id)`);
		const rememberPath = prepare('INSERT OR REPLACE INTO omp_pending_paths VALUES (?,?,?,?,?)');
		const pendingPaths = prepare<{session:string,id:string,time:number},[string,string]>(
			'SELECT session,id,time FROM omp_pending_paths WHERE instance=? AND stream=?');
		const clearPath = prepare('DELETE FROM omp_pending_paths WHERE instance=? AND session=? AND id=?');
		const moveEvent = prepare(`UPDATE OR IGNORE events SET session=? WHERE tool='omp' AND instance=? AND session=? AND id=? AND time=?
			AND (kind<>'usage' OR EXISTS (SELECT 1 FROM omp_fallback WHERE instance=?2 AND session=?3 AND time=?5 AND id=?4))`);
		const remember = prepare("INSERT INTO omp_fallback VALUES (?,?,?,?)");
		const forget = prepare("DELETE FROM omp_fallback WHERE instance=? AND session=? AND time=? AND id=?");
		const forgetResolved = prepare(`DELETE FROM omp_fallback WHERE instance=? AND session=? AND time=? AND id=?
			AND NOT EXISTS (SELECT 1 FROM omp_pending_paths WHERE instance=?1 AND session=?2 AND id=?4)`);
		const latestFallback = prepare<{time:number}, [string,string]>(
			"SELECT time FROM omp_fallback WHERE instance=? AND session=? ORDER BY time DESC LIMIT 1");
		// Probe the fallback primary key first, even when many real events share a timestamp.
		const provisional = prepare<{id:string}, [string,string,number,string,string|null,number|null,number|null,number|null]>(`
			SELECT f.id FROM omp_fallback f CROSS JOIN events e USING(instance,session,time,id)
			WHERE e.tool='omp' AND f.instance=? AND f.session=? AND f.time=? AND e.kind='usage'
			AND (e.id=? OR (e.model IS NULL OR e.model=?) AND e.total=? AND e.input=? AND e.output=?)
			AND NOT EXISTS (SELECT 1 FROM omp_pending_paths p WHERE p.instance=f.instance AND p.session=f.session AND p.id=f.id)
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
		const byKey = ' WHERE tool=? AND instance=? AND session=? AND id=?';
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
			AND NOT EXISTS (SELECT 1 FROM omp_pending_paths p WHERE p.instance=f.instance AND p.session=f.session AND p.id=f.id)
			AND e.session=f.session AND e.id=f.id AND e.time=f.time AND e.kind='usage'`);
		const removeCopy = prepare("DELETE FROM events WHERE tool='omp' AND instance=? AND session=? AND id=? AND kind='usage'");
		const archivedUsage = prepare<HistoryRow,[string,string,string]>(`SELECT e.* FROM events e
			WHERE tool='omp' AND instance=? AND session=? AND id=? AND kind='usage'
			AND NOT EXISTS (SELECT 1 FROM omp_fallback WHERE instance=?1 AND session=?2 AND time=e.time AND id=?3)`);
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
		// Bound retained keys even for a hidden panel. A burst of short IDs costs far
		// less than the same number of long paths. Never truncate an expired delta.
		const keyBudget = 8 * 1024 * 1024;
		function keyBytes(tool:string, instance:string, session:string, id:string) {
			return 96 + 2 * (tool.length + instance.length + session.length + id.length);
		}
		let additions: (EventKey | SessionKey)[] | undefined;
		let remaining = 0;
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
			remaining -= keyBytes(tool,instance,session,wholeSession ? '' : id);
			if (remaining < 0) {
				additions = undefined;
				selection = undefined;
			} else additions.push(wholeSession ? [tool,instance,session] : [tool,instance,session,id]);
		}
		// Billing has its own cursor. The panel may be hidden or looking at another period.
		const chargeFields = 'tool,model,provider,input,output,cacheRead,cacheWrite,cacheWriteLong,amount,currency,amountType';
		type Charge = Pick<HistoryRow, 'time'|'kind'|'tool'|'model'|'provider'|'input'|'output'|'cacheRead'|'cacheWrite'|'cacheWriteLong'|'amount'|'currency'|'amountType'>;
		const billableColumns = `time,'usage' AS kind,${chargeFields}`;
		const chargeRange = `SELECT ${billableColumns} FROM events INDEXED BY events_by_time
			WHERE time>=? AND time<? AND ${metered} ORDER BY time`;
		const chargeByKey = `SELECT ${billableColumns} FROM events` + byKey;
		const nextCharge = prepare<{time:number|null},[number]>(`SELECT min(time) AS time FROM events INDEXED BY events_by_time WHERE time>=? AND ${metered}`);
		const chargeVersion = prepare<{data_version:number},[]>('PRAGMA data_version');
		let billing: (TimeRange & { late: EventKey[]; version: number; remaining:number }) | undefined;
		let billingSequence = 0;
		function* chargeRows(reader:Database, from: number, to: number, late?: EventKey[]) {
			if (late?.length) {
				const lookup = reader.query<Charge,EventKey>(chargeByKey);
				for (const key of late) yield lookup.get(...key)!;
			}
			if (from < to) yield* reader.query<Charge,[number,number]>(chargeRange).iterate(from, to);
		}
		function charges(from: number, to: number, previous?: number, reader = db) {
			const version = chargeVersion.get()!.data_version;
			const prior = billing && previous === billingSequence && billing.version === version && from === billing.from && to >= billing.to ? billing : undefined;
			billing = { from, to, late: [], version, remaining:keyBudget };
			const start = prior?.to ?? from;
			return { cursor: ++billingSequence, append: !!prior, nextAt: nextCharge.get(to)!.time,
				pages: encrypted && native && !prior?.late.length && start < to ? nativeStatement(reader,chargeRange).pages([start,to]) : undefined,
				rows: chargeRows(reader, start, to, prior?.late) };
		}
		const recent = prepare<Omit<HistoryRow,'id'>,[number,number]>(`SELECT time,kind,${chargeFields},instance,session,total,durationMs,${failedUsage} AS failedUsage
			FROM events INDEXED BY events_by_time WHERE time>? AND time<=? AND kind IN ('usage','error')`);
		// Only the alert counters age at one minute. Fetch outgoing attempts without re-pricing the hour.
		const minuteAttempts = `FROM events INDEXED BY events_by_time WHERE time>? AND time<=?
			AND kind IN ('usage','error') AND NOT (${failedUsage})`;
		const outgoing = prepare<Pick<HistoryRow,'tool'|'instance'|'session'|'kind'>,[number,number]>(
			`SELECT tool,instance,session,kind ${minuteAttempts}`);
		const oldestAttempt = prepare<{time:number},[number,number]>(`SELECT time ${minuteAttempts} ORDER BY time LIMIT 1`);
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
		// Seek once per historical block. Only read charge details for the active block.
		const claudeUsage = `tool='claude' AND ${metered}`;
		db.exec(`CREATE INDEX IF NOT EXISTS claude_windows ON events(instance,time) WHERE ${claudeUsage}`);
		const activeClaude = prepare<{instance:string},[number,number]>(`SELECT DISTINCT instance FROM events INDEXED BY events_by_time
			WHERE time>? AND time<=? AND ${claudeUsage} ORDER BY instance`);
		const firstClaude = prepare<{time:number},[string,number,number]>(`SELECT time FROM events INDEXED BY claude_windows
			WHERE instance=? AND time>=? AND time<=? AND ${claudeUsage} ORDER BY time LIMIT 1`);
		const blockCharges = prepare<Charge & {total:number|null},[string,number,number]>(`SELECT ${billableColumns},total
			FROM events INDEXED BY claude_windows WHERE instance=? AND time>=? AND time<=? AND ${claudeUsage}`);
		const blockWidth = 5 * 3600000;
		const anchors = new Map<string,{start:number; first:number}>();
		function claudeBlocks(now:number, config:LiveConfig) {
			const blocks = [];
			for (const {instance} of activeClaude.iterate(now-blockWidth,now)) {
				const anchor = anchors.get(instance);
				let from = anchor && anchor.first <= now ? anchor.start : -blockWidth;
				while (from + blockWidth <= now) {
					const first = firstClaude.get(instance,from+blockWidth,now);
					if (!first) break;
					const date = new Date(first.time);
					from = first.time - date.getMinutes()*60000 - date.getSeconds()*1000 - date.getMilliseconds();
					anchors.set(instance,{start:from,first:first.time});
				}
				if (from + blockWidth <= now) continue;
				const costs = liveCosts(config.book);
				let count = 0, known = 0, total = 0;
				for (const row of blockCharges.iterate(instance,from,now)) {
					count++;
					if (row.total != null) { known++; total += row.total; }
					costs.add(row);
				}
				blocks.push({instance,from,to:from+blockWidth,count,known,total:known ? total : null,...costs.read()});
			}
			return blocks;
		}
		type Blocks = ReturnType<typeof claudeBlocks>;
		let cachedBlocks: {blocks:Blocks; next:number; at:number; book:LiveConfig['book']} | undefined;
		function blocks(now:number, config:LiveConfig) {
			if (cachedBlocks && now >= cachedBlocks.at && now < cachedBlocks.next && config.book === cachedBlocks.book) return cachedBlocks.blocks;
			const blocks = claudeBlocks(now,config);
			let next = upcoming.get(now)!.time ?? Infinity;
			for (const block of blocks) next = Math.min(next,block.to);
			cachedBlocks = {blocks,next,at:now,book:config.book};
			return blocks;
		}
		type Window = ReturnType<typeof liveUsage>;
		type LiveSnapshot = ReturnType<Window['read']> & {day:number|null};
		const cloneLive = (data:LiveSnapshot):LiveSnapshot => ({...data,alerts:[...data.alerts],costs:data.costs.map(cost=>({...cost}))});
		let pulse: {window:Window; data:LiveSnapshot; next:number; asOf:number; config:LiveConfig} | undefined;
		function live(now: number, config: LiveConfig) {
			const prior = pulse?.config === config && now >= pulse.asOf && now < pulse.window.expires ? pulse : undefined;
			if (prior && now < prior.next) return cloneLive(prior.data);
			const window = prior?.window ?? liveUsage(config);
			if (prior && now >= window.minuteEnd) {
				const cutoff = now - 60000;
				const oldest = oldestAttempt.get(cutoff,prior.asOf);
				window.expire(outgoing.iterate(prior.asOf-60000,Math.min(cutoff,prior.asOf)),oldest ? oldest.time+60000 : Infinity);
			}
			const start = Math.max(now - 3600000, prior?.asOf ?? -Infinity);
			if (start < now) for (const row of attempts(recent.iterate(start,now))) window.add(row,now);
			const day = rollingDay(now);
			pulse = {window, data:{...window.read(), day:day.known ? day.tokens : null}, asOf:now, config,
				next:Math.min(window.minuteEnd,window.expires, day.expires, upcoming.get(now)!.time ?? Infinity) };
			return cloneLive(pulse.data);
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
			cached = cachedPeriods = undefined;
			overview.clear();
			pulse = undefined;
			windowDay = undefined;
			cachedBlocks = undefined;
			anchors.clear();
			billing = undefined;
			additions = undefined;
			selection = undefined;
			pendingDay = undefined;
		}
		const discardCodexDuplicate = prepare("DELETE FROM events WHERE tool='codex' AND instance=? AND session=? AND id=? AND kind='usage'");
		const correctCompaction = prepare("UPDATE events SET request=? WHERE tool='dsh' AND instance=? AND session=? AND id=?");
		const matchingFork = prepare(`SELECT 1 FROM events WHERE tool='codex' AND instance=? AND parent=?
			AND kind='session' AND id='session' AND time BETWEEN ? AND ? LIMIT 1`);
		// A failure can reclassify a usage that was already included in an archived day.
		// Advance revision without advancing count so digest readers detect the correction.
		const reclassify = prepare(`UPDATE usage_summary SET revision=revision+1 WHERE id=1 AND EXISTS (
			SELECT 1 FROM events WHERE tool='dsh' AND instance=? AND session=? AND kind='usage' AND time<?
			AND ((request=? AND attempt=?) OR ((request IS NULL OR attempt IS NULL) AND id=?)))`);
		const correctCodex = prepare(`UPDATE events SET input=?,output=?,cacheRead=?,cacheWrite=?,total=?
			WHERE tool='codex' AND instance=? AND session=? AND id=?`);
		function bindOmpLog(s: StreamKey, batch: Batch) {
			// A full scan used to register every header in order. Keep the final binding.
			// An incremental scan can supply the first header after blank lines or a title.
			const header = batch.events.findLast(row => row.kind === 'session' && row.id === 'session');
			if (!header) return false;
			const stream = win32.normalize(s.stream).toLowerCase();
			if (!(batch.from ? firstLog : rememberLog).run(s.instance,stream,header.session).changes) return false;
			let changed = false;
			for (const {session,id,time} of pendingPaths.all(s.instance,stream)) {
				if (session !== header.session) {
					if (moveEvent.run(header.session,s.instance,session,id,time).changes) {
						if (forget.run(s.instance,session,time,id).changes) remember.run(s.instance,header.session,time,id);
					} else {
						// An archive may already own this request. Keep conflicting evidence
						// and its path until a later scan can establish the correct owner.
						const copy = event(s,session,id), actual = archivedUsage.get(s.instance,header.session,id);
						if (copy?.kind !== 'usage' || !actual || copy.time !== time || copy.total == null ||
							copy.total !== actual.total || copy.input !== actual.input || copy.output !== actual.output ||
							(copy.cacheRead ?? 0) !== (actual.cacheRead ?? 0) || (copy.cacheWrite ?? 0) !== (actual.cacheWrite ?? 0) ||
							(copy.model && actual.model && copy.model !== actual.model) ||
							(copy.provider && actual.provider && copy.provider !== actual.provider) ||
							!forget.run(s.instance,session,time,id).changes) continue;
						removeCopy.run(s.instance,session,id);
					}
					changed = true;
				}
				clearPath.run(s.instance,session,id);
			}
			if (changed) invalidate();
			return changed;
		}
		function writeEvents(s: StreamKey, batch: Batch, allowEnrichment = false) {
			// Both cursor advances and stamp-only replacements pass here. A rollback leaves a cache miss.
			checkpoints.delete(s.stream);
			const current = position(s);
			let changed = false;
			if (!Number.isSafeInteger(batch.to) || batch.to <= batch.from || batch.from < 0) throw new Error("Invalid cursor");
			if (batch.from !== current && batch.to > current) throw new Error("Stale cursor");
			const index = s.tool === "omp" && /stats\.db$/i.test(s.stream);
			if (allowEnrichment && s.tool === 'omp' && /\.jsonl(?:\.gz)?$/i.test(s.stream)) changed = bindOmpLog(s,batch);
			// A transcript transaction can only remove fallback entries. Its upper bound stays
			// safe for out-of-order lines and is discarded before another file can add entries.
			let checkedSession: string | undefined, fallbackThrough = -Infinity;
			const replay = encrypted && native && allowEnrichment && !batch.from && !index && batch.events.length >= 64 &&
				['pi','claude','omp','codex'].includes(s.tool) ? replayCheck(s,batch.events) : undefined;
			for (const row of batch.events) {
				const identical = replay?.(row);
				if (index && !row.ompStream && row.kind === 'usage' && inherited(s.instance,row,event(s,row.session,'session'))) continue;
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
				if (identical && !row.codexDuplicateOf) continue;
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
					if (index && row.ompStream) rememberPath.run(s.instance,row.ompStream,row.session,row.id,row.time);
					// Late failure evidence changes the classification of an earlier usage.
					if (s.tool === 'dsh' && row.kind === 'error') {
						reclassify.run(s.instance,row.session,row.time,row.request ?? null,row.attempt ?? null,row.id.replace(/^error:/,'usage:'));
						additions = undefined;
						selection = undefined;
						pulse = undefined;
						overview.clear();
					} else queueAddition(s,row);
					const billable = hasUsage(s.tool,row);
					if (cachedPeriods) appendPeriods(s,row,billable);
					if (s.tool === 'claude' && billable) {
						if (row.time < (anchors.get(s.instance)?.first ?? 0)) anchors.delete(s.instance);
						cachedBlocks = undefined;
					}
					if (windowDay && billable && row.total != null && row.time <= windowDay.at && row.time > windowDay.at-dayMs) {
						windowDay.known++;
						windowDay.tokens += row.total;
						windowDay.expires = Math.min(windowDay.expires,row.time+dayMs);
						if (pulse) pulse.next = pulse.asOf;
					}
					if (pulse && row.time > pulse.asOf - 3600000 && (row.kind === 'usage' || row.kind === 'error')) {
						// Future rows enter through the time index. A late arrival has already
						// missed that scan. Paired attempts need the database projection.
						if (row.time > pulse.asOf) pulse.next = Math.min(pulse.next,row.time);
						else if (s.tool === 'dsh' || row.kind === 'error' ||
							!pulse.window.append({...row,tool:s.tool,instance:s.instance},pulse.asOf)) pulse = undefined;
						else pulse.next = pulse.asOf;
					}
					// Newer timestamps are already covered by the next indexed range scan.
					if (billing && billable && row.time >= billing.from && row.time < billing.to) {
						billing.remaining -= keyBytes(s.tool,s.instance,row.session,row.id);
						if (billing.remaining < 0) billing = undefined;
						else billing.late.push([s.tool, s.instance, row.session, row.id]);
					}
					overview.insert(s,row);
					changed = true;
					continue;
				}
				const old = event(s, row.session, row.id);
				// The index can timestamp a request earlier than its transcript. Only a
				// provisional row with matching identity and measurements may move in time.
				if (allowEnrichment && s.tool === 'omp' && !index && row.kind === 'usage' && old?.kind === 'usage' &&
					old.time !== row.time && old.total != null && old.total === row.total && old.input === row.input && old.output === row.output &&
					(old.model == null || old.model === row.model) && (old.provider == null || old.provider === row.provider) &&
					forgetResolved.run(s.instance,row.session,old.time,row.id).changes) {
					restore.run(row.id,...values,s.instance,row.session,row.id);
					invalidate();
					changed = true;
					continue;
				}
				// Older readers imported an embedded parent header at the child's creation time.
				// Only the parent's own first header may move that timestamp back.
				if (allowEnrichment && s.tool === 'codex' && !batch.from && row === batch.events[0] &&
					row.kind === 'session' && row.id === 'session' && old && row.time < old.time &&
					/^[\da-f]{8}-(?:[\da-f]{4}-){3}[\da-f]{12}$/i.test(row.session) &&
					win32.basename(s.stream).replace(/\.jsonl(?:\.gz|\.zstd?)?$/i,'').endsWith('-'+row.session) &&
					fields.every((k,i)=>k === 'time' || old[k] === values[i]) &&
					matchingFork.get(s.instance,row.session,old.time-999,old.time)) {
					settle.run(...values,s.tool,s.instance,row.session,row.id);
					invalidate();
					changed = true;
					continue;
				}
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
		const appendBatch = db.transaction((s:StreamKey,batch:Batch)=>writeEvents(s,batch));
		const checkpoint = prepare<Checkpoint, [string, string, string]>(`SELECT generation, stamp, anchor, offset
			FROM checkpoints JOIN positions USING(tool,instance,stream,generation) WHERE tool=? AND instance=? AND stream=?`);
		const save = prepare("INSERT OR REPLACE INTO checkpoints VALUES (?,?,?,?,?,?)");
		// A reading describes a whole bucket at one instant. Never carry a window over from an older reading.
		db.exec(`CREATE TABLE IF NOT EXISTS quota_snapshots (
			tool TEXT, instance TEXT, limitId TEXT, time INTEGER NOT NULL, windows TEXT NOT NULL,
			PRIMARY KEY(tool,instance,limitId)) STRICT, WITHOUT ROWID`);
		const saveQuota = prepare(`INSERT INTO quota_snapshots VALUES (?,?,?,?,?)
			ON CONFLICT(tool,instance,limitId) DO UPDATE SET time=excluded.time, windows=excluded.windows
			WHERE excluded.time > quota_snapshots.time`);
		const readings = prepare<{tool:'codex';instance:string;limitId:string;time:number;windows:string},[number]>(
			`SELECT * FROM quota_snapshots WHERE time<=? ORDER BY time DESC,instance,limitId`);
		function quotas(now = Date.now()) {
			const result: (QuotaReading & {tool:'codex';instance:string})[] = [];
			for (const {tool,instance,limitId,time,windows} of readings.iterate(now)) {
				const reading: Pick<QuotaReading,'primary'|'secondary'> = JSON.parse(windows);
				const primary = reading.primary && reading.primary.resetAt > now ? reading.primary : undefined;
				const secondary = reading.secondary && reading.secondary.resetAt > now ? reading.secondary : undefined;
				if (primary || secondary) result.push({tool,instance,limitId,time,primary,secondary});
			}
			return result;
		}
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
			let changed = retireParentReplay(s,batch) || written || retired;
			if (s.tool === 'codex' && batch.quotas) {
				for (const {limitId,time,primary,secondary} of batch.quotas) {
					if (saveQuota.run(s.tool,s.instance,limitId,time,JSON.stringify({primary,secondary})).changes) changed = true;
				}
			}
			if (s.tool === 'omp' && /\.jsonl(?:\.gz)?$/i.test(s.stream)) {
				const times = new Map<string,number|null>();
				for (const row of batch.events) {
					if (row.kind === 'session' && row.id === 'session') {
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
		const rows = (reader:Database) => encrypted ? unpack(reader.query<Packed,[]>(
			packedProjection(',tool,instance,session') + ' ORDER BY tool,instance,session,id').iterate())
			: reader.query<HistoryRow, []>(projection + " ORDER BY tool,instance,session,id").iterate();
		// Scan each time span separately, sorting only the session keys. The primary key
		// then streams all evidence and detail rows for a session in their original order.
		type Session = Pick<HistoryRow, "tool" | "instance" | "session">;
		const activeSessions = prepare<Session, [number, number, number | null, number | null]>(`
			SELECT tool,instance,session FROM events INDEXED BY events_by_time WHERE time>=? AND time<?
			UNION
			SELECT tool,instance,session FROM events INDEXED BY events_by_time WHERE time>=? AND time<?
			ORDER BY tool,instance,session`);
		const sessionRows = (reader:Database) => reader.query<HistoryRow, SessionKey>(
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
		// SQLCipher crosses the native boundary for every column, even a NULL. Pack
		// strings and integers together, but keep REAL amounts at binary precision.
		type Packed = {data:string;amount:number|null};
		// Keep a stable row shape in the hot loop. Session scans already have the
		// three identifying strings and need not serialize them for every event.
		const packedProjection = (identity:string) => `SELECT json_array(id,time,kind,project,parent,request,model,provider,
			access,protocol,origin,entry,errorClass,metering,amountType,currency,attempt,input,output,cacheRead,cacheWrite,
			cacheWriteLong,total,durationMs,stateOrder,nullif(${failedUsage},0)${identity}) AS data,amount FROM events`;
		const packedSession = packedProjection('') + ' WHERE tool=? AND instance=? AND session=? ORDER BY id';
		function unpackRow({data,amount}:Packed, key?:SessionKey): HistoryRow {
			const [id,time,kind,project,parent,request,model,provider,access,protocol,origin,entry,errorClass,metering,
				amountType,currency,attempt,input,output,cacheRead,cacheWrite,cacheWriteLong,total,durationMs,stateOrder,
				failedUsage,tool,instance,session] = JSON.parse(data);
			return {tool:key ? key[0] : tool,instance:key ? key[1] : instance,session:key ? key[2] : session,
				id,time,kind,project,parent,request,model,provider,access,protocol,origin,entry,errorClass,metering,
				amountType,currency,attempt,input,output,cacheRead,cacheWrite,cacheWriteLong,total,durationMs,stateOrder,
				amount,failedUsage};
		}
		function* unpack(records:Iterable<Packed>, key?:SessionKey): Generator<HistoryRow> {
			for (const row of records) yield unpackRow(row,key);
		}
		// A forced rescan may repeat thousands of identical measurements. Fetch
		// at most one page at a time, and consume each old ID only once. Later
		// fragments still see all intervening corrections through the normal path.
		function replayCheck(s: StreamKey, events:UsageEvent[]) {
			const session = events[0].session;
			if (events.some(row=>row.session !== session) || !lookup.get(s.tool,s.instance,session,events[0].id)) return;
			if (s.tool === 'omp' && latestFallback.get(s.instance,session)) return;
			const stmt = nativeStatement(db,`SELECT id,${fields.join(',')} FROM events
				WHERE tool=? AND instance=? AND session=? AND id IN (SELECT value FROM json_each(?))`);
			const prior = new Map<string,UsageEvent>();
			let i = 0;
			return (row:UsageEvent) => {
				if (i % 512 === 0) {
					prior.clear();
					const ids = events.slice(i,i+512).map(event=>event.id);
					for (const page of stmt.pages([s.tool,s.instance,session,JSON.stringify(ids)])) {
						for (const old of decodePage(JSON.parse(page))) prior.set(old.id,old);
					}
				}
				i++;
				const old = prior.get(row.id);
				if (!old) return false;
				prior.delete(row.id);
				return fields.every(k=>(row[k] ?? null) === (old[k] ?? null));
			};
		}
		// Use explicit columns because ALTER TABLE changes their physical order.
		const nativeProjection = `SELECT tool,instance,session,id,${fields.join(',')},nullif(${failedUsage},0) AS failedUsage,
			${measuredFailure} AS measuredFailure FROM events`;
		function* nativeEvents(reader:Database, keys?: (EventKey | SessionKey)[], ranges?: TimeRange[]) {
			if (!keys) {
				yield* nativeStatement(reader,nativeProjection+' ORDER BY tool,instance,session,id').pages([]);
				return;
			}
			if (!keys.length) return;
			// Keep one statement across sessions so small logs share a page. An IN
			// subquery retains primary-key order without sorting the event payloads.
			const stmt = nativeStatement(reader,nativeProjection+` WHERE (tool,instance,session) IN (
				SELECT json_extract(value,'$[0]'),json_extract(value,'$[1]'),json_extract(value,'$[2]') FROM json_each(?)
			) ORDER BY tool,instance,session,id`);
			yield* stmt.pages([JSON.stringify(keys)],ranges);
		}
		function* readKeys(reader:Database, keys: (EventKey | SessionKey)[]) {
			if (!keys.length) return;
			const packed = encrypted ? reader.query<Packed,SessionKey>(packedSession) : undefined;
			const sessions = packed ? undefined : sessionRows(reader);
			const projectedEvent = reader.query<HistoryRow, EventKey>(projection + byKey);
			for (const key of keys) {
				if (key.length === 4) yield projectedEvent.get(...key)!;
				else if (sessions) yield* sessions.iterate(...key);
				else yield* unpack(packed!.iterate(...key),key);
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
				count(DISTINCT json_array(instance,session)) AS sessions
			FROM events ${where} GROUP BY tool`;
		const periodRange = prepare<PeriodRow,[number,number]>(periodSql('WHERE time>=?1 AND time<?2'));
		const periodAll = prepare<PeriodRow,[]>(periodSql(''));
		const nativePeriods = encrypted && native && nativeStatement(db,`SELECT tool,instance,session,time,${metered},total,input,output,
			kind IN ('usage','error') AND NOT (${failedUsage}),kind='error' FROM events ORDER BY tool,instance,session,id`);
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
		type Period = ReturnType<typeof summarizePeriod>;
		type Periods = {week:Period; month:Period; all:Period};
		let cachedPeriods: {revision:number; from:number; value:Periods; published:boolean} | undefined;
		const priorSession = prepare(`SELECT 1 FROM events WHERE tool=?1 AND instance=?2 AND session=?3 AND id<>?4
			AND (?5 IS NULL OR (time>=?5 AND time<?6)) LIMIT 1`);
		// Consecutive rows from the same transcript need only one membership lookup per period.
		const lastSession = new WeakMap<Period,SessionKey>();
		function appendPeriods({tool,instance}:StreamKey,row:UsageEvent,billable:boolean) {
			const cache = cachedPeriods!;
			// dsh can add failure evidence for an earlier attempt, changing its request count.
			if (tool === 'dsh') { cachedPeriods = undefined; return; }
			if (cache.published) {
				cache.value = structuredClone(cache.value);
				cache.published = false;
			}
			cache.revision++;
			for (const period of [cache.value.week,cache.value.month,cache.value.all]) {
				if (period.from !== null && (row.time < period.from || row.time >= period.to)) continue;
				const group = period.tools[tool] ??= {total:null,input:null,output:null,requests:0,errors:0,sessions:0};
				const previous = lastSession.get(period);
				if (!previous || previous[0] !== tool || previous[1] !== instance || previous[2] !== row.session) {
					if (!priorSession.get(tool,instance,row.session,row.id,period.from,period.to)) {
						period.sessions++; group.sessions++;
					}
					lastSession.set(period,[tool,instance,row.session]);
				}
				if (row.kind === 'error') { period.errors++; group.errors++; }
				if (row.kind === 'usage' || row.kind === 'error') { period.requests++; group.requests++; }
				if (billable) for (const field of ['total','input','output'] as const) {
					const value = row[field];
					if (value == null) continue;
					period[field] = (period[field] ?? 0) + value;
					group[field] = (group[field] ?? 0) + value;
				}
			}
		}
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
				const d7 = range('7d',generatedAt).from;
				const d30 = range('30d',generatedAt).from;
				cachedPeriods = {
					revision, from, published:false,
					value: nativePeriods ? JSON.parse(nativePeriods.periods([d7,d30,to])) : {
						week: summarizePeriod(periodRange.all(d7, to), d7, to),
						month: summarizePeriod(periodRange.all(d30, to), d30, to),
						all: summarizePeriod(periodAll.all(), null, to),
					},
				};
			}
			cachedPeriods.published = true;
			return {generatedAt, overview:structuredClone(cached), periods:structuredClone(cachedPeriods.value), live:importing ? undefined : live(generatedAt,config)};
		});
		const roots = prepare<Registration, []>("SELECT * FROM roots");
		const success = prepare<{ time: number }, [string, string]>("SELECT time FROM successes WHERE tool=? AND instance=?");
		return {
			appendBatch(s: StreamKey, batch: Batch) {
				try { return appendBatch(s,batch); }
				catch (error) { invalidate(); throw error; }
			},
			event, position, reconcileOmp, events: () => Array.from(attempts(rows(db))),
			sessionEvents: (tool:string, instance:string, session:string, reader = db) => attempts(readKeys(reader,[[tool,instance,session]])),
			ompIds: () => ompIds.all().map(row=>row.session),
			recentOmp: (from:number) => recentOmp.iterate(from),
			ompSessions(instance: string) {
				const sessions = new Map<string,string>();
				for (const row of logSessions.iterate(instance)) sessions.set(row.stream,row.session);
				return sessions;
			},
			summary: () => totals.get()!,
			quotas, blocks,
			record(s: StreamKey, batch: Batch, stamp: string, anchor: string) {
				try { return saveBatch(s, batch, stamp, anchor); }
				catch (error) { invalidate(); throw error; }
			},
			recordMany(files: Parameters<History['record']>[], fail: (error: unknown) => void) {
				try { return saveFiles(files, fail); }
				// The failure callback can read an earlier savepoint before the outer transaction aborts.
				catch (error) { checkpoints.clear(); invalidate(); throw error; }
			},
			sync(previous?: number, ranges?: TimeRange[], owners?: Occupant[], reader = db) {
				const delta = previous === sequence && sameRanges(ranges,selection?.ranges) ? additions : undefined;
				const cursor = ++sequence;
				additions = [];
				remaining = keyBudget;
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
				const pages = encrypted && native && !delta ? nativeEvents(reader,keys,ranges) : undefined;
				return {cursor,append:!!delta,pages,rows:attempts(keys ? readKeys(reader,keys) : rows(reader))};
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
			register: db.transaction((s:Registration)=>{
				db.run('INSERT INTO roots VALUES (?,?,?)',[s.tool,s.instance,s.root]);
			}),
			unregister: db.transaction((s:Registration)=>{
				db.run('DELETE FROM roots WHERE tool=? AND instance=?',[s.tool,s.instance]);
			}),
			lastSuccess: (s: Registration) => success.get(s.tool, s.instance)?.time ?? null,
			markSuccess: db.transaction((s:Registration,time:number)=>{
				db.run('INSERT OR REPLACE INTO successes VALUES (?,?,?)',[s.tool,s.instance,time]);
			}),
			close() {
				try {
					if (pendingDay) {
						const {from,to,day,revision} = pendingDay;
						saveDay.run(from,to,day,revision);
					}
				} finally { close(); }
			},
		};
	} catch (error) {
		close();
		throw error;
	}
}
