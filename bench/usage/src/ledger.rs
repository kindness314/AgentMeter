use crate::{
    session::Status,
    source::{Batch, Cursor},
    Book, Event, Snapshot, Store, Totals,
};
use serde::{Deserialize, Serialize};
use std::{
    collections::{HashMap, HashSet},
    io,
    path::Path,
};

pub(super) type Key = (String, String);
#[derive(Default, Serialize, Deserialize, Clone)]
pub(super) struct States {
    active: usize,
    waiting: usize,
    completed: usize,
    failed: usize,
    exited: usize,
    unknown: usize,
}
impl States {
    fn count(&mut self, kind: &str) -> &mut usize {
        match kind {
            "active" => &mut self.active,
            "waiting" => &mut self.waiting,
            "completed" => &mut self.completed,
            "failed" => &mut self.failed,
            "exited" => &mut self.exited,
            _ => &mut self.unknown,
        }
    }
}

#[derive(Default, Serialize, Deserialize)]
pub(super) struct Session {
    status: Status,
    first_log: Option<i64>,
    last_fallback: Option<i64>,
    retired: HashSet<String>,
    #[serde(skip)]
    fixed: HashSet<String>,
    #[serde(skip)]
    pub rows: Option<HashMap<String, Event>>,
}
#[derive(Default)]
pub(super) struct Ledger {
    pub streams: HashMap<String, Cursor>,
    pub paths: HashMap<String, String>,
    pub sessions: HashMap<String, Session>,
    pub totals: Totals,
    states: States,
    children: usize,
}
#[derive(Default)]
pub(super) struct Changes {
    pub sessions: HashSet<String>,
    pub rows: HashSet<(String, String)>,
    pub paths: Vec<String>,
}
impl Ledger {
    pub fn snapshot(&self, from: u64, next: u64, read: u64) -> Snapshot {
        Snapshot {
            from,
            next,
            read,
            sessions: self.sessions.len(),
            states: self.states.clone(),
            children: self.children,
            totals: self.totals.clone(),
        }
    }
    pub fn register(&mut self, id: String, session: Session) {
        *self.states.count(session.status.kind()) += 1;
        self.children += usize::from(session.status.child());
        self.sessions.insert(id, session);
    }
    fn touch(&mut self, changes: &mut Changes, id: &str) {
        if changes.sessions.contains(id) && self.sessions.contains_key(id) {
            return;
        }
        changes.sessions.insert(id.into());
        if let Some(s) = self.sessions.get(id) {
            *self.states.count(s.status.kind()) -= 1;
            self.children -= usize::from(s.status.child());
        } else {
            self.sessions.insert(
                id.into(),
                Session {
                    rows: Some(HashMap::new()),
                    ..Session::default()
                },
            );
        }
    }
    // Only sessions with new measurements need their stored identities after a restart.
    fn load_rows(&mut self, key: &Key, store: Option<&Store>, id: &str) -> io::Result<()> {
        let session = self.sessions.get_mut(id).unwrap();
        if session.rows.is_none() {
            session.rows = Some(store.unwrap().rows(key, id)?);
        }
        Ok(())
    }
    fn record(&mut self, tool: &str, book: &Book, changes: &mut Changes, mut event: Event) {
        let s = self.sessions.get_mut(&event.session).unwrap();
        let rows = s.rows.as_mut().unwrap();
        if s.retired.contains(&event.id) {
            return;
        }
        if tool == "omp" {
            if event.omp_path.is_some() {
                s.last_fallback = Some(s.last_fallback.map_or(event.time, |t| t.max(event.time)));
            } else {
                s.first_log = Some(s.first_log.map_or(event.time, |t| t.min(event.time)));
                if s.last_fallback.is_some_and(|t| event.time <= t) && !rows.contains_key(&event.id)
                {
                    let matched = rows
                        .values()
                        .filter(|r| {
                            r.omp_path.is_some()
                                && r.time == event.time
                                && (r.model.is_none() || r.model == event.model)
                                && r.usage.total.is_some()
                                && r.usage.total == event.usage.total
                                && r.usage.input == event.usage.input
                                && r.usage.output == event.usage.output
                        })
                        .map(|r| &r.id)
                        .min()
                        .cloned();
                    if let Some(id) = matched {
                        event.replaces.push(id);
                    }
                }
            }
        }
        for id in event.replaces.drain(..) {
            if id == event.id {
                continue;
            }
            if tool == "dsh" {
                s.retired.insert(id.clone());
            }
            if let Some(old) = rows.remove(&id) {
                self.totals.change(tool, book, &old, false);
                changes.rows.insert((event.session.clone(), id));
            }
        }
        if let Some(old) = rows.get(&event.id) {
            match tool {
                "claude" => {
                    let merged = old.merge_claude(event.time, &event.request, &event.usage);
                    if merged == old.usage {
                        return;
                    }
                    if old.usage.total.is_some() {
                        event = old.clone();
                    }
                    event.usage = merged;
                }
                "omp" if old.omp_path.is_some() && event.omp_path.is_none() => {
                    event.usage.amount = event.usage.amount.or(old.usage.amount);
                    event.provider = event.provider.or_else(|| old.provider.clone());
                    event.model = event.model.or_else(|| old.model.clone());
                }
                "opencode" if event.legacy && !old.legacy => return,
                "gemini" | "opencode" | "dsh" => {
                    if old == &event {
                        return;
                    }
                }
                _ => return,
            }
            self.totals.change(tool, book, old, false);
        }
        if !event.failed {
            s.status.usage(tool, event.time);
        }
        self.totals.change(tool, book, &event, true);
        changes
            .rows
            .insert((event.session.clone(), event.id.clone()));
        rows.insert(event.id.clone(), event);
    }
    fn bind(
        &mut self,
        key: &Key,
        store: Option<&Store>,
        book: &Book,
        changes: &mut Changes,
        path: &Path,
        relative: &str,
        id: &str,
    ) -> io::Result<()> {
        let canonical = path.to_str().ok_or(io::ErrorKind::InvalidInput)?;
        for name in [
            canonical.trim_start_matches(r"\\?\").to_lowercase(),
            relative.replace('/', "\\").to_lowercase(),
        ] {
            if self.paths.get(&name).is_some_and(|known| known == id) {
                continue;
            }
            let previous = self.paths.insert(name.clone(), id.into());
            changes.paths.push(name.clone());
            let Some(old) = previous.filter(|old| old != id && self.sessions.contains_key(old))
            else {
                continue;
            };
            self.touch(changes, &old);
            self.load_rows(key, store, &old)?;
            self.load_rows(key, store, id)?;
            let rows = self.sessions.get_mut(&old).unwrap().rows.as_mut().unwrap();
            let moved: Vec<_> = rows
                .extract_if(|_, r| r.omp_path.as_ref() == Some(&name))
                .map(|(_, r)| r)
                .collect();
            if rows.is_empty() && self.sessions[&old].first_log.is_none() {
                self.sessions.remove(&old);
            }
            for mut row in moved {
                self.totals.change(&key.0, book, &row, false);
                changes.rows.insert((old.clone(), row.id.clone()));
                id.clone_into(&mut row.session);
                self.record(&key.0, book, changes, row);
            }
        }
        Ok(())
    }
    pub fn apply(
        &mut self,
        key: &Key,
        book: &Book,
        store: Option<&Store>,
        relative: &str,
        path: &Path,
        batch: Batch,
    ) -> io::Result<()> {
        let mut changes = Changes::default();
        for id in batch.sessions {
            self.touch(&mut changes, &id);
        }
        for signal in batch.signals {
            let id = &signal.session;
            self.touch(&mut changes, id);
            if key.0 == "omp" && signal.kind == "session" && !relative.is_empty() {
                self.bind(key, store, book, &mut changes, path, relative, id)?;
            }
            self.sessions.get_mut(id).unwrap().status.apply(signal);
        }
        // The database already indexes every request. Hydrate only the keys involved
        // in this batch, except OMP fallbacks which can match by timestamp and counters.
        if let Some(db) = store {
            for event in &batch.events {
                self.touch(&mut changes, &event.session);
                let s = self.sessions.get_mut(&event.session).unwrap();
                if relative.is_empty() || s.last_fallback.is_none() {
                    s.rows.get_or_insert_with(HashMap::new);
                }
            }
            if !relative.is_empty() {
                db.prefetch(key, self, &batch.events)?;
            }
        }
        for event in batch.events {
            self.touch(&mut changes, &event.session);
            self.load_rows(key, store, &event.session)?;
            if store.is_none() && matches!(key.0.as_str(), "pi" | "codex" | "antigravity") {
                let session = self.sessions.get_mut(&event.session).unwrap();
                if !session.fixed.contains(&event.id) {
                    if !event.failed {
                        session.status.usage(&key.0, event.time);
                    }
                    self.totals.change(&key.0, book, &event, true);
                    session.fixed.insert(event.id);
                }
                continue;
            }
            if let Some(name) = event.omp_path.as_ref().filter(|name| !name.is_empty()) {
                if !relative.is_empty()
                    && self.sessions[&event.session]
                        .first_log
                        .is_some_and(|t| event.time >= t)
                {
                    continue;
                }
                if !self.paths.contains_key(name) {
                    self.paths.insert(name.clone(), event.session.clone());
                    changes.paths.push(name.clone());
                }
            }
            self.record(&key.0, book, &mut changes, event);
        }
        for id in &changes.sessions {
            if let Some(s) = self.sessions.get(id) {
                *self.states.count(s.status.kind()) += 1;
                self.children += usize::from(s.status.child());
            }
        }
        if let Some(cursor) = batch.cursor {
            self.streams.insert(relative.to_owned(), cursor);
        }
        if let Some(store) = store {
            store.save(key, self, relative, &changes)?;
            for id in changes.sessions {
                if let Some(session) = self.sessions.get_mut(&id) {
                    session.rows = None;
                }
            }
        }
        Ok(())
    }
}
