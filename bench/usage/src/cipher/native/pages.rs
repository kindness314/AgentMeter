//! Consume bound SQLCipher statements in place. The owner resets them even on
//! cancellation. No key, SQL text or connection pointer crosses the protocol.
use super::{api, check, Api, Statement, INVALID};
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::{collections::BTreeMap, ffi::CStr, io, slice, str};

#[derive(Deserialize)]
struct Options {
    periods: Option<[i64; 3]>,
    ranges: Option<Vec<Range>>,
    #[serde(default)]
    resume: bool,
}
#[derive(Deserialize)]
struct Range {
    from: i64,
    to: i64,
}
struct Cursor {
    api: &'static Api,
    stmt: Statement,
}
impl Cursor {
    // All access is synchronous and restricted to the current SQLITE_ROW.
    fn step(&mut self) -> io::Result<bool> {
        match unsafe { (self.api.step)(self.stmt) } {
            100 => Ok(true),
            101 => Ok(false),
            rc => check(rc).map(|_| false),
        }
    }
    fn integer(&self, col: i32) -> i64 {
        unsafe { (self.api.column_int64)(self.stmt, col) }
    }
    fn kind(&self, col: i32) -> i32 {
        unsafe { (self.api.column_type)(self.stmt, col) }
    }
    fn text(&self, col: i32) -> io::Result<&str> {
        unsafe {
            let bytes = (self.api.column_text)(self.stmt, col);
            if bytes.is_null() {
                return Err(INVALID.into());
            }
            let len = (self.api.column_bytes)(self.stmt, col) as usize;
            str::from_utf8(slice::from_raw_parts(bytes, len)).map_err(|_| INVALID.into())
        }
    }
    fn cell(&self, col: i32) -> io::Result<Value> {
        Ok(match self.kind(col) {
            1 => Value::from(self.integer(col)),
            2 => Value::from(unsafe { (self.api.column_double)(self.stmt, col) }),
            3 => Value::from(self.text(col)?),
            5 => Value::Null,
            _ => return Err(INVALID.into()),
        })
    }
}

#[derive(Default, Serialize)]
struct Metrics {
    total: Option<i64>,
    input: Option<i64>,
    output: Option<i64>,
    requests: u64,
    errors: u64,
    sessions: u64,
}
#[derive(Default, Serialize)]
struct Period {
    from: Option<i64>,
    to: i64,
    #[serde(flatten)]
    metrics: Metrics,
    tools: BTreeMap<String, Metrics>,
    #[serde(skip)]
    seen: bool,
}
impl Metrics {
    fn add(
        &mut self,
        values: [Option<i64>; 3],
        request: bool,
        error: bool,
        first: bool,
    ) -> io::Result<()> {
        for (dest, value) in [&mut self.total, &mut self.input, &mut self.output]
            .into_iter()
            .zip(values)
        {
            if let Some(n) = value {
                *dest = Some(dest.unwrap_or_default().checked_add(n).ok_or(INVALID)?);
            }
        }
        self.requests += u64::from(request);
        self.errors += u64::from(error);
        self.sessions += u64::from(first);
        Ok(())
    }
}

// Primary-key order keeps each (tool,instance,session) contiguous. Count it
// once per qualifying window, even if its first event was outside the window.
fn periods(c: &mut Cursor, [week, month, to]: [i64; 3]) -> io::Result<Vec<u8>> {
    let mut spans = [Some(week), Some(month), None].map(|from| Period {
        from,
        to,
        ..Default::default()
    });
    let mut last = [String::new(), String::new(), String::new()];
    let mut first = true;
    while c.step()? {
        let key = [c.text(0)?, c.text(1)?, c.text(2)?];
        if first || last != key {
            for (s, t) in last.iter_mut().zip(key) {
                t.clone_into(s);
            }
            for span in &mut spans {
                span.seen = false;
                if !span.tools.contains_key(key[0]) {
                    span.tools.insert(key[0].to_owned(), Metrics::default());
                }
            }
            first = false;
        }
        let time = c.integer(3);
        let values = if c.integer(4) != 0 {
            [5, 6, 7].map(|i| (c.kind(i) != 5).then(|| c.integer(i)))
        } else {
            [None; 3]
        };
        let request = c.integer(8) != 0;
        let error = c.integer(9) != 0;
        for span in &mut spans {
            if span.from.is_some_and(|from| time < from || time >= to) {
                continue;
            }
            let tool = span.tools.get_mut(key[0]).ok_or(INVALID)?;
            tool.add(values, request, error, !span.seen)?;
            span.metrics.add(values, request, error, !span.seen)?;
            span.seen = true;
        }
    }
    for span in &mut spans {
        span.tools.retain(|_, m| m.sessions > 0);
    }
    #[derive(Serialize)]
    struct ResultPeriods {
        week: Period,
        month: Period,
        all: Period,
    }
    let [week, month, all] = spans;
    Ok(serde_json::to_vec(&ResultPeriods { week, month, all })?)
}

type Row = Vec<Value>;
const TIME: usize = 4;
const KIND: usize = 5;
fn time(row: &Row) -> i64 {
    row[TIME].as_i64().unwrap()
}

// Never omit a session's start, its latest recovery evidence before either
// cutoff, or an identity that cannot fit in the desktop's expansion request.
fn compact(rows: &mut Vec<Row>, ranges: &[Range], names: &[&str]) {
    let mut start = 0;
    let mut kept = 0;
    let partial = names.len() - 1;
    while start < rows.len() {
        let mut end = start;
        let mut earliest = start;
        let mut latest = [None; 2];
        while end < rows.len() && rows[start][..3] == rows[end][..3] {
            let row = &rows[end];
            if time(row) < time(&rows[earliest]) {
                earliest = end;
            }
            if row[KIND] == "usage" {
                for (slot, r) in latest.iter_mut().zip(ranges) {
                    if time(row) < r.to && slot.is_none_or(|i: usize| time(row) > time(&rows[i])) {
                        *slot = Some(end);
                    }
                }
            }
            end += 1;
        }
        let mut anchor: Option<usize> = None;
        let mut expandable = None;
        for i in start..end {
            let row = &rows[i];
            if row[KIND] == "usage"
                && !ranges
                    .iter()
                    .any(|r| time(row) >= r.from && time(row) < r.to)
            {
                if let Some(a) = anchor {
                    let prior = &rows[a];
                    if i != earliest
                        && !latest.contains(&Some(i))
                        && ranges
                            .iter()
                            .all(|r| time(prior) < r.to || time(row) >= r.to)
                        && names
                            .iter()
                            .enumerate()
                            .skip(6)
                            .take_while(|(_, n)| **n != "attempt")
                            .all(|(k, n)| *n == "request" || row[k] == prior[k])
                        && *expandable.get_or_insert_with(|| {
                            json!({"type":"events","session":&row[..3],"paged":true})
                                .to_string()
                                .encode_utf16()
                                .count()
                                <= 4096
                        })
                    {
                        rows[a][partial] = Value::from(1);
                        continue;
                    }
                }
                anchor = Some(kept);
            }
            rows.swap(kept, i);
            kept += 1;
        }
        start = end;
    }
    rows.truncate(kept);
}

fn encode(rows: &[Row], names: &[&str], status: u8) -> io::Result<Vec<u8>> {
    use std::io::Write;
    let mut out = Vec::with_capacity(8192);
    out.push(status);
    if rows.is_empty() {
        return Ok(out);
    }
    write!(out, "[{},{{", rows.len())?;
    let mut comma = false;
    let mut base = None;
    for (idx, name) in names.iter().enumerate() {
        let first = &rows[0][idx];
        let constant = rows[1..].iter().all(|row| row[idx] == *first);
        if constant && first.is_null() {
            continue;
        }
        if comma {
            out.push(b',');
        }
        comma = true;
        serde_json::to_writer(&mut out, name)?;
        out.push(b':');
        if constant {
            serde_json::to_writer(&mut out, first)?;
            continue;
        }
        let offset = if *name == "time" && rows.len() >= 16 {
            first.as_i64().filter(|b| {
                rows.iter().all(|r| {
                    r[idx]
                        .as_i64()
                        .is_some_and(|v| v.abs_diff(*b) < b.unsigned_abs().div_ceil(1000))
                }) && !rows
                    .windows(4)
                    .any(|w| w[1..].iter().all(|r| r[idx] == w[0][idx]))
            })
        } else {
            None
        };
        if offset.is_some() {
            base = offset;
        }
        out.push(b'[');
        let mut i = 0;
        while i < rows.len() {
            if i > 0 {
                out.push(b',');
            }
            let value = &rows[i][idx];
            let mut end = i + 1;
            while end < rows.len() && rows[end][idx] == *value {
                end += 1;
            }
            let n = end - i;
            if n >= 4
                || n >= 2
                    && (value.is_null()
                        || value
                            .as_str()
                            .is_some_and(|s| s.encode_utf16().nth(1).is_some()))
            {
                serde_json::to_writer(&mut out, &(n, value))?;
            } else {
                for index in i..end {
                    if index > i {
                        out.push(b',');
                    }
                    if let Some(b) = offset {
                        write!(out, "{}", value.as_i64().ok_or(INVALID)? - b)?;
                    } else {
                        serde_json::to_writer(&mut out, value)?;
                    }
                }
            }
            i = end;
        }
        out.push(b']');
    }
    out.push(b'}');
    if let Some(b) = base {
        write!(out, ",{b}")?;
    }
    out.push(b']');
    Ok(out)
}

pub(crate) unsafe fn query(stmt: Statement, args: &[u8]) -> io::Result<Vec<u8>> {
    let options: Options = serde_json::from_slice(args)?;
    let mut c = Cursor { api: api()?, stmt };
    let columns = unsafe { (c.api.column_count)(stmt) };
    if let Some(times) = options.periods {
        if columns != 10 {
            return Err(INVALID.into());
        }
        return periods(&mut c, times);
    }
    let mut names = Vec::new();
    for i in 0..columns {
        let name = unsafe { (c.api.column_name)(stmt, i) };
        if name.is_null() {
            return Err(INVALID.into());
        }
        // A schema change can make sqlite3_step reprepare the statement.
        names.push(
            unsafe { CStr::from_ptr(name) }
                .to_str()
                .map_err(|_| INVALID)?
                .to_owned(),
        );
    }
    let mut names: Vec<&str> = names.iter().map(String::as_str).collect();
    let events = names.last() == Some(&"measuredFailure");
    if events {
        names.pop();
    }
    let width = names.len();
    if options.ranges.is_some() {
        names.push("partial");
    }
    let mut rows = Vec::with_capacity(512);
    let mut resume = options.resume;
    let mut status = b'+';
    while rows.len() < 512 {
        if !resume && !c.step()? {
            status = b'.';
            break;
        }
        let mut row = Vec::with_capacity(names.len());
        for i in 0..width {
            row.push(c.cell(i as i32)?);
        }
        if options.ranges.is_some() {
            row.push(Value::Null);
        }
        if events && c.integer(columns - 1) != 0 {
            if !resume {
                let mut error = row.clone();
                for (i, n) in names.iter().enumerate() {
                    if matches!(
                        *n,
                        "total"
                            | "input"
                            | "output"
                            | "cacheRead"
                            | "cacheWrite"
                            | "cacheWriteLong"
                            | "durationMs"
                            | "amount"
                            | "amountType"
                            | "currency"
                    ) {
                        error[i] = Value::Null;
                    }
                }
                rows.push(error);
                // Keep the statement on this row until the usage half is consumed.
                if rows.len() == 512 {
                    status = b'!';
                    break;
                }
            }
            for (i, n) in names.iter().enumerate() {
                match *n {
                    "kind" => row[i] = Value::from("usage"),
                    "failedUsage" => row[i] = Value::from(1),
                    "errorClass" => row[i] = Value::Null,
                    _ => (),
                }
            }
        }
        resume = false;
        rows.push(row);
    }
    if let Some(ranges) = options.ranges {
        compact(&mut rows, &ranges, &names);
    }
    encode(&rows, &names, status)
}
