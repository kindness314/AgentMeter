use crate::{count, label, timestamp, Event, Usage};
use serde_json::Value;
use std::{
    collections::HashMap,
    io::{self, ErrorKind},
};

#[derive(Clone, Default, serde::Serialize, serde::Deserialize)]
pub(crate) struct State {
    pub(crate) session: String,
    model: Option<String>,
    provider: Option<String>,
    parent: Option<String>,
    start: i64,
    forked_at: Option<String>,
    embedded_parent: bool,
    inherited_turn: bool,
    previous: Option<Snapshot>,
    reported: Option<u64>,
    counter_time: i64,
    counter_ids: HashMap<u64, u64>,
}

#[derive(Clone, Copy, serde::Serialize, serde::Deserialize)]
struct Snapshot {
    input: Option<u64>,
    output: Option<u64>,
    cache_read: Option<u64>,
    total: u64,
}

fn first<const N: usize>(values: [&Value; N]) -> &Value {
    values
        .into_iter()
        .find(|v| !v.is_null())
        .unwrap_or(&Value::Null)
}

pub(crate) fn parent_id(header: &Value) -> Option<&str> {
    let parent = label(first([
        &header["source"]["subagent"]["thread_spawn"]["parent_thread_id"],
        &header["parentSessionId"],
        &header["parentSession"],
        &header["forked_from_id"],
        &header["branchOf"],
    ]))?;
    let mut base = parent.rsplit(['/', '\\']).next()?;
    if let Some((prefix, name)) = base.split_once('_') {
        let date = prefix.as_bytes();
        if date.len() > 11
            && date[4] == b'-'
            && date[7] == b'-'
            && date[10] == b'T'
            && date[..4].iter().all(u8::is_ascii_digit)
            && date[5..7].iter().all(u8::is_ascii_digit)
            && date[8..10].iter().all(u8::is_ascii_digit)
        {
            base = name;
        }
    }
    let id = base
        .strip_suffix(".jsonl.gz")
        .or_else(|| base.strip_suffix(".jsonl"))
        .unwrap_or(base);
    (!id.is_empty()).then_some(id)
}

fn tokens(u: &Value) -> Usage {
    let input = count(first([&u["input"], &u["input_tokens"]]));
    let output = count(first([&u["output"], &u["output_tokens"]]));
    // Input already includes cache reads and output already includes reasoning.
    let total = count(first([&u["totalTokens"], &u["total_tokens"]])).or_else(|| {
        let sum = input? + output?;
        (sum < 1 << 53).then_some(sum)
    });
    Usage {
        input,
        output,
        total,
        cache_read: count(first([
            &u["cacheRead"],
            &u["cache_read_input_tokens"],
            &u["cached_input_tokens"],
        ])),
        cache_write: count(first([&u["cacheWrite"], &u["cache_creation_input_tokens"]])),
        ..Usage::default()
    }
}

fn difference(current: Option<u64>, previous: Option<u64>) -> Option<u64> {
    current?.checked_sub(previous?)
}

impl Snapshot {
    fn step(mut self, before: Option<Self>) -> Option<Usage> {
        if self.total == 0 || before.is_some_and(|old| old.total == self.total) {
            return None;
        }
        // A lower total starts a fresh counter. Individual fields can also drop or disappear.
        if let Some(old) = before.filter(|old| old.total < self.total) {
            self.input = difference(self.input, old.input);
            self.output = difference(self.output, old.output);
            self.cache_read = difference(self.cache_read, old.cache_read);
            self.total -= old.total;
        }
        Some(Usage {
            input: self.input,
            output: self.output,
            cache_read: self.cache_read,
            total: Some(self.total),
            ..Usage::default()
        })
    }
}

impl State {
    fn usage(&mut self, current: &Value, last: Option<&Value>) -> Option<(Usage, Option<u64>)> {
        let reported = count(&current["total_tokens"]);
        let total = if current["total_tokens"].is_null() {
            tokens(current).total
        } else {
            reported
        };
        let Some(total) = total else {
            return Some((tokens(last?), None));
        };
        let snapshot = Snapshot {
            input: count(&current["input_tokens"]),
            output: count(&current["output_tokens"]),
            cache_read: count(&current["cached_input_tokens"]),
            total,
        };
        // Even a repeated or inherited snapshot sets the baseline for the next request.
        if reported.is_some() {
            self.reported = reported;
        }
        let step = snapshot.step(self.previous.replace(snapshot))?;
        let Some(last) = last.filter(|u| count(&u["total_tokens"]).is_some()) else {
            return Some((step, Some(total)));
        };
        let mut usage = tokens(last);
        // A cumulative delta can span multiple requests. Only fill a matching single request.
        if usage.total == step.total
            && (usage.input.is_none() || usage.input == step.input)
            && (usage.output.is_none() || usage.output == step.output)
        {
            usage.input = usage.input.or(step.input);
            usage.output = usage.output.or(step.output);
            if let Some(input) = usage.input {
                usage.cache_read = usage.cache_read.or(step.cache_read.filter(|&n| n <= input));
            }
        }
        Some((usage, Some(total)))
    }

    fn counter_id(&mut self, time: i64, counter: Option<u64>, total: Option<u64>) -> String {
        let Some(counter) = counter else {
            return format!("tokens-{time}-undefined");
        };
        if let Some(total) = total {
            if self.counter_time != time {
                self.counter_time = time;
                self.counter_ids.clear();
            }
            // The first snapshot owns the short ID. Equal requests in the same millisecond
            // can still be distinguished by their different cumulative totals.
            if *self.counter_ids.entry(counter).or_insert(total) != total {
                return format!("tokens-{time}-{counter}-{total}");
            }
        }
        format!("tokens-{time}-{counter}")
    }

    pub(crate) fn line(&mut self, row: &Value, _position: u64) -> io::Result<Option<Event>> {
        let payload = &row["payload"];
        let time = || {
            timestamp(first([
                &row["timestamp"],
                &payload["timestamp"],
                &row["message"]["timestamp"],
            ]))
        };
        if row["type"] == "session_meta" {
            let id = label(&payload["id"]).ok_or(ErrorKind::InvalidData)?;
            if self.parent.as_deref() == Some(id) {
                self.embedded_parent = true;
                return Ok(None);
            }
            self.start = time().ok_or(ErrorKind::InvalidData)?;
            if id != self.session {
                id.clone_into(&mut self.session);
                self.previous = None;
                self.reported = None;
                self.counter_ids.clear();
                self.model = None;
            }
            self.provider = label(&payload["model_provider"]).map(str::to_owned);
            self.parent = parent_id(payload).map(str::to_owned);
            self.forked_at = label(&payload["forkedAt"]).map(str::to_owned);
            self.embedded_parent = false;
            self.inherited_turn = false;
            return Ok(None);
        }
        if self.session.is_empty() {
            return Err(ErrorKind::Unsupported.into());
        }
        if let Some(marker) = self.forked_at.as_deref() {
            if row["id"].as_str() == Some(marker) {
                self.forked_at = None;
            }
            return Ok(None);
        }
        if row["type"] == "turn_context" {
            self.model = label(&payload["model"]).map(str::to_owned);
            if let Some(provider) = label(&payload["model_provider"]) {
                self.provider = Some(provider.to_owned());
            }
        }
        if row["type"] != "event_msg" {
            return Ok(None);
        }
        let kind = payload["type"].as_str();
        if self.embedded_parent {
            // Replayed rows can have rewritten timestamps. Native turn times are whole seconds.
            let started = count(&payload["started_at"]);
            let inherited = started.is_some_and(|s| (s as i64) < self.start.div_euclid(1000));
            match kind {
                Some("task_started" | "turn_started") => {
                    self.inherited_turn = inherited;
                    self.embedded_parent = inherited;
                }
                Some("task_complete" | "turn_complete") if started.is_some() => {
                    self.inherited_turn = inherited
                }
                _ => {}
            }
        }
        if kind != Some("token_count") {
            return Ok(None);
        }
        let info = &payload["info"];
        let last = info
            .get("last_token_usage")
            .filter(|v| v.as_object().is_some_and(|m| !m.is_empty()));
        let Some((usage, total)) = self.usage(&info["total_token_usage"], last) else {
            return Ok(None);
        };
        if self.inherited_turn {
            return Ok(None);
        }
        let time = time().ok_or(ErrorKind::InvalidData)?;
        if self.parent.is_some() && time < self.start {
            return Ok(None);
        }
        let request = label(first([
            &row["requestId"],
            &row["message"]["requestId"],
            &payload["request_id"],
        ]));
        let id = request.map(str::to_owned).unwrap_or_else(|| {
            let counter = if last.is_some() { self.reported } else { total };
            self.counter_id(time, counter.or(usage.total), total)
        });
        let mut event = Event::new(&self.session, &id, time, usage);
        event.request = request.map(str::to_owned);
        event.model = label(&payload["model"])
            .or(self.model.as_deref())
            .map(str::to_owned);
        event.provider = self.provider.clone();
        Ok(Some(event))
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    fn session(payload: Value) -> State {
        let mut state = State::default();
        let header = json!({"type":"session_meta", "timestamp":10500, "payload":payload});
        assert!(state.line(&header, 0).unwrap().is_none());
        state
    }

    fn sample(time: i64, cumulative: Value, last: Value) -> Value {
        json!({"type":"event_msg", "timestamp":time, "payload":{"type":"token_count", "info":{
            "total_token_usage":cumulative, "last_token_usage":last
        }}})
    }

    #[test]
    fn inferred_totals_survive_confirmation_resets_and_missing_components() {
        let mut state = session(json!({"id":"s"}));
        let mut record = |current| state.line(&sample(11000, current, Value::Null), 0).unwrap();
        let initial = record(
            json!({"input_tokens":10, "output_tokens":2, "cached_input_tokens":7,
            "reasoning_output_tokens":1}),
        )
        .unwrap();
        assert_eq!(initial.usage.total, Some(12));
        assert_eq!(initial.usage.cache_read, Some(7));
        assert!(record(json!({"total_tokens":12, "input_tokens":10, "output_tokens":2})).is_none());
        let next =
            record(json!({"input_tokens":14, "output_tokens":1, "cached_input_tokens":9})).unwrap();
        assert_eq!(
            next.usage,
            Usage {
                input: Some(4),
                total: Some(3),
                ..Usage::default()
            }
        );
        let reset =
            record(json!({"input_tokens":2, "output_tokens":1, "cached_input_tokens":1})).unwrap();
        assert_eq!(reset.usage.input, Some(2));
        assert_eq!(reset.usage.cache_read, Some(1));
        assert!(record(json!({"total_tokens":0})).is_none());
        assert_eq!(
            record(json!({"total_tokens":7})).unwrap().usage.total,
            Some(7)
        );
    }

    #[test]
    fn fills_only_consistent_single_request_fields_and_preserves_explicit_zero() {
        let mut state = session(json!({"id":"s"}));
        let mut record = |n: u64, last| {
            let current = json!({"input_tokens":100*n, "output_tokens":10*n,
                "cached_input_tokens":40*n, "total_tokens":110*n});
            state
                .line(&sample(11000, current, last), 0)
                .unwrap()
                .unwrap()
                .usage
        };
        assert_eq!(
            record(1, json!({"total_tokens":110})),
            Usage {
                input: Some(100),
                output: Some(10),
                cache_read: Some(40),
                total: Some(110),
                ..Usage::default()
            }
        );
        assert_eq!(
            record(
                2,
                json!({"input_tokens":5, "output_tokens":2, "total_tokens":7})
            )
            .cache_read,
            None
        );
        let mismatch = record(3, json!({"input_tokens":80, "total_tokens":110}));
        assert_eq!((mismatch.output, mismatch.cache_read), (None, None));
        assert_eq!(
            record(4, json!({"cached_input_tokens":0, "total_tokens":110})).cache_read,
            Some(0)
        );
        assert_eq!(
            record(5, json!({"input_tokens":5, "output_tokens":2})).total,
            Some(110)
        );
    }

    #[test]
    fn inferred_increments_at_one_instant_keep_distinct_ids_across_resume() {
        let mut state = session(json!({"id":"s"}));
        let row = |n| {
            sample(
                11000,
                json!({"input_tokens":n, "output_tokens":0}),
                json!({"total_tokens":20}),
            )
        };
        assert_eq!(
            state.line(&row(20), 10).unwrap().unwrap().id,
            "tokens-11000-20"
        );
        let mut resumed = state.clone();
        assert_eq!(
            resumed.line(&row(40), 20).unwrap().unwrap().id,
            "tokens-11000-20-40"
        );
        assert!(resumed.line(&row(40), 30).unwrap().is_none());
        let confirm = sample(
            12000,
            json!({"total_tokens":40}),
            json!({"total_tokens":20}),
        );
        assert!(resumed.line(&confirm, 40).unwrap().is_none());
        assert_eq!(
            resumed.line(&row(60), 50).unwrap().unwrap().id,
            "tokens-11000-40"
        );
    }

    #[test]
    fn last_only_usage_honors_request_identity_and_does_not_move_the_snapshot() {
        let mut state = session(json!({"id":"s"}));
        let first = sample(11000, json!({"total_tokens":30}), Value::Null);
        state.line(&first, 0).unwrap();
        let mut row = sample(
            12000,
            json!({"input_tokens":20, "output_tokens":40, "total_tokens":-1}),
            json!({"input":9, "output":3, "cache_read_input_tokens":5, "cache_creation_input_tokens":2}),
        );
        row["payload"]["request_id"] = json!("req");
        let event = state.line(&row, 1).unwrap().unwrap();
        assert_eq!(event.id, "req");
        assert_eq!(event.request.as_deref(), Some("req"));
        assert_eq!(
            event.usage,
            Usage {
                input: Some(9),
                output: Some(3),
                cache_read: Some(5),
                cache_write: Some(2),
                total: Some(12),
                ..Usage::default()
            }
        );
        let next = sample(13000, json!({"total_tokens":43}), Value::Null);
        assert_eq!(state.line(&next, 2).unwrap().unwrap().usage.total, Some(13));
    }

    #[test]
    fn embedded_parent_seeds_the_delta_without_owning_the_child_turn() {
        let mut state = session(
            json!({"id":"child", "forked_from_id":"C:\\logs\\2026-01-01T00-00-00Z_parent.jsonl.gz"}),
        );
        let parent = json!({"type":"session_meta", "timestamp":1000, "payload":{"id":"parent"}});
        let turn = |sec| json!({"type":"event_msg", "timestamp":11000, "payload":{"type":"task_started", "started_at":sec}});
        let usage = |n| sample(11000, json!({"total_tokens":n}), Value::Null);
        for row in [parent, turn(9), usage(100), turn(10)] {
            assert!(state.line(&row, 0).unwrap().is_none());
        }
        let event = state.line(&usage(107), 0).unwrap().unwrap();
        assert_eq!(event.session, "child");
        assert_eq!(event.usage.total, Some(7));
        let joined = json!({"type":"session_meta", "timestamp":11000, "payload":{"id":"other"}});
        state.line(&joined, 0).unwrap();
        let event = state.line(&usage(107), 0).unwrap().unwrap();
        assert_eq!(event.session, "other");
        assert_eq!(event.usage.total, Some(107));
    }

    #[test]
    fn marker_skips_through_the_fork_but_older_timestamps_seed_the_delta() {
        let mut state = session(json!({"id":"child", "forkedAt":"cut",
            "source":{"subagent":{"thread_spawn":{"parent_thread_id":"p"}}}}));
        let mut cut = sample(10000, json!({"total_tokens":50}), Value::Null);
        cut["id"] = json!("cut");
        assert!(state.line(&cut, 1).unwrap().is_none());
        let next = sample(11000, json!({"total_tokens":60}), Value::Null);
        assert_eq!(
            state.clone().line(&next, 2).unwrap().unwrap().usage.total,
            Some(60)
        );
        let old = sample(10499, json!({"total_tokens":55}), Value::Null);
        assert!(state.line(&old, 2).unwrap().is_none());
        assert_eq!(state.line(&next, 3).unwrap().unwrap().usage.total, Some(5));
    }

    #[test]
    fn requires_valid_metadata_and_usage_time_but_ignores_non_usage() {
        let mut state = State::default();
        let mut row = sample(11000, Value::Null, json!({"total_tokens":5}));
        assert_eq!(
            state.line(&row, 0).err().unwrap().kind(),
            io::ErrorKind::Unsupported
        );
        let invalid = json!({"type":"session_meta", "payload":{"id":"s"}});
        assert_eq!(
            state.line(&invalid, 0).err().unwrap().kind(),
            io::ErrorKind::InvalidData
        );
        let mut state = session(json!({"id":"s"}));
        row["timestamp"] = Value::Null;
        assert_eq!(
            state.line(&row, 1).err().unwrap().kind(),
            io::ErrorKind::InvalidData
        );
        row["payload"]["type"] = json!("error");
        assert!(state.line(&row, 2).unwrap().is_none());
        assert!(state
            .line(&sample(11000, Value::Null, Value::Null), 3)
            .unwrap()
            .is_none());
    }
}
