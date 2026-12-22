use crate::{assistant, codex, databases, documents, session, timestamp, Event};
use flate2::read::MultiGzDecoder;
use regex::Regex;
use ruzstd::decoding::StreamingDecoder;
use serde::{Deserialize, Serialize};
use serde_json::Value;
use sha2::{Digest, Sha256};
use std::collections::HashMap;
use std::{
    fs::{self, File, Metadata},
    io::{self, BufRead, BufReader, ErrorKind, Read, Seek, SeekFrom},
    path::{Path, PathBuf},
    sync::LazyLock,
    time::SystemTime,
};

const LIMIT: u64 = 64 * 1024 * 1024;
const BAD: ErrorKind = ErrorKind::InvalidData;
const UNSUPPORTED: ErrorKind = ErrorKind::Unsupported;
const UUID: &str = r"[a-fA-F0-9]{8}-(?:[a-fA-F0-9]{4}-){3}[a-fA-F0-9]{12}";
static ID: LazyLock<Regex> = LazyLock::new(|| Regex::new(&format!("^{UUID}$")).unwrap());
static CURSOR: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(&format!(
        r"(?i)(?:^|/)agent-transcripts/(?:{UUID}/(?:subagents/)?)?({UUID})\.(?:jsonl|txt)$"
    ))
    .unwrap()
});
static PRIVATE: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(r"(?i)(?:^|[/._-])(?:auth|oauth|credentials?|api[_-]?keys?|secrets?|tokens?|settings|config|history|debug|telemetry|cookies?)(?:[/._-]|$)").unwrap()
});
static GEMINI: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r"(?:^|/)chats/session-[\w.-]+\.jsonl?$").unwrap());
static OPEN: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(r"^(?:storage/)?message/ses_[a-zA-Z0-9_-]+/msg_[a-zA-Z0-9_-]+\.json$").unwrap()
});

fn generation(name: &str) -> Option<u64> {
    let stem = name
        .strip_suffix(".zstd")
        .unwrap_or(name)
        .strip_suffix(".jsonl")?;
    if stem == "session" {
        return Some(0);
    }
    let version = stem.strip_prefix("session.v")?;
    if version.starts_with('0') || !version.bytes().all(|b| b.is_ascii_digit()) {
        return None;
    }
    version.parse().ok()
}

pub(super) fn resolve(root: &Path, tool: &str, relative: &str) -> io::Result<PathBuf> {
    let database = databases::matches(tool, relative);
    if relative.contains(['\\', ':'])
        || relative.split('/').any(|p| {
            p.is_empty()
                || (p.starts_with('.') && !(database && p == ".segments"))
                || p.ends_with([' ', '.'])
        })
    {
        return Err(UNSUPPORTED.into());
    }
    let name = relative.rsplit('/').next().unwrap();
    let allowed = database
        || match tool {
            "pi" | "omp" | "codex" | "claude" => {
                let n = name.to_ascii_lowercase();
                !PRIVATE.is_match(relative)
                    && !(tool == "omp"
                        && matches!(n.as_str(), "changes.jsonl" | "changes.jsonl.gz"))
                    && (n.ends_with(".jsonl")
                        || n.ends_with(".jsonl.gz")
                        || tool == "codex" && n.ends_with(".jsonl.zst"))
            }
            "dsh" => generation(name).is_some(),
            "gemini" => GEMINI.is_match(relative),
            "opencode" => OPEN.is_match(relative) && !PRIVATE.is_match(relative),
            "cursor" => CURSOR.is_match(relative),
            "antigravity" => matches!(
                relative,
                "cache/conversation_metadata.json" | "conversation_metadata.json"
            ),
            _ => false,
        };
    if !allowed {
        return Err(UNSUPPORTED.into());
    }
    let path = root.join(relative);
    let canonical = path.canonicalize()?;
    if !canonical.starts_with(root) || canonical != path || !canonical.is_file() {
        return Err(UNSUPPORTED.into());
    }
    Ok(canonical)
}

#[derive(Clone, Serialize, Deserialize)]
enum Parser {
    Assistant(assistant::State),
    Codex(codex::State),
}
#[derive(PartialEq, Serialize, Deserialize)]
struct Stamp {
    created: Option<SystemTime>,
    modified: SystemTime,
    size: u64,
}
impl Stamp {
    fn new(meta: Metadata) -> io::Result<Self> {
        Ok(Self {
            created: meta.created().ok(),
            modified: meta.modified()?,
            size: meta.len(),
        })
    }
}
#[derive(Serialize, Deserialize)]
pub(super) struct Cursor {
    stamp: Stamp,
    wal: Option<Stamp>,
    tracker: session::Tracker,
    next: u64,
    anchor: [u8; 32],
    parser: Option<Parser>,
}
#[derive(Default)]
pub(super) struct Batch {
    pub from: u64,
    pub next: u64,
    pub read: u64,
    pub events: Vec<Event>,
    pub cursor: Option<Cursor>,
    pub sessions: Vec<String>,
    pub signals: Vec<session::Signal>,
}

fn anchor(file: &mut File, offset: u64) -> io::Result<[u8; 32]> {
    let mut buf = [0; 4096];
    let n = offset.min(4096);
    file.seek(SeekFrom::Start(offset - n))?;
    file.read_exact(&mut buf[..n as usize])?;
    Ok(Sha256::digest(&buf[..n as usize]).into())
}

struct Lines<'a> {
    tool: &'a str,
    relative: &'a str,
    state: Parser,
    tracker: session::Tracker,
    signals: Vec<session::Signal>,
    tail: Vec<u8>,
    position: u64,
    events: Vec<Event>,
}
impl Lines<'_> {
    fn consume(&mut self, bytes: &[u8], newline: bool, pending: bool) -> io::Result<()> {
        if bytes.len() as u64 > LIMIT {
            return Err(BAD.into());
        }
        let row = bytes.trim_ascii();
        if !row.is_empty() {
            let value: Value = match serde_json::from_slice(row) {
                Ok(value) => value,
                Err(_) if pending => return Ok(()),
                Err(_) => return Err(BAD.into()),
            };
            let event = match &mut self.state {
                Parser::Codex(s) => s.line(&value, self.position)?,
                Parser::Assistant(s) => s.line(self.tool, self.relative, &value, self.position)?,
            };
            if let Some(signal) = self
                .tracker
                .line(self.tool, self.relative, &value, self.position)
            {
                self.signals.push(signal);
            }
            if let Some(e) = event {
                self.events.push(e);
            }
        }
        self.position += bytes.len() as u64 + u64::from(newline);
        Ok(())
    }
    fn chunk(&mut self, bytes: &[u8]) -> io::Result<()> {
        for part in bytes.split_inclusive(|b| *b == b'\n') {
            let complete = part.last() == Some(&b'\n');
            let data = &part[..part.len() - usize::from(complete)];
            if self.tail.is_empty() && complete {
                self.consume(data, true, false)?;
                continue;
            }
            if self.tail.len() + data.len() > LIMIT as usize {
                return Err(BAD.into());
            }
            self.tail.extend_from_slice(data);
            if complete {
                let mut line = std::mem::take(&mut self.tail);
                self.consume(&line, true, false)?;
                line.clear();
                self.tail = line;
            }
        }
        Ok(())
    }
}

// Enforce one output budget across every concatenated frame, including frames without a size.
pub(crate) fn decode(
    mut input: impl Read,
    relative: &str,
    mut sink: impl FnMut(&[u8]) -> io::Result<()>,
) -> io::Result<()> {
    let lower = relative.to_ascii_lowercase();
    let packed = lower.ends_with(".zst") || lower.ends_with(".zstd");
    let mut remaining = if lower.ends_with(".zstd") {
        LIMIT
    } else if packed || lower.ends_with(".gz") {
        8 * LIMIT
    } else {
        u64::MAX
    };
    let mut buf = vec![0; 256 * 1024];
    let mut pump = |reader: &mut dyn Read| -> io::Result<u64> {
        let before = remaining;
        loop {
            let n = reader.read(&mut buf)?;
            if n == 0 {
                return Ok(before - remaining);
            }
            remaining = remaining.checked_sub(n as u64).ok_or(BAD)?;
            sink(&buf[..n])?;
        }
    };
    if packed {
        let mut src = BufReader::new(input);
        let mut frames = 0;
        while !src.fill_buf()?.is_empty() {
            frames += 1;
            if frames > 65536 {
                return Err(BAD.into());
            }
            let mut word = [0; 4];
            src.read_exact(&mut word)?;
            if u32::from_le_bytes(word) >> 4 == 0x184d2a5 {
                src.read_exact(&mut word)?;
                let skip = u32::from_le_bytes(word) as u64;
                if io::copy(&mut src.by_ref().take(skip), &mut io::sink())? != skip {
                    return Err(BAD.into());
                }
                continue;
            }
            let mut decoder =
                StreamingDecoder::new_with_max_window_size(word.as_slice().chain(&mut src), LIMIT)
                    .map_err(|_| BAD)?;
            let expected = decoder.decoder.content_size();
            let actual = pump(&mut decoder)?;
            if expected != 0 && actual != expected {
                return Err(BAD.into());
            }
            if let Some(sum) = decoder.decoder.get_checksum_from_data() {
                if decoder.decoder.get_calculated_checksum() != Some(sum) {
                    return Err(BAD.into());
                }
            }
        }
        if frames == 0 {
            return Err(BAD.into());
        }
    } else if lower.ends_with(".gz") {
        pump(&mut MultiGzDecoder::new(input))?;
    } else {
        pump(&mut input)?;
    }
    Ok(())
}

fn sidecar(path: &Path, suffix: &str) -> io::Result<Option<Stamp>> {
    let mut name = path.as_os_str().to_owned();
    name.push(suffix);
    match fs::symlink_metadata(name) {
        Ok(info) if info.is_file() => Stamp::new(info).map(Some),
        Ok(_) => Err(UNSUPPORTED.into()),
        Err(e) if e.kind() == ErrorKind::NotFound => Ok(None),
        Err(e) => Err(e),
    }
}
fn wal_stamp(path: &Path) -> io::Result<Option<Stamp>> {
    if sidecar(path, "-journal")?.is_some_and(|s| s.size > 0) {
        return Err(ErrorKind::WouldBlock.into());
    }
    sidecar(path, "-wal")
}

pub(super) fn read(
    tool: &str,
    relative: &str,
    path: &Path,
    prior: Option<&Cursor>,
    omp: &HashMap<String, String>,
) -> io::Result<Batch> {
    let mut batch = Batch::default();
    if tool == "cursor" {
        batch
            .sessions
            .push(CURSOR.captures(relative).ok_or(UNSUPPORTED)?[1].to_owned());
        return Ok(batch);
    }
    if databases::matches(tool, relative) {
        let stamp = Stamp::new(path.metadata()?)?;
        let wal = wal_stamp(path)?;
        batch.next = stamp.size;
        if prior.is_some_and(|c| c.stamp == stamp && c.wal == wal) {
            batch.from = batch.next;
            return Ok(batch);
        }
        (batch.events, batch.signals) = databases::read(tool, path, omp)?;
        if stamp != Stamp::new(path.metadata()?)? || wal != wal_stamp(path)? {
            return Err(ErrorKind::WouldBlock.into());
        }
        batch.read = stamp.size + wal.as_ref().map_or(0, |s| s.size);
        batch.cursor = Some(Cursor {
            stamp,
            wal,
            next: batch.next,
            anchor: [0; 32],
            parser: None,
            tracker: Default::default(),
        });
        return Ok(batch);
    }
    if tool == "dsh" {
        let version = generation(relative.rsplit('/').next().unwrap()).ok_or(UNSUPPORTED)?;
        for entry in fs::read_dir(path.parent().ok_or(UNSUPPORTED)?)? {
            if generation(&entry?.file_name().to_string_lossy()).is_some_and(|v| v > version) {
                return Ok(batch);
            }
        }
    }
    let mut file = File::open(path)?;
    let stamp = Stamp::new(file.metadata()?)?;
    let size = stamp.size;
    let line = matches!(tool, "pi" | "omp" | "claude" | "codex");
    let live = line && relative.to_ascii_lowercase().ends_with(".jsonl");
    if !live && size > if line { 8 * LIMIT } else { LIMIT } {
        return Err(BAD.into());
    }
    let mut state = None;
    let mut tracker = session::Tracker::default();
    if let Some(c) = prior {
        if stamp == c.stamp {
            batch.next = c.next;
            batch.from = c.next;
            return Ok(batch);
        }
        if live
            && size > c.stamp.size
            && stamp.created == c.stamp.created
            && c.next > 0
            && anchor(&mut file, c.next)? == c.anchor
        {
            batch.from = c.next;
            state = c.parser.clone();
            tracker = c.tracker.clone();
        }
    }
    file.seek(SeekFrom::Start(batch.from))?;
    batch.read = size - batch.from;
    batch.next = size;
    let input = (&mut file).take(batch.read);
    if line {
        let mut lines = Lines {
            tool,
            relative,
            state: state.unwrap_or_else(|| {
                if tool == "codex" {
                    Parser::Codex(Default::default())
                } else {
                    Parser::Assistant(Default::default())
                }
            }),
            tracker,
            signals: vec![],
            tail: vec![],
            position: batch.from,
            events: vec![],
        };
        decode(input, relative, |data| lines.chunk(data))?;
        if !lines.tail.is_empty() {
            let tail = std::mem::take(&mut lines.tail);
            lines.consume(&tail, false, live)?;
        }
        if live {
            batch.next = lines.position;
        }
        let session = match &lines.state {
            Parser::Codex(s) => &s.session,
            Parser::Assistant(s) => &s.session,
        };
        if !session.is_empty() {
            batch.sessions.push(session.clone());
        }
        if live {
            state = Some(lines.state);
        } else {
            state = None;
        }
        batch.events = lines.events;
        batch.signals = lines.signals;
        tracker = lines.tracker;
    } else {
        let mut bytes = Vec::with_capacity(size as usize);
        decode(input, relative, |part| {
            bytes.extend_from_slice(part);
            Ok(())
        })?;
        if tool == "antigravity" {
            let json: Value = serde_json::from_slice(&bytes)?;
            for (session, meta) in json["conversations"].as_object().ok_or(UNSUPPORTED)? {
                if ID.is_match(session) && meta.is_object() && meta["is_internal"] != true {
                    timestamp(&meta["last_modified_time"])
                        .filter(|time| *time > 0)
                        .ok_or(BAD)?;
                    batch.sessions.push(session.clone());
                }
            }
        } else {
            batch.events = documents::parse(tool, relative, &bytes)?;
            batch.signals = session::document(tool, relative, &bytes)?;
        }
    }
    let digest = if live {
        anchor(&mut file, batch.next)?
    } else {
        [0; 32]
    };
    if stamp != Stamp::new(file.metadata()?)? || stamp != Stamp::new(path.metadata()?)? {
        return Err(ErrorKind::WouldBlock.into());
    }
    batch.cursor = Some(Cursor {
        stamp,
        next: batch.next,
        anchor: digest,
        parser: state,
        wal: None,
        tracker,
    });
    Ok(batch)
}
