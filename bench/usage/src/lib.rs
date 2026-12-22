mod assistant;
mod cipher;
mod codex;
mod databases;
mod documents;
#[cfg(all(windows, target_arch = "x86_64"))]
mod desktop;
#[cfg(all(windows, target_arch = "x86_64"))]
mod desktop_lines;
#[cfg(all(windows, target_arch = "x86_64"))]
mod desktop_documents;
#[cfg(all(windows, target_arch = "x86_64"))]
mod desktop_databases;
#[cfg(all(windows, target_arch = "x86_64"))]
use desktop::unpack;
mod ledger;
mod pricing;
mod session;
mod source;
mod store;
use ledger::{Ledger, States};
use pricing::Book;
use store::Store;

use serde::{Deserialize, Serialize};
use serde_json::Value;
use std::{
    collections::HashMap,
    io,
    path::{Path, PathBuf},
};
use time::{format_description::well_known::Rfc3339, OffsetDateTime};

fn count(v: &Value) -> Option<u64> {
    v.as_f64()
        .filter(|n| (0.0..=9007199254740991.0).contains(n) && n.fract() == 0.0)
        .map(|n| n as u64)
}
fn label(v: &Value) -> Option<&str> {
    v.as_str()
        .filter(|s| !s.is_empty() && s.encode_utf16().count() <= 1024 && !s.bytes().any(|b| b < 32))
}
fn timestamp(v: &Value) -> Option<i64> {
    if let Some(n) = v.as_f64() {
        return (n.abs() <= 8.64e15).then_some(n as i64);
    }
    let stamp = OffsetDateTime::parse(v.as_str()?, &Rfc3339).ok()?;
    Some(stamp.unix_timestamp_nanos().div_euclid(1_000_000) as i64)
}

#[derive(Default, Clone, Debug, PartialEq, Serialize, Deserialize)]
struct Usage {
    input: Option<u64>,
    output: Option<u64>,
    cache_read: Option<u64>,
    cache_write: Option<u64>,
    cache_long: Option<u64>,
    total: Option<u64>,
    amount: Option<f64>,
}
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
struct Event {
    model: Option<String>,
    provider: Option<String>,
    currency: Option<String>,
    omp_path: Option<String>,
    failed: bool,
    legacy: bool,
    session: String,
    id: String,
    time: i64,
    usage: Usage,
    request: Option<String>,
    replaces: Vec<String>,
}
impl Usage {
    fn measured(&self) -> bool {
        [
            self.input,
            self.output,
            self.cache_read,
            self.cache_write,
            self.total,
        ]
        .into_iter()
        .flatten()
        .any(|v| v > 0)
            || self.amount.is_some_and(|v| v > 0.)
    }
}
impl Event {
    fn new(session: &str, id: &str, time: i64, usage: Usage) -> Self {
        Self {
            model: None,
            provider: None,
            currency: None,
            omp_path: None,
            failed: false,
            legacy: false,
            session: session.into(),
            id: id.into(),
            time,
            usage,
            request: None,
            replaces: vec![],
        }
    }
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
pub struct Request {
    tool: String,
    relative: Option<String>,
    instance: String,
    #[serde(rename = "type")]
    operation: Option<String>,
}

#[derive(Default, Serialize, Deserialize, Clone)]
#[serde(rename_all = "camelCase")]
struct Totals {
    count: u64,
    known: u64,
    total: u128,
    input: u128,
    output: u128,
    cache_read: u128,
    cache_write: u128,
    cache_write_long: u128,
    amount: f64,
    costs: std::collections::BTreeMap<String, f64>,
    unpriced: u64,
}
impl Totals {
    fn change(&mut self, tool: &str, book: &Book, event: &Event, add: bool) {
        let u = &event.usage;
        if let Some((currency, cost)) = book.price(tool, event) {
            let value = self.costs.entry(currency).or_default();
            if add {
                *value += cost;
            } else {
                *value -= cost;
            }
        } else if add {
            self.unpriced += 1;
        } else {
            self.unpriced -= 1;
        }
        let update = |value: &mut u128, n: Option<u64>| {
            let n = u128::from(n.unwrap_or_default());
            if add {
                *value += n
            } else {
                *value -= n
            }
        };
        if add {
            self.count += 1;
            self.known += u64::from(u.total.is_some());
            self.amount += u.amount.unwrap_or_default();
        } else {
            self.count -= 1;
            self.known -= u64::from(u.total.is_some());
            self.amount -= u.amount.unwrap_or_default();
        }
        update(&mut self.total, u.total);
        update(&mut self.input, u.input);
        update(&mut self.output, u.output);
        update(&mut self.cache_read, u.cache_read);
        update(&mut self.cache_write, u.cache_write);
        update(&mut self.cache_write_long, u.cache_long);
    }
}

impl Event {
    fn merge_claude(&self, time: i64, request: &Option<String>, next: &Usage) -> Usage {
        let mut old = self.usage.clone();
        if self.request.is_some() && request.is_some() && &self.request != request {
            return old;
        }
        if old.total.is_none() && next.total.is_some() {
            return Usage {
                amount: old.amount.or(next.amount),
                ..next.clone()
            };
        }
        old.amount = old.amount.or(next.amount);
        if let Some(write) = next.cache_write {
            if time == self.time
                && old.input == next.input
                && old.output == next.output
                && old.cache_read == next.cache_read
                && (old.cache_write.is_none()
                    || old.cache_write == Some(write)
                        && old.cache_long.is_none()
                        && next.cache_long.is_some())
            {
                if let (None, Some(input), Some(output)) = (old.cache_write, old.input, old.output)
                {
                    let sum = input + output + old.cache_read.unwrap_or_default();
                    if old.total == Some(sum) && next.total == Some(sum + write) {
                        old.total = next.total;
                    }
                }
                old.cache_write = Some(write);
                old.cache_long = next.cache_long;
            }
        }
        old
    }
}

#[derive(Serialize)]
pub struct Snapshot {
    states: States,
    children: usize,
    from: u64,
    next: u64,
    read: u64,
    sessions: usize,
    #[serde(flatten)]
    totals: Totals,
}

pub struct Collector {
    root: PathBuf,
    ledgers: HashMap<(String, String), Ledger>,
    book: Book,
    store: Option<Store>,
}
impl Collector {
    pub fn new(root: &Path) -> io::Result<Self> {
        let root = root.canonicalize()?;
        if !root.is_dir() {
            return Err(io::ErrorKind::NotADirectory.into());
        }
        Ok(Self {
            root,
            ledgers: HashMap::new(),
            book: Book::default(),
            store: None,
        })
    }
    pub fn open(
        root: &Path,
        storage: Option<&Path>,
        history: Option<&Path>,
        prices: Option<&Path>,
    ) -> io::Result<Self> {
        let mut this = Self::new(root)?;
        let data = prices.map(std::fs::read).transpose()?.unwrap_or_default();
        if prices.is_some() {
            let config: Value = serde_json::from_slice(&data)?;
            this.book = Book::new(&config["rules"], &config["catalog"])?;
        }
        if let Some(path) = storage {
            this.store = Some(Store::open(path, &this.root, history, &data, &this.book)?);
        } else if history.is_some() {
            return Err(io::ErrorKind::InvalidInput.into());
        }
        Ok(this)
    }
    pub fn scan(&mut self, request: Request) -> io::Result<Snapshot> {
        let Request {
            tool,
            instance,
            relative,
            operation,
        } = request;
        if instance.is_empty()
            || instance.len() > 1024
            || !matches!(
                tool.as_str(),
                "pi" | "omp"
                    | "claude"
                    | "codex"
                    | "gemini"
                    | "opencode"
                    | "cursor"
                    | "dsh"
                    | "antigravity"
            )
        {
            return Err(io::ErrorKind::InvalidInput.into());
        }
        let scan = match (relative, operation.as_deref()) {
            (Some(relative), None) => {
                Some((source::resolve(&self.root, &tool, &relative)?, relative))
            }
            (None, Some("snapshot")) => None,
            _ => return Err(io::ErrorKind::InvalidInput.into()),
        };
        let key = (tool, instance);
        let ledger = match self.ledgers.entry(key.clone()) {
            std::collections::hash_map::Entry::Occupied(e) => e.into_mut(),
            std::collections::hash_map::Entry::Vacant(e) => e.insert(match &self.store {
                Some(db) => db.load(&key)?,
                None => Ledger::default(),
            }),
        };
        let Some((path, relative)) = scan else {
            return Ok(ledger.snapshot(0, 0, 0));
        };
        let batch = source::read(
            &key.0,
            &relative,
            &path,
            ledger.streams.get(&relative),
            &ledger.paths,
        )?;
        let snapshot = (batch.from, batch.next, batch.read);
        if batch.cursor.is_some() || !batch.sessions.is_empty() {
            if let Err(error) = ledger.apply(
                &key,
                &self.book,
                self.store.as_ref(),
                &relative,
                &path,
                batch,
            ) {
                // A failed transaction must also discard its unpublished in-memory changes.
                self.ledgers.remove(&key);
                return Err(error);
            }
        }
        Ok(ledger.snapshot(snapshot.0, snapshot.1, snapshot.2))
    }
}
