mod assistant;
mod counters;
mod decode;

use crate::{
    count,
    desktop::{datetime, file_id, parse_row},
    label,
};
use regex::Regex;
use serde_json::{json, Value};
use sha2::{Digest, Sha256};
use std::{
    collections::{HashMap, HashSet, VecDeque},
    fs::File,
    io::{self, ErrorKind, Read, Seek, SeekFrom},
    sync::{LazyLock, Mutex},
    time::{SystemTime, UNIX_EPOCH},
};

const BAD: ErrorKind = ErrorKind::InvalidData;
const UNSUPPORTED: ErrorKind = ErrorKind::Unsupported;
const MAX_LINE: usize = 64 * 1024 * 1024;

fn matches(tool: &str, relative: &str) -> bool {
    static EXCLUDE: LazyLock<Regex> = LazyLock::new(|| {
        Regex::new(r"(?i)(?:^|[._-])(?:auth|oauth|credentials?|api[_-]?keys?|secrets?|tokens?|settings|config|history|debug|telemetry|cookies?)(?:[._-]|$)").unwrap()
    });
    let lower = relative.to_ascii_lowercase();
    matches!(tool, "codex" | "claude" | "pi" | "omp")
        && !(tool == "omp"
            && matches!(
                lower.rsplit('/').next(),
                Some("changes.jsonl" | "changes.jsonl.gz")
            ))
        && (lower.ends_with(".jsonl")
            || lower.ends_with(".jsonl.gz")
            || (tool == "codex" && lower.ends_with(".jsonl.zst")))
        && relative.split('/').all(|part| {
            !part.is_empty()
                && !part.starts_with('.')
                && !part.contains(['\\', ':'])
                && !EXCLUDE.is_match(part)
        })
}

fn first<const N: usize>(values: [&Value; N]) -> &Value {
    values
        .into_iter()
        .find(|v| !v.is_null())
        .unwrap_or(&Value::Null)
}
fn nonempty(value: &Value) -> bool {
    value.as_object().is_some_and(|m| !m.is_empty())
}
fn truthy(value: &Value) -> bool {
    match value {
        Value::Null => false,
        Value::Bool(b) => *b,
        Value::String(s) => !s.is_empty(),
        Value::Number(n) => n.as_f64() != Some(0.0),
        _ => true,
    }
}
fn put(event: &mut Value, key: &str, value: Option<impl Into<Value>>) {
    if let Some(v) = value {
        event[key] = v.into();
    }
}

#[derive(Clone, Default)]
struct State {
    next: u64,
    session: String,
    parent: Option<String>,
    origin: &'static str,
    project: Option<String>,
    provider: Option<String>,
    model: Option<String>,
    entry: Option<String>,
    start: Option<i64>,
    forked_at: Option<String>,
    embedded: bool,
    inherited_turn: bool,
    questions: HashSet<String>,
    counters: counters::Counters,
}

// Keep only numeric measurements and identifiers for late Claude corrections.
#[derive(Clone)]
struct Pending {
    time: i64,
    request: Option<String>,
    input: Option<u64>,
    output: Option<u64>,
    read: Option<u64>,
    write: Option<u64>,
    long: Option<u64>,
    amount: Option<f64>,
}
impl Pending {
    fn from_event(e: &Value) -> Self {
        Self {
            time: e["time"].as_i64().unwrap(),
            request: e["request"].as_str().map(str::to_owned),
            input: count(&e["input"]),
            output: count(&e["output"]),
            read: count(&e["cacheRead"]),
            write: count(&e["cacheWrite"]),
            long: count(&e["cacheWriteLong"]),
            amount: e["amount"].as_f64(),
        }
    }
    fn merge(&mut self, e: &mut Value) -> bool {
        if e["kind"] != "usage"
            || self
                .request
                .as_deref()
                .zip(e["request"].as_str())
                .is_some_and(|(a, b)| a != b)
        {
            return false;
        }
        let price = self.amount.is_none() && e["amount"].is_number();
        let write = count(&e["cacheWrite"]);
        let long = count(&e["cacheWriteLong"]);
        let cache = write.is_some()
            && (self.write.is_none()
                || (self.write == write && self.long.is_none() && long.is_some()))
            && e["time"] == self.time
            && self.input == count(&e["input"])
            && self.output == count(&e["output"])
            && self.read == count(&e["cacheRead"]);
        if !price && !cache {
            return false;
        }
        if cache {
            self.write = write;
            self.long = long;
        }
        if let Some(amount) = self.amount {
            decode::price(e, amount);
        } else {
            self.amount = e["amount"].as_f64();
        }
        true
    }
}

type Seen = HashMap<String, Option<Pending>>;
struct Cursor {
    key: [u8; 32],
    anchor: String,
    state: State,
    recent: VecDeque<(String, Option<Pending>)>,
}
static CURSORS: Mutex<VecDeque<Cursor>> = Mutex::new(VecDeque::new());

// Keep a single serialized buffer instead of a tree of maps per event. The
// complete result only reaches the caller after the file checks succeed.
struct Events(Vec<u8>);
impl Default for Events {
    fn default() -> Self {
        Self(br#"{"events":["#.to_vec())
    }
}
impl Events {
    fn push(&mut self, event: &impl serde::Serialize) -> io::Result<()> {
        if self.0.last() != Some(&b'[') {
            self.0.push(b',');
        }
        serde_json::to_writer(&mut self.0, event)?;
        Ok(())
    }
    fn finish(mut self, metadata: Value) -> io::Result<Vec<u8>> {
        self.0.push(b']');
        for (key, value) in metadata.as_object().ok_or(BAD)? {
            self.0.push(b',');
            serde_json::to_writer(&mut self.0, key)?;
            self.0.push(b':');
            serde_json::to_writer(&mut self.0, value)?;
        }
        self.0.push(b'}');
        Ok(self.0)
    }
    #[cfg(test)]
    fn rows(self) -> Value {
        let mut batch: Value = serde_json::from_slice(&self.finish(json!({})).unwrap()).unwrap();
        batch["events"].take()
    }
}

#[derive(Default)]
struct Batch<'a> {
    tool: &'a str,
    relative: &'a str,
    offset: u64,
    check_parent: bool,
    state: State,
    legacy: Option<State>,
    replay: Option<Vec<Value>>,
    events: Events,
    quotas: Vec<Value>,
    seen: Seen,
    recent: VecDeque<String>,
    records: bool,
    pending: Vec<u8>,
}

fn order(event: &mut Value, position: u64) {
    if matches!(
        event["kind"].as_str(),
        Some("active" | "waiting" | "completed" | "failed" | "exited")
    ) {
        event["stateOrder"] = (position + 1).into();
    }
}

impl Batch<'_> {
    fn consume(&mut self, line: &[u8], tail: bool) -> io::Result<()> {
        let position = self.state.next;
        let raw = String::from_utf8_lossy(line);
        let raw = raw.trim_matches(|c: char| c.is_whitespace() || c == '\u{feff}');
        if raw.is_empty() {
            self.state.next += line.len() as u64;
            return Ok(());
        }
        if self.measurement(raw)? {
            self.state.next += line.len() as u64;
            self.records = true;
            return Ok(());
        }
        let row = match parse_row(raw) {
            Some(r) => r,
            None if tail => return Ok(()),
            None => return Err(BAD.into()),
        };
        self.state.next += line.len() as u64;
        self.records = true;
        let header = self.tool == "codex" && row["type"] == "session_meta";
        let embedded = header
            && self
                .state
                .parent
                .as_deref()
                .is_some_and(|id| !id.is_empty() && row["payload"]["id"] == id);
        if header {
            self.legacy = None;
            if embedded && self.check_parent && self.replay.is_none() {
                self.legacy = Some(State::default());
                self.replay = Some(Vec::new());
            }
        }
        // Compactions never existed in the parent records eligible for legacy cleanup.
        if let Some(legacy) = self.legacy.as_mut().filter(|_| row["type"] != "compacted") {
            for mut event in legacy.decode(self.tool, self.relative, &row, position, None)? {
                order(&mut event, position);
                self.replay.as_mut().unwrap().push(event);
            }
        }
        if embedded {
            self.state.embedded = true;
            return Ok(());
        }
        let collect = (position >= self.offset).then_some(&mut self.quotas);
        for mut event in self
            .state
            .decode(self.tool, self.relative, &row, position, collect)?
        {
            order(&mut event, position);
            if event["time"].as_i64().is_none() {
                return Err(BAD.into());
            }
            let key = format!("{}\0{}", self.state.session, event["id"].as_str().unwrap());
            if let Some(prior) = self.seen.get_mut(&key) {
                let Some(pending) = prior else { continue };
                if !pending.merge(&mut event) {
                    continue;
                }
            } else {
                let fragment = self.tool == "claude"
                    && matches!(event["kind"].as_str(), Some("unknown" | "usage"));
                if !fragment || !event["total"].is_null() {
                    if self.tool == "claude" || event["kind"] == "compaction" {
                        if self.recent.len() == 64 {
                            self.recent.pop_front();
                        }
                        self.recent.push_back(key.clone());
                    }
                    self.seen
                        .insert(key, fragment.then(|| Pending::from_event(&event)));
                }
            }
            if position >= self.offset {
                self.events.push(&event)?;
            }
        }
        Ok(())
    }

    fn scan(&mut self, chunk: &[u8]) -> io::Result<()> {
        for piece in chunk.split_inclusive(|b| *b == b'\n') {
            let complete = piece.last() == Some(&b'\n');
            if self.pending.len() + piece.len() > MAX_LINE + usize::from(complete) {
                return Err(BAD.into());
            }
            if self.pending.is_empty() && complete {
                self.consume(piece, false)?;
            } else {
                self.pending.extend_from_slice(piece);
                if complete {
                    let mut line = std::mem::take(&mut self.pending);
                    self.consume(&line, false)?;
                    line.clear();
                    self.pending = line;
                }
            }
        }
        Ok(())
    }
    fn finish(&mut self, compressed: bool) -> io::Result<()> {
        if !self.pending.is_empty() {
            let line = std::mem::take(&mut self.pending);
            self.consume(&line, !compressed)?;
        }
        if self.records && self.state.session.is_empty() {
            return Err(UNSUPPORTED.into());
        }
        Ok(())
    }
}

fn anchor(file: &mut File, end: u64, decoded: &[u8]) -> io::Result<String> {
    let mut buf = [0; 4096];
    let n = end.min(4096) as usize;
    file.seek(SeekFrom::Start(end - n as u64))?;
    file.read_exact(&mut buf[..n])?;
    if !buf[..n].ends_with(decoded) {
        return Err(BAD.into());
    }
    Ok(format!("{:x}", Sha256::digest(&buf[..n])))
}

fn cursor_key(tool: &str, path: &str) -> [u8; 32] {
    Sha256::new()
        .chain_update(tool)
        .chain_update(b":")
        .chain_update(path)
        .finalize()
        .into()
}

// A small tail can require replaying the entire prefix after restart or eviction.
// This is only a scheduling hint. The reader still checks the actual file anchor.
pub(super) fn cold_resume(input: &Value) -> bool {
    let offset = count(&input["offset"]).unwrap_or_default();
    if offset < 512 * 1024 {
        return false;
    }
    let Some(anchor) = input["previousAnchor"].as_str() else {
        return true;
    };
    let key = cursor_key(
        input["tool"].as_str().unwrap_or_default(),
        input["file"].as_str().unwrap_or_default(),
    );
    !CURSORS
        .lock()
        .unwrap_or_else(|e| e.into_inner())
        .iter()
        .any(|c| c.key == key && c.state.next == offset && c.anchor == anchor)
}

fn read_inner(input: &Value) -> io::Result<Vec<u8>> {
    let tool = input["tool"].as_str().ok_or(UNSUPPORTED)?;
    let relative = input["relative"].as_str().ok_or(UNSUPPORTED)?;
    if !matches(tool, relative) {
        return Err(UNSUPPORTED.into());
    }
    let offset = count(&input["offset"]).unwrap_or(0);
    let explicit = count(&input["size"]);
    if explicit == Some(offset) {
        return Events::default().finish(json!({"next":offset}));
    }
    let path = input["file"].as_str().ok_or(BAD)?;
    let mut file = File::open(path)?;
    let before = file.metadata()?;
    let size = explicit.unwrap_or(before.len());
    // Never associate a replacement file with the checkpoint from the directory walk.
    if let Some(expected) = input["logInfo"]["ino"].as_f64() {
        if file_id(&file)? as f64 != expected || before.len() < size {
            return Err(BAD.into());
        }
    }
    if offset == size {
        return Events::default().finish(json!({"next":offset}));
    }
    let mut batch = Batch {
        tool,
        relative,
        offset,
        check_parent: input["checkParentReplay"] == true,
        ..Batch::default()
    };
    let mut result = json!({});
    let lower = relative.to_ascii_lowercase();
    if lower.ends_with(".gz") || lower.ends_with(".zst") {
        if lower.ends_with(".zst") && size > 512 * 1024 * 1024 {
            return Err(BAD.into());
        }
        crate::source::decode(file.take(size), relative, |chunk| batch.scan(chunk))?;
        batch.finish(true)?;
        result["next"] = size.into();
    } else {
        let key = cursor_key(tool, path);
        let previous = input["previousAnchor"].as_str();
        if offset > 0 && offset <= size {
            let observed = anchor(&mut file, offset, &[])?;
            if previous.is_some_and(|s| s != observed) {
                return Err(BAD.into());
            }
            let mut cursors = CURSORS.lock().unwrap_or_else(|e| e.into_inner());
            if let Some(index) = cursors
                .iter()
                .position(|c| c.key == key && c.state.next == offset && c.anchor == observed)
            {
                let cursor = cursors.remove(index).unwrap();
                batch.state = cursor.state;
                for (id, usage) in cursor.recent {
                    batch.recent.push_back(id.clone());
                    batch.seen.insert(id, usage);
                }
            }
        }
        let resumed = batch.state.next;
        file.seek(SeekFrom::Start(resumed))?;
        let mut position = resumed;
        let mut base = resumed;
        let mut block = vec![0; (size - resumed).min(512 * 1024) as usize];
        while position < size {
            base = position;
            let n = block.len().min((size - position) as usize);
            let n = file.read(&mut block[..n])?;
            if n == 0 {
                return Err(BAD.into());
            }
            batch.scan(&block[..n])?;
            position += n as u64;
        }
        batch.finish(false)?;
        let next = batch.state.next;
        let start = next.saturating_sub(4096);
        let end = next.saturating_sub(base) as usize;
        let digest = if next == 0 {
            None
        } else if start >= base {
            Some(format!(
                "{:x}",
                Sha256::digest(&block[(start - base) as usize..end])
            ))
        } else {
            Some(anchor(&mut file, next, &block[..end])?)
        };
        let after = file.metadata()?;
        if after.len() < before.len()
            || (after.len() == before.len() && before.modified()? != after.modified()?)
        {
            return Err(BAD.into());
        }
        if after.len() > before.len() {
            if start < base && base != resumed {
                return Err(BAD.into());
            }
            if let Some(old) = previous {
                if old != anchor(&mut file, offset, &[])? {
                    return Err(BAD.into());
                }
            }
            if let Some(new) = &digest {
                if *new != anchor(&mut file, next, &[])? {
                    return Err(BAD.into());
                }
            }
        }
        if let Some(anchor) = digest {
            result["anchor"] = anchor.clone().into();
            let recent = batch
                .recent
                .into_iter()
                .map(|id| {
                    let value = batch.seen.remove(&id).unwrap();
                    (id, value)
                })
                .collect();
            let mut cursors = CURSORS.lock().unwrap_or_else(|e| e.into_inner());
            cursors.retain(|c| c.key != key);
            if cursors.len() >= 256 {
                cursors.pop_front();
            }
            cursors.push_back(Cursor {
                key,
                anchor,
                state: batch.state,
                recent,
            });
        }
        result["next"] = next.into();
    }
    if let Some(replay) = batch.replay {
        result["parentReplay"] = Value::Array(replay);
    }
    if !batch.quotas.is_empty() {
        result["quotas"] = Value::Array(batch.quotas);
    }
    batch.events.finish(result)
}

pub(crate) fn read(input: &Value) -> io::Result<Vec<u8>> {
    read_inner(input).map_err(|error| match error.kind() {
        #[cfg(windows)]
        _ if matches!(error.raw_os_error(), Some(32 | 33)) => ErrorKind::WouldBlock.into(),
        ErrorKind::PermissionDenied
        | ErrorKind::NotFound
        | ErrorKind::WouldBlock
        | ErrorKind::ResourceBusy => ErrorKind::WouldBlock.into(),
        UNSUPPORTED => UNSUPPORTED.into(),
        _ => BAD.into(),
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn borrowed_measurements_match_metadata_and_leave_questions_to_the_state_machine() {
        for tool in ["pi", "omp"] {
            let mut batch = Batch {
                tool,
                relative: "log.jsonl",
                ..Batch::default()
            };
            batch.scan(br#"{"type":"session","timestamp":1,"id":"s","cwd":"project","model_provider":"test"}
{"type":"message","timestamp":2,"id":"x","message":{"role":"assistant","model":"m","content":"private","usage":{"input":0,"output":2,"cacheRead":4,"cacheWrite":1,"cost":{"total":0.125}}}}
{"type":"message","timestamp":3,"id":"x","message":{"role":"assistant","usage":{"input":50,"output":20}}}
{"type":"message","timestamp":4,"id":"q","message":{"role":"assistant","content":[{"type":"toolCall","name":"ask","id":"a"}],"usage":{"input":1,"output":2}}}
"#).unwrap();
            let events = batch.events.rows();
            assert_eq!(
                events[1],
                json!({"session":"s","origin":"main","project":"project","provider":"test","kind":"usage","time":2,"id":"x","input":0,"output":2,"cacheRead":4,"cacheWrite":1,"total":7,"amount":0.125,"amountType":"estimated","currency":"USD","model":"m","metering":"输入、输出、缓存读写分列"})
            );
            assert_eq!(events[2]["id"], "q");
            assert_eq!(events[3]["kind"], "waiting");
        }
    }

    #[test]
    fn compaction_does_not_replace_billed_messages_or_copy_summaries() {
        for tool in ["pi", "omp", "claude"] {
            let mut batch = Batch {
                tool,
                relative: "log.jsonl",
                ..Batch::default()
            };
            if tool == "claude" {
                batch.scan(br#"{"sessionId":"s","type":"assistant","timestamp":1,"cwd":"work","message":{"id":"a","usage":{"input_tokens":1,"output_tokens":2}}}
{"sessionId":"s","type":"system","timestamp":2,"uuid":"a","subtype":"compact_boundary","content":"private","costUSD":42}
{"sessionId":"s","type":"system","timestamp":2,"uuid":"a","subtype":"compact_boundary"}
"#).unwrap();
            } else {
                batch.scan(br#"{"type":"session","timestamp":1,"id":"s","cwd":"work","forkedAt":"fork"}
{"type":"compaction","id":"fork","timestamp":2}
{"type":"model_usage","id":"a","timestamp":1,"usage":{"input":1,"output":2}}
{"type":"compaction","id":"a","timestamp":2,"tokensBefore":123,"summary":"private","usage":{"totalTokens":999}}
{"type":"compaction","id":"a","timestamp":2}
"#).unwrap();
            }
            batch.finish(false).unwrap();
            let events = batch.events.rows();
            let rows = events.as_array().unwrap();
            let index = usize::from(tool != "claude");
            assert_eq!(rows.len(), index + 2);
            assert_eq!(rows[index]["total"], 3);
            assert_eq!(
                rows[index + 1],
                json!({"session":"s","origin":"main","project":"work",
                    "kind":"compaction","time":2,"id":"compaction:id:a"})
            );
        }
    }

    #[test]
    fn embedded_parent_has_separate_replay_and_seeds_child_delta() {
        let mut batch = Batch {
            tool: "codex",
            relative: "fork.jsonl",
            check_parent: true,
            ..Batch::default()
        };
        let prefix=br#"{"type":"session_meta","timestamp":2000,"payload":{"id":"child","forked_from_id":"parent"}}
{"type":"session_meta","timestamp":1000,"payload":{"id":"parent"}}
{"type":"compacted","timestamp":2001,"payload":{"message":"private"}}
{"type":"event_msg","timestamp":2000,"payload":{"type":"task_started","started_at":1}}
{"type":"compacted","timestamp":2003,"payload":{"message":"private"}}
{"type":"event_msg","timestamp":2001,"payload":{"type":"token_count","info":{"total_token_usage":{"total_tokens":15}}}}
"#;
        batch.offset = prefix.len() as u64;
        batch.scan(prefix).unwrap();
        batch.scan(br#"{"type":"event_msg","timestamp":2002,"payload":{"type":"task_started","started_at":2}}
{"type":"compacted","timestamp":2003,"payload":{"message":"private","replacement_history":[{"content":"private"}]}}
{"type":"event_msg","timestamp":2003,"payload":{"type":"context_compacted"}}
{"type":"response_item","timestamp":2003,"payload":{"type":"compaction"}}
{"type":"compacted","timestamp":2003,"payload":{"message":"private"}}
{"type":"event_msg","timestamp":2003,"payload":{"type":"token_count","info":{"total_token_usage":{"total_tokens":19}}}}
"#).unwrap();
        batch.finish(false).unwrap();
        let events = batch.events.rows();
        assert_eq!(events[0]["stateOrder"], batch.offset + 1);
        assert_eq!(events.as_array().unwrap().len(), 3);
        assert_eq!(
            events[1],
            json!({"session":"child","origin":"main","parent":"parent",
                "kind":"compaction","time":2003,"id":"compaction:time:2003"})
        );
        assert_eq!(events[2]["total"], 4);
        let replay = batch.replay.unwrap();
        assert!(!replay.iter().any(|e| e["kind"] == "compaction"));
        assert_eq!(replay[2]["session"], "parent");
        assert_eq!(replay[2]["total"], 15);
    }

    #[test]
    fn overflowing_price_preserves_usage_and_later_cache_correction() {
        let mut batch = Batch {
            tool: "claude",
            relative: "agent-a.jsonl",
            ..Batch::default()
        };
        batch.scan(br#"{"sessionId":"s","type":"assistant","timestamp":1,"costUSD":1e999,"message":{"id":"m","usage":{"input_tokens":2,"output_tokens":3},"content":"private 1e999"}}
{"sessionId":"s","type":"assistant","timestamp":1,"costUSD":0.25,"message":{"id":"m","usage":{"input_tokens":2,"output_tokens":3,"cache_creation":{"ephemeral_1h_input_tokens":4}}}}
{"sessionId":"s"#).unwrap();
        batch.finish(false).unwrap();
        let events = batch.events.rows();
        assert_eq!(events[0]["total"], 5);
        assert!(events[0].get("amount").is_none());
        assert_eq!(events[1]["session"], "s:a");
        assert_eq!(events[1]["amount"], 0.25);
        assert_eq!(events[1]["cacheWriteLong"], 4);
        assert_eq!(events[1]["total"], 9);
        assert!(!events.to_string().contains("private"));
    }
}
