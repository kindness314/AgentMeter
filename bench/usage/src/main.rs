use serde::Deserialize;
use std::{collections::BTreeMap, fs::File, io::{self, BufRead, BufReader, Seek, SeekFrom}, path::Path, thread, time::Instant};

type Totals = BTreeMap<String, [u64; 8]>;

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct Usage {
    input: Option<f64>, output: Option<f64>, cache_read: Option<f64>,
    cache_write: Option<f64>, total_tokens: Option<f64>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct Event<'a> {
    #[serde(borrow)]
    tool: std::borrow::Cow<'a, str>,
    usage: Usage,
    cost_micros: Option<f64>,
}

fn count(v: Option<f64>) -> Option<u64> {
    v.filter(|n| (0.0..=9007199254740991.0).contains(n) && n.fract() == 0.0).map(|n| n as u64)
}

// Input contract: one numeric usage projection per event, after identity resolution.
fn add(row: Event<'_>, totals: &mut Totals) -> io::Result<()> {
    let tool = row.tool.as_ref();
    let u = row.usage;
    let input = count(u.input);
    let output = count(u.output);
    let read = count(u.cache_read).unwrap_or(0);
    let write = count(u.cache_write).unwrap_or(0);
    let total = count(u.total_tokens).or_else(|| {
        let sum = input? + output? + if tool == "codex" { 0 } else { read + write };
        (sum <= 9007199254740991).then_some(sum)
    });
    let s = match totals.get_mut(tool) {
        Some(s) => s,
        None => totals.entry(tool.to_owned()).or_default(),
    };
    accumulate(s, [1, total.is_some() as u64, total.unwrap_or(0), input.unwrap_or(0),
        output.unwrap_or(0), read, write, count(row.cost_micros).unwrap_or(0)])
}

fn accumulate(s: &mut [u64; 8], values: [u64; 8]) -> io::Result<()> {
    for (slot, value) in s.iter_mut().zip(values) {
        *slot = slot.checked_add(value).filter(|n| *n <= 9007199254740991).ok_or(io::ErrorKind::InvalidData)?;
    }
    Ok(())
}

// Each segment owns rows whose first byte is in [start, end). Input is immutable.
fn segment(path: &Path, start: u64, end: u64) -> io::Result<Totals> {
    let mut reader = BufReader::with_capacity(256 * 1024, File::open(path)?);
    let mut at = start;
    if start > 0 {
        reader.seek(SeekFrom::Start(start - 1))?;
        at = start - 1 + reader.skip_until(b'\n')? as u64;
    }
    let mut line = Vec::new();
    let mut totals = Totals::new();
    while at < end {
        let n = reader.read_until(b'\n', &mut line)?;
        if n == 0 { return Err(io::ErrorKind::UnexpectedEof.into()); }
        at += n as u64;
        add(serde_json::from_slice(&line)?, &mut totals)?;
        line.clear();
    }
    Ok(totals)
}

fn scan(path: &Path, parallel: bool) -> io::Result<Totals> {
    let size = path.metadata()?.len();
    if !parallel { return segment(path, 0, size); }
    thread::scope(|scope| {
        let jobs = (0..4).map(|i| scope.spawn(move || segment(path, size*i/4, size*(i+1)/4))).collect::<Vec<_>>();
        let mut totals = Totals::new();
        for job in jobs {
            for (tool, row) in job.join().expect("reader panicked")? {
                accumulate(totals.entry(tool).or_default(), row)?;
            }
        }
        Ok(totals)
    })
}

fn main() -> io::Result<()> {
    let path = std::env::args_os().nth(1).ok_or(io::ErrorKind::InvalidInput)?;
    let start = Instant::now();
    let totals = scan(Path::new(&path), std::env::args_os().skip(2).any(|x| x == "--parallel"))?;
    println!("{} {}", start.elapsed().as_secs_f64() * 1000.0, serde_json::to_string(&totals)?);
    if std::env::args_os().skip(2).any(|x| x == "--sample") { io::stdin().read_line(&mut String::new())?; }
    Ok(())
}
