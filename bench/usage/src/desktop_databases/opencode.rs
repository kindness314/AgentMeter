use super::*;
use databases::opencode::{part_sql, FIELDS};

const ERRORS: &str = "coalesce(data ->> '$.error.name',data ->> '$.error.type') AS error_type,
 coalesce(data ->> '$.error.status',data ->> '$.error.data.statusCode') AS status";

fn message(r: &Value, mut e: Value) -> io::Result<Option<Value>> {
    let id = key(&r["id"])?;
    let created = if r["created"].is_null() {
        &r["time_created"]
    } else {
        &r["created"]
    };
    e["id"] = id.into();
    match r["role"].as_str() {
        Some("idle") => {
            e["kind"] = match r["outcome"].as_str() {
                Some("failed") => "failed",
                Some("succeeded") => "completed",
                Some("interrupted") => "exited",
                _ => "unknown",
            }
            .into();
            e["time"] = time(created)?.into();
            return Ok(Some(e));
        }
        Some("assistant" | "compaction") => (),
        _ => return Ok(None),
    }
    let u = tokens(r)?;
    let failed = truth(&r["failed"]);
    if !failed && u.total.unwrap_or_default() == 0 && r["completed"].is_null() {
        return Ok(None);
    }
    let start = time(created)?;
    let end = (!r["completed"].is_null())
        .then(|| time(&r["completed"]))
        .transpose()?;
    e["time"] = start.into();
    e["kind"] = if failed { "error" } else { "usage" }.into();
    e["request"] = id.into();
    e["revision"] = u8::from(failed || end.is_some()).into();
    if e["project"].is_null() {
        e["project"] = label(&r["project"]).into()
    }
    e["model"] = label(&r["model"]).into();
    e["provider"] = label(&r["provider"]).into();
    e["durationMs"] = end.filter(|&n| n > start).map(|n| n - start).into();
    e["errorClass"] = failed
        .then(|| error_class(&r["error_type"], &r["status"]))
        .into();
    set_tokens(&mut e, u, METERING);
    price(&mut e, &r["cost"], !truth(&r["cost"]));
    Ok(Some(e))
}

pub(super) fn legacy(path: &Path, session: &str, id: &str) -> io::Result<Vec<Value>> {
    let sql=format!("SELECT data ->> '$.id' AS id,data ->> '$.sessionID' AS session,data ->> '$.role' AS role,{FIELDS},{ERRORS} FROM (SELECT ? AS data)");
    let bytes = fs::read(path)?;
    let mut row = Db::memory()?
        .query(&sql, &[&String::from_utf8_lossy(&bytes)])?
        .pop()
        .ok_or(InvalidData)?;
    if (!row["id"].is_null() && row["id"] != id)
        || (!row["session"].is_null() && row["session"] != session)
        || !truth(&row["role"])
    {
        return Err(InvalidData.into());
    }
    row["id"] = id.into();
    Ok(message(&row, json!({"session":session}))?
        .into_iter()
        .collect())
}

pub(super) fn read(db: &Db) -> io::Result<Vec<Value>> {
    let mut events = Events::default();
    let mut sessions = HashMap::new();
    for table in ["session", "session_v2"] {
        let Some(cols) = columns(db, table)? else {
            continue;
        };
        let fields = ["directory", "parent_id", "time_created"]
            .map(|s| optional(&cols, s))
            .join(",");
        db.each(&format!("SELECT id,{fields} FROM {table}"),&[],|r|{
            let session=key(&r["id"])?;
            let parent=label(&r["parent_id"]);
            let origin=if parent.is_some(){Some("child")}else{cols.contains("parent_id").then_some("main")};
            let ctx=json!({"session":session,"parent":parent,"origin":origin,"project":label(&r["directory"])});
            if truth(&r["time_created"]){let mut e=ctx.clone();e["id"]="session".into();e["kind"]="session".into();e["time"]=time(&r["time_created"])?.into();events.put(e)}
            sessions.insert(session.to_owned(),ctx);Ok(())
        })?;
    }
    let context = |session: &str| {
        sessions
            .get(session)
            .cloned()
            .unwrap_or_else(|| json!({"session":session}))
    };
    let mut recognized = false;
    for table in ["message", "session_message"] {
        let Some(cols) = columns(db, table)? else {
            continue;
        };
        recognized = true;
        let role = if table == "message" {
            "data ->> '$.role'"
        } else {
            "type"
        };
        let sql=format!("SELECT id,session_id,{}, {role} AS role,{FIELDS},{ERRORS} FROM {table} WHERE {role} IN ('assistant','compaction','idle')",optional(&cols,"time_created"));
        db.each(&sql, &[], |r| {
            if let Some(e) = message(&r, context(key(&r["session_id"])?))? {
                events.put(e)
            }
            Ok(())
        })?;
    }
    if !recognized {
        return Err(Unsupported.into());
    }
    // A parallel question group resumes only after its last answer.
    let mut groups = HashMap::new();
    let mut questions: Vec<(bool, Option<Value>)> = Vec::new();
    for table in ["part", "session_part"] {
        if columns(db, table)?.is_none() {
            continue;
        }
        db.each(&part_sql(table), &[], |r| {
            let asked = truth(&r["asked"]);
            if !truth(&r["id"]) || (!asked && !truth(&r["ended"])) {
                return Ok(());
            }
            let session = key(&r["session_id"])?;
            let request = key(&r["message_id"])?;
            let ended = (truth(&r["ended"]) && r["status"] != "running")
                .then(|| time(&r["ended"]))
                .transpose()?;
            if asked {
                let id = format!("question:{request}:{}", key(&r["id"])?);
                let mut e = context(session);
                e["id"] = id.as_str().into();
                e["time"] = time(&r["asked"])?.into();
                e["kind"] = "waiting".into();
                events.put(e);
                let idx = *groups
                    .entry(format!("{session}\0{request}"))
                    .or_insert_with(|| {
                        questions.push((false, None));
                        questions.len() - 1
                    });
                let (pending, last) = &mut questions[idx];
                if let Some(t) = ended {
                    if last.as_ref().is_none_or(|e| e["time"].as_i64() < Some(t)) {
                        let mut e = context(session);
                        e["id"] = format!("{id}:end").into();
                        e["time"] = t.into();
                        e["kind"] = "active".into();
                        e["stateOrder"] = 1.into();
                        *last = Some(e);
                    }
                } else {
                    *pending = true
                }
            }
            if let Some(t) = ended {
                let mut e = context(session);
                e["id"] = format!("tool:{request}:{}", key(&r["id"])?).into();
                e["request"] = request.into();
                e["time"] = t.into();
                events.put(tool_event(e, r["status"] == "error"));
            }
            Ok(())
        })?;
    }
    for (pending, last) in questions {
        if let (false, Some(e)) = (pending, last) {
            events.put(e)
        }
    }
    Ok(events.rows)
}
