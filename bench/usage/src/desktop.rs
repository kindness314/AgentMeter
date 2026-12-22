//! Private synchronous ABI for the verified Windows worker. SQLite statements
//! never leave the calling thread. Large source files use an owned background job.
use crate::timestamp;
use crate::{cipher, desktop_databases, desktop_documents, desktop_lines, source};
use regex::Regex;
use serde_json::{json, Value};
use std::sync::LazyLock;
use std::{
    ffi::c_void,
    fs::File,
    io::{self, ErrorKind},
    panic::{catch_unwind, AssertUnwindSafe},
    path::Path,
    slice,
    thread::{self, JoinHandle},
};

pub(super) fn file_id(file: &File) -> io::Result<u64> {
    use std::os::windows::io::AsRawHandle;
    use windows_sys::Win32::Storage::FileSystem::{
        GetFileInformationByHandle, BY_HANDLE_FILE_INFORMATION,
    };
    let mut info = BY_HANDLE_FILE_INFORMATION::default();
    // The file stays open and info is writable for the duration of the call.
    if unsafe { GetFileInformationByHandle(file.as_raw_handle(), &mut info) } == 0 {
        return Err(io::Error::last_os_error());
    }
    Ok((u64::from(info.nFileIndexHigh) << 32) | u64::from(info.nFileIndexLow))
}

pub(super) fn datetime(value: &Value) -> Option<i64> {
    timestamp(value).or_else(|| {
        let s = value.as_str()?.trim();
        // Date-only ISO forms use midnight UTC. Offset-less date-times use local time.
        if matches!(s.len(), 4 | 7 | 10) {
            let suffix = match s.len() {
                4 => "-01-01",
                7 => "-01",
                _ => "",
            };
            return timestamp(&json!(format!("{s}{suffix}T00:00:00Z")));
        }
        if s.len() < 16 {
            return None;
        }
        let mut iso = s.to_owned();
        if iso.as_bytes()[10] == b' ' {
            iso.replace_range(10..11, "T");
        }
        if iso.as_bytes().get(16) != Some(&b':') && iso.is_char_boundary(16) {
            iso.insert_str(16, ":00");
        }
        if matches!(iso.as_bytes().get(iso.len() - 5), Some(b'+' | b'-'))
            && iso.is_char_boundary(iso.len() - 2)
        {
            iso.insert(iso.len() - 2, ':');
        }
        if iso.get(19..)?.contains(['Z', 'z', '+', '-']) {
            return timestamp(&Value::String(iso));
        }
        iso.push('Z');
        let utc = time::OffsetDateTime::parse(&iso, &time::format_description::well_known::Rfc3339)
            .ok()?;
        let offset = time::UtcOffset::local_offset_at(utc).ok()?;
        Some(
            utc.replace_offset(offset)
                .unix_timestamp_nanos()
                .div_euclid(1_000_000) as i64,
        )
    })
}

// JSON.parse accepts overflowing exponents as non-finite numbers. serde_json
// rejects the entire row. Preserve field presence (including alias precedence)
// with a nonnumeric, non-null value only on this exceptional path.
pub(super) fn parse_row(raw: &str) -> Option<Value> {
    match serde_json::from_str(raw) {
        Ok(row) => return Some(row),
        Err(error) if !error.to_string().starts_with("number out of range") => return None,
        _ => {}
    }
    static LEXEME: LazyLock<Regex> = LazyLock::new(|| {
        Regex::new(r#""(?:[^"\\]|\\.)*"|-?(?:0|[1-9][0-9]*)(?:\.[0-9]+)?(?:[eE][+-]?[0-9]+)?"#)
            .unwrap()
    });
    let mut adjusted = String::with_capacity(raw.len());
    let mut start = 0;
    for token in LEXEME.find_iter(raw) {
        let s = token.as_str();
        if !s.starts_with('"') && s.parse::<f64>().is_ok_and(|n| !n.is_finite()) {
            adjusted.push_str(&raw[start..token.start()]);
            adjusted.push_str("true");
            start = token.end();
        }
    }
    adjusted.push_str(&raw[start..]);
    serde_json::from_str(&adjusted).ok()
}

pub(crate) fn unpack(path: &Path, relative: &str, max: u64) -> io::Result<Vec<u8>> {
    let file = File::open(path)?;
    if file.metadata()?.len() > max {
        return Err(ErrorKind::InvalidData.into());
    }
    let mut bytes = Vec::new();
    source::decode(file, relative, |part| {
        if bytes.len() as u64 + part.len() as u64 > max {
            return Err(ErrorKind::InvalidData.into());
        }
        bytes.extend_from_slice(part);
        Ok(())
    })?;
    Ok(bytes)
}

type Output = io::Result<Vec<u8>>;
type Job = JoinHandle<Output>;

fn read(kind: u32, input: Value) -> Output {
    let data = match kind {
        1 => return desktop_lines::read(&input),
        2 => desktop_documents::read(&input)?,
        3 => desktop_databases::read(&input)?,
        _ => return Err(ErrorKind::InvalidInput.into()),
    };
    Ok(serde_json::to_vec(&data)?)
}

// The two-word output buffer belongs to Bun. On success it owns one byte
// allocation until release, or one pending job until the last poll.
fn reply(out: &mut [usize; 2], run: impl FnOnce() -> Output) -> i32 {
    match catch_unwind(AssertUnwindSafe(run)) {
        Ok(Ok(bytes)) => {
            if bytes.is_empty() {
                return 0;
            }
            let len = bytes.len();
            *out = [
                Box::into_raw(bytes.into_boxed_slice()) as *mut u8 as usize,
                len,
            ];
            0
        }
        Ok(Err(error)) => match error.kind() {
            ErrorKind::Unsupported => 2,
            ErrorKind::WouldBlock | ErrorKind::NotFound | ErrorKind::PermissionDenied => 3,
            ErrorKind::FileTooLarge => 4,
            _ => 1,
        },
        Err(_) => 1,
    }
}

// SAFETY contract for the private exports: caller supplies live buffers of the
// stated lengths and exclusively owns each job, result or bound statement.
#[no_mangle]
unsafe extern "C" fn meter_call(
    kind: u32,
    data: *const u8,
    size: usize,
    background: i32,
    out: &mut [usize; 2],
) -> i32 {
    let bytes = unsafe { slice::from_raw_parts(data, size) };
    if kind == 0 {
        return reply(out, || {
            cipher::initialize(serde_json::from_slice(bytes)?)?;
            Ok(vec![])
        });
    }
    catch_unwind(AssertUnwindSafe(|| {
        let Ok(input) = serde_json::from_slice::<Value>(bytes) else {
            return 1;
        };
        if background == 0 && !(kind == 1 && desktop_lines::cold_resume(&input)) {
            return reply(out, || read(kind, input));
        }
        let Ok(handle) = thread::Builder::new().spawn(move || read(kind, input)) else {
            return 1;
        };
        *out = [Box::into_raw(Box::new(handle)) as usize, 0];
        -1
    }))
    .unwrap_or(1)
}

#[no_mangle]
unsafe extern "C" fn meter_poll(job: *mut Job, out: &mut [usize; 2]) -> i32 {
    if !unsafe { &*job }.is_finished() {
        return -1;
    }
    let job = unsafe { Box::from_raw(job) };
    reply(out, || {
        job.join()
            .unwrap_or_else(|_| Err(ErrorKind::InvalidData.into()))
    })
}

#[no_mangle]
unsafe extern "C" fn meter_release(data: *mut u8, len: usize) {
    unsafe { drop(Box::from_raw(std::ptr::slice_from_raw_parts_mut(data, len))) };
}

#[no_mangle]
unsafe extern "C" fn meter_query(
    stmt: *mut c_void,
    args: *const u8,
    len: usize,
    out: &mut [usize; 2],
) -> i32 {
    reply(out, || unsafe {
        cipher::pages::query(stmt, slice::from_raw_parts(args, len))
    })
}
