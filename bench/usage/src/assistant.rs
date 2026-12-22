use crate::{count, label, timestamp, Event, Usage};
use serde_json::Value;
use std::io::{self, ErrorKind};

#[derive(Clone, Default, serde::Serialize, serde::Deserialize)]
pub(crate) struct State {
    pub(crate) session: String,
    model: Option<String>,
    provider: Option<String>,
    forked_at: Option<String>,
    child_start: Option<i64>,
}

// Select aliases before validation. A malformed primary field still takes precedence.
fn first<const N: usize>(values: [&Value; N]) -> &Value {
    values
        .into_iter()
        .find(|v| !v.is_null())
        .unwrap_or(&Value::Null)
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

fn safe_sum(sum: u64) -> Option<u64> {
    (sum < 1 << 53).then_some(sum)
}

fn tokens(u: &Value, claude: bool, amount: Option<f64>) -> Usage {
    let input = count(first([&u["input"], &u["input_tokens"]]));
    let output = count(first([&u["output"], &u["output_tokens"]]));
    let cache_read = count(first([
        &u["cacheRead"],
        &u["cache_read_input_tokens"],
        &u["cached_input_tokens"],
    ]));
    let aggregate = first([&u["cacheWrite"], &u["cache_creation_input_tokens"]]);
    let mut cache_write = count(aggregate);
    let mut cache_long = None;
    if claude {
        // TTL buckets partition the aggregate. Only missing buckets can be omitted.
        let buckets = &u["cache_creation"];
        let short = buckets.get("ephemeral_5m_input_tokens");
        let long = buckets.get("ephemeral_1h_input_tokens");
        let five = short.and_then(count);
        let hour = long.and_then(count);
        if aggregate.is_null() {
            cache_write = match (short, long) {
                (None, _) => hour,
                (_, None) => five,
                _ => five.zip(hour).and_then(|(a, b)| safe_sum(a + b)),
            };
        }
        if let (Some(h), Some(write)) = (hour, cache_write) {
            if h <= write && (short.is_none() || five == Some(write - h)) {
                cache_long = Some(h);
            }
        }
    }
    let total = count(first([&u["totalTokens"], &u["total_tokens"]])).or_else(|| {
        let sum = input? + output? + cache_read.unwrap_or(0) + cache_write.unwrap_or(0);
        if claude {
            safe_sum(sum)
        } else {
            Some(sum)
        }
    });
    Usage {
        input,
        output,
        cache_read,
        cache_write,
        cache_long,
        total,
        amount,
    }
}

impl State {
    pub(crate) fn line(
        &mut self,
        tool: &str,
        relative: &str,
        row: &Value,
        position: u64,
    ) -> io::Result<Option<Event>> {
        let claude = match tool {
            "claude" => true,
            "pi" | "omp" => false,
            _ => return Err(ErrorKind::Unsupported.into()),
        };
        let kind = row["type"].as_str().unwrap_or_default();
        let payload = &row["payload"];
        let message = if kind == "model_usage" {
            row
        } else {
            &row["message"]
        };
        let time = || {
            timestamp(first([
                &row["timestamp"],
                &payload["timestamp"],
                &message["timestamp"],
            ]))
            .ok_or(ErrorKind::InvalidData)
        };

        if !claude && kind == "session" {
            let session = label(&row["id"]).ok_or(ErrorKind::InvalidData)?;
            let start = time()?;
            let parent = label(first([
                &row["source"]["subagent"]["thread_spawn"]["parent_thread_id"],
                &row["parentSessionId"],
                &row["parentSession"],
                &row["forked_from_id"],
                &row["branchOf"],
            ]));
            self.child_start = parent.and_then(|path| {
                let name = path.rsplit(['/', '\\']).next()?;
                let name = name.strip_suffix(".gz").unwrap_or(name);
                (!name.is_empty() && name != ".jsonl").then_some(start)
            });
            if self.session != session {
                self.model = None;
            }
            self.provider = label(&row["model_provider"]).map(str::to_owned);
            self.session.clear();
            self.session.push_str(session);
            self.forked_at = label(&row["forkedAt"]).map(str::to_owned);
            return Ok(None);
        }
        if claude {
            if let Some(base) = label(&row["sessionId"]) {
                let agent = label(&row["agentId"]).or_else(|| {
                    let file = relative.rsplit('/').next()?;
                    file.strip_suffix(".gz")
                        .unwrap_or(file)
                        .strip_suffix(".jsonl")?
                        .strip_prefix("agent-")
                        .filter(|s| !s.is_empty())
                });
                self.session.clear();
                self.session.push_str(base);
                if let Some(agent) = agent {
                    self.session.push(':');
                    self.session.push_str(agent);
                }
            }
        }
        if self.session.is_empty() {
            if claude || (tool == "omp" && kind == "title") {
                return Ok(None);
            }
            return Err(ErrorKind::Unsupported.into());
        }
        if kind == "model_change" {
            self.model = label(&row["modelId"]).map(str::to_owned);
            if let Some(provider) = label(&row["provider"]) {
                self.provider = Some(provider.to_owned());
            }
        }
        if let Some(boundary) = self.forked_at.as_deref() {
            if row["id"].as_str() == Some(boundary) {
                self.forked_at = None;
            }
            return Ok(None);
        }
        if !matches!(kind, "message" | "model_usage")
            && !(claude && matches!(kind, "assistant" | "user"))
        {
            return Ok(None);
        }
        let role = first([&message["role"], &row["type"]]).as_str();
        if matches!(role, Some("user" | "toolResult"))
            || (kind != "model_usage" && role != Some("assistant"))
        {
            return Ok(None);
        }
        let stop = first([&message["stopReason"], &message["stop_reason"]]).as_str();
        let api_error = truthy(&row["isApiErrorMessage"]);
        let failed = api_error
            || matches!(stop, Some("error" | "aborted"))
            || truthy(&message["errorMessage"]);
        let u = &message["usage"];
        let recorded = if claude && !api_error && kind == "assistant" {
            row["costUSD"]
                .as_f64()
                .filter(|v| v.is_finite() && *v >= 0.0)
        } else {
            None
        };
        if recorded.is_none() && !u.as_object().is_some_and(|o| !o.is_empty()) {
            return Ok(None);
        }
        let amount = recorded.or_else(|| {
            u["cost"]["total"]
                .as_f64()
                .filter(|v| v.is_finite() && *v > 0.0)
        });
        let usage = tokens(u, claude, amount);
        if failed && !usage.measured() {
            return Ok(None);
        }
        let time = time()?;
        if self.child_start.is_some_and(|start| time < start) {
            return Ok(None);
        }
        let request = label(first([
            &row["requestId"],
            &message["requestId"],
            &payload["request_id"],
        ]));
        let id = if claude {
            label(&message["id"]).or(request)
        } else {
            None
        };
        let id = id.or_else(|| label(first([&row["id"], &row["uuid"], &payload["event_id"]])));
        Ok(Some(Event {
            session: self.session.clone(),
            id: id
                .map(str::to_owned)
                .unwrap_or_else(|| format!("line-{position}")),
            time,
            usage,
            request: request.map(str::to_owned),
            replaces: Vec::new(),
            model: label(&message["model"])
                .or(self.model.as_deref())
                .map(str::to_owned),
            provider: label(&message["provider"])
                .or(self.provider.as_deref())
                .map(str::to_owned),
            currency: None,
            omp_path: None,
            failed,
            legacy: false,
        }))
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn fork_skips_boundary_and_older_copies() {
        let mut state = State::default();
        let mut decode = |row| state.line("omp", "child.jsonl", &row, 89).unwrap();
        assert!(decode(json!({"type":"title"})).is_none());
        assert!(decode(json!({"type":"session","id":"child","timestamp":20,
            "parentSession":"dir/parent.jsonl.gz","forkedAt":"cut"}))
        .is_none());
        let mut row = json!({"type":"model_usage","timestamp":21,"usage":{
            "input":2,"output":3,"cacheRead":4,"cacheWrite":5,"cost":{"total":0.25}}});
        assert!(decode(row.clone()).is_none());
        row["id"] = json!("cut");
        assert!(decode(row.clone()).is_none());
        row["id"] = Value::Null;
        row["timestamp"] = json!(19);
        assert!(decode(row.clone()).is_none());
        row["timestamp"] = json!(20);
        let event = decode(row).unwrap();
        assert_eq!(event.session, "child");
        assert_eq!(event.id, "line-89");
        assert_eq!(event.usage.total, Some(14));
        assert_eq!(event.usage.amount, Some(0.25));
    }

    #[test]
    fn claude_fragments_preserve_identity_and_zero_estimate() {
        let mut state = State::default();
        let mut decode = |row| {
            state
                .line("claude", "sub/agent-x.jsonl.gz", &row, 0)
                .unwrap()
        };
        let mut row = json!({"type":"assistant","sessionId":"s","timestamp":40,"uuid":"u",
            "requestId":"r","costUSD":0,"message":{"id":"m","usage":{"cost":{"total":5}}}});
        let first = decode(row.clone()).unwrap();
        assert_eq!(first.session, "s:x");
        assert_eq!(first.id, "m");
        assert_eq!(first.request.as_deref(), Some("r"));
        assert_eq!(first.usage.amount, Some(0.0));
        row["message"]["usage"] = json!({"input_tokens":1,"output_tokens":2,"cache_creation":{
            "ephemeral_5m_input_tokens":3,"ephemeral_1h_input_tokens":4}});
        let second = decode(row.clone()).unwrap();
        assert_eq!(second.id, first.id);
        assert_eq!(second.usage.cache_write, Some(7));
        assert_eq!(second.usage.cache_long, Some(4));
        assert_eq!(second.usage.total, Some(10));
        row["message"]["usage"]["cache_creation_input_tokens"] = json!(8);
        row["message"]["id"] = Value::Null;
        let conflicting = decode(row.clone()).unwrap();
        assert_eq!(conflicting.id, "r");
        assert_eq!(conflicting.usage.total, Some(11));
        assert_eq!(conflicting.usage.cache_long, None);
        row["message"]["stop_reason"] = json!("aborted");
        assert_eq!(decode(row.clone()).unwrap().usage.total, Some(11));
        row["message"]["usage"] = json!({"total_tokens":0});
        assert!(decode(row.clone()).is_none());
        row["isApiErrorMessage"] = json!(true);
        row["costUSD"] = json!(1);
        assert!(decode(row.clone()).is_none());
        row["message"]["usage"]["cache_read_input_tokens"] = json!(1);
        let failed = decode(row).unwrap();
        assert_eq!(failed.usage.cache_read, Some(1));
        assert_eq!(failed.usage.amount, None);
    }

    #[test]
    fn pi_uses_outer_uuid_even_with_request_and_message_ids() {
        let mut state = State::default();
        state
            .line(
                "pi",
                "p.jsonl",
                &json!({"type":"session","id":"p","timestamp":1}),
                0,
            )
            .unwrap();
        let row = json!({"type":"message","uuid":"u","message":{"role":"assistant","id":"m",
            "requestId":"r","timestamp":2,"usage":{"totalTokens":0,"cost":{"total":0}}}});
        let event = state.line("pi", "p.jsonl", &row, 10).unwrap().unwrap();
        assert_eq!(event.id, "u");
        assert_eq!(event.usage.total, Some(0));
        assert_eq!(event.usage.amount, None);
    }
}
