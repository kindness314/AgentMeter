use super::*;
use databases::dsh::{calls, payload, project, OWNED};

pub(super) fn read(db: &Db) -> io::Result<Vec<Value>> {
    let cols = columns(db, "sessions")?.ok_or(Unsupported)?;
    if columns(db, "llm_calls")?.is_none() {
        return Err(Unsupported.into());
    }
    let mut events = Vec::new();
    let mut sessions = HashMap::new();
    let sql = format!(
        "SELECT session_id,head_segment_id,created_at,cwd,parent_session,{} FROM sessions",
        optional(&cols, "origin")
    );
    db.each(&sql,&[],|r|{
        let parent=label(&r["parent_session"]);
        let child=if cols.contains("origin"){r["origin"]=="subagent"}else{parent.is_some()};
        let project=if truth(&r["cwd"]){Some(basename(key(&r["cwd"])?))}else{None};
        let mut ctx=json!({"session":key(&r["session_id"])?,"parent":parent,"origin":if child{"child"}else{"main"},"entry":"CLI","project":project});
        sessions.insert(number(&r["head_segment_id"])?,ctx.clone());
        ctx["id"]="session".into();ctx["kind"]="session".into();ctx["time"]=time(&r["created_at"])?.into();events.push(ctx);Ok(())
    })?;
    // Calls arrive in segment and sequence order. A retry starts a new settlement slot.
    let mut previous = None;
    let mut attempts: HashMap<(u64, u64), (u64, Option<usize>)> = HashMap::new();
    db.each(&calls(db)?, &[], |mut r| {
        let segment = number(&r["segment_id"])?;
        if previous != Some(segment) {
            attempts.clear();
            previous = Some(segment)
        }
        let ctx = sessions.get(&segment).ok_or(InvalidData)?;
        let seq = number(&r["seq"])?;
        let stamp = time(&r["time"])?;
        let mut failure = None;
        if !r["type"].is_null() {
            let data = payload(&r)?;
            r["data"] = Value::Null;
            if data.is_null() {
                return Err(InvalidData.into());
            }
            if r["type"] == "turn/end" {
                let mut e = ctx.clone();
                e["id"] = format!("turn:{seq}").into();
                e["time"] = stamp.into();
                e["stateOrder"] = seq.into();
                e["kind"] = match data["reason"]["kind"].as_str() {
                    Some("completed") => "completed",
                    Some("error") => "failed",
                    Some("blocked") => "waiting",
                    Some("aborted" | "interrupted") => "exited",
                    _ => "unknown",
                }
                .into();
                events.push(e);
                return Ok(());
            }
            if !matches!(
                &data["stream"],
                Value::Null | Value::Array(_) | Value::String(_)
            ) {
                return Err(InvalidData.into());
            }
            if project(&mut r, &data) {
                failure = Some(error_class(&Value::Null, &r["failure_status"]))
            }
        }
        let slot = if r["turn"].is_null() || r["step"].is_null() {
            None
        } else {
            Some((number(&r["turn"])?, number(&r["step"])?))
        };
        let state = slot.map(|k| attempts.entry(k).or_insert((1, None)));
        if r["type"] == "llm/retry-started" {
            if let Some(s) = state {
                *s = (s.0 + 1, None)
            }
            return Ok(());
        }
        let mut e = ctx.clone();
        e["time"] = stamp.into();
        e["request"] = slot.map(|(turn, step)| format!("{turn}:{step}")).into();
        e["attempt"] = state.as_ref().map(|s| s.0).into();
        e["model"] = label(&r["model"]).into();
        e["provider"] = label(&r["provider"]).into();
        if let Some(class) = failure {
            let mut error = e.clone();
            error["kind"] = "error".into();
            error["id"] = format!("error:{seq}").into();
            error["errorClass"] = class.into();
            events.push(error);
        }
        let u = tokens(&r)?;
        if u == Usage::default() {
            return Ok(());
        }
        e["id"] = format!("usage:{seq}").into();
        e["kind"] = "usage".into();
        set_tokens(&mut e, u, "输入不含缓存，缓存读写另计");
        if let Some((_, index)) = state {
            if let Some(i) = *index {
                let prior = &mut events[i];
                if prior["id"] != e["id"] {
                    let mut replaces = match prior["replaces"].take() {
                        Value::Array(ids) => ids,
                        _ => Vec::new(),
                    };
                    replaces.push(prior["id"].take());
                    e["replaces"] = Value::Array(replaces);
                }
                *prior = e;
                return Ok(());
            }
            *index = Some(events.len());
        }
        events.push(e);
        Ok(())
    })?;
    if columns(db, "tool_results")?.is_some() {
        db.each(
            &format!("SELECT x.segment_id,x.seq,x.time,x.is_error FROM tool_results x {OWNED}"),
            &[],
            |r| {
                let mut e = sessions
                    .get(&number(&r["segment_id"])?)
                    .ok_or(InvalidData)?
                    .clone();
                let seq = if r["seq"].is_null() {
                    "null".into()
                } else {
                    number(&r["seq"])?.to_string()
                };
                e["id"] = format!("tool:{seq}").into();
                e["time"] = time(&r["time"])?.into();
                events.push(tool_event(e, truth(&r["is_error"])));
                Ok(())
            },
        )?;
    }
    Ok(events)
}
