use crate::{
    count,
    desktop::{datetime, parse_row},
    unpack,
};
use regex::Regex;
use serde::de::{MapAccess, Visitor};
use serde::Deserialize;
use serde_json::{json, Value};
use std::{
    collections::HashMap,
    fmt, fs,
    io::{
        self,
        ErrorKind::{InvalidData, Unsupported, WouldBlock},
    },
    path::Path,
    sync::LazyLock,
};

const ARCHIVE_LIMIT: u64 = 64 * 1024 * 1024;
const UUID: &str = r"[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}";
static CONVERSATION: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(&format!(r"(?i-u)^{UUID}$")).unwrap());
static CURSOR: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(&format!(
    r"(?i)(?:^|/)(?:([^/]+)/)?agent-transcripts/(?:({UUID})/(subagents/)?)?({UUID})\.(?:jsonl|txt)$"
)).unwrap()
});
static GEMINI: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r"(?:^|/)chats/session-[a-zA-Z0-9_.-]+\.jsonl?$").unwrap());
static LABEL: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"^[\p{L}\p{N}_@.\-:/+]+$").unwrap());

fn label(value: &Value) -> Option<&str> {
    value
        .as_str()
        .filter(|s| s.chars().take(257).count() <= 256 && LABEL.is_match(s))
}

fn time(value: &Value) -> io::Result<i64> {
    if let Some(n) = value.as_f64() {
        return if n > 0.0 && n <= 8.64e15 {
            Ok(n as i64)
        } else {
            Err(InvalidData.into())
        };
    }
    datetime(value)
        .filter(|t| (1..=8_640_000_000_000_000).contains(t))
        .ok_or_else(|| InvalidData.into())
}

fn parse(text: &str) -> io::Result<Value> {
    let row = parse_row(text).ok_or(InvalidData)?;
    if !row.is_object() {
        return Err(InvalidData.into());
    }
    Ok(row)
}

fn records(text: &str) -> impl Iterator<Item = io::Result<Value>> + '_ {
    text.split('\n')
        .map(|s| s.trim_matches(|c: char| c == '\u{feff}' || (c.is_whitespace() && c != '\u{85}')))
        .filter(|s| !s.is_empty())
        .map(parse)
}

fn put(event: &mut Value, field: &str, value: Option<impl Into<Value>>) {
    if let Some(value) = value {
        event[field] = value.into();
    }
}

// Replacements retain their original insertion order, as in a JavaScript Map.
#[derive(Default)]
struct Events {
    rows: Vec<Value>,
    index: HashMap<String, usize>,
}
impl Events {
    fn slot(&mut self, key: String) -> &mut Value {
        let index = self.index.entry(key).or_insert_with(|| {
            self.rows.push(Value::Null);
            self.rows.len() - 1
        });
        &mut self.rows[*index]
    }
}

fn gemini(text: &str, relative: &str) -> io::Result<Vec<Value>> {
    let log = relative.ends_with(".jsonl");
    let mut rows = records(text);
    let header = if log {
        rows.next().ok_or(Unsupported)??
    } else {
        parse(text)?
    };
    let session = label(&header["sessionId"]).ok_or(Unsupported)?;
    if !log && !header["messages"].is_array() {
        return Err(Unsupported.into());
    }
    let mut common = json!({"session":session,"entry":"CLI"});
    put(
        &mut common,
        "project",
        label(&header["projectHash"]).or_else(|| relative.rsplit('/').nth(2)),
    );
    let mut events = Events::default();
    let mut first = common.clone();
    first["kind"] = "session".into();
    first["id"] = "session".into();
    first["time"] = time(&header["startTime"])?.into();
    events.rows.push(first);

    let mut message = |row: &Value| -> io::Result<()> {
        if !row.is_object() {
            return Err(InvalidData.into());
        }
        if row["type"] != "gemini" && row["type"] != "error" {
            return Ok(());
        }
        let key = label(&row["id"]).ok_or(InvalidData)?;
        let stamp = time(&row["timestamp"])?;
        let error = row["type"] == "error";
        let tokens = &row["tokens"];
        let input = count(&tokens["input"]);
        let output = count(&tokens["output"])
            .map(|n| ((n + count(&tokens["thoughts"]).unwrap_or(0)) as f64) as u64);
        let cache = count(&tokens["cached"]);
        let total = count(&tokens["total"]);
        if !error && [input, output, cache, total].iter().all(Option::is_none) {
            return Ok(());
        }
        let kind = if error { "error" } else { "usage" };
        let id = format!("{kind}:{key}");
        let slot = events.slot(id.clone());
        let mut event = common.clone();
        event["kind"] = kind.into();
        event["id"] = id.into();
        event["time"] = stamp.into();
        put(&mut event, "model", label(&row["model"]));
        if !error {
            event["request"] = key.into();
            event["metering"] = "输入含缓存，输出含已报告的思考量，总量取原始记录".into();
            put(&mut event, "input", input);
            put(&mut event, "output", output);
            put(&mut event, "cacheRead", cache);
            put(&mut event, "total", total);
            if !slot.is_null() {
                let changed = ["input", "output", "cacheRead", "total"]
                    .iter()
                    .any(|&k| slot[k] != event[k]);
                event["revision"] =
                    (slot["revision"].as_u64().unwrap_or(0) + u64::from(changed)).into();
            }
        }
        *slot = event;
        Ok(())
    };
    for row in header["messages"].as_array().into_iter().flatten() {
        message(row)?;
    }
    if log {
        for row in rows {
            let row = row?;
            if row["$rewindTo"].is_string() || row["$patch"].is_object() {
                continue;
            }
            if row["id"].is_string() || row.get("type").is_some() {
                message(&row)?;
                continue;
            }
            let metadata = if row["$set"].is_object() {
                &row["$set"]
            } else if row["sessionId"] == session && row["projectHash"].is_string() {
                &row
            } else {
                continue;
            };
            for row in metadata["messages"].as_array().into_iter().flatten() {
                message(row)?;
            }
        }
    }
    Ok(events.rows)
}

fn basename(path: &str) -> &str {
    let path = if path.as_bytes().get(1) == Some(&b':') && path.as_bytes()[0].is_ascii_alphabetic()
    {
        &path[2..]
    } else {
        path
    };
    path.trim_end_matches(['/', '\\'])
        .rsplit(['/', '\\'])
        .next()
        .unwrap_or_default()
}

fn dsh(text: &str, version: u64) -> io::Result<Vec<Value>> {
    let mut rows = records(text);
    let header = rows.next().ok_or(Unsupported)??;
    let session = label(&header["id"]).ok_or(Unsupported)?;
    if header["type"] != "session" || count(&header["version"]) != Some(version) || version > 4 {
        return Err(Unsupported.into());
    }
    let origin = if header["origin"] == "subagent" {
        "child"
    } else {
        "main"
    };
    let mut common = json!({"session":session,"origin":origin,"entry":"CLI"});
    put(&mut common, "parent", label(&header["parentSession"]));
    put(&mut common, "project", header["cwd"].as_str().map(basename));
    let mut first = common.clone();
    first["kind"] = "session".into();
    first["id"] = "session".into();
    first["time"] = time(&header["createdAt"])?.into();
    let mut events = Events::default();
    events.rows.push(first);
    let mut attempts = HashMap::new();
    let legacy = version < 2;
    let cut = if legacy && header.get("seedLength").is_some() {
        count(&header["seedLength"]).ok_or(InvalidData)?
    } else {
        0
    };
    let mut seeded = !legacy && header["isSeeded"] == true;
    for row in rows {
        let row = row?;
        let ty = row["type"].as_str().unwrap_or_default();
        if legacy && matches!(ty, "text-chunks" | "reasoning-chunks" | "tool-call-chunks") {
            continue;
        }
        let seq = count(&row["seq"]).ok_or(InvalidData)?;
        let data = &row["data"];
        if !data.is_object() {
            return Err(InvalidData.into());
        }
        if seq < cut {
            continue;
        }
        if !legacy && ty == "session/end-seed" && data["inherited"] == true {
            events.rows.truncate(1);
            events.index.clear();
            attempts.clear();
            seeded = false;
            continue;
        }
        if seeded {
            continue;
        }
        if ty == "turn/end" && data["reason"].is_object() {
            let kind = match data["reason"]["kind"].as_str() {
                Some("blocked") => "waiting",
                Some("error") => "failed",
                Some("completed") => "completed",
                Some("aborted" | "interrupted") => "exited",
                _ => "unknown",
            };
            let id = format!("turn:{seq}");
            let event = events.slot(id.clone());
            *event = common.clone();
            event["kind"] = kind.into();
            event["id"] = id.into();
            event["time"] = time(&row["time"])?.into();
            event["stateOrder"] = seq.into();
            continue;
        }
        if ty == "tool/result" && data["message"].is_object() {
            let id = format!("tool:{seq}");
            let event = events.slot(id.clone());
            *event = common.clone();
            let failed = data["message"]["isError"] == true;
            event["kind"] = if failed { "tool_error" } else { "tool" }.into();
            event["errorClass"] = if failed { "工具".into() } else { Value::Null };
            event["id"] = id.into();
            event["time"] = time(&row["time"])?.into();
            continue;
        }
        let step = count(&data["turn"]).zip(count(&data["step"]));
        let attempt = step.map(|k| attempts.get(&k).copied().unwrap_or(1u64));
        if ty == "llm/retry-started" {
            if let Some((k, n)) = step.zip(attempt) {
                attempts.insert(k, n + 1);
            }
            continue;
        }
        let chunk =
            legacy && step.is_some() && ty == "assistant/chunk" && data["chunk"]["type"] == "usage";
        if !chunk
            && !matches!(
                ty,
                "assistant/attempt" | "assistant/message" | "compaction/summary"
            )
        {
            continue;
        }
        let mut base = common.clone();
        base["time"] = time(&row["time"])?.into();
        let source = &data["message"]["source"];
        let source = if source.is_object() { source } else { data };
        let compact = ty == "compaction/summary";
        put(&mut base, "model", label(&source["model"]));
        put(&mut base, "provider", label(&source["provider"]));
        if compact {
            let id = format!("compaction:{seq}");
            let marker = events.slot(id.clone());
            *marker = base.clone();
            marker["kind"] = "compaction".into();
            marker["id"] = id.into();
        }
        if let Some((turn, step)) = step {
            base["request"] = if compact {
                format!("compaction:{seq}:{turn}:{step}")
            } else {
                format!("{turn}:{step}")
            }
            .into();
        }
        put(&mut base, "attempt", attempt);
        let mut usage = if chunk {
            &data["chunk"]["usage"]
        } else {
            &data["usage"]
        };
        for item in data["stream"].as_array().into_iter().flatten() {
            if item["type"] != "chunk" {
                continue;
            }
            let part = &item["chunk"];
            if part["type"] == "usage" && data.get("usage").is_none() {
                usage = &part["usage"];
            }
            if part["type"] == "finish" && part["reason"]["kind"] == "error" {
                let class = match part["reason"]["failure"]["status"].as_f64() {
                    Some(429.0) => Some("限流"),
                    Some(401.0 | 403.0) => Some("认证"),
                    Some(status) if status >= 500.0 => Some("服务"),
                    _ => None,
                };
                let id = format!("error:{seq}");
                let event = events.slot(id.clone());
                *event = base.clone();
                event["id"] = id.into();
                event["kind"] = "error".into();
                put(event, "errorClass", class);
            }
        }
        let input = count(&usage["inputTokens"]);
        let output = count(&usage["outputTokens"]);
        let read = count(&usage["cacheReadTokens"]);
        let write = count(&usage["cacheWriteTokens"]);
        if [input, output, read, write].iter().all(Option::is_none) {
            continue;
        }
        let total = input.zip(output).map(|(i, o)| {
            (i as f64 + o as f64 + read.unwrap_or(0) as f64 + write.unwrap_or(0) as f64) as u64
        });
        if chunk && total.unwrap_or(0) == 0 {
            continue;
        }
        let id = format!("usage:{seq}");
        let key = match step.zip(attempt) {
            Some(((turn, step), n)) if !compact => format!("usage:{turn}:{step}:{n}"),
            _ => id.clone(),
        };
        let slot = events.slot(key);
        if !slot.is_null() && slot["id"] != id {
            let mut replaces = slot["replaces"].take();
            if let Some(ids) = replaces.as_array_mut() {
                ids.push(slot["id"].take());
            } else {
                replaces = Value::Array(vec![slot["id"].take()]);
            }
            base["replaces"] = replaces;
        }
        base["id"] = id.into();
        base["kind"] = "usage".into();
        base["metering"] = "输入不含缓存，缓存读写另计".into();
        put(&mut base, "input", input);
        put(&mut base, "output", output);
        put(&mut base, "cacheRead", read);
        put(&mut base, "cacheWrite", write);
        put(&mut base, "total", total);
        *slot = base;
    }
    Ok(events.rows)
}

fn modified(session: &str, stamp: i64) -> Value {
    json!({"session":session,"time":stamp,"kind":"session","id":format!("modified:{stamp}")})
}

// serde_json::Value sorts object keys by default. Visit the metadata map directly
// to keep conversations in their on-disk order, including after duplicate keys.
#[derive(Default, Deserialize)]
struct Metadata {
    #[serde(default, deserialize_with = "conversations")]
    conversations: Option<Events>,
}
fn conversations<'de, D: serde::Deserializer<'de>>(d: D) -> Result<Option<Events>, D::Error> {
    struct Conversations;
    impl<'de> Visitor<'de> for Conversations {
        type Value = Events;
        fn expecting(&self, f: &mut fmt::Formatter) -> fmt::Result {
            f.write_str("conversation metadata")
        }
        fn visit_map<M: MapAccess<'de>>(self, mut map: M) -> Result<Events, M::Error> {
            let mut events = Events::default();
            while let Some((session, meta)) = map.next_entry::<String, Value>()? {
                if !CONVERSATION.is_match(&session) {
                    continue;
                }
                let slot = events.slot(session.clone());
                *slot = if meta.is_object() && meta["is_internal"] != true {
                    modified(
                        &session,
                        time(&meta["last_modified_time"]).map_err(serde::de::Error::custom)?,
                    )
                } else {
                    Value::Null
                };
            }
            Ok(events)
        }
    }
    d.deserialize_map(Conversations).map(Some)
}

fn antigravity(text: &str) -> io::Result<Vec<Value>> {
    let metadata = match serde_json::from_str::<Metadata>(text) {
        Ok(m) if text.trim_start().starts_with('{') => m,
        _ => {
            let row = parse(text)?;
            if !row["conversations"].is_object() {
                return Err(Unsupported.into());
            }
            return Err(InvalidData.into());
        }
    };
    let mut rows = metadata.conversations.ok_or(Unsupported)?.rows;
    rows.retain(|r| !r.is_null());
    Ok(rows)
}

fn generation(name: &str) -> Option<u64> {
    let stem = name
        .strip_suffix(".zstd")
        .unwrap_or(name)
        .strip_suffix(".jsonl")?;
    if stem == "session" {
        return Some(0);
    }
    let version = stem.strip_prefix("session.v")?;
    if version.is_empty()
        || version.starts_with('0')
        || !version.bytes().all(|b| b.is_ascii_digit())
    {
        return None;
    }
    Some(version.parse().unwrap_or(u64::MAX))
}

fn batch(next: Option<u64>, events: Vec<Value>) -> Value {
    let mut result = json!({});
    put(&mut result, "next", next);
    result["events"] = Value::Array(events);
    result
}

pub(crate) fn read(input: &Value) -> io::Result<Value> {
    let relative = input["relative"].as_str().ok_or(Unsupported)?;
    if relative.contains(['\\', ':']) || relative.split('/').any(|s| matches!(s, "" | "." | "..")) {
        return Err(Unsupported.into());
    }
    let size = input["size"].as_u64();
    let tool = input["tool"].as_str().ok_or(Unsupported)?;
    let version = match tool {
        "cursor" => {
            let captures = CURSOR.captures(relative).ok_or(Unsupported)?;
            let mut event = modified(&captures[4], time(&input["modified"])?);
            put(&mut event, "project", captures.get(1).map(|m| m.as_str()));
            let child = captures.get(3).is_some();
            event["origin"] = if child { "child" } else { "main" }.into();
            if child {
                event["parent"] = (&captures[2]).into();
            }
            return Ok(batch(size, vec![event]));
        }
        "gemini" if GEMINI.is_match(relative) => None,
        "antigravity"
            if matches!(
                relative,
                "conversation_metadata.json" | "cache/conversation_metadata.json"
            ) =>
        {
            None
        }
        "dsh" => Some(generation(basename(relative)).ok_or(Unsupported)?),
        _ => return Err(Unsupported.into()),
    };
    let file = Path::new(input["file"].as_str().ok_or(WouldBlock)?);
    let packed = relative.ends_with(".zstd");
    if packed && size.is_some_and(|s| s > ARCHIVE_LIMIT) {
        return Err(InvalidData.into());
    }
    if let Some(version) = version {
        for entry in fs::read_dir(file.parent().ok_or(WouldBlock)?).map_err(|_| WouldBlock)? {
            let name = entry.map_err(|_| WouldBlock)?.file_name();
            if name
                .to_str()
                .and_then(generation)
                .is_some_and(|v| v > version)
            {
                return Ok(batch(Some(0), Vec::new()));
            }
        }
    }
    let (next, bytes) = if packed {
        let len = fs::metadata(file).map_err(|_| WouldBlock)?.len();
        if size.is_some_and(|s| s != len) {
            return Err(WouldBlock.into());
        }
        if len > ARCHIVE_LIMIT {
            return Err(InvalidData.into());
        }
        let bytes = unpack(file, relative, ARCHIVE_LIMIT).map_err(|e| match e.kind() {
            InvalidData | io::ErrorKind::FileTooLarge => InvalidData,
            _ => WouldBlock,
        })?;
        (len, bytes)
    } else {
        let bytes = fs::read(file).map_err(|_| WouldBlock)?;
        let len = bytes.len() as u64;
        if size.is_some_and(|s| s != len) {
            return Err(WouldBlock.into());
        }
        (len, bytes)
    };
    let text = String::from_utf8_lossy(&bytes);
    let events = match version {
        Some(v) => dsh(&text, v)?,
        None if tool == "gemini" => gemini(&text, relative)?,
        None => antigravity(&text)?,
    };
    Ok(batch(Some(next), events))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn cursor_child_never_needs_transcript_contents() {
        let session = "a0000000-1111-2222-3333-444444444444";
        let parent = "b0000000-1111-2222-3333-444444444444";
        let relative = format!("prefix/project/agent-transcripts/{parent}/subagents/{session}.txt");
        let result =
            read(&json!({"tool":"cursor","relative":relative,"modified":42.75,"size":10})).unwrap();
        assert_eq!(
            result,
            json!({"next":10,"events":[{"session":session,"project":"project","parent":parent,"origin":"child","kind":"session","time":42,"id":"modified:42"}]})
        );
    }

    #[test]
    fn checkpoints_keep_revisions_and_missing_measures() {
        let rows = gemini(
            r#"{"sessionId":"s","startTime":1}
{"$set":{"messages":[{"id":"m","type":"gemini","timestamp":2,"tokens":{"cached":0}}]}}
{"id":"m","type":"gemini","timestamp":3,"tokens":{"cached":0}}
{"id":"m","type":"gemini","timestamp":4,"tokens":{"output":2,"thoughts":1}}
{"$rewindTo":"m"}"#,
            "p/chats/session-a.jsonl",
        )
        .unwrap();
        assert_eq!(rows[1]["revision"], 1);
        assert_eq!(rows[1]["output"], 3);
        assert!(rows[1].get("cacheRead").is_none());
    }

    #[test]
    fn dsh_owned_summaries_are_unmetered_even_when_usage_is_present() {
        let rows = dsh(r#"{"type":"session","id":"s","version":4,"createdAt":1,"isSeeded":true}
{"seq":0,"type":"compaction/summary","time":2,"data":{}}
{"seq":1,"type":"session/end-seed","data":{"inherited":true}}
{"seq":2,"type":"compaction/summary","time":3,"data":{"summary":"PRIVATE"}}
{"seq":3,"type":"compaction/summary","time":4,"data":{"turn":1,"step":2,"model":"m","usage":{"inputTokens":3,"outputTokens":1}}}"#, 4).unwrap();
        assert_eq!(rows.len(), 4);
        assert_eq!(rows[1], json!({"session":"s","origin":"main","entry":"CLI","kind":"compaction","id":"compaction:2","time":3}));
        assert_eq!(rows[2], json!({"session":"s","origin":"main","entry":"CLI","kind":"compaction","id":"compaction:3","time":4,"model":"m"}));
        assert_eq!(rows[3]["request"], "compaction:3:1:2");
        assert_eq!(rows[3]["total"], 4);
    }

    #[test]
    fn dsh_replacements_preserve_stream_errors_and_null_tool_class() {
        let rows = dsh(r#"{"type":"session","id":"s","version":4,"createdAt":1}
{"seq":1,"type":"assistant/attempt","time":2,"data":{"turn":1,"step":2,"stream":[{"type":"chunk","chunk":{"type":"finish","reason":{"kind":"error","failure":{"status":429}}}}],"usage":{"inputTokens":2}}}
{"seq":2,"type":"assistant/message","time":3,"data":{"turn":1,"step":2,"usage":{"inputTokens":3}}}
{"seq":3,"type":"assistant/message","time":4,"data":{"turn":1,"step":2,"usage":{"inputTokens":4}}}
{"seq":4,"type":"tool/result","time":5,"data":{"message":{}}}"#,4).unwrap();
        assert_eq!(rows[1]["errorClass"], "限流");
        assert_eq!(rows[2]["replaces"], json!(["usage:1", "usage:2"]));
        assert!(rows[2].get("total").is_none());
        assert_eq!(rows[3].get("errorClass"), Some(&Value::Null));
    }

    #[test]
    fn antigravity_keeps_input_order() {
        let rows = antigravity(r#"{"conversations":{"b0000000-1111-2222-3333-444444444444":{"last_modified_time":2},"a0000000-1111-2222-3333-444444444444":{"last_modified_time":1}}}"#).unwrap();
        assert_eq!(rows[0]["time"], 2);
        assert_eq!(rows[1]["time"], 1);
    }
}
