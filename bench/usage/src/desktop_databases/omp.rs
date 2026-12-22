use super::*;
use databases::{omp_path, UUID};
use std::collections::{hash_map::Entry, HashSet};

struct Source {
    session: String,
    stream: Option<String>,
}
struct Sources<'a> {
    known: &'a Value,
    cache: HashMap<String, Source>,
}
impl Sources<'_> {
    fn resolve(&mut self, file: &str) -> &Source {
        if !self.cache.contains_key(file) {
            let stream = omp_path(file);
            let known = self.known.get(&stream).and_then(Value::as_str);
            let session = match known {
                Some(s) => s.to_owned(),
                None => {
                    let name = basename(file);
                    let end = name.len().saturating_sub(6);
                    let name = if name
                        .get(end..)
                        .is_some_and(|s| s.eq_ignore_ascii_case(".jsonl"))
                    {
                        &name[..end]
                    } else {
                        name
                    };
                    UUID.find(name).map_or(name, |m| m.as_str()).to_lowercase()
                }
            };
            let absolute = stream.starts_with('\\')
                || (stream
                    .as_bytes()
                    .first()
                    .is_some_and(u8::is_ascii_alphabetic)
                    && stream.get(1..3) == Some(":\\"));
            let stream = (absolute && known.is_none_or(str::is_empty)).then_some(stream);
            self.cache
                .insert(file.to_owned(), Source { session, stream });
        }
        &self.cache[file]
    }
}

// Only a unique (file,id) index and an unaliased session permit filtering before deduplication.
fn limits(
    db: &Db,
    table: &str,
    id: &str,
    sources: &mut Sources<'_>,
    cutoffs: &Value,
    list: bool,
    names: &mut Vec<Value>,
    seen: &mut HashSet<String>,
) -> io::Result<Option<String>> {
    if !list && cutoffs.as_object().is_none_or(|m| m.is_empty()) {
        return Ok(None);
    }
    if db
        .query(
            "SELECT 1 FROM pragma_index_list(?) l JOIN pragma_index_info(l.name) i
        WHERE l.[unique]=1 AND l.partial=0 GROUP BY l.name HAVING count(*)=2
        AND max(i.seqno=0 AND i.name='session_file') AND max(i.seqno=1 AND i.name=?) LIMIT 1",
            &[table, id],
        )?
        .is_empty()
    {
        return Ok(None);
    }
    let mut files = HashMap::new();
    let mut order = Vec::new();
    db.each(
        &format!("SELECT DISTINCT session_file FROM {table}"),
        &[],
        |mut row| {
            if let Value::String(file) = row["session_file"].take() {
                let session = &sources.resolve(&file).session;
                match files.entry(session.clone()) {
                    Entry::Occupied(mut e) => {
                        e.insert(None);
                    }
                    Entry::Vacant(e) => {
                        order.push(session.clone());
                        e.insert(Some(file));
                    }
                }
            }
            Ok(())
        },
    )?;
    let mut bounds = serde_json::Map::new();
    for name in order {
        let Some(Some(file)) = files.remove(&name) else {
            continue;
        };
        if file.is_empty() {
            continue;
        }
        if list {
            if seen.insert(name.clone()) {
                names.push(name.into())
            }
        } else if let Some(stop) = cutoffs.get(&name).filter(|s| s.is_number()) {
            bounds.insert(file, stop.clone());
        }
    }
    Ok((!bounds.is_empty()).then(|| Value::Object(bounds).to_string()))
}

pub(super) fn read(db: &Db, input: &Value) -> io::Result<Vec<Value>> {
    let mut sources = Sources {
        known: &input["ompSessions"],
        cache: HashMap::new(),
    };
    let list = input["listSessions"] == true;
    let mut names = Vec::new();
    let mut seen = HashSet::new();
    let mut events = Events::default();
    for table in ["messages", "tool_calls"] {
        let tool = table == "tool_calls";
        let Some(cols) = columns(db, table)? else {
            if tool {
                continue;
            }
            return Err(Unsupported.into());
        };
        let id = if tool { "tool_call_id" } else { "entry_id" };
        let bounds = limits(
            db,
            table,
            id,
            &mut sources,
            &input["ompCutoffs"],
            list,
            &mut names,
            &mut seen,
        )?;
        if list {
            continue;
        }
        let mut fields = vec!["folder", "provider", "model", "agent_type"];
        if !tool {
            fields.extend([
                "api",
                "duration",
                "cost_unpriced",
                "cost_total",
                "stop_reason",
                "total_tokens",
                "cache_read_tokens",
                "cache_write_tokens",
            ])
        }
        let mut projection = fields
            .into_iter()
            .map(|f| optional(&cols, f))
            .collect::<Vec<_>>();
        if !tool && cols.contains("error_message") {
            projection.push("length(error_message)>0 AS failed".into())
        }
        let detail = if tool {
            "is_error"
        } else {
            "input_tokens,output_tokens"
        };
        let mut sql = format!(
            "SELECT session_file,timestamp,{id} AS id,{detail},{} FROM {table}",
            projection.join(",")
        );
        if bounds.is_some() {
            sql=format!("WITH bounds AS MATERIALIZED (SELECT key AS path,value AS stop FROM json_each(?))
            {sql} LEFT JOIN bounds ON session_file=bounds.path COLLATE BINARY WHERE bounds.stop IS NULL OR timestamp<bounds.stop")
        }
        let args = bounds.as_deref().into_iter().collect::<Vec<_>>();
        db.each(&sql,&args,|r|{
            if !truth(&r["timestamp"])||!truth(&r["id"]){return Ok(())}
            let source=sources.resolve(key(&r["session_file"])?);
            let id=key(&r["id"])?;
            let id=if tool{format!("tool:{id}")}else{id.to_owned()};
            let stamp=time(&r["timestamp"])?;
            let failed_tool=tool&&truth(&r["is_error"]);
            let identity=format!("{}\0{id}",source.session);
            let slot=match events.slots.entry(identity){
                Entry::Occupied(s) if failed_tool=>*s.get(),Entry::Occupied(_)=>return Ok(()),
                Entry::Vacant(s)=>*s.insert(events.rows.len()),
            };
            let origin=match r["agent_type"].as_str(){Some("main")=>Some("main"),Some("sub"|"task"|"advisor")=>Some("child"),_=>None};
            let mut e=json!({"session":source.session,"id":id,"time":stamp,"model":label(&r["model"]),"provider":label(&r["provider"]),"project":label(&r["folder"]),"origin":origin});
            if let Some(stream)=&source.stream{e["ompStream"]=stream.as_str().into()}
            if tool{e=tool_event(e,failed_tool)}else{
                let failed=truth(&r["failed"])||matches!(r["stop_reason"].as_str(),Some("error"|"aborted"));
                let unpriced=truth(&r["cost_unpriced"])||(r["cost_total"].as_f64()==Some(0.0)&&r["provider"]=="xai-oauth");
                e["kind"]=if failed{"error"}else{"usage"}.into();e["request"]=id.into();e["protocol"]=label(&r["api"]).into();
                e["errorClass"]=failed.then(||error_class(&r["stop_reason"],&Value::Null)).into();
                e["durationMs"]=r["duration"].as_f64().filter(|&n|n>=0.0).map(|n|checked(n.round() as u64)).transpose()?.into();
                set_tokens(&mut e,tokens(&r)?,"输入、输出、缓存读写分列");price(&mut e,&r["cost_total"],unpriced);
            }
            if slot==events.rows.len(){events.rows.push(e)}else{events.rows[slot]=e}
            Ok(())
        })?;
    }
    Ok(if list { names } else { events.rows })
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn aliases_use_the_scanned_identity_and_unseen_absolute_paths_keep_the_stream() {
        let known = json!({"d:\\work\\a.jsonl":"ExactCase"});
        let mut sources = Sources {
            known: &known,
            cache: HashMap::new(),
        };
        let matched = sources.resolve("D:/work/copy/../A.JSONL");
        assert_eq!(matched.session, "ExactCase");
        assert!(matched.stream.is_none());
        let unknown = sources.resolve(r"\\Host\Share\..\B.jsonl");
        assert_eq!(unknown.session, "b");
        assert_eq!(unknown.stream.as_deref(), Some(r"\\host\share\b.jsonl"));
        assert!(sources.resolve(r"D:local.jsonl").stream.is_none());
    }
}
