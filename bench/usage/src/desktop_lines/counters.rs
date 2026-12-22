use super::*;

const SAFE: u64 = (1 << 53) - 1;

#[derive(Default)]
struct Tokens {
    input: Option<u64>,
    output: Option<u64>,
    read: Option<u64>,
    write: Option<u64>,
    long: Option<u64>,
    total: Option<u64>,
}

impl Tokens {
    fn parse(u: &Value, tool: &str) -> Self {
        let input = count(first([&u["input"], &u["input_tokens"]]));
        let output = count(first([&u["output"], &u["output_tokens"]]));
        let read = count(first([
            &u["cacheRead"],
            &u["cache_read_input_tokens"],
            &u["cached_input_tokens"],
        ]));
        let aggregate = first([&u["cacheWrite"], &u["cache_creation_input_tokens"]]);
        let mut write = count(aggregate);
        let mut long = None;
        if tool == "claude" {
            let buckets = &u["cache_creation"];
            let short = buckets.get("ephemeral_5m_input_tokens");
            let hour = buckets.get("ephemeral_1h_input_tokens");
            let five = short.and_then(count);
            let one = hour.and_then(count);
            if aggregate.is_null() {
                write = match (short, hour) {
                    (None, _) => one,
                    (_, None) => five,
                    _ => five.zip(one).map(|(a, b)| a + b).filter(|n| *n <= SAFE),
                };
            }
            long = one.filter(|h| {
                write.is_some_and(|w| *h <= w && (short.is_none() || five == Some(w - *h)))
            });
        }
        let total = count(first([&u["totalTokens"], &u["total_tokens"]])).or_else(|| {
            let mut sum = input? + output?;
            if tool != "codex" {
                sum += read.unwrap_or(0) + write.unwrap_or(0);
            }
            (tool != "claude" || sum <= SAFE).then_some(sum)
        });
        Self {
            input,
            output,
            read,
            write,
            long,
            total,
        }
    }

    fn write_to(self, event: &mut Value, tool: &str) {
        for (key, value) in [
            ("input", self.input),
            ("output", self.output),
            ("cacheRead", self.read),
            ("cacheWrite", self.write),
            ("cacheWriteLong", self.long),
            ("total", self.total),
        ] {
            if let Some(n) = value {
                event[key] = n.into();
            }
        }
        event["metering"] = if tool == "codex" {
            "输入包含缓存读取，输出包含推理"
        } else {
            "输入、输出、缓存读写分列"
        }
        .into();
    }
}

pub(super) fn measure(event: &mut Value, usage: &Value, tool: &str) {
    Tokens::parse(usage, tool).write_to(event, tool);
}

#[derive(Clone, Copy)]
struct Snapshot {
    input: Option<u64>,
    output: Option<u64>,
    read: Option<u64>,
    total: u64,
}

impl Snapshot {
    fn step(self, before: Option<Self>) -> Option<Tokens> {
        if self.total == 0 || before.is_some_and(|v| self.total == v.total) {
            return None;
        }
        let mut usage = Tokens {
            input: self.input,
            output: self.output,
            read: self.read,
            total: Some(self.total),
            ..Tokens::default()
        };
        if let Some(old) = before.filter(|v| v.total < self.total) {
            let delta = |a: Option<u64>, b: Option<u64>| a?.checked_sub(b?);
            usage.input = delta(self.input, old.input);
            usage.output = delta(self.output, old.output);
            usage.read = delta(self.read, old.read);
            usage.total = Some(self.total - old.total);
        }
        Some(usage)
    }
}

#[derive(Clone, Default)]
pub(super) struct Counters {
    previous: Option<Snapshot>,
    reported: Option<Snapshot>,
    inferred: bool,
    previous_id: Option<String>,
    counter_time: Option<i64>,
    ids: HashMap<u64, u64>,
}

impl Counters {
    pub(super) fn update(
        &mut self,
        info: &Value,
        time: Option<i64>,
        inherited: bool,
        event: &mut Value,
    ) -> bool {
        let last = &info["last_token_usage"];
        let current = &info["total_token_usage"];
        let has_last = nonempty(last);
        let reported = count(&current["total_tokens"]);
        let total = reported.or_else(|| {
            if current["total_tokens"].is_null() {
                Tokens::parse(current, "codex").total.filter(|t| *t <= SAFE)
            } else {
                None
            }
        });
        let mut legacy = None;
        let mut duplicate = false;
        let usage = if let Some(total) = total {
            let snapshot = Snapshot {
                input: count(&current["input_tokens"]),
                output: count(&current["output_tokens"]),
                read: count(&current["cached_input_tokens"]),
                total,
            };
            let before = self.previous.replace(snapshot);
            let old = self.reported;
            let was_inferred = self.inferred;
            self.inferred = reported.is_none();
            if reported.is_some() {
                self.reported = Some(snapshot);
            }
            // Inherited turns seed the counters without claiming any event IDs.
            if inherited {
                return false;
            }
            let single = count(&last["total_tokens"]).is_some();
            // v4 advanced its baseline only on explicit totals.
            let prior = if reported.is_none() {
                has_last.then(|| Tokens::parse(last, "codex"))
            } else if was_inferred && old.map(|s| s.total) != Some(total) && total > 0 {
                if single {
                    Some(Tokens::parse(last, "codex"))
                } else {
                    snapshot.step(old)
                }
            } else {
                None
            };
            match snapshot.step(before) {
                Some(step) if single => {
                    let mut response = Tokens::parse(last, "codex");
                    if response.total == step.total
                        && (response.input.is_none() || response.input == step.input)
                        && (response.output.is_none() || response.output == step.output)
                    {
                        response.input = response.input.or(step.input);
                        response.output = response.output.or(step.output);
                        if step.read <= response.input {
                            response.read = response.read.or(step.read);
                        }
                    }
                    response
                }
                Some(step) => {
                    legacy = prior;
                    step
                }
                None => match prior {
                    Some(old) if total > 0 && self.previous_id.is_some() => {
                        duplicate = true;
                        old
                    }
                    _ => return false,
                },
            }
        } else if has_last && !inherited {
            Tokens::parse(last, "codex")
        } else {
            return false;
        };
        let id = if let Some(request) = event["request"].as_str() {
            request.to_owned()
        } else {
            let baseline = if has_last {
                self.reported
            } else {
                self.previous
            };
            let counter = baseline.map(|s| s.total).or(usage.total);
            let mut id = format!(
                "tokens-{}-{}",
                time.map_or_else(|| "NaN".into(), |v| v.to_string()),
                counter.map_or_else(|| "undefined".into(), |v| v.to_string())
            );
            if let (false, Some(total), Some(counter)) = (duplicate, total, counter) {
                if self.counter_time != time {
                    self.counter_time = time;
                    self.ids.clear();
                }
                if *self.ids.entry(counter).or_insert(total) != total {
                    id.push_str(&format!("-{total}"));
                }
            }
            id
        };
        if duplicate {
            if self.previous_id.as_ref() == Some(&id) {
                return false;
            }
            event["codexDuplicateOf"] = json!(self.previous_id);
        } else if total.is_some() {
            self.previous_id = Some(id.clone());
        }
        if let Some(old) = legacy {
            old.write_to(&mut event["codexLegacy"], "codex");
        }
        usage.write_to(event, "codex");
        event["id"] = id.into();
        event["kind"] = "usage".into();
        true
    }
}
