import { Database } from "bun:sqlite";
import { dimensions, measures, type Batch, type StreamKey, type UsageEvent } from "./events";

const fields = ["time", "kind", ...dimensions, ...measures] as const;
const streamArgs = (s: StreamKey) => [s.tool, s.instance, s.stream, s.generation] as const;

export function openHistory(path: string) {
	const db = new Database(path);
	try {
		const version = db.query<{ user_version: number }, []>("PRAGMA user_version").get()!.user_version;
		if (version > 1) throw new Error("Unsupported history version");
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
		const appendBatch = db.transaction((s: StreamKey, batch: Batch) => {
			const current = position(s);
			if (!Number.isSafeInteger(batch.to) || batch.to <= batch.from || batch.from < 0) throw new Error("Invalid cursor");
			if (batch.from !== current && batch.to > current) throw new Error("Stale cursor");
			for (const row of batch.events) {
				const values = fields.map(k => row[k] ?? null);
				if (batch.from === current && insert.run(s.tool, s.instance, row.session, row.id, ...values).changes) continue;
				const old = event(s, row.session, row.id);
				if (!old || fields.some((k, i) => old[k] !== values[i])) throw new Error("Event conflict");
			}
			if (batch.to > current) advance.run(...streamArgs(s), batch.to);
		});
		return { appendBatch, event, position, summary: () => totals.get()!, close: () => db.close() };
	} catch (error) {
		db.close();
		throw error;
	}
}
