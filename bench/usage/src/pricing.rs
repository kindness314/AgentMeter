use crate::{count, Event};
use rust_decimal::{prelude::ToPrimitive, Decimal};
use serde_json::Value;
use std::{collections::HashMap, io};
use time::{Date, OffsetDateTime, UtcOffset, Weekday};

type ByName<T> = HashMap<String, T>;
type History<T> = Vec<(i64, T)>;
type Catalog = ByName<ByName<PublicModel>>;

#[derive(Default)]
pub(crate) struct Book {
    manual: ByName<ByName<ByName<History<(String, Rate)>>>>,
    catalog: Catalog,
}

struct PublicModel {
    primary: History<Vec<Tier>>,
    reference: History<Vec<Tier>>,
}

struct Tier {
    above: u64,
    official: bool,
    peak: bool,
    rate: Rate,
}

struct Rate {
    input: Decimal,
    output: Decimal,
    read: Option<Decimal>,
    write: Option<Decimal>,
    long: Option<Decimal>,
}

fn inclusive(tool: &str) -> Option<bool> {
    match tool {
        "codex" | "gemini" => Some(true),
        "omp" | "pi" | "claude" | "opencode" | "antigravity" | "dsh" => Some(false),
        _ => None,
    }
}

fn decimal(value: &Value) -> Option<Decimal> {
    let n = value.as_f64().filter(|n| *n >= 0.0)?;
    Decimal::from_str_exact(&n.to_string()).ok()
}

fn optional_price(value: &Value) -> Option<Option<Decimal>> {
    if value.is_null() {
        Some(None)
    } else {
        decimal(value).map(Some)
    }
}

impl Rate {
    fn parse(value: &Value) -> Option<Self> {
        Some(Self {
            input: decimal(&value["input"])?,
            output: decimal(&value["output"])?,
            read: optional_price(value.get("cacheRead")?)?,
            write: optional_price(value.get("cacheWrite")?)?,
            long: optional_price(&value["cacheWriteLong"])?,
        })
    }

    fn covers(&self, reads: u64, writes: u64) -> bool {
        (reads == 0 || self.read.is_some()) && (writes == 0 || self.write.is_some())
    }

    fn cost(
        &self,
        input: u64,
        output: u64,
        reads: u64,
        writes: u64,
        long: Option<u64>,
    ) -> Option<f64> {
        let write = self.write.unwrap_or_default();
        let long_rate = self.long.unwrap_or(write);
        let long = if writes > 0 && long_rate != write {
            long?
        } else {
            0
        };
        let mut sum = Decimal::ZERO;
        for (tokens, price) in [
            (input, self.input),
            (output, self.output),
            (reads, self.read.unwrap_or_default()),
            (writes.checked_sub(long)?, write),
            (long, long_rate),
        ] {
            if tokens != 0 {
                sum = sum.checked_add(price.checked_mul(tokens.into())?)?;
            }
        }
        // Carry the per-million exponent into the final conversion, even for tiny rates.
        if sum.scale() > 22 {
            return Some(sum.to_f64()? / 1e6);
        }
        sum.set_scale(sum.scale() + 6).ok()?;
        sum.to_f64()
    }
}

fn local_start(value: &Value) -> Option<i64> {
    let text = value.as_str()?;
    if text.len() != 10
        || !text.bytes().enumerate().all(|(i, b)| {
            if i == 4 || i == 7 {
                b == b'-'
            } else {
                b.is_ascii_digit()
            }
        })
    {
        return None;
    }
    let year = text[..4].parse().ok()?;
    if year == 0 {
        return None;
    }
    let date = Date::from_calendar_date(
        year,
        text[5..7].parse::<u8>().ok()?.try_into().ok()?,
        text[8..].parse().ok()?,
    )
    .ok()?;
    let midnight = date.midnight().assume_utc().unix_timestamp();
    let offset = |t| {
        UtcOffset::local_offset_at(OffsetDateTime::from_unix_timestamp(t).ok()?)
            .ok()
            .map(|o| i64::from(o.whole_seconds()))
    };
    // Prefer the earlier offset for a repeated midnight. A gap moves the start forward.
    let before = offset(midnight - 26 * 3600)?;
    let mut start = midnight - before;
    let current = offset(start)?;
    if current != before && offset(midnight - current)? == current {
        start = midnight - current;
    }
    (start + offset(start)? < midnight + 86400).then_some(start * 1000)
}

fn latest<T>(history: &[(i64, T)], time: i64) -> Option<&T> {
    let end = history.partition_point(|(from, _)| *from <= time);
    history[..end].last().map(|(_, value)| value)
}

fn tier(history: &[(i64, Vec<Tier>)], time: i64, prompt: u64) -> Option<&Tier> {
    let tiers = latest(history, time)?;
    // A removed model has an empty tier list. The first tier includes zero tokens.
    let end = tiers.partition_point(|t| t.above < prompt);
    tiers.get(end.saturating_sub(1))
}

fn history(value: &Value, updated: u64, reference: bool) -> Option<History<Vec<Tier>>> {
    let versions = value.as_array()?;
    let first = versions.first()?;
    if first["rule"].is_null() || (!reference && count(&first["from"])? != 0) {
        return None;
    }
    let mut result = Vec::with_capacity(versions.len());
    let mut previous = 0;
    for version in versions {
        let from = count(&version["from"])?;
        if from < previous || from > updated {
            return None;
        }
        previous = from;
        for field in ["official", "conflict"] {
            if !version[field].is_null() && !version[field].is_boolean() {
                return None;
            }
        }
        let official = version["official"] == true;
        if official && (reference || !(from..=updated).contains(&count(&version["checked"])?)) {
            return None;
        }
        let rule = version.get("rule")?;
        let mut tiers = Vec::new();
        if !rule.is_null() {
            let rates = rule.as_array()?;
            if count(&rates.first()?["above"])? != 0 {
                return None;
            }
            let mut last = None;
            for raw in rates {
                let above = count(&raw["above"])?;
                if last.is_some_and(|n| above <= n) {
                    return None;
                }
                last = Some(above);
                let mut rate = Rate::parse(raw)?;
                if rate.long.is_some() && rate.write.is_none() {
                    return None;
                }
                if !official {
                    rate.long = None;
                }
                let peak = !raw["peakFactor"].is_null();
                if peak && (!official || count(&raw["peakFactor"])? != 2) {
                    return None;
                }
                tiers.push(Tier {
                    above,
                    official,
                    peak,
                    rate,
                });
            }
        }
        result.push((from as i64, tiers));
    }
    Some(result)
}

fn parse_catalog(value: &Value) -> Option<Catalog> {
    let updated = count(&value["updated"])?;
    let expected = count(&value["count"])?;
    if updated > 8_640_000_000_000_000 || expected == 0 {
        return None;
    }
    if !value["officialStatus"].is_null() {
        for n in value["officialStatus"].as_object()?.values() {
            count(n)?;
        }
    }
    let prices = value["prices"].as_object()?;
    let references = &value["references"];
    if !references.is_null()
        && references
            .as_object()?
            .keys()
            .any(|key| !prices.contains_key(key))
    {
        return None;
    }
    let mut catalog = Catalog::new();
    let mut active = 0;
    for (key, versions) in prices {
        let pair: [String; 2] = serde_json::from_str(key).ok()?;
        if pair.iter().any(String::is_empty) || serde_json::to_string(&pair).ok()? != *key {
            return None;
        }
        let [provider, model] = pair;
        let primary = history(versions, updated, false)?;
        if !primary.last()?.1.is_empty() {
            active += 1;
        }
        let reference = match references.get(key) {
            Some(v) => history(v, updated, true)?,
            None => Vec::new(),
        };
        catalog
            .entry(provider)
            .or_default()
            .insert(model, PublicModel { primary, reference });
    }
    (active == expected).then_some(catalog)
}

fn is_peak(time: i64) -> Option<bool> {
    // 2026-08-16 16:00 UTC, the first verified instant for this schedule.
    if time < 1_786_896_000_000 {
        return None;
    }
    let date = OffsetDateTime::from_unix_timestamp(time / 1000).ok()?;
    if matches!(date.weekday(), Weekday::Saturday | Weekday::Sunday)
        || !matches!(date.hour(), 1..=3 | 6..=9)
    {
        return Some(false);
    }
    let day = date.month() as u16 * 100 + u16::from(date.day());
    let holiday = match date.year() {
        2026 => {
            matches!(day, 101..=103 | 215..=223 | 404..=406 | 501..=505 | 619..=621 | 925..=927 | 1001..=1007)
        }
        2027 => {
            matches!(day, 101..=103 | 205..=213 | 403..=405 | 501..=505 | 609 | 915 | 1001..=1007)
        }
        _ => return None,
    };
    Some(!holiday)
}

impl Book {
    pub(crate) fn new(rules: &Value, catalog: &Value) -> io::Result<Self> {
        let invalid = || io::Error::new(io::ErrorKind::InvalidInput, "invalid pricing rule");
        let mut book = Self::default();
        for rule in rules.as_array().ok_or_else(invalid)? {
            let tool = rule["tool"].as_str().ok_or_else(invalid)?;
            let model = rule["model"].as_str().ok_or_else(invalid)?;
            let provider = rule["provider"].as_str().ok_or_else(invalid)?;
            let currency = rule["currency"].as_str().ok_or_else(invalid)?;
            let rate = Rate::parse(rule).ok_or_else(invalid)?;
            if model.trim().is_empty()
                || currency.len() != 3
                || !currency.bytes().all(|b| b.is_ascii_uppercase())
                || rate.read.is_none()
                || rate.write.is_none()
                || (inclusive(tool).ok_or_else(invalid)? && rate.write != Some(Decimal::ZERO))
            {
                return Err(invalid());
            }
            let from = match rule.get("effectiveFrom") {
                Some(date) => local_start(date).ok_or_else(invalid)?,
                None => i64::MIN,
            };
            book.manual
                .entry(tool.into())
                .or_default()
                .entry(model.into())
                .or_default()
                .entry(provider.into())
                .or_default()
                .push((from, (currency.into(), rate)));
        }
        for periods in book
            .manual
            .values_mut()
            .flat_map(|m| m.values_mut())
            .flat_map(|m| m.values_mut())
        {
            periods.sort_unstable_by_key(|p| p.0);
            if periods.windows(2).any(|pair| pair[0].0 == pair[1].0) {
                return Err(invalid());
            }
        }
        // A damaged public cache must never disable valid manual rules.
        book.catalog = parse_catalog(catalog).unwrap_or_default();
        Ok(book)
    }

    pub(crate) fn price(&self, tool: &str, event: &Event) -> Option<(String, f64)> {
        let u = &event.usage;
        let currency = event.currency.as_deref().filter(|s| !s.is_empty());
        if let Some(amount) = u.amount {
            return Some((currency.unwrap_or("USD").into(), amount));
        }
        if currency.is_some() {
            return None;
        }
        let model = event.model.as_deref()?;
        let provider = event.provider.as_deref().unwrap_or("");
        let (input, output, reads) = (u.input?, u.output?, u.cache_read?);
        let (fresh, writes, prompt) = if inclusive(tool)? {
            (input.checked_sub(reads)?, 0, input)
        } else {
            let writes = u.cache_write?;
            (
                input,
                writes,
                input.checked_add(reads)?.checked_add(writes)?,
            )
        };
        let cost = |rate: &Rate| rate.cost(fresh, output, reads, writes, u.cache_long);
        if let Some((currency, rate)) = self
            .manual
            .get(tool)
            .and_then(|models| models.get(model))
            .and_then(|hosts| hosts.get(provider))
            .and_then(|periods| latest(periods, event.time))
        {
            return Some((currency.clone(), cost(rate)?));
        }
        let host = match (provider, tool) {
            ("", "codex") => "openai",
            ("", "gemini") => "google",
            ("", "claude") => "anthropic",
            _ => provider,
        };
        let public = self.catalog.get(host)?.get(model)?;
        let mut selected = tier(&public.primary, event.time, prompt)?;
        let mut peak = selected.peak && is_peak(event.time)?;
        if selected.official && !selected.rate.covers(reads, writes) {
            selected = tier(&public.reference, event.time, prompt)?;
            peak = false;
        }
        if !selected.rate.covers(reads, writes) {
            return None;
        }
        let amount = cost(&selected.rate)?;
        Some(("USD".into(), if peak { amount * 2.0 } else { amount }))
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::Usage;
    use serde_json::json;

    fn row() -> Event {
        let mut row = Event::new(
            "s",
            "id",
            5,
            Usage {
                input: Some(3),
                output: Some(0),
                cache_read: Some(0),
                cache_write: Some(0),
                ..Usage::default()
            },
        );
        row.model = Some("m".into());
        row
    }

    fn catalog(tiers: Value) -> Value {
        json!({"updated":10,"count":1,"prices":{"[\"anthropic\",\"m\"]":[
            {"from":0,"official":true,"checked":10,"rule":tiers}
        ]}})
    }

    #[test]
    fn reported_zero_survives_missing_usage_and_overrides_manual_rates() {
        let book = Book::new(
            &json!([{"tool":"codex","model":"m","provider":"","currency":"EUR",
            "input":1,"output":2,"cacheRead":0.5,"cacheWrite":0}]),
            &Value::Null,
        )
        .unwrap();
        let mut e = row();
        e.usage.cache_read = Some(2);
        e.usage.cache_write = None;
        assert_eq!(book.price("codex", &e), Some(("EUR".into(), 2e-6)));
        e.usage.cache_read = Some(4);
        assert_eq!(book.price("codex", &e), None);
        e.usage.amount = Some(0.0);
        assert_eq!(book.price("codex", &e), Some(("USD".into(), 0.0)));
        e.currency = Some("JPY".into());
        e.usage.output = None;
        assert_eq!(book.price("codex", &e), Some(("JPY".into(), 0.0)));
    }

    #[test]
    fn manual_periods_are_local_exact_and_unique() {
        let base = json!({"tool":"claude","model":"m","provider":"","currency":"CNY",
            "input":0.1,"output":0,"cacheRead":0,"cacheWrite":0});
        let mut dated = base.clone();
        dated["effectiveFrom"] = json!("2024-02-29");
        dated["input"] = json!(0);
        let book = Book::new(&json!([dated, base]), &Value::Null).unwrap();
        let mut e = row();
        let noon = OffsetDateTime::from_unix_timestamp(1709208000).unwrap();
        let offset = UtcOffset::local_offset_at(noon).unwrap();
        e.time = noon.replace_offset(offset).unix_timestamp() * 1000 - 43_200_000;
        assert_eq!(book.price("claude", &e), Some(("CNY".into(), 0.0)));
        e.time -= 1;
        assert_eq!(book.price("claude", &e), Some(("CNY".into(), 3e-7)));
        e.provider = Some("anthropic".into());
        assert_eq!(book.price("claude", &e), None);
        assert!(Book::new(&json!([dated, dated]), &Value::Null).is_err());
        dated["effectiveFrom"] = json!("2023-02-29");
        assert!(Book::new(&json!([dated]), &Value::Null).is_err());
    }

    #[test]
    fn tiers_use_the_full_prompt_and_split_long_writes_only_when_needed() {
        let data = catalog(json!([
            {"above":0,"input":1,"output":2,"cacheRead":0,"cacheWrite":2},
            {"above":5,"input":2,"output":4,"cacheRead":1,"cacheWrite":3,"cacheWriteLong":5}
        ]));
        let book = Book::new(&json!([]), &data).unwrap();
        let mut e = row();
        e.usage.cache_write = Some(2);
        assert_eq!(book.price("claude", &e), Some(("USD".into(), 7e-6)));
        e.usage.cache_read = Some(1);
        assert_eq!(book.price("claude", &e), None);
        e.usage.cache_long = Some(1);
        assert_eq!(book.price("claude", &e), Some(("USD".into(), 15e-6)));
        e.usage.cache_long = Some(3);
        assert_eq!(book.price("claude", &e), None);
        e.usage.cache_write = None;
        assert_eq!(book.price("claude", &e), None);
    }

    #[test]
    fn reference_replaces_whole_missing_cache_tariff_only_during_observation() {
        let mut data =
            catalog(json!([{"above":0,"input":1,"output":2,"cacheRead":null,"cacheWrite":null}]));
        data["references"] = json!({"[\"anthropic\",\"m\"]":[
            {"from":6,"rule":[{"above":0,"input":3,"output":2,"cacheRead":1,"cacheWrite":null}]},
            {"from":7,"rule":null}
        ]});
        let book = Book::new(&json!([]), &data).unwrap();
        let mut e = row();
        assert_eq!(book.price("claude", &e), Some(("USD".into(), 3e-6)));
        e.usage.cache_read = Some(1);
        assert_eq!(book.price("claude", &e), None);
        e.time = 6;
        assert_eq!(book.price("claude", &e), Some(("USD".into(), 1e-5)));
        e.time = 7;
        assert_eq!(book.price("claude", &e), None);
        data["count"] = json!(2);
        e.usage.cache_read = Some(0);
        assert_eq!(
            Book::new(&json!([]), &data).unwrap().price("claude", &e),
            None
        );
    }

    #[test]
    fn peak_windows_exclude_holidays_and_unknown_schedules() {
        let data = catalog(
            json!([{"above":0,"input":1,"output":2,"cacheRead":null,"cacheWrite":null,"peakFactor":2}]),
        );
        let book = Book::new(&json!([]), &data).unwrap();
        let mut e = row();
        for (stamp, amount) in [
            ("2026-08-16T15:59:59Z", None),
            ("2026-12-14T01:00:00Z", Some(6e-6)),
            ("2026-12-14T04:00:00Z", Some(3e-6)),
            ("2026-12-13T06:00:00Z", Some(3e-6)),
            ("2027-02-09T06:00:00Z", Some(3e-6)),
            ("2028-01-04T06:00:00Z", None),
        ] {
            e.time = crate::timestamp(&json!(stamp)).unwrap();
            assert_eq!(book.price("claude", &e).map(|p| p.1), amount, "{stamp}");
        }
    }
}
