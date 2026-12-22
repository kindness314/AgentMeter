use super::*;

fn varint(data: &mut &[u8]) -> io::Result<u64> {
    let mut value = 0;
    for shift in (0..=63).step_by(7) {
        let (&byte, rest) = data.split_first().ok_or(InvalidData)?;
        if shift == 63 && byte > 1 {
            return Err(InvalidData.into());
        }
        *data = rest;
        value |= u64::from(byte & 127) << shift;
        if byte < 128 {
            return Ok(value);
        }
    }
    Err(InvalidData.into())
}

#[derive(Clone, Copy)]
enum Field<'a> {
    Missing,
    Number(u64),
    Bytes(&'a [u8]),
}
use Field::*;
// Only metadata field numbers 1 through 32 are referenced. Unknown payloads stay opaque.
struct Wire<'a>([Field<'a>; 33]);
impl<'a> Wire<'a> {
    fn parse(mut data: &'a [u8]) -> io::Result<Self> {
        let mut fields = [Missing; 33];
        while !data.is_empty() {
            let tag = varint(&mut data)?;
            if !(8..=u32::MAX as u64).contains(&tag) {
                return Err(InvalidData.into());
            }
            let field = match tag & 7 {
                0 => Number(varint(&mut data)?),
                2 => {
                    let n = usize::try_from(varint(&mut data)?).map_err(|_| InvalidData)?;
                    let bytes = data.get(..n).ok_or(InvalidData)?;
                    data = &data[n..];
                    Bytes(bytes)
                }
                1 | 5 => {
                    let n = if tag & 7 == 1 { 8 } else { 4 };
                    data = data.get(n..).ok_or(InvalidData)?;
                    continue;
                }
                _ => return Err(InvalidData.into()),
            };
            if let Some(dest) = fields.get_mut((tag >> 3) as usize) {
                *dest = field;
            }
        }
        Ok(Self(fields))
    }
    fn child(&self, n: usize) -> io::Result<Option<Self>> {
        match self.0[n] {
            Missing => Ok(None),
            Bytes(data) => Self::parse(data).map(Some),
            Number(_) => Err(InvalidData.into()),
        }
    }
    fn count(&self, n: usize) -> io::Result<Option<u64>> {
        match self.0[n] {
            Missing => Ok(None),
            Number(v) => checked(v).map(Some),
            Bytes(_) => Err(InvalidData.into()),
        }
    }
    fn text(&self, n: usize) -> Option<std::borrow::Cow<'a, str>> {
        let Bytes(data) = self.0[n] else { return None };
        if data.len() > 1024 {
            return None;
        }
        let text = String::from_utf8_lossy(data.strip_prefix(b"\xef\xbb\xbf").unwrap_or(data));
        safe(&text)?;
        Some(text)
    }
    fn stamp(&self, n: usize) -> io::Result<Option<i64>> {
        let Bytes(bytes) = self.0[n] else {
            return Ok(None);
        };
        let stamp = Self::parse(bytes)?;
        let seconds = stamp.count(1)?.unwrap_or(0);
        let nanos = stamp.count(2)?.unwrap_or(0);
        if seconds == 0 || nanos >= 1_000_000_000 {
            return Ok(None);
        }
        let time = seconds * 1000 + nanos / 1_000_000;
        if time > 8_640_000_000_000_000 {
            return Err(InvalidData.into());
        }
        Ok(Some(time as i64))
    }
    fn counters(&self) -> io::Result<[u64; 6]> {
        let mut values = [0; 6];
        for (dest, field) in values.iter_mut().zip([2, 3, 4, 5, 9, 10]) {
            *dest = self.count(field)?.unwrap_or(0);
        }
        Ok(values)
    }
}

struct Archived {
    time: i64,
    response: String,
    generation: Option<u64>,
    counters: [u64; 6],
}

#[derive(Default)]
struct Index {
    responses: HashMap<String, i64>,
    generations: HashMap<u64, i64>,
    steps: HashMap<u64, i64>,
    archived: HashMap<u64, Archived>,
    seen: HashSet<String>,
    events: Vec<Event>,
}

impl Index {
    fn add(
        &mut self,
        session: &str,
        usage: &Wire<'_>,
        stamp: Option<i64>,
        fallback: String,
        model: Option<&str>,
    ) -> io::Result<()> {
        let input = usage.count(2)?.unwrap_or_default();
        let cache_write = usage.count(4)?.unwrap_or_default();
        let cache_read = usage.count(5)?.unwrap_or_default();
        // Proto3 omitted scalar counters default to zero. Field 3 already includes thinking.
        let output = match usage.count(3)? {
            Some(n) => n,
            None => usage.count(9)?.unwrap_or_default() + usage.count(10)?.unwrap_or_default(),
        };
        let total = checked(input + output + cache_write + cache_read)?;
        let Some(stamp) = stamp else { return Ok(()) };
        let response = usage.text(11);
        let id = response.as_deref().unwrap_or(&fallback);
        if total == 0 || !self.seen.insert(id.into()) {
            return Ok(());
        }
        let mut e = Event::new(
            session,
            id,
            stamp,
            Usage {
                input: Some(input),
                output: Some(output),
                cache_read: Some(cache_read),
                cache_write: Some(cache_write),
                total: Some(total),
                ..Usage::default()
            },
        );
        e.request = Some(id.to_owned());
        e.model = model.map(str::to_owned);
        self.events.push(e);
        Ok(())
    }

    fn step(&mut self, session: &str, row: &Value, generations: bool) -> io::Result<()> {
        let bytes = unhex(&row["metadata"])?;
        let meta = Wire::parse(&bytes)?;
        let stamp = meta.stamp(1)?;
        let idx = number(&row["idx"])?;
        let usage = meta.child(9)?;
        if !generations || row["step_type"] == 23 {
            if let Some(u) = usage {
                self.add(session, &u, stamp, format!("step:{idx}"), None)?;
            }
        } else if let Some(time) = stamp {
            let response = usage.as_ref().and_then(|u| u.text(11));
            let generation = match meta.child(20)? {
                Some(g) => g.count(3)?,
                None => None,
            };
            if row["status"] == 3 {
                self.steps.insert(idx, time);
                if let Some(id) = response {
                    self.responses.insert(id.into(), time);
                }
                if let Some(index) = generation {
                    self.generations.insert(index, time);
                }
            } else if let (Some(id), Some(u)) = (response, usage) {
                self.archived.insert(
                    idx,
                    Archived {
                        time,
                        response: id.into(),
                        generation,
                        counters: u.counters()?,
                    },
                );
            }
        }
        Ok(())
    }

    fn generation(&mut self, session: &str, row: &Value) -> io::Result<()> {
        let bytes = unhex(&row["data"])?;
        let generation = Wire::parse(&bytes)?;
        let Some(chat) = generation.child(1)? else {
            return Ok(());
        };
        let Some(usage) = chat.child(4)? else {
            return Ok(());
        };
        let idx = number(&row["idx"])?;
        let first = match generation.0[2] {
            Number(v) => Some(v),
            Bytes(mut packed) if !packed.is_empty() => Some(varint(&mut packed)?),
            _ => None,
        };
        let response = usage.text(11);
        let response = response.as_deref();
        let native = match chat.child(9)? {
            Some(c) => c.stamp(4)?,
            None => None,
        };
        let mut stamp = native
            .or_else(|| response.and_then(|id| self.responses.get(id).copied()))
            .or_else(|| self.generations.get(&idx).copied())
            .or_else(|| first.and_then(|i| self.steps.get(&i).copied()));
        if let (None, Some(id), Some(step)) =
            (stamp, response, first.and_then(|i| self.archived.get(&i)))
        {
            if step.response == id
                && step.generation.is_none_or(|g| g == idx)
                && step.counters == usage.counters()?
            {
                stamp = Some(step.time);
            }
        }
        self.add(
            session,
            &usage,
            stamp,
            format!("generation:{idx}"),
            chat.text(19).or_else(|| chat.text(21)).as_deref(),
        )
    }
}

pub(super) fn read(db: &Db, path: &Path) -> io::Result<Output> {
    Ok(read_metadata(db, path)?.0)
}

pub(crate) fn read_metadata(db: &Db, path: &Path) -> io::Result<(Output, Option<Value>)> {
    let mut project = None;
    let session = path
        .file_stem()
        .and_then(|s| s.to_str())
        .ok_or(InvalidData)?;
    let steps = columns(db, "steps")?.is_some();
    let has_gen = columns(db, "gen_metadata")?.is_some();
    if !steps && !has_gen {
        return Err(Unsupported.into());
    }
    let generations = has_gen
        && !db
            .query("SELECT 1 FROM gen_metadata LIMIT 1", &[])?
            .is_empty();
    let mut index = Index::default();
    let mut signals = Vec::new();
    if columns(db, "trajectory_metadata_blob")?.is_some() {
        for r in db.query(
            "SELECT CASE WHEN typeof(data)='blob' THEN hex(data) WHEN data IS NULL OR data=0 OR data='' THEN '' END AS data FROM trajectory_metadata_blob LIMIT 1",
            &[],
        )? {
            let bytes = unhex(&r["data"])?;
            let meta = Wire::parse(&bytes)?;
            if let Some(folder) = meta.child(1)? {
                if let Bytes(raw) = folder.0[1] {
                    let uri = String::from_utf8_lossy(raw);
                    let uri = uri.trim_start_matches('\u{feff}');
                    if uri.starts_with("file:///") {
                        let path = uri.split(['?', '#']).next().unwrap_or_default();
                        let name = path.trim_end_matches(['/', '\\']).rsplit(['/', '\\']).next().unwrap_or_default();
                        project = Some(Value::from(safe(name)));
                    }
                }
            }
            if let Some(t) = meta.stamp(2)? {
                signals.push(Signal::new(session, t, 0, "session", false));
            }
        }
    }
    if steps {
        if path.iter().any(|p| {
            p.to_str()
                .is_some_and(|s| s.eq_ignore_ascii_case("antigravity-cli"))
        }) {
            let sql = "SELECT CASE WHEN typeof(metadata)='blob' THEN hex(metadata) END AS metadata FROM (SELECT status, metadata FROM steps ORDER BY idx DESC LIMIT 1) WHERE status IN (2,8) AND metadata IS NOT NULL AND (typeof(metadata)='blob' OR (metadata<>0 AND metadata<>''))";
            for r in db.query(sql, &[])? {
                let bytes = unhex(&r["metadata"])?;
                let meta = Wire::parse(&bytes)?;
                let started = match meta.stamp(32)? {
                    Some(t) => Some(t),
                    None => meta.stamp(1)?,
                };
                if matches!(meta.0[8], Missing) {
                    if let Some(t) = started {
                        signals.push(Signal::new(session, t, 0, "active", false));
                    }
                }
            }
        }
        let eligible = if generations {
            "(status=3 OR (step_type=15 AND status IN (5,6,7)))"
        } else {
            "status=3"
        };
        let sql = format!("SELECT idx,step_type,status,CASE WHEN typeof(metadata)='blob' THEN hex(metadata) END AS metadata FROM steps WHERE step_type IN (15,23) AND {eligible} AND metadata IS NOT NULL ORDER BY idx");
        db.each(&sql, &[], |row| index.step(session, &row, generations))?;
    }
    if generations {
        db.each("SELECT idx,CASE WHEN typeof(data)='blob' THEN hex(data) END AS data FROM gen_metadata ORDER BY idx", &[], |row| index.generation(session, &row))?;
    }
    Ok(((index.events, signals), project))
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn rejects_bad_wire_lengths_and_overflow() {
        for raw in [&[10, 2, 5][..], &[9, 0], &[0], &[255; 10]] {
            assert!(Wire::parse(raw).is_err());
        }
    }
    #[test]
    fn undated_copy_cannot_shadow_dated_response_or_double_count_thinking() {
        let u = Wire::parse(&[16, 2, 24, 5, 72, 4, 80, 1, 90, 1, b'x']).unwrap();
        let mut index = Index::default();
        for t in [None, Some(42), Some(43)] {
            index.add("s", &u, t, "step:1".into(), None).unwrap();
        }
        assert_eq!(index.events.len(), 1);
        assert_eq!(index.events[0].time, 42);
        assert_eq!(index.events[0].usage.total, Some(7));
    }
    #[test]
    fn archived_time_requires_matching_usage_and_generation() {
        let mut index = Index::default();
        index.archived.insert(
            2,
            Archived {
                time: 100,
                response: "x".into(),
                generation: Some(1),
                counters: [4, 0, 0, 0, 0, 0],
            },
        );
        for (idx, hex) in [
            (2, "0A07220510045A0178120102"),
            (1, "0A07220510055A0178120102"),
        ] {
            index
                .generation("s", &serde_json::json!({"idx":idx,"data":hex}))
                .unwrap();
        }
        assert!(index.events.is_empty());
        index
            .generation(
                "s",
                &serde_json::json!({"idx":1,"data":"0A07220510045A0178120102"}),
            )
            .unwrap();
        assert_eq!(index.events[0].time, 100);
    }
}
