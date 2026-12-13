import { Database } from "bun:sqlite";
import { dimensions, measures, type Batch, type StreamKey, type UsageEvent } from "./events";

const fields = ["time", "kind", ...dimensions, ...measures] as const;
const streamArgs = (s: StreamKey) => [s.tool, s.instance, s.stream, s.generation] as const;

export type Checkpoint = { stamp: string; offset: number; generation: number; anchor: string };
export type Registration = { tool: string; instance: string; root: string };
export type HistoryRow = UsageEvent & Pick<StreamKey, "tool" | "instance">;

export interface History {
	event(key: StreamKey, session: string, id: string): UsageEvent | null;
	firstUsage(key: StreamKey, session: string): number | null;
	checkpoint(key: StreamKey): Checkpoint | null;
	record(key: StreamKey, batch: Batch, stamp: string, anchor: string): boolean;
	markSuccess(source: Registration, time: number): void;
}

export function openHistory(path: string) {
	const db = new Database(path);
	try {
		const version = db.query<{ user_version: number }, []>("PRAGMA user_version").get()!.user_version;
		if (version > 3) throw new Error("Unsupported history version");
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
		const remember = db.query("INSERT INTO omp_fallback VALUES (?,?,?,?)");
		const forget = db.query("DELETE FROM omp_fallback WHERE instance=? AND session=? AND time=? AND id=?");
		const provisional = db.query<{id:string}, [string,string,number,string,string|null,number|null,number|null,number|null]>(`
			SELECT f.id FROM omp_fallback f JOIN events e USING(instance,session,time,id)
			WHERE e.tool='omp' AND f.instance=? AND f.session=? AND f.time=? AND e.kind='usage'
			AND (e.id=? OR (e.model IS NULL OR e.model=?) AND e.total=? AND e.input=? AND e.output=?)
			ORDER BY e.id=?4 DESC, e.id LIMIT 1`);
		const restore = db.query(`UPDATE events SET id=?, ${fields.map(k => `${k}=coalesce(?,${k})`).join(",")}
			WHERE tool='omp' AND instance=? AND session=? AND id=?`);
		const cursor = db.query<{ offset: number }, [string, string, string, number]>(
			"SELECT offset FROM positions WHERE tool=? AND instance=? AND stream=? AND generation=?");
		const position = (s: StreamKey) => cursor.get(...streamArgs(s))?.offset ?? 0;
		const advance = db.query("INSERT OR REPLACE INTO positions VALUES (?,?,?,?,?)");
		const lookup = db.query<UsageEvent, [string, string, string, string]>(
			"SELECT * FROM events WHERE tool=? AND instance=? AND session=? AND id=?");
		const event = (s: StreamKey, session: string, id: string) => lookup.get(s.tool, s.instance, session, id);
		const insert = db.query(`INSERT INTO events VALUES (?,?,?,?,${fields.map(() => "?").join(",")}) ON CONFLICT DO NOTHING`);
		const totals = db.query<{ count: number; known: number; total: number | null }, []>(
			"SELECT count(*) AS count, count(total) AS known, sum(total) AS total FROM events");
		const enrich = db.query(`UPDATE events SET ${fields.map(k => `${k}=coalesce(${k},?)`).join(",")}
			WHERE tool=? AND instance=? AND session=? AND id=?`);
		const settle = db.query(`UPDATE events SET ${fields.map(k => `${k}=coalesce(?,${k})`).join(",")}
			WHERE tool=? AND instance=? AND session=? AND id=?`);
		const appendBatch = db.transaction((s: StreamKey, batch: Batch, allowEnrichment = false) => {
			const current = position(s);
			let changed = false;
			if (!Number.isSafeInteger(batch.to) || batch.to <= batch.from || batch.from < 0) throw new Error("Invalid cursor");
			if (batch.from !== current && batch.to > current) throw new Error("Stale cursor");
			const index = s.tool === "omp" && /stats\.db$/i.test(s.stream);
			for (const row of batch.events) {
				const values = fields.map(k => row[k] ?? null);
				if (allowEnrichment && s.tool === "omp" && !index && row.kind === "usage") {
					const match = provisional.get(s.instance, row.session, row.time, row.id, row.model ?? null,
						row.total ?? null, row.input ?? null, row.output ?? null);
					if (match && (match.id === row.id || !event(s,row.session,row.id))) {
						restore.run(row.id,...values,s.instance,row.session,match.id);
						forget.run(s.instance,row.session,row.time,match.id);
						changed = true;
						continue;
					}
				}
				if (batch.from === current && insert.run(s.tool, s.instance, row.session, row.id, ...values).changes) {
					if (index && row.kind === "usage") remember.run(s.instance,row.session,row.time,row.id);
					changed = true;
					continue;
				}
				const old = event(s, row.session, row.id);
				// Claude can repeat an assistant ID across files and beyond the reader's recent window.
				if (allowEnrichment && s.tool === 'claude' && old && (old.kind === 'unknown' || old.kind === 'usage') &&
					(row.kind === 'unknown' || row.kind === 'usage') && (!old.request || !row.request || old.request === row.request)) {
					if (row.kind === 'usage' && (old.kind === 'unknown' || (old.total == null && row.total != null))) {
						settle.run(...values, s.tool, s.instance, row.session, row.id);
						changed = true;
					}
					continue;
				}
				if (!old || fields.some((k, i) => old[k] !== values[i] && (!allowEnrichment || (old[k] != null && values[i] != null)))) {
					throw new Error("Event conflict");
				}
				if (allowEnrichment && fields.some((k, i) => old[k] == null && values[i] != null)) {
					enrich.run(...values, s.tool, s.instance, row.session, row.id);
					changed = true;
				}
			}
			if (batch.to > current) advance.run(...streamArgs(s), batch.to);
			return changed;
		});
		const checkpoint = db.query<Checkpoint, [string, string, string]>(`SELECT generation, stamp, anchor, offset
			FROM checkpoints JOIN positions USING(tool,instance,stream,generation) WHERE tool=? AND instance=? AND stream=?`);
		const save = db.query("INSERT OR REPLACE INTO checkpoints VALUES (?,?,?,?,?,?)");
		const record = db.transaction((s: StreamKey, batch: Batch, stamp: string, anchor: string) => {
			const changed = appendBatch(s, batch, true);
			save.run(...streamArgs(s), stamp, anchor);
			db.run("DELETE FROM positions WHERE tool=? AND instance=? AND stream=? AND generation<>?", streamArgs(s));
			return changed;
		});
		const earliest = db.query<{ time: number | null }, [string, string, string]>(
			"SELECT min(time) AS time FROM events WHERE tool=? AND instance=? AND session=? AND kind IN ('usage','error')");
		const rows = db.query<HistoryRow, []>("SELECT * FROM events");
		const roots = db.query<Registration, []>("SELECT * FROM roots");
		const success = db.query<{ time: number }, [string, string]>("SELECT time FROM successes WHERE tool=? AND instance=?");
		return {
			appendBatch, event, position, record, summary: () => totals.get()!, events: () => rows.all(),
			iterate: () => rows.iterate(),
			firstUsage: (s: StreamKey, session: string) => earliest.get(s.tool, s.instance, session)!.time,
			checkpoint: (s: StreamKey) => checkpoint.get(s.tool, s.instance, s.stream),
			registrations: () => roots.all(),
			register: (s: Registration) => db.run("INSERT INTO roots VALUES (?,?,?)", [s.tool, s.instance, s.root]),
			unregister: (s: Registration) => db.run("DELETE FROM roots WHERE tool=? AND instance=?", [s.tool, s.instance]),
			lastSuccess: (s: Registration) => success.get(s.tool, s.instance)?.time ?? null,
			markSuccess: (s: Registration, time: number) => db.run("INSERT OR REPLACE INTO successes VALUES (?,?,?)", [s.tool, s.instance, time]),
			close: () => db.close(),
		};
	} catch (error) {
		db.close();
		throw error;
	}
}
