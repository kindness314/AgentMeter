use crate::{count, label, timestamp, Event, Usage};
use serde_json::Value;
use std::collections::HashMap;
use std::io::{
    self,
    ErrorKind::{InvalidData, Unsupported},
};

pub(crate) fn parse(tool: &str, relative: &str, bytes: &[u8]) -> io::Result<Vec<Event>> {
    if relative.contains(['\\', ':'])
        || relative
            .split('/')
            .any(|part| matches!(part, "" | "." | ".."))
    {
        return Err(Unsupported.into());
    }
    let mut parts = relative.rsplit('/');
    let file = parts.next().ok_or(Unsupported)?;
    match tool {
        "gemini" if parts.next() == Some("chats") => {
            let name = file.strip_prefix("session-").ok_or(Unsupported)?;
            let (stem, extension) = name.rsplit_once('.').ok_or(Unsupported)?;
            if stem.is_empty()
                || !stem
                    .bytes()
                    .all(|b| b.is_ascii_alphanumeric() || b"_.-".contains(&b))
                || !matches!(extension, "json" | "jsonl")
            {
                return Err(Unsupported.into());
            }
            gemini(bytes, extension == "jsonl")
        }
        "dsh" => {
            let version = match file.strip_suffix(".zstd").unwrap_or(file) {
                "session.jsonl" => 0,
                "session.v1.jsonl" => 1,
                "session.v2.jsonl" => 2,
                "session.v3.jsonl" => 3,
                "session.v4.jsonl" => 4,
                _ => return Err(Unsupported.into()),
            };
            dsh(bytes, version)
        }
        "opencode" => opencode(relative, bytes),
        _ => Err(Unsupported.into()),
    }
}

pub(crate) fn object(bytes: &[u8]) -> io::Result<Value> {
    let value: Value = serde_json::from_slice(bytes).map_err(|_| InvalidData)?;
    if !value.is_object() {
        return Err(InvalidData.into());
    }
    Ok(value)
}

pub(crate) fn records(bytes: &[u8]) -> impl Iterator<Item = io::Result<Value>> + '_ {
    bytes
        .split(|&b| b == b'\n')
        .filter(|line| !line.iter().all(u8::is_ascii_whitespace))
        .map(object)
}

pub(crate) fn document_label(value: &Value) -> Option<&str> {
    label(value).filter(|s| {
        s.chars()
            .enumerate()
            .all(|(index, ch)| index < 256 && (ch.is_alphanumeric() || "_@.-:/+".contains(ch)))
    })
}

pub(crate) fn time(value: &Value) -> io::Result<i64> {
    timestamp(value)
        .filter(|t| (1..=8_640_000_000_000_000).contains(t))
        .ok_or_else(|| InvalidData.into())
}

fn sum(parts: &[u64]) -> io::Result<u64> {
    parts
        .iter()
        .try_fold(0u64, |n, &part| n.checked_add(part))
        .filter(|&n| n <= 9_007_199_254_740_991)
        .ok_or_else(|| InvalidData.into())
}

fn output(visible: Option<u64>, reasoning: Option<u64>) -> io::Result<Option<u64>> {
    visible
        .map(|v| sum(&[v, reasoning.unwrap_or(0)]))
        .transpose()
}

fn total(usage: &Usage) -> io::Result<Option<u64>> {
    usage
        .input
        .zip(usage.output)
        .map(|(input, output)| {
            sum(&[
                input,
                output,
                usage.cache_read.unwrap_or(0),
                usage.cache_write.unwrap_or(0),
            ])
        })
        .transpose()
}

fn gemini(bytes: &[u8], log: bool) -> io::Result<Vec<Event>> {
    let mut rows = records(bytes);
    let header = if log {
        rows.next().ok_or(Unsupported)??
    } else {
        object(bytes)?
    };
    let session = document_label(&header["sessionId"]).ok_or(Unsupported)?;
    if !log && !header["messages"].is_array() {
        return Err(Unsupported.into());
    }
    time(&header["startTime"])?;
    let mut events = Vec::<Event>::new();
    let mut by_id = HashMap::<String, usize>::new();
    let mut message = |row: &Value| -> io::Result<()> {
        if !row.is_object() {
            return Err(InvalidData.into());
        }
        if row["type"] != "gemini" && row["type"] != "error" {
            return Ok(());
        }
        let key = document_label(&row["id"]).ok_or(InvalidData)?;
        let stamp = time(&row["timestamp"])?;
        let tokens = &row["tokens"];
        if row["type"] == "error" || !tokens.is_object() {
            return Ok(());
        }
        // Cached input is already counted. The reported total can include other charges.
        let usage = Usage {
            input: count(&tokens["input"]),
            output: output(count(&tokens["output"]), count(&tokens["thoughts"]))?,
            cache_read: count(&tokens["cached"]),
            total: count(&tokens["total"]),
            ..Usage::default()
        };
        if usage == Usage::default() {
            return Ok(());
        }
        if let Some(&index) = by_id.get(key) {
            events[index].time = stamp;
            events[index].model = document_label(&row["model"]).map(str::to_owned);
            events[index].usage = usage;
        } else {
            let mut event = Event::new(session, &format!("usage:{key}"), stamp, usage);
            event.request = Some(key.to_owned());
            event.model = document_label(&row["model"]).map(str::to_owned);
            by_id.insert(key.to_owned(), events.len());
            events.push(event);
        }
        Ok(())
    };
    if let Some(history) = header["messages"].as_array() {
        for row in history {
            message(row)?;
        }
    }
    if log {
        for row in rows {
            let row = row?;
            // Edits to visible history do not reverse consumption.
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
            if let Some(history) = metadata["messages"].as_array() {
                for item in history {
                    message(item)?;
                }
            }
        }
    }
    Ok(events)
}

#[derive(Hash, PartialEq, Eq)]
enum Call {
    Step(u64, u64),
    Sequence(u64),
}

fn dsh(bytes: &[u8], version: u64) -> io::Result<Vec<Event>> {
    let mut rows = records(bytes);
    let header = rows.next().ok_or(Unsupported)??;
    let session = document_label(&header["id"]).ok_or(Unsupported)?;
    if header["type"] != "session" || count(&header["version"]) != Some(version) {
        return Err(Unsupported.into());
    }
    time(&header["createdAt"])?;
    let legacy = version < 2;
    let cut = if legacy && header.get("seedLength").is_some() {
        count(&header["seedLength"]).ok_or(InvalidData)?
    } else {
        0
    };
    let mut seeded = !legacy && header["isSeeded"] == true;
    let mut events = Vec::<Event>::new();
    let mut pending = HashMap::<Call, usize>::new();
    for row in rows {
        let row = row?;
        let kind = row["type"].as_str().unwrap_or_default();
        if legacy
            && matches!(
                kind,
                "text-chunks" | "reasoning-chunks" | "tool-call-chunks"
            )
        {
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
        if !legacy && kind == "session/end-seed" && data["inherited"] == true {
            events.clear();
            pending.clear();
            seeded = false;
            continue;
        }
        if seeded {
            continue;
        }
        if (kind == "turn/end" && data["reason"].is_object())
            || (kind == "tool/result" && data["message"].is_object())
        {
            time(&row["time"])?;
            continue;
        }
        let step = count(&data["turn"]).zip(count(&data["step"]));
        let source = match kind {
            "llm/retry-started" => {
                // Closing the previous slot preserves its usage as a separate attempt.
                if let Some((turn, step)) = step {
                    pending.remove(&Call::Step(turn, step));
                }
                continue;
            }
            "assistant/chunk" if legacy && step.is_some() && data["chunk"]["type"] == "usage" => {
                &data["chunk"]["usage"]
            }
            "assistant/attempt" | "assistant/message" | "compaction/summary" => &data["usage"],
            _ => continue,
        };
        let stamp = time(&row["time"])?;
        let tokens = if data.get("usage").is_some() {
            source
        } else {
            data["stream"]
                .as_array()
                .and_then(|stream| {
                    stream
                        .iter()
                        .rev()
                        .find(|item| item["type"] == "chunk" && item["chunk"]["type"] == "usage")
                })
                .map_or(source, |item| &item["chunk"]["usage"])
        };
        let mut usage = Usage {
            input: count(&tokens["inputTokens"]),
            output: count(&tokens["outputTokens"]),
            cache_read: count(&tokens["cacheReadTokens"]),
            cache_write: count(&tokens["cacheWriteTokens"]),
            ..Usage::default()
        };
        if usage == Usage::default() {
            continue;
        }
        usage.total = total(&usage)?;
        if kind == "assistant/chunk" && usage.total.unwrap_or(0) == 0 {
            continue;
        }
        let compact = kind == "compaction/summary";
        let key = match step {
            Some((turn, step)) if !compact => Call::Step(turn, step),
            _ => Call::Sequence(seq),
        };
        let id = format!("usage:{seq}");
        let metadata = if data["message"]["source"].is_object() {
            &data["message"]["source"]
        } else {
            data
        };
        let model = document_label(&metadata["model"]).map(str::to_owned);
        let provider = document_label(&metadata["provider"]).map(str::to_owned);
        if let Some(&index) = pending.get(&key) {
            let prior = &mut events[index];
            if prior.id != id {
                prior.replaces.push(std::mem::replace(&mut prior.id, id));
            }
            prior.time = stamp;
            prior.model = model;
            prior.provider = provider;
            prior.usage = usage;
        } else {
            let mut event = Event::new(session, &id, stamp, usage);
            event.model = model;
            event.provider = provider;
            event.request = step.map(|(turn, step)| {
                if compact {
                    format!("compaction:{seq}:{turn}:{step}")
                } else {
                    format!("{turn}:{step}")
                }
            });
            pending.insert(key, events.len());
            events.push(event);
        }
    }
    Ok(events)
}

fn open_id(value: &str, prefix: &str) -> bool {
    value.strip_prefix(prefix).is_some_and(|s| {
        !s.is_empty()
            && s.bytes()
                .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'_' | b'-'))
    })
}

fn open_count(value: &Value) -> io::Result<Option<u64>> {
    if value.is_null() {
        Ok(None)
    } else {
        Ok(Some(count(value).ok_or(InvalidData)?))
    }
}

fn open_time(value: &Value) -> io::Result<i64> {
    if !value.is_number() {
        return Err(InvalidData.into());
    }
    time(value)
}

fn opencode(relative: &str, bytes: &[u8]) -> io::Result<Vec<Event>> {
    let path = relative.strip_prefix("storage/").unwrap_or(relative);
    let (session, id) = path
        .strip_prefix("message/")
        .and_then(|p| p.strip_suffix(".json"))
        .and_then(|p| p.split_once('/'))
        .ok_or(Unsupported)?;
    const EXCLUDED: &[&str] = &[
        "auth",
        "credential",
        "credentials",
        "token",
        "tokens",
        "secret",
        "secrets",
        "config",
        "settings",
        "key",
        "keys",
        "password",
        "passwords",
    ];
    if !open_id(session, "ses_")
        || !open_id(id, "msg_")
        || relative
            .split(['/', '.', '_', '-'])
            .any(|part| EXCLUDED.iter().any(|name| part.eq_ignore_ascii_case(name)))
    {
        return Err(Unsupported.into());
    }
    let row = object(bytes)?;
    if id.len() > 256
        || (!row["id"].is_null() && row["id"] != id)
        || (!row["sessionID"].is_null() && row["sessionID"] != session)
    {
        return Err(InvalidData.into());
    }
    match row["role"].as_str() {
        None | Some("") => return Err(InvalidData.into()),
        Some("assistant" | "compaction") => {}
        Some("idle") => {
            open_time(&row["time"]["created"])?;
            return Ok(Vec::new());
        }
        _ => return Ok(Vec::new()),
    }
    let tokens = &row["tokens"];
    let mut usage = Usage {
        input: open_count(&tokens["input"])?,
        output: output(
            open_count(&tokens["output"])?,
            open_count(&tokens["reasoning"])?,
        )?,
        cache_read: open_count(&tokens["cache"]["read"])?,
        cache_write: open_count(&tokens["cache"]["write"])?,
        total: open_count(&tokens["total"])?,
        amount: row["cost"]
            .as_f64()
            .filter(|&amount| amount.is_finite() && amount > 0.0),
        ..Usage::default()
    };
    if usage.total.is_none() {
        usage.total = total(&usage)?;
    }
    let completed = &row["time"]["completed"];
    if row["error"].is_object() {
        if !usage.measured() {
            return Ok(Vec::new());
        }
    } else if usage.total.unwrap_or(0) == 0 && completed.is_null() {
        return Ok(Vec::new());
    }
    let created = open_time(&row["time"]["created"])?;
    if !completed.is_null() {
        open_time(completed)?;
    }
    let mut event = Event::new(session, id, created, usage);
    event.failed = row["error"].is_object();
    event.legacy = true;
    event.request = Some(id.to_owned());
    event.model = label(&row["modelID"])
        .or_else(|| label(&row["model"]["id"]))
        .map(str::to_owned);
    event.provider = label(&row["providerID"])
        .or_else(|| label(&row["model"]["providerID"]))
        .map(str::to_owned);
    Ok(vec![event])
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn gemini_checkpoints_correct_usage_without_rewinding_charges() {
        let log = br#"{"sessionId":"s","startTime":1750000000000,"messages":[{"type":"gemini","id":"m","timestamp":1750000000001,"tokens":{"total":50}}]}
            {"$set":{"messages":[{"type":"gemini","id":"m","timestamp":1750000000002,"tokens":{"input":12,"output":4,"thoughts":2,"cached":5,"total":21}}]}}
            {"sessionId":"s","projectHash":"p","messages":[{"type":"gemini","id":"n","timestamp":1750000000003,"tokens":{"input":7,"thoughts":2}}]}
            {"type":"user","messages":[{"type":"gemini","id":"fake","timestamp":1750000000004,"tokens":{"total":99}}]}
            {"type":"error","id":"err","timestamp":1750000000005,"tokens":{"total":4}}
            {"$patch":{"removeIds":["n"]}}
            {"$rewindTo":"m"}"#;
        let events = parse("gemini", "p/chats/session-a.jsonl", log).unwrap();
        assert_eq!(events.len(), 2);
        assert_eq!(events[0].id, "usage:m");
        assert_eq!(events[0].request.as_deref(), Some("m"));
        assert_eq!(events[0].time, 1750000000002);
        assert_eq!(
            events[0].usage,
            Usage {
                input: Some(12),
                output: Some(6),
                cache_read: Some(5),
                total: Some(21),
                ..Usage::default()
            }
        );
        assert_eq!(
            events[1].usage,
            Usage {
                input: Some(7),
                ..Usage::default()
            }
        );
    }

    #[test]
    fn gemini_document_keeps_unknown_total_and_ignores_thoughts_alone() {
        let json = br#"{
            "sessionId":"s","startTime":"2025-06-15T15:06:40.000Z",
            "messages":[{"type":"gemini","id":"a","timestamp":1750000000001,"tokens":{"thoughts":7}},
                        {"type":"gemini","id":"b","timestamp":1750000000002,"tokens":{"input":8,"output":2}}]
        }"#;
        let events = parse("gemini", "chats/session-a.json", json).unwrap();
        assert_eq!(events.len(), 1);
        assert_eq!(events[0].id, "usage:b");
        assert_eq!(events[0].usage.total, None);
    }

    #[test]
    fn dsh_retries_preserve_prior_attempts_and_compactions() {
        let log = br#"{"type":"session","id":"s","version":4,"isSeeded":true,"createdAt":1750000000000}
            {"seq":0,"type":"assistant/message","data":{"usage":{"inputTokens":99}}}
            {"seq":1,"type":"session/end-seed","data":{"inherited":true}}
            {"seq":2,"time":1750000000002,"type":"assistant/attempt","data":{"turn":1,"step":2,"stream":[{"type":"chunk","chunk":{"type":"usage","usage":{"inputTokens":90}}},{"type":"chunk","chunk":{"type":"usage","usage":{"inputTokens":3,"cacheReadTokens":7,"outputTokens":1}}},{"type":"chunk","chunk":{"type":"finish","reason":{"kind":"error"}}}]}}
            {"seq":3,"type":"llm/retry-started","data":{"turn":1,"step":2}}
            {"seq":4,"time":1750000000004,"type":"assistant/attempt","data":{"turn":1,"step":2,"usage":{"inputTokens":1}}}
            {"seq":5,"time":1750000000005,"type":"compaction/summary","data":{"turn":1,"step":2,"usage":{"outputTokens":1}}}
            {"seq":6,"time":1750000000006,"type":"assistant/message","data":{"turn":1,"step":2,"usage":{"inputTokens":3,"outputTokens":2,"cacheWriteTokens":7},"stream":[{"type":"chunk","chunk":{"type":"usage","usage":{"inputTokens":9}}}]}}"#;
        let events = parse("dsh", "p/session.v4.jsonl.zstd", log).unwrap();
        assert_eq!(events.len(), 3);
        assert_eq!(events[0].id, "usage:2");
        assert_eq!(events[0].usage.total, Some(11));
        assert_eq!(events[1].id, "usage:6");
        assert_eq!(events[1].request.as_deref(), Some("1:2"));
        assert_eq!(events[1].replaces, ["usage:4"]);
        assert_eq!(events[1].usage.total, Some(12));
        assert_eq!(events[2].request.as_deref(), Some("compaction:5:1:2"));
        assert_eq!(events[2].usage.total, None);
    }

    #[test]
    fn dsh_legacy_seed_uses_sequence_and_retires_every_corrected_chunk() {
        let log = br#"{"type":"session","id":"s","version":0,"seedLength":8,"createdAt":1750000000000}
            {"type":"text-chunks","firstSeq":0}
            {"seq":7,"type":"assistant/message","data":{"usage":{"inputTokens":99}}}
            {"seq":8,"time":1750000000008,"type":"assistant/chunk","data":{"turn":2,"step":0,"chunk":{"type":"usage","usage":{"inputTokens":3,"outputTokens":0}}}}
            {"seq":9,"time":1750000000009,"type":"assistant/chunk","data":{"turn":2,"step":0,"chunk":{"type":"usage","usage":{"inputTokens":0,"outputTokens":0}}}}
            {"seq":10,"time":1750000000010,"type":"assistant/chunk","data":{"turn":2,"step":0,"chunk":{"type":"usage","usage":{"inputTokens":3,"outputTokens":1}}}}
            {"seq":11,"type":"session/end-seed","data":{"inherited":true}}
            {"seq":12,"time":1750000000012,"type":"assistant/message","data":{"turn":2,"step":0,"usage":{"inputTokens":3,"outputTokens":2}}}"#;
        let events = parse("dsh", "session.jsonl", log).unwrap();
        assert_eq!(events.len(), 1);
        assert_eq!(events[0].id, "usage:12");
        assert_eq!(events[0].usage.total, Some(5));
        assert_eq!(events[0].replaces, ["usage:8", "usage:10"]);
    }

    #[test]
    fn opencode_uses_path_identity_and_keeps_measured_failures_only() {
        let path = "storage/message/ses_a/msg_a.json";
        let json = br#"{"role":"assistant","time":{"created":1750000000000},"tokens":{"input":4,"output":7,"reasoning":2,"cache":{"read":8,"write":1}},"cost":0.12}"#;
        let events = parse("opencode", path, json).unwrap();
        assert_eq!(events.len(), 1);
        assert_eq!(events[0].session, "ses_a");
        assert_eq!(events[0].id, "msg_a");
        assert_eq!(events[0].request.as_deref(), Some("msg_a"));
        assert_eq!(
            events[0].usage,
            Usage {
                input: Some(4),
                output: Some(9),
                cache_read: Some(8),
                cache_write: Some(1),
                total: Some(22),
                amount: Some(0.12),
                ..Usage::default()
            }
        );
        let failed = br#"{"role":"assistant","time":{"created":1750000000000},"error":{"status":429},"tokens":{"total":12}}"#;
        assert_eq!(
            parse("opencode", path, failed).unwrap()[0].usage.total,
            Some(12)
        );
        let charged =
            br#"{"role":"assistant","time":{"created":1750000000000},"error":{},"cost":0.04}"#;
        assert_eq!(
            parse("opencode", path, charged).unwrap()[0].usage.amount,
            Some(0.04)
        );
        let no_usage =
            br#"{"role":"assistant","time":{"created":1750000000000},"error":{"status":429}}"#;
        assert!(parse("opencode", path, no_usage).unwrap().is_empty());
        let wrong = br#"{"id":"msg_b","role":"assistant"}"#;
        assert_eq!(
            parse("opencode", path, wrong).unwrap_err().kind(),
            InvalidData
        );
    }

    #[test]
    fn rejects_wrong_generation_and_malformed_measurements() {
        let bad_id = br#"{"sessionId":"s","startTime":1750000000000,"messages":[{"type":"gemini","id":"not an id","timestamp":1750000000001,"tokens":{"total":3}}]}"#;
        assert_eq!(
            parse("gemini", "chats/session-a.json", bad_id)
                .unwrap_err()
                .kind(),
            InvalidData
        );
        assert_eq!(
            parse("opencode", "message/ses_a/msg_Auth.json", b"{}")
                .unwrap_err()
                .kind(),
            Unsupported
        );
        let header = br#"{"type":"session","id":"s","version":1,"createdAt":1750000000000}"#;
        for file in ["session.v01.jsonl", "session.v2.jsonl", "session.v5.jsonl"] {
            assert_eq!(parse("dsh", file, header).unwrap_err().kind(), Unsupported);
        }
        let invalid =
            br#"{"type":"session","id":"s","version":1,"createdAt":1750000000000,"seedLength":-1}"#;
        assert_eq!(
            parse("dsh", "session.v1.jsonl", invalid)
                .unwrap_err()
                .kind(),
            InvalidData
        );
        let bad_count = br#"{"role":"compaction","time":{"created":1750000000000},"tokens":{"input":-2,"total":6}}"#;
        assert_eq!(
            parse("opencode", "message/ses_a/msg_b.json", bad_count)
                .unwrap_err()
                .kind(),
            InvalidData
        );
    }
}
