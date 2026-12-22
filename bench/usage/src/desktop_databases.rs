use crate::{
    cipher::Db,
    databases::{self, checked, columns, key, label, number, optional, time, tokens},
    Usage,
};
use regex::Regex;
use serde_json::{json, Value};
use std::{
    collections::HashMap,
    fs,
    io::{
        self,
        ErrorKind::{
            InvalidData, NotFound, PermissionDenied, UnexpectedEof, Unsupported, WouldBlock,
        },
    },
    path::Path,
    sync::LazyLock,
    time::SystemTime,
};

mod dsh;
mod omp;
mod opencode;

const METERING: &str = "输入不含缓存，输出含推理，缓存读写另计";

#[derive(PartialEq)]
struct Stamp {
    id: u64,
    size: u64,
    modified: SystemTime,
}

fn stamp(path: &Path) -> io::Result<Stamp> {
    let meta = fs::symlink_metadata(path)?;
    if !meta.is_file() {
        return Err(Unsupported.into());
    }
    let id = crate::desktop::file_id(&fs::File::open(path)?)?;
    Ok(Stamp {
        id,
        size: meta.len(),
        modified: meta.modified()?,
    })
}

fn fingerprint(path: &Path) -> io::Result<(Stamp, Option<Stamp>)> {
    let sidecar = |suffix: &str| {
        let mut name = path.as_os_str().to_owned();
        name.push(suffix);
        match stamp(Path::new(&name)) {
            Ok(s) => Ok(Some(s)),
            Err(e) if e.kind() == NotFound => Ok(None),
            Err(e) => Err(e),
        }
    };
    let base = stamp(path)?;
    let wal = sidecar("-wal")?;
    if sidecar("-journal")?.is_some_and(|s| s.size > 0) {
        return Err(WouldBlock.into());
    }
    Ok((base, wal))
}

pub(crate) fn read(input: &Value) -> io::Result<Value> {
    collect(input).map_err(|e| match e.kind() {
        Unsupported | WouldBlock => e,
        PermissionDenied | NotFound | UnexpectedEof | io::ErrorKind::ResourceBusy => {
            WouldBlock.into()
        }
        _ if matches!(e.raw_os_error(), Some(32 | 33)) => WouldBlock.into(),
        _ => InvalidData.into(),
    })
}

fn collect(input: &Value) -> io::Result<Value> {
    static LEGACY: LazyLock<Regex> = LazyLock::new(|| {
        Regex::new(r"(?-u)^(?:storage/)?message/(ses_[\w-]+)/(msg_[\w-]+)\.json$").unwrap()
    });
    let path = Path::new(input["file"].as_str().ok_or(Unsupported)?);
    let relative = input["relative"].as_str().ok_or(Unsupported)?;
    let tool = input["tool"].as_str().ok_or(Unsupported)?;
    if path.file_name() != Path::new(relative).file_name() {
        return Err(Unsupported.into());
    }
    let events = if let Some(old) = LEGACY.captures(relative) {
        if tool != "opencode"
            || databases::private(relative)
            || !fs::symlink_metadata(path)?.is_file()
        {
            return Err(Unsupported.into());
        }
        opencode::legacy(path, &old[1], &old[2])?
    } else {
        if !databases::matches(tool, relative) {
            return Err(Unsupported.into());
        }
        let before = fingerprint(path)?;
        let live = before.1.as_ref().is_some_and(|s| s.size > 0);
        let db = if live {
            let db = databases::snapshot::open(path, tool)?;
            if before != fingerprint(path)? {
                return Err(WouldBlock.into());
            }
            db
        } else {
            Db::immutable(path)?
        };
        let events = match tool {
            "opencode" => opencode::read(&db)?,
            "omp" => omp::read(&db, input)?,
            "dsh" => dsh::read(&db)?,
            "antigravity" => antigravity(&db, path)?,
            _ => return Err(Unsupported.into()),
        };
        if !live && before != fingerprint(path)? {
            return Err(WouldBlock.into());
        }
        if tool == "omp" && input["listSessions"] == true {
            return Ok(Value::Array(events));
        }
        events
    };
    let mut batch = json!({"next":input["size"].as_u64().unwrap_or_default().max(1)});
    batch["events"] = Value::Array(events);
    Ok(batch)
}

fn truth(v: &Value) -> bool {
    match v {
        Value::Null => false,
        Value::Bool(b) => *b,
        Value::Number(n) => n.as_f64() != Some(0.0),
        Value::String(s) => !s.is_empty(),
        _ => true,
    }
}
fn basename(path: &str) -> &str {
    let path = if path.as_bytes().first().is_some_and(u8::is_ascii_alphabetic)
        && path.as_bytes().get(1) == Some(&b':')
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
fn set_tokens(e: &mut Value, u: Usage, metering: &str) {
    e["input"] = u.input.into();
    e["output"] = u.output.into();
    e["cacheRead"] = u.cache_read.into();
    e["cacheWrite"] = u.cache_write.into();
    e["total"] = u.total.into();
    e["metering"] = metering.into();
}
fn price(e: &mut Value, cost: &Value, unpriced: bool) {
    let priced = !unpriced && cost.as_f64().is_some_and(|n| n >= 0.0);
    e["amount"] = if priced { cost.clone() } else { Value::Null };
    e["amountType"] = priced.then_some("estimated").into();
    e["currency"] = priced.then_some("USD").into();
}
fn error_class(name: &Value, status: &Value) -> &'static str {
    let name = name.as_str().unwrap_or_default().to_ascii_lowercase();
    let has = |words: &[&str]| words.iter().any(|word| name.contains(*word));
    let code = status.as_f64().unwrap_or_default();
    if has(&["quota", "credit", "billing"]) || code == 402.0 {
        "配额"
    } else if name.contains("limit") || code == 429.0 {
        "限流"
    } else if name.contains("auth") || code == 401.0 || code == 403.0 {
        "认证"
    } else if has(&["context", "overflow"]) {
        "上下文"
    } else if name.contains("model") || code == 404.0 {
        "模型"
    } else if has(&["abort", "cancel", "interrupt"]) {
        "中断"
    } else if has(&["network", "connect", "timeout"]) || code == 408.0 {
        "网络"
    } else if code >= 500.0 {
        "服务"
    } else {
        "未知"
    }
}

// Preserve insertion order when a migrated message or a later tool failure replaces a row.
#[derive(Default)]
struct Events {
    rows: Vec<Value>,
    slots: HashMap<String, usize>,
}
impl Events {
    fn put(&mut self, e: Value) {
        let k = format!(
            "{}\0{}",
            e["session"].as_str().unwrap(),
            e["id"].as_str().unwrap()
        );
        let slot = *self.slots.entry(k).or_insert(self.rows.len());
        if slot == self.rows.len() {
            self.rows.push(e)
        } else {
            self.rows[slot] = e
        }
    }
}
fn tool_event(mut e: Value, failed: bool) -> Value {
    e["kind"] = if failed { "tool_error" } else { "tool" }.into();
    e["errorClass"] = failed.then_some("工具").into();
    e
}
fn antigravity(db: &Db, path: &Path) -> io::Result<Vec<Value>> {
    let ((usage, signals), project) = databases::antigravity::read_metadata(db, path)?;
    let has = |name: &str| {
        path.iter()
            .any(|p| p.to_str().is_some_and(|s| s.eq_ignore_ascii_case(name)))
    };
    let entry = if has("antigravity-cli") {
        Some("CLI")
    } else if has("antigravity-ide") {
        Some("IDE")
    } else {
        None
    };
    let mut events = Vec::with_capacity(usage.len() + signals.len());
    let mut append = |mut e: Value| {
        e["entry"] = entry.into();
        if let Some(p) = &project {
            e["project"] = p.clone()
        }
        events.push(e)
    };
    for s in signals {
        let id = if s.kind == "session" {
            "session"
        } else {
            "step:running"
        };
        append(json!({"session":s.session,"id":id,"kind":s.kind,"time":s.time}));
    }
    for u in usage {
        let mut e = json!({"session":u.session,"id":u.id,"kind":"usage","time":u.time,"request":u.request,"model":u.model});
        set_tokens(&mut e, u.usage, METERING);
        append(e);
    }
    Ok(events)
}
