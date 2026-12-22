use super::*;

// Keep prose, provider errors and credentials inside SQLite.
pub(crate) const FIELDS: &str =
    "data ->> '$.time.created' AS created, data ->> '$.time.completed' AS completed,
 coalesce(data ->> '$.modelID',data ->> '$.model.id') AS model,
 coalesce(data ->> '$.providerID',data ->> '$.model.providerID') AS provider,
 data ->> '$.cost' AS cost, data ->> '$.outcome' AS outcome,
 data ->> '$.tokens.input' AS input_tokens, data ->> '$.tokens.output' AS output_tokens,
 data ->> '$.tokens.reasoning' AS reasoning, data ->> '$.tokens.cache.read' AS cache_read_tokens,
 data ->> '$.tokens.cache.write' AS cache_write_tokens, data ->> '$.tokens.total' AS total_tokens,
 json_type(data,'$.error')='object' AS failed";

pub(super) fn read(db: &Db) -> io::Result<Output> {
    let mut children = HashSet::new();
    let mut signals = Vec::new();
    let mut events = Vec::new();
    for table in ["session", "session_v2"] {
        let Some(cols) = columns(db, table)? else {
            continue;
        };
        let sql = format!(
            "SELECT id, {}, {} FROM {table}",
            optional(&cols, "parent_id"),
            optional(&cols, "time_created")
        );
        for r in db.query(&sql, &[])? {
            let session = key(&r["id"])?;
            let child = label(&r["parent_id"]).is_some();
            if child {
                children.insert(session.to_owned());
            } else {
                children.remove(session);
            }
            if !r["time_created"].is_null() && r["time_created"] != 0 {
                signals.push(Signal::new(
                    session,
                    time(&r["time_created"])?,
                    0,
                    "session",
                    child,
                ));
            }
        }
    }
    let mut recognized = false;
    let mut seen = HashSet::new();
    // A migrated row supersedes its original message.
    for table in ["session_message", "message"] {
        let Some(cols) = columns(db, table)? else {
            continue;
        };
        recognized = true;
        let role = if table == "message" {
            "data ->> '$.role'"
        } else {
            "type"
        };
        let sql = format!(
            "SELECT id, session_id, {}, {role} AS role, {FIELDS} FROM {table}
            WHERE {role} IN ('assistant','compaction','idle')",
            optional(&cols, "time_created")
        );
        for r in db.query(&sql, &[])? {
            let session = key(&r["session_id"])?;
            let child = children.contains(session);
            let id = key(&r["id"])?;
            let created = if r["created"].is_null() {
                &r["time_created"]
            } else {
                &r["created"]
            };
            let identity = (session.to_owned(), id.to_owned());
            if r["role"] == "idle" {
                let kind = match r["outcome"].as_str() {
                    Some("failed") => "failed",
                    Some("succeeded") => "completed",
                    Some("interrupted") => "exited",
                    _ => "unknown",
                };
                if seen.insert(identity) {
                    signals.push(Signal::new(session, time(created)?, 0, kind, child));
                }
                continue;
            }
            let failed = flag(&r["failed"]);
            let mut usage = tokens(&r)?;
            if !failed && usage.total.unwrap_or(0) == 0 && r["completed"].is_null() {
                continue;
            }
            if !seen.insert(identity) {
                continue;
            }
            let stamp = time(created)?;
            if !r["completed"].is_null() {
                time(&r["completed"])?;
            }
            usage.amount = r["cost"].as_f64().filter(|&n| n > 0.0);
            signals.push(Signal::new(
                session,
                stamp,
                0,
                if failed { "error" } else { "usage" },
                child,
            ));
            if !failed || usage.measured() {
                let mut e = event(session, id, stamp, usage, &r);
                e.failed = failed;
                events.push(e);
            }
        }
    }
    if !recognized {
        return Err(Unsupported.into());
    }
    parts(db, &children, &mut signals)?;
    Ok((events, signals))
}

pub(crate) fn part_sql(table: &str) -> String {
    let (role, fields) = if table == "part" {
        (
            "data ->> '$.type'",
            "coalesce(data ->> '$.callID',id) AS id, data ->> '$.state.time.end' AS ended",
        )
    } else {
        (
            "type",
            "call_id AS id, data ->> '$.time.completed' AS ended",
        )
    };
    format!("SELECT session_id, message_id, {fields}, data ->> '$.state.status' AS status,
        CASE WHEN data ->> '$.tool'='question' THEN data ->> '$.state.time.start' END AS asked FROM {table}
        WHERE {role}='tool' AND data ->> '$.state.status' IN ('running','completed','error')")
}

#[derive(Default)]
struct Batch {
    pending: bool,
    last: Option<i64>,
}

fn parts(db: &Db, children: &HashSet<String>, signals: &mut Vec<Signal>) -> io::Result<()> {
    let mut questions = HashMap::new();
    let mut seen = HashSet::new();
    for table in ["session_part", "part"] {
        if columns(db, table)?.is_none() {
            continue;
        }
        let sql = part_sql(table);
        for r in db.query(&sql, &[])? {
            let present = |v: &Value| !v.is_null() && v != 0 && v != "";
            if !present(&r["id"]) || (!present(&r["asked"]) && !present(&r["ended"])) {
                continue;
            }
            let session = key(&r["session_id"])?;
            let request = key(&r["message_id"])?;
            let child = children.contains(session);
            if !seen.insert((
                session.to_owned(),
                request.to_owned(),
                key(&r["id"])?.to_owned(),
            )) {
                continue;
            }
            let ended = (present(&r["ended"]) && r["status"] != "running")
                .then(|| time(&r["ended"]))
                .transpose()?;
            if present(&r["asked"]) {
                signals.push(Signal::new(
                    session,
                    time(&r["asked"])?,
                    0,
                    "waiting",
                    child,
                ));
                let batch = questions
                    .entry((session.to_owned(), request.to_owned()))
                    .or_insert_with(Batch::default);
                batch.pending |= ended.is_none();
                batch.last = batch.last.max(ended);
            }
            if let Some(t) = ended {
                let kind = if r["status"] == "error" {
                    "tool_error"
                } else {
                    "tool"
                };
                signals.push(Signal::new(session, t, 0, kind, child));
            }
        }
    }
    for ((session, _), batch) in questions {
        if let (false, Some(t)) = (batch.pending, batch.last) {
            signals.push(Signal::new(
                &session,
                t,
                1,
                "active",
                children.contains(&session),
            ));
        }
    }
    Ok(())
}
