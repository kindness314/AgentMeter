//! Borrow the common Pi / OMP assistant measurement directly from its line.
//! Rows with control signals, ambiguous aliases or unusual types need the
//! general state machine. This path never deserializes message bodies.
use super::*;
use serde::{ser::SerializeMap, Deserialize, Serialize};
use serde_json::value::RawValue;

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct Message<'a> {
    #[serde(rename = "type")]
    kind: &'a str,
    id: &'a str,
    timestamp: &'a RawValue,
    #[serde(rename = "isApiErrorMessage")]
    _error: Option<()>,
    #[serde(rename = "payload")]
    _payload: Option<()>,
    request_id: Option<&'a str>,
    #[serde(borrow)]
    message: Reply<'a>,
}
#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct Reply<'a> {
    role: &'a str,
    #[serde(rename = "errorMessage")]
    _error: Option<()>,
    #[serde(rename = "stopReason", alias = "stop_reason")]
    _stop: Option<()>,
    request_id: Option<&'a str>,
    model: Option<&'a str>,
    provider: Option<&'a str>,
    api: Option<&'a str>,
    #[serde(alias = "durationMs")]
    duration: Option<u64>,
    #[serde(borrow)]
    content: Option<&'a RawValue>,
    usage: Measurement,
}
#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct Measurement {
    #[serde(alias = "input_tokens")]
    input: u64,
    #[serde(alias = "output_tokens")]
    output: u64,
    #[serde(alias = "cache_read_input_tokens", alias = "cached_input_tokens")]
    cache_read: Option<u64>,
    #[serde(alias = "cache_creation_input_tokens")]
    cache_write: Option<u64>,
    #[serde(alias = "total_tokens")]
    total_tokens: Option<u64>,
    cost: Option<Cost>,
}
#[derive(Deserialize)]
struct Cost {
    total: Option<f64>,
}
struct Usage<'a> {
    message: Message<'a>,
    state: &'a State,
    time: i64,
}
fn valid(s: &str) -> bool {
    !s.is_empty() && s.encode_utf16().count() <= 1024 && !s.bytes().any(|b| b < 32)
}
impl Serialize for Usage<'_> {
    fn serialize<S: serde::Serializer>(&self, s: S) -> Result<S::Ok, S::Error> {
        let mut fields = s.serialize_map(None)?;
        let row = &self.message;
        let m = &row.message;
        let u = &m.usage;
        let state = self.state;
        fields.serialize_entry("session", &state.session)?;
        fields.serialize_entry("id", row.id)?;
        fields.serialize_entry("time", &self.time)?;
        fields.serialize_entry("kind", "usage")?;
        fields.serialize_entry("origin", state.origin)?;
        for (key, v) in [
            ("project", state.project.as_deref()),
            ("parent", state.parent.as_deref()),
            ("entry", state.entry.as_deref()),
            (
                "model",
                m.model.filter(|s| valid(s)).or(state.model.as_deref()),
            ),
            (
                "provider",
                m.provider
                    .filter(|s| valid(s))
                    .or(state.provider.as_deref()),
            ),
            ("protocol", m.api.filter(|s| valid(s))),
            (
                "request",
                row.request_id.or(m.request_id).filter(|s| valid(s)),
            ),
        ] {
            if let Some(text) = v {
                fields.serialize_entry(key, text)?;
            }
        }
        fields.serialize_entry("input", &u.input)?;
        fields.serialize_entry("output", &u.output)?;
        for (key, v) in [
            ("cacheRead", u.cache_read),
            ("cacheWrite", u.cache_write),
            ("durationMs", m.duration),
        ] {
            if let Some(n) = v {
                fields.serialize_entry(key, &n)?;
            }
        }
        let total = u.total_tokens.unwrap_or_else(|| {
            u.input + u.output + u.cache_read.unwrap_or(0) + u.cache_write.unwrap_or(0)
        });
        fields.serialize_entry("total", &total)?;
        fields.serialize_entry("metering", "输入、输出、缓存读写分列")?;
        if let Some(amount) = u.cost.as_ref().and_then(|c| c.total).filter(|n| *n > 0.) {
            fields.serialize_entry("amount", &amount)?;
            fields.serialize_entry("amountType", "estimated")?;
            fields.serialize_entry("currency", "USD")?;
        }
        fields.end()
    }
}

impl Batch<'_> {
    pub(super) fn measurement(&mut self, raw: &str) -> io::Result<bool> {
        if !matches!(self.tool, "pi" | "omp")
            || self.state.session.is_empty()
            || self.state.forked_at.is_some()
        {
            return Ok(false);
        }
        let Ok(row) = serde_json::from_str::<Message>(raw) else {
            return Ok(false);
        };
        let reply = &row.message;
        if row.kind != "message"
            || !valid(row.id)
            || reply.role != "assistant"
            || reply.content.is_some_and(|s| s.get().starts_with('['))
        {
            return Ok(false);
        }
        let raw_time = row.timestamp.get();
        let time = if let Some(iso) = raw_time.strip_prefix('"').and_then(|s| s.strip_suffix('"')) {
            let Ok(t) =
                time::OffsetDateTime::parse(iso, &time::format_description::well_known::Rfc3339)
            else {
                return Ok(false);
            };
            t.unix_timestamp_nanos().div_euclid(1_000_000) as i64
        } else if let Ok(t) = raw_time.parse::<i64>() {
            t
        } else {
            return Ok(false);
        };
        let u = &reply.usage;
        if time.unsigned_abs() >= 1 << 53
            || [
                Some(u.input),
                Some(u.output),
                u.cache_read,
                u.cache_write,
                u.total_tokens,
                reply.duration,
            ]
            .into_iter()
            .flatten()
            .any(|v| v >= 1 << 53)
        {
            return Ok(false);
        }
        if self.state.parent.as_deref().is_some_and(|p| !p.is_empty())
            && self.state.start.is_some_and(|start| time < start)
        {
            return Ok(true);
        }
        let key = format!("{}\0{}", self.state.session, row.id);
        if self.seen.insert(key, None).is_none() && self.state.next >= self.offset {
            self.events.push(&Usage {
                message: row,
                state: &self.state,
                time,
            })?;
        }
        Ok(true)
    }
}
