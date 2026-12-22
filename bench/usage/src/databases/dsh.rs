use super::*;
use ruzstd::decoding::StreamingDecoder;
use std::io::Read;

const LIMIT: u64 = 32 * 1024 * 1024;
pub(crate) const OWNED: &str =
    "JOIN sessions s ON x.segment_id=s.head_segment_id AND x.seq>=s.inherited_count";

fn decompress(mut input: &[u8]) -> io::Result<Vec<u8>> {
    let mut bytes = Vec::new();
    while !input.is_empty() {
        let header = input.get(..4).ok_or(InvalidData)?;
        if u32::from_le_bytes(header.try_into().unwrap()) >> 4 == 0x184d2a5 {
            let len = u32::from_le_bytes(input.get(4..8).ok_or(InvalidData)?.try_into().unwrap());
            input = input[8..].get(len as usize..).ok_or(InvalidData)?;
            continue;
        }
        let mut decoder = StreamingDecoder::new_with_max_window_size(&mut input, LIMIT)
            .map_err(|_| InvalidData)?;
        let expected = decoder.decoder.content_size();
        let remaining = LIMIT + 1 - bytes.len() as u64;
        let actual = decoder
            .by_ref()
            .take(remaining)
            .read_to_end(&mut bytes)
            .map_err(|_| InvalidData)? as u64;
        if actual >= remaining || (expected != 0 && actual != expected) {
            return Err(InvalidData.into());
        }
        if let Some(sum) = decoder.decoder.get_checksum_from_data() {
            if decoder.decoder.get_calculated_checksum() != Some(sum) {
                return Err(InvalidData.into());
            }
        }
    }
    Ok(bytes)
}

pub(crate) fn payload(row: &Value) -> io::Result<Value> {
    let bytes;
    let json = match count(&row["codec"]) {
        Some(0) => row["data"].as_str().ok_or(Unsupported)?.as_bytes(),
        Some(1) if row["data"].is_string() => {
            bytes = decompress(&unhex(&row["data"])?)?;
            &bytes[..]
        }
        _ => return Err(Unsupported.into()),
    };
    serde_json::from_str(&String::from_utf8_lossy(json)).map_err(|_| InvalidData.into())
}

pub(crate) fn project(row: &mut Value, data: &Value) -> bool {
    let source = &data["message"]["source"];
    let source = if source.is_null() { data } else { source };
    for field in ["model", "provider"] {
        row[field] = source[field].clone();
    }
    for field in ["turn", "step"] {
        row[field] = data[field].clone();
    }
    let mut failed = false;
    let mut usage = &data["usage"];
    for item in data["stream"].as_array().into_iter().flatten() {
        if item["type"] != "chunk" {
            continue;
        }
        let chunk = &item["chunk"];
        if chunk["type"] == "usage"
            && (data["usage"].is_null()
                || data["usage"] == false
                || data["usage"] == ""
                || data["usage"].as_f64() == Some(0.0))
        {
            usage = &chunk["usage"];
        }
        if chunk["type"] == "finish" && chunk["reason"]["kind"] == "error" {
            failed = true;
            row["failure_status"] = chunk["reason"]["failure"]["status"].clone();
        }
    }
    for (dest, src) in [
        ("input_tokens", "inputTokens"),
        ("output_tokens", "outputTokens"),
        ("cache_read_tokens", "cacheReadTokens"),
        ("cache_write_tokens", "cacheWriteTokens"),
    ] {
        row[dest] = usage[src].clone();
    }
    failed
}

pub(super) fn read(db: &Db) -> io::Result<Output> {
    let cols = columns(db, "sessions")?.ok_or(Unsupported)?;
    if columns(db, "llm_calls")?.is_none() {
        return Err(Unsupported.into());
    }
    let mut signals = Vec::new();
    let mut sessions = HashMap::new();
    let headers = format!(
        "SELECT session_id, head_segment_id, created_at, parent_session, {} FROM sessions",
        optional(&cols, "origin")
    );
    for r in db.query(&headers, &[])? {
        let session = key(&r["session_id"])?;
        let child = if cols.contains("origin") {
            r["origin"] == "subagent"
        } else {
            label(&r["parent_session"]).is_some()
        };
        sessions.insert(number(&r["head_segment_id"])?, (session.to_owned(), child));
        signals.push(Signal::new(
            session,
            time(&r["created_at"])?,
            0,
            "session",
            child,
        ));
    }
    let sql = calls(db)?;
    collect(db, sessions, signals, &sql)
}

pub(crate) fn calls(db: &Db) -> io::Result<String> {
    // Archived events can still have a settled index row. Read the payload only for missing calls.
    let extra = if columns(db, "events")?.is_some() {
        format!("UNION ALL SELECT x.segment_id, x.seq, x.time, NULL,NULL,NULL,NULL,NULL,NULL,NULL,NULL,x.type,x.codec,
            CASE WHEN x.codec=1 AND typeof(x.data)='blob' THEN hex(x.data)
                 WHEN x.codec=0 AND typeof(x.data)='text' THEN x.data END
            FROM events x {OWNED} WHERE x.type IN ('assistant/attempt','llm/retry-started','turn/end','assistant/message')
            AND x.codec<>254 AND NOT EXISTS (SELECT 1 FROM llm_calls l WHERE l.segment_id=x.segment_id AND l.seq=x.seq)")
    } else {
        String::new()
    };
    let sql = format!("SELECT x.segment_id, x.seq, x.time, x.turn, x.step, x.provider, x.model, x.input_tokens, x.output_tokens,
        x.cache_read_tokens, x.cache_write_tokens, NULL AS type, NULL AS codec, NULL AS data
        FROM llm_calls x {OWNED} {extra} ORDER BY 1,2");
    Ok(sql)
}

fn collect(
    db: &Db,
    sessions: HashMap<u64, (String, bool)>,
    mut signals: Vec<Signal>,
    sql: &str,
) -> io::Result<Output> {
    let mut events: Vec<Event> = Vec::new();
    let mut previous = None;
    let mut slots: HashMap<(u64, u64), usize> = HashMap::new();
    for mut row in db.query(sql, &[])? {
        let segment = number(&row["segment_id"])?;
        if previous != Some(segment) {
            slots.clear();
            previous = Some(segment);
        }
        let (session, child) = sessions.get(&segment).ok_or(InvalidData)?;
        let seq = number(&row["seq"])?;
        let stamp = time(&row["time"])?;
        if !row["type"].is_null() {
            let data = payload(&row)?;
            if row["type"] == "turn/end" {
                let kind = match data["reason"]["kind"].as_str() {
                    Some("completed") => "completed",
                    Some("error") => "failed",
                    Some("blocked") => "waiting",
                    Some("aborted" | "interrupted") => "exited",
                    _ => "unknown",
                };
                signals.push(Signal::new(session, stamp, seq, kind, *child));
                continue;
            }
            row["data"] = Value::Null;
            if project(&mut row, &data) {
                signals.push(Signal::new(session, stamp, seq, "error", *child));
            }
        }
        let slot = maybe(&row["turn"])?.zip(maybe(&row["step"])?);
        if row["type"] == "llm/retry-started" {
            if let Some(key) = slot {
                slots.remove(&key);
            }
            continue;
        }
        let usage = tokens(&row)?;
        if usage == Usage::default() {
            continue;
        }
        let mut e = event(session, &format!("usage:{seq}"), stamp, usage, &row);
        e.request = slot.map(|(turn, step)| format!("{turn}:{step}"));
        if let Some(slot) = slot {
            if let Some(&index) = slots.get(&slot) {
                let prior = &mut events[index];
                if prior.id != e.id {
                    e.replaces = std::mem::take(&mut prior.replaces);
                    e.replaces.push(std::mem::take(&mut prior.id));
                }
                *prior = e;
                continue;
            }
            slots.insert(slot, events.len());
        }
        events.push(e);
    }
    if columns(db, "tool_results")?.is_some() {
        let sql =
            format!("SELECT x.segment_id, x.seq, x.time, x.is_error FROM tool_results x {OWNED}");
        for row in db.query(&sql, &[])? {
            let (session, child) = sessions
                .get(&number(&row["segment_id"])?)
                .ok_or(InvalidData)?;
            let kind = if flag(&row["is_error"]) {
                "tool_error"
            } else {
                "tool"
            };
            signals.push(Signal::new(
                session,
                time(&row["time"])?,
                number(&row["seq"])?,
                kind,
                *child,
            ));
        }
    }
    Ok((events, signals))
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;
    #[test]
    fn compressed_payload_checks_truncation() {
        let frame = [0x28, 0xb5, 0x2f, 0xfd, 0x20, 2, 17, 0, 0, b'{', b'}'];
        assert_eq!(decompress(&frame).unwrap(), b"{}");
        assert!(decompress(&frame[..10]).is_err());
    }
    #[test]
    fn settled_usage_beats_chunks_and_preserves_failure() {
        let data = json!({"usage":{"inputTokens":0}, "stream":[
            {"type":"chunk","chunk":{"type":"usage","usage":{"inputTokens":9}}},
            {"type":"chunk","chunk":{"type":"finish","reason":{"kind":"error"}}}]});
        let mut row = json!({});
        assert!(project(&mut row, &data));
        assert_eq!(tokens(&row).unwrap().input, Some(0));
    }
}
