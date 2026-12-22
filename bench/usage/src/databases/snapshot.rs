use super::*;
use std::{
    fs::{self, File},
    io::{
        ErrorKind::{NotFound, WouldBlock},
        Read,
    },
    path::PathBuf,
};

fn sidecar(path: &Path, suffix: &str) -> io::Result<Option<(PathBuf, u64)>> {
    let mut name = path.as_os_str().to_owned();
    name.push(suffix);
    match fs::symlink_metadata(&name) {
        Ok(meta) if meta.is_file() => Ok(Some((name.into(), meta.len()))),
        Ok(_) => Err(Unsupported.into()),
        Err(e) if e.kind() == NotFound => Ok(None),
        Err(e) => Err(e),
    }
}

pub(crate) fn open(path: &Path, tool: &str) -> io::Result<Db> {
    let limit: usize = (if tool == "omp" { 512 } else { 256 }) * 1024 * 1024;
    if sidecar(path, "-journal")?.is_some_and(|(_, n)| n > 0) {
        return Err(WouldBlock.into());
    }
    let mut base = File::open(path)?;
    let base_len = usize::try_from(base.metadata()?.len()).map_err(|_| Unsupported)?;
    let mut wal = Vec::new();
    if let Some((file, n)) = sidecar(path, "-wal")? {
        if n > limit as u64 {
            return Err(Unsupported.into());
        }
        if n > 0 {
            wal.resize(n as usize, 0);
            File::open(file)?.read_exact(&mut wal)?;
        }
    }
    let overlay = if wal.is_empty() {
        None
    } else {
        Some(committed(&wal, base_len)?)
    };
    let size = overlay.as_ref().map_or(base_len, |o| o.size);
    if size > limit - wal.len() {
        return Err(Unsupported.into());
    }
    if size < 100 || base_len < 100 {
        return Err(InvalidData.into());
    }
    let mut image = Vec::with_capacity(size + 20);
    image.resize(size, 0);
    base.read_exact(&mut image[..size.min(base_len)])?;
    if &image[..16] != b"SQLite format 3\0" {
        return Err(InvalidData.into());
    }
    if let Some(o) = overlay {
        let page = match u16::from_be_bytes([image[16], image[17]]) {
            1 => 65536,
            n => usize::from(n),
        };
        if image[18..20] != [2, 2] || page != o.page {
            return Err(WouldBlock.into());
        }
        for frame in o.frames.chunks_exact(page + 24) {
            let index = word(frame).checked_sub(1).ok_or(InvalidData)? as usize;
            if index < size / page {
                image[index * page..(index + 1) * page].copy_from_slice(&frame[24..]);
            }
        }
    }
    // A checkpointed WAL database can have no sidecars. Deserialize both kinds in rollback mode.
    if image[18..20] == [2, 2] {
        image[18..20].fill(1);
    }
    drop(wal);
    Db::owned_image(image)
}

struct Overlay<'a> {
    page: usize,
    size: usize,
    frames: &'a [u8],
}
fn word(bytes: &[u8]) -> u32 {
    u32::from_be_bytes(bytes[..4].try_into().unwrap())
}

fn checksum((mut a, mut b): (u32, u32), bytes: &[u8], little: bool) -> (u32, u32) {
    let get = |v: &[u8]| {
        if little {
            word(v).swap_bytes()
        } else {
            word(v)
        }
    };
    for pair in bytes.chunks_exact(8) {
        a = a.wrapping_add(b).wrapping_add(get(pair));
        b = b.wrapping_add(a).wrapping_add(get(&pair[4..]));
    }
    (a, b)
}

fn committed(wal: &[u8], base: usize) -> io::Result<Overlay<'_>> {
    if wal.len() < 32 {
        return Err(WouldBlock.into());
    }
    let little = match word(wal) {
        0x377f0682 => true,
        0x377f0683 => false,
        _ => return Err(InvalidData.into()),
    };
    let page = word(&wal[8..]) as usize;
    if word(&wal[4..]) != 3007000 || !(512..=65536).contains(&page) || !page.is_power_of_two() {
        return Err(InvalidData.into());
    }
    let mut sum = checksum((0, 0), &wal[..24], little);
    if sum != (word(&wal[24..]), word(&wal[28..])) {
        return Err(WouldBlock.into());
    }
    let mut end = 32;
    let mut size = base;
    for (i, frame) in wal[32..].chunks_exact(page + 24).enumerate() {
        if frame[8..16] != wal[16..24] {
            break;
        }
        sum = checksum(checksum(sum, &frame[..8], little), &frame[24..], little);
        if sum != (word(&frame[16..]), word(&frame[20..])) {
            break;
        }
        let pages = word(&frame[4..]) as usize;
        if pages != 0 {
            size = pages.checked_mul(page).ok_or(InvalidData)?;
            end = 32 + (i + 1) * (page + 24);
        }
    }
    if size < page || size > base.saturating_add(wal.len()) {
        return Err(InvalidData.into());
    }
    Ok(Overlay {
        page,
        size,
        frames: &wal[32..end],
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn ignores_open_transaction_and_torn_tail_in_both_byte_orders() {
        for little in [true, false] {
            let mut wal = vec![0; 32];
            wal[..4]
                .copy_from_slice(&(if little { 0x377f0682u32 } else { 0x377f0683 }).to_be_bytes());
            wal[4..8].copy_from_slice(&3007000u32.to_be_bytes());
            wal[8..12].copy_from_slice(&512u32.to_be_bytes());
            let mut sum = checksum((0, 0), &wal[..24], little);
            wal[24..28].copy_from_slice(&sum.0.to_be_bytes());
            wal[28..].copy_from_slice(&sum.1.to_be_bytes());
            for pages in [2u32, 0, 1] {
                let mut frame = [0; 536];
                frame[3] = 2;
                frame[4..8].copy_from_slice(&pages.to_be_bytes());
                sum = checksum(checksum(sum, &frame[..8], little), &frame[24..], little);
                frame[16..20].copy_from_slice(&sum.0.to_be_bytes());
                frame[20..24].copy_from_slice(&sum.1.to_be_bytes());
                wal.extend(frame);
            }
            *wal.last_mut().unwrap() ^= 1;
            wal.extend([1, 2]);
            let snapshot = committed(&wal, 512).unwrap();
            assert_eq!(snapshot.size, 1024);
            assert_eq!(snapshot.frames.len(), 536);
            wal[24] ^= 1;
            assert!(committed(&wal, 512).is_err());
        }
    }
}
