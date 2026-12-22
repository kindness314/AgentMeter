use crate::{cipher::Db, count, session::Signal, timestamp, Event, Usage};
use regex::Regex;
use serde_json::Value;
use std::{
    collections::{HashMap, HashSet},
    io::{
        self,
        ErrorKind::{InvalidData, Unsupported},
    },
    path::Path,
    sync::LazyLock,
};

pub(crate) mod antigravity;
pub(crate) mod dsh;
pub(crate) mod opencode;
pub(crate) mod snapshot;
#[cfg(test)]
mod tests;

type Output = (Vec<Event>, Vec<Signal>);
type Columns = HashSet<String>;
pub(crate) static UUID: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r"(?i)[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$").unwrap());

pub(crate) fn matches(tool: &str, relative: &str) -> bool {
    static OMP: LazyLock<Regex> =
        LazyLock::new(|| Regex::new(r"(?i-u)^(?:profiles/[\w.-]+/)?stats\.db$").unwrap());
    static OPEN: LazyLock<Regex> =
        LazyLock::new(|| Regex::new(r"(?i-u)^opencode(?:-[\w.-]+)?\.db$").unwrap());
    if private(relative) {
        return false;
    }
    match tool {
        "omp" => !relative.contains("..") && OMP.is_match(relative),
        "opencode" => OPEN.is_match(relative),
        "dsh" => matches!(
            relative.strip_prefix("sessions/").unwrap_or(relative),
            "sessions.sqlite" | ".segments/sessions.sqlite"
        ),
        "antigravity" => relative
            .strip_prefix("conversations/")
            .or_else(|| relative.strip_prefix("implicit/"))
            .unwrap_or(relative)
            .strip_suffix(".db")
            .is_some_and(|s| s.len() == 36 && UUID.is_match(s)),
        _ => false,
    }
}

pub(crate) fn read(tool: &str, path: &Path, omp: &HashMap<String, String>) -> io::Result<Output> {
    let db = snapshot::open(path, tool)?;
    match tool {
        "omp" => stats(&db, omp),
        "opencode" => opencode::read(&db),
        "dsh" => dsh::read(&db),
        "antigravity" => antigravity::read(&db, path),
        _ => Err(Unsupported.into()),
    }
}

pub(crate) fn private(relative: &str) -> bool {
    static PRIVATE: LazyLock<Regex> = LazyLock::new(|| {
        Regex::new(r"(?i-u)(?:^|[./_-])(?:auth|credentials?|tokens?|secrets?|config|settings|keys?|passwords?)(?:[./_-]|$)").unwrap()
    });
    PRIVATE.is_match(relative)
}

// All interpolated identifiers are constants. Never query a source-defined view.
pub(crate) fn columns(db: &Db, table: &str) -> io::Result<Option<Columns>> {
    if db
        .query(
            "SELECT 1 FROM pragma_table_list WHERE schema='main' AND type='table' AND name=?",
            &[table],
        )?
        .is_empty()
    {
        return Ok(None);
    }
    let rows = db.query("SELECT name FROM pragma_table_xinfo(?)", &[table])?;
    Ok(Some(
        rows.iter()
            .filter_map(|r| r["name"].as_str().map(str::to_owned))
            .collect(),
    ))
}

pub(crate) fn optional(cols: &Columns, field: &str) -> String {
    if cols.contains(field) {
        field.into()
    } else {
        format!("NULL AS {field}")
    }
}

pub(crate) fn safe(s: &str) -> Option<&str> {
    (!s.is_empty()
        && s.encode_utf16().count() <= 256
        && !s.bytes().any(|b| b < 32 || b == 127)
        && !s.contains("://")
        && !s.get(..3).is_some_and(|v| v.eq_ignore_ascii_case("sk-"))
        && !s
            .get(..7)
            .is_some_and(|v| v.eq_ignore_ascii_case("Bearer ")))
    .then_some(s)
}

pub(crate) fn label(v: &Value) -> Option<&str> {
    v.as_str().and_then(safe)
}
pub(crate) fn key(v: &Value) -> io::Result<&str> {
    label(v).ok_or_else(|| InvalidData.into())
}
pub(crate) fn time(v: &Value) -> io::Result<i64> {
    timestamp(v)
        .filter(|_| v.as_f64().is_some_and(|n| n > 0.0))
        .ok_or_else(|| InvalidData.into())
}
pub(crate) fn number(v: &Value) -> io::Result<u64> {
    count(v).ok_or_else(|| InvalidData.into())
}
fn maybe(v: &Value) -> io::Result<Option<u64>> {
    (!v.is_null()).then(|| number(v)).transpose()
}
pub(crate) fn checked(n: u64) -> io::Result<u64> {
    if n < 1 << 53 {
        Ok(n)
    } else {
        Err(InvalidData.into())
    }
}
fn flag(v: &Value) -> bool {
    v.as_f64().is_some_and(|x| x != 0.0) || v == true
}

pub(crate) fn tokens(r: &Value) -> io::Result<Usage> {
    let input = maybe(&r["input_tokens"])?;
    let reasoning = maybe(&r["reasoning"])?.unwrap_or_default();
    let output = maybe(&r["output_tokens"])?
        .map(|n| checked(n + reasoning))
        .transpose()?;
    let cache_read = maybe(&r["cache_read_tokens"])?;
    let cache_write = maybe(&r["cache_write_tokens"])?;
    let mut total = maybe(&r["total_tokens"])?;
    if let (None, Some(i), Some(o)) = (total, input, output) {
        total = Some(checked(
            i + o + cache_read.unwrap_or(0) + cache_write.unwrap_or(0),
        )?);
    }
    Ok(Usage {
        input,
        output,
        cache_read,
        cache_write,
        total,
        ..Usage::default()
    })
}

fn event(session: &str, id: &str, stamp: i64, usage: Usage, r: &Value) -> Event {
    let mut e = Event::new(session, id, stamp, usage);
    e.model = label(&r["model"]).map(str::to_owned);
    e.provider = label(&r["provider"]).map(str::to_owned);
    e.request = Some(id.into());
    if e.usage.amount.is_some() {
        e.currency = Some("USD".into());
    }
    e
}

// Normalize only for identity lookup. Database paths are never opened.
pub(crate) fn omp_path(file: &str) -> String {
    let path = file.replace('/', "\\").to_lowercase();
    let drive = path.as_bytes().first().is_some_and(u8::is_ascii_alphabetic)
        && path.as_bytes().get(1) == Some(&b':');
    let (device, tail) = path.split_at(if drive { 2 } else { 0 });
    let absolute = tail.starts_with('\\');
    let mut components = tail.split('\\').filter(|s| !s.is_empty());
    let mut result = String::from(device);
    if !drive && tail.starts_with("\\\\") && !tail.starts_with("\\\\\\") {
        let mut probe = components.clone();
        if let (Some(host), Some(share)) = (probe.next(), probe.next()) {
            result = format!("\\\\{host}\\{share}");
            components = probe;
        }
    }
    if absolute {
        result.push('\\')
    }
    let mut parts = Vec::new();
    for part in components {
        match part {
            "." => (),
            ".." if !parts.is_empty() && parts.last() != Some(&"..") => {
                parts.pop();
            }
            ".." if absolute => (),
            _ => parts.push(part),
        }
    }
    if parts.is_empty() && !absolute {
        result.push('.')
    }
    result.push_str(&parts.join("\\"));
    if tail.ends_with('\\') && !result.ends_with('\\') {
        result.push('\\')
    }
    result
}
fn omp_session(path: &str, known: &HashMap<String, String>) -> String {
    if let Some(session) = known.get(path) {
        return session.clone();
    }
    let name = path.rsplit('\\').next().unwrap_or_default();
    let name = name.strip_suffix(".jsonl").unwrap_or(name);
    UUID.find(name).map_or(name, |m| m.as_str()).into()
}

fn stats(db: &Db, known: &HashMap<String, String>) -> io::Result<Output> {
    let mut events = Vec::new();
    let mut signals = Vec::new();
    let mut sources = HashMap::new();
    for table in ["messages", "tool_calls"] {
        let tool = table == "tool_calls";
        let Some(cols) = columns(db, table)? else {
            if tool {
                continue;
            }
            return Err(Unsupported.into());
        };
        let mut projection = vec![optional(&cols, "agent_type")];
        if tool {
            projection.push("tool_call_id AS id, is_error".into());
        } else {
            projection.push("entry_id AS id, input_tokens, output_tokens".into());
            for field in [
                "model",
                "provider",
                "cost_unpriced",
                "cost_total",
                "stop_reason",
                "total_tokens",
                "cache_read_tokens",
                "cache_write_tokens",
            ] {
                projection.push(optional(&cols, field));
            }
            if cols.contains("error_message") {
                projection.push("length(error_message)>0 AS failed".into());
            }
        }
        let sql = format!(
            "SELECT session_file, timestamp, {} FROM {table}",
            projection.join(",")
        );
        let mut seen = HashMap::new();
        for row in db.query(&sql, &[])? {
            if row["timestamp"].is_null()
                || row["timestamp"] == 0
                || row["id"].is_null()
                || row["id"] == ""
            {
                continue;
            }
            let file = key(&row["session_file"])?;
            let (path, session) = sources.entry(file.to_owned()).or_insert_with(|| {
                let path = omp_path(file);
                let session = omp_session(&path, known);
                (path, session)
            });
            let id = key(&row["id"])?;
            let stamp = time(&row["timestamp"])?;
            let child = matches!(row["agent_type"].as_str(), Some("sub" | "task" | "advisor"));
            let identity = (session.clone(), id.to_owned());
            let kind = if tool {
                if flag(&row["is_error"]) {
                    "tool_error"
                } else {
                    "tool"
                }
            } else if flag(&row["failed"])
                || matches!(row["stop_reason"].as_str(), Some("error" | "aborted"))
            {
                "error"
            } else {
                "usage"
            };
            let signal = Signal::new(session, stamp, 0, kind, child);
            if let Some(&index) = seen.get(&identity) {
                if kind == "tool_error" {
                    signals[index] = signal;
                }
                continue;
            }
            seen.insert(identity, signals.len());
            signals.push(signal);
            if tool {
                continue;
            }
            let mut usage = tokens(&row)?;
            if !flag(&row["cost_unpriced"]) {
                usage.amount = row["cost_total"]
                    .as_f64()
                    .filter(|&n| n >= 0.0 && (n != 0.0 || row["provider"] != "xai-oauth"));
            }
            if kind != "error" || usage.measured() {
                let mut e = event(session, id, stamp, usage, &row);
                e.failed = kind == "error";
                e.omp_path = Some(path.clone());
                events.push(e);
            }
        }
    }
    Ok((events, signals))
}

fn unhex(value: &Value) -> io::Result<Vec<u8>> {
    let s = value.as_str().ok_or(InvalidData)?;
    if s.len() % 2 != 0 || !s.is_ascii() {
        return Err(InvalidData.into());
    }
    s.as_bytes()
        .chunks_exact(2)
        .map(|pair| {
            let digit = |b: u8| (b as char).to_digit(16).ok_or(InvalidData);
            Ok((digit(pair[0])? * 16 + digit(pair[1])?) as u8)
        })
        .collect()
}
