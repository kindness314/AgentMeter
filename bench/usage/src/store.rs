use crate::{
    cipher::Db,
    ledger::{Changes, Key, Ledger},
    session::Signal,
    source::Batch,
    Book, Event, Totals, Usage,
};
use serde_json::{from_str, to_string, Value};
use sha2::{Digest, Sha256};
use std::{
    collections::HashMap,
    io::{self, ErrorKind::InvalidData},
    path::Path,
};

// This is a collector cache, never a writable desktop history database.
const SCHEMA:&str="
CREATE TABLE collector(root TEXT PRIMARY KEY, rates TEXT NOT NULL) WITHOUT ROWID;
CREATE TABLE totals(tool TEXT, instance TEXT, data TEXT NOT NULL, PRIMARY KEY(tool,instance)) WITHOUT ROWID;
CREATE TABLE sessions(tool TEXT, instance TEXT, session TEXT, data TEXT NOT NULL, PRIMARY KEY(tool,instance,session)) WITHOUT ROWID;
CREATE TABLE streams(tool TEXT, instance TEXT, name TEXT, data TEXT NOT NULL, PRIMARY KEY(tool,instance,name)) WITHOUT ROWID;
CREATE TABLE paths(instance TEXT, name TEXT, session TEXT NOT NULL, PRIMARY KEY(instance,name)) WITHOUT ROWID;
CREATE TABLE records(tool TEXT, instance TEXT, session TEXT, id TEXT, data TEXT NOT NULL, PRIMARY KEY(tool,instance,session,id)) WITHOUT ROWID;
PRAGMA user_version=3001;";

fn text<'a>(v: &'a Value, k: &str) -> io::Result<&'a str> {
    v[k].as_str().ok_or_else(|| InvalidData.into())
}
fn version(db: &Db) -> io::Result<u64> {
    db.query("PRAGMA user_version", &[])?
        .first()
        .and_then(|r| r["user_version"].as_u64())
        .ok_or_else(|| InvalidData.into())
}

pub(super) struct Store(Db);
impl Store {
    pub fn open(
        path: &Path,
        root: &Path,
        history: Option<&Path>,
        prices: &[u8],
        book: &Book,
    ) -> io::Result<Self> {
        let target = std::path::absolute(path)?;
        let parent = target.parent().ok_or(InvalidData)?.canonicalize()?;
        if parent.starts_with(root) || target.extension().is_none_or(|s| s != "db") {
            return Err(InvalidData.into());
        }
        let root = root.to_str().ok_or(InvalidData)?;
        let rates = format!("{:x}", Sha256::digest(prices));
        let store = Store(Db::encrypted(path, true)?);
        let db = &store.0;
        // A single writer owns the in-memory projection for the connection's lifetime.
        db.exec("PRAGMA locking_mode=EXCLUSIVE; PRAGMA synchronous=FULL; BEGIN EXCLUSIVE")?;
        match version(db)? {
            0 if db
                .query("SELECT 1 FROM sqlite_schema LIMIT 1", &[])?
                .is_empty() =>
            {
                db.exec(SCHEMA)?;
                db.run("INSERT INTO collector VALUES(?,?)", &[root, &rates])?;
                if let Some(source) = history {
                    store.import(source, book)?;
                }
            }
            3001 if history.is_none() => {
                let meta = db.query("SELECT rates FROM collector WHERE root=?", &[root])?;
                if text(meta.first().ok_or(InvalidData)?, "rates")? != rates {
                    store.reprice(book)?;
                    db.run("UPDATE collector SET rates=?", &[&rates])?;
                }
            }
            _ => return Err(InvalidData.into()),
        }
        db.exec("COMMIT; PRAGMA journal_mode=WAL")?;
        Ok(store)
    }
    pub fn load(&self, key: &Key) -> io::Result<Ledger> {
        let args = [key.0.as_str(), key.1.as_str()];
        let mut l = Ledger::default();
        if let Some(row) = self
            .0
            .query("SELECT data FROM totals WHERE tool=? AND instance=?", &args)?
            .first()
        {
            l.totals = from_str(text(row, "data")?)?;
        }
        for row in self.0.query(
            "SELECT session,data FROM sessions WHERE tool=? AND instance=?",
            &args,
        )? {
            l.register(
                text(&row, "session")?.into(),
                from_str(text(&row, "data")?)?,
            );
        }
        for row in self.0.query(
            "SELECT name,data FROM streams WHERE tool=? AND instance=?",
            &args,
        )? {
            l.streams
                .insert(text(&row, "name")?.into(), from_str(text(&row, "data")?)?);
        }
        if key.0 == "omp" {
            for row in self
                .0
                .query("SELECT name,session FROM paths WHERE instance=?", &[&key.1])?
            {
                l.paths
                    .insert(text(&row, "name")?.into(), text(&row, "session")?.into());
            }
        }
        Ok(l)
    }
    pub fn rows(&self, key: &Key, id: &str) -> io::Result<HashMap<String, Event>> {
        let mut result = HashMap::new();
        for row in self.0.query(
            "SELECT data FROM records WHERE tool=? AND instance=? AND session=?",
            &[&key.0, &key.1, id],
        )? {
            let event: Event = from_str(text(&row, "data")?)?;
            result.insert(event.id.clone(), event);
        }
        Ok(result)
    }
    pub fn prefetch(&self, key: &Key, l: &mut Ledger, batch: &[Event]) -> io::Result<()> {
        for page in batch.chunks(512) {
            let mut ids = Vec::with_capacity(page.len());
            for event in page {
                if l.sessions[&event.session].rows.is_none() {
                    continue;
                }
                ids.push((&event.session, &event.id));
                ids.extend(event.replaces.iter().map(|id| (&event.session, id)));
            }
            if ids.is_empty() {
                continue;
            }
            for row in self.0.query(
                "SELECT r.data FROM json_each(?) j CROSS JOIN records r
                WHERE r.tool=? AND r.instance=? AND r.session=j.value->>0 AND r.id=j.value->>1",
                &[&to_string(&ids)?, &key.0, &key.1],
            )? {
                let event: Event = from_str(text(&row, "data")?)?;
                let session = l.sessions.get_mut(&event.session).ok_or(InvalidData)?;
                session
                    .rows
                    .as_mut()
                    .ok_or(InvalidData)?
                    .entry(event.id.clone())
                    .or_insert(event);
            }
        }
        Ok(())
    }
    fn put_totals(&self, key: &Key, totals: &Totals) -> io::Result<()> {
        self.0.run(
            "INSERT OR REPLACE INTO totals VALUES(?,?,?)",
            &[&key.0, &key.1, &to_string(totals)?],
        )
    }
    fn put_rows(&self, key: &Key, rows: &[&Event]) -> io::Result<()> {
        if rows.is_empty() {
            return Ok(());
        }
        self.0.run("INSERT OR REPLACE INTO records SELECT ?,?,value->>'$.session',value->>'$.id',value FROM json_each(?)",&[&key.0,&key.1,&to_string(rows)?])
    }
    pub fn save(&self, key: &Key, l: &Ledger, relative: &str, changes: &Changes) -> io::Result<()> {
        let (tool, instance) = key;
        let db = &self.0;
        db.exec("SAVEPOINT batch")?;
        let result = (|| {
            let mut rows = Vec::new();
            for (session, id) in &changes.rows {
                if let Some(event) = l
                    .sessions
                    .get(session)
                    .and_then(|s| s.rows.as_ref())
                    .and_then(|r| r.get(id))
                {
                    rows.push(event);
                    if rows.len() == 512 {
                        self.put_rows(key, &rows)?;
                        rows.clear();
                    }
                } else {
                    db.run(
                        "DELETE FROM records WHERE tool=? AND instance=? AND session=? AND id=?",
                        &[tool, instance, &session, &id],
                    )?;
                }
            }
            self.put_rows(key, &rows)?;
            for id in &changes.sessions {
                if let Some(s) = l.sessions.get(id) {
                    db.run(
                        "INSERT OR REPLACE INTO sessions VALUES(?,?,?,?)",
                        &[tool, instance, &id, &to_string(s)?],
                    )?;
                } else {
                    db.run(
                        "DELETE FROM sessions WHERE tool=? AND instance=? AND session=?",
                        &[tool, instance, &id],
                    )?;
                }
            }
            for path in &changes.paths {
                db.run(
                    "INSERT OR REPLACE INTO paths VALUES(?,?,?)",
                    &[instance, path, &l.paths[path]],
                )?;
            }
            if let Some(cursor) = l.streams.get(relative) {
                db.run(
                    "INSERT OR REPLACE INTO streams VALUES(?,?,?,?)",
                    &[tool, instance, relative, &to_string(cursor)?],
                )?;
            }
            self.put_totals(key, &l.totals)?;
            db.exec("RELEASE batch")
        })();
        if result.is_err() {
            db.exec("ROLLBACK TO batch; RELEASE batch")?;
        }
        result
    }
    fn reprice(&self, book: &Book) -> io::Result<()> {
        for row in self.0.query("SELECT tool,instance FROM totals", &[])? {
            let key = (
                text(&row, "tool")?.to_owned(),
                text(&row, "instance")?.to_owned(),
            );
            let mut totals = Totals::default();
            let (mut session, mut id) = (String::new(), String::new());
            loop {
                let page=self.0.query("SELECT data FROM records WHERE tool=? AND instance=? AND (session,id)>(?,?) ORDER BY session,id LIMIT 1024",&[&key.0,&key.1,&session,&id])?;
                for item in &page {
                    let event: Event = from_str(text(item, "data")?)?;
                    totals.change(&key.0, book, &event, true);
                    (session, id) = (event.session, event.id);
                }
                if page.len() < 1024 {
                    break;
                }
            }
            self.put_totals(&key, &totals)?;
        }
        Ok(())
    }
    // Hold one read transaction across every page. Never copy source text or file cursors.
    fn import(&self, path: &Path, book: &Book) -> io::Result<()> {
        let db = Db::encrypted(path, false)?;
        db.exec("BEGIN")?;
        if version(&db)? != 6 {
            return Err(InvalidData.into());
        }
        // Both indexes were introduced after version 6 without changing user_version.
        let has_table = |name: &str| -> io::Result<bool> {
            Ok(!db
                .query(
                    "SELECT 1 FROM sqlite_schema WHERE type='table' AND name=?",
                    &[name],
                )?
                .is_empty())
        };
        let bindings = has_table("omp_log_sessions")?;
        let pending = if has_table("omp_pending_paths")? {
            "(SELECT stream FROM omp_pending_paths p WHERE p.instance=e.instance AND p.session=e.session AND p.id=e.id)"
        } else {
            "NULL"
        };
        let projection=format!("SELECT session,id,time,kind,stateOrder,origin,request,model,provider,currency,amount,
            input,output,cacheRead,cacheWrite,cacheWriteLong,total,
            CASE WHEN tool='omp' AND EXISTS (SELECT 1 FROM omp_fallback f WHERE f.instance=e.instance
                AND f.session=e.session AND f.time=e.time AND f.id=e.id)
            THEN coalesce({pending},'') END AS fallback
            FROM events e WHERE tool=? AND instance=? AND (session,id)>(?,?) ORDER BY session,id LIMIT 1024");
        for source in db.query("SELECT DISTINCT tool,instance FROM events", &[])? {
            let key = (
                text(&source, "tool")?.to_owned(),
                text(&source, "instance")?.to_owned(),
            );
            let mut ledger = Ledger::default();
            if bindings && key.0 == "omp" {
                self.0.run("INSERT INTO paths SELECT ?,value->>'$.stream',value->>'$.session' FROM json_each(?)",
                    &[&key.1,&to_string(&db.query("SELECT stream,session FROM omp_log_sessions WHERE instance=?",&[&key.1])?)?])?;
            }
            let (mut session, mut id) = (String::new(), String::new());
            loop {
                let rows = db.query(&projection, &[&key.0, &key.1, &session, &id])?;
                let mut batch = Batch::default();
                for row in &rows {
                    let kind = text(row, "kind")?;
                    text(row, "session")?.clone_into(&mut session);
                    text(row, "id")?.clone_into(&mut id);
                    let time = row["time"].as_i64().ok_or(InvalidData)?;
                    let measured = kind == "error"
                        && matches!(key.0.as_str(), "omp" | "pi" | "claude" | "opencode")
                        && [
                            "input",
                            "output",
                            "cacheRead",
                            "cacheWrite",
                            "total",
                            "amount",
                        ]
                        .iter()
                        .any(|k| row[*k].as_f64().is_some_and(|v| v > 0.));
                    if kind == "usage" || measured {
                        let usage = Usage {
                            input: row["input"].as_u64(),
                            output: row["output"].as_u64(),
                            cache_read: row["cacheRead"].as_u64(),
                            cache_write: row["cacheWrite"].as_u64(),
                            cache_long: row["cacheWriteLong"].as_u64(),
                            total: row["total"].as_u64(),
                            amount: row["amount"].as_f64(),
                        };
                        let mut e = Event::new(&session, &id, time, usage);
                        e.failed = measured;
                        e.omp_path = row["fallback"].as_str().map(str::to_owned);
                        e.request = row["request"].as_str().map(str::to_owned);
                        e.model = row["model"].as_str().map(str::to_owned);
                        e.provider = row["provider"].as_str().map(str::to_owned);
                        e.currency = row["currency"]
                            .as_str()
                            .filter(|s| s.len() == 3 && s.bytes().all(|b| b.is_ascii_uppercase()))
                            .map(str::to_owned);
                        batch.events.push(e);
                    }
                    if kind != "usage" || row["origin"] == "child" {
                        batch.signals.push(Signal::new(
                            &session,
                            time,
                            row["stateOrder"].as_u64().unwrap_or_default(),
                            kind,
                            row["origin"] == "child",
                        ));
                    }
                }
                if !rows.is_empty() {
                    ledger.apply(&key, book, Some(self), "", path, batch)?;
                }
                if rows.len() < 1024 {
                    break;
                }
            }
        }
        db.exec("ROLLBACK")
    }
}
