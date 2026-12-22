use std::{
    io::{self, BufRead, ErrorKind, Write},
    path::PathBuf,
};
use usage_bench::Collector;

fn main() -> io::Result<()> {
    let mut args = std::env::args_os().skip(1);
    let root = PathBuf::from(args.next().ok_or(ErrorKind::InvalidInput)?);
    let (mut store, mut history, mut prices) = (None, None, None);
    while let Some(flag) = args.next() {
        let target = match flag.to_str() {
            Some("--store") => &mut store,
            Some("--history") => &mut history,
            Some("--prices") => &mut prices,
            _ => return Err(ErrorKind::InvalidInput.into()),
        };
        if target
            .replace(PathBuf::from(args.next().ok_or(ErrorKind::InvalidInput)?))
            .is_some()
        {
            return Err(ErrorKind::InvalidInput.into());
        }
    }
    let mut collector = Collector::open(
        &root,
        store.as_deref(),
        history.as_deref(),
        prices.as_deref(),
    )
    .map_err(|e| io::Error::from(e.kind()))?;
    let mut out = io::stdout().lock();
    for line in io::stdin().lock().lines() {
        let line = line?;
        let reply = serde_json::from_str(&line)
            .map_err(io::Error::from)
            .and_then(|req| collector.scan(req));
        match reply {
            Ok(result) => serde_json::to_writer(&mut out, &result)?,
            Err(e) => {
                // Never echo a path, a raw JSON fragment or a parser's diagnostic.
                let reason = match e.kind() {
                    ErrorKind::Unsupported => "unsupported",
                    ErrorKind::NotFound | ErrorKind::PermissionDenied | ErrorKind::WouldBlock => {
                        "locked"
                    }
                    _ => "malformed",
                };
                write!(out, "{{\"error\":\"{reason}\"}}")?;
            }
        }
        writeln!(out)?;
        out.flush()?;
    }
    Ok(())
}
