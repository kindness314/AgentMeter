use crate::{count, label, timestamp};
use serde::{Deserialize, Serialize};
use serde_json::Value;
use std::{collections::HashSet, io, io::ErrorKind::InvalidData};

#[derive(Clone, Debug, Serialize, Deserialize)]
pub(crate) struct Signal {
    pub session: String,
    pub time: i64,
    pub order: u64,
    pub kind: String,
    pub child: bool,
}

impl Signal {
    pub(crate) fn new(session: &str, time: i64, order: u64, kind: &str, child: bool) -> Self {
        Self {
            session: session.into(),
            time,
            order,
            kind: kind.into(),
            child,
        }
    }
}

#[derive(Clone, Default, Serialize, Deserialize)]
pub(crate) struct Status {
    latest: Option<(i64, u64, String)>,
    usage: Option<i64>,
    dsh: bool,
    child: bool,
}

impl Status {
    pub(crate) fn apply(&mut self, signal: Signal) {
        self.child |= signal.child;
        if !matches!(
            signal.kind.as_str(),
            "active" | "waiting" | "completed" | "failed" | "exited" | "unknown"
        ) {
            return;
        }
        if let Some((time, order, _)) = &self.latest {
            if (signal.time, signal.order) < (*time, *order) {
                return;
            }
        }
        self.latest = Some((signal.time, signal.order, signal.kind));
    }

    pub(crate) fn usage(&mut self, tool: &str, time: i64) {
        self.usage = Some(self.usage.map_or(time, |last| last.max(time)));
        self.dsh = tool == "dsh";
    }

    pub(crate) fn kind(&self) -> &str {
        let Some((time, _, kind)) = &self.latest else {
            return "unknown";
        };
        if (kind == "exited" || (self.dsh && kind == "waiting"))
            && self.usage.is_some_and(|t| t > *time)
        {
            return "unknown";
        }
        kind
    }

    pub(crate) fn child(&self) -> bool {
        self.child
    }
}

#[derive(Clone, Default, Serialize, Deserialize)]
pub(crate) struct Tracker {
    session: String,
    child: bool,
    parent: Option<String>,
    start: i64,
    fork: Option<String>,
    embedded: bool,
    inherited: bool,
    questions: HashSet<String>,
}

impl Tracker {
    fn ask(&mut self, value: &Value) -> bool {
        let Some(id) = label(value) else { return false };
        if !self.questions.contains(id) {
            self.questions.insert(id.to_owned());
        }
        true
    }

    fn answered(&mut self, value: &Value) -> bool {
        label(value).is_some_and(|id| self.questions.remove(id)) && self.questions.is_empty()
    }

    fn activity(&self) -> &'static str {
        if self.questions.is_empty() {
            "active"
        } else {
            "waiting"
        }
    }

    fn claude_session(&mut self, relative: &str, row: &Value) -> bool {
        let Some(base) = label(&row["sessionId"]) else {
            return false;
        };
        let agent = label(&row["agentId"]).or_else(|| {
            let file = relative.rsplit('/').next()?;
            file.strip_suffix(".gz")
                .unwrap_or(file)
                .strip_suffix(".jsonl")?
                .strip_prefix("agent-")
                .filter(|s| !s.is_empty())
        });
        let same = match agent {
            Some(id) => {
                self.session
                    .strip_prefix(base)
                    .and_then(|s| s.strip_prefix(':'))
                    == Some(id)
            }
            None => self.session == base,
        };
        if !same {
            self.questions.clear();
            base.clone_into(&mut self.session);
            if let Some(id) = agent {
                self.session.push(':');
                self.session.push_str(id);
            }
        }
        let child = agent.is_some()
            || row["isSidechain"] == true
            || label(&row["parentSessionId"]).is_some();
        let changed = !same || child != self.child;
        self.child = child;
        changed
    }

    pub(crate) fn line(
        &mut self,
        tool: &str,
        relative: &str,
        row: &Value,
        position: u64,
    ) -> Option<Signal> {
        let ty = row["type"].as_str().unwrap_or_default();
        let p = &row["payload"];
        let m = if ty == "model_usage" {
            row
        } else {
            &row["message"]
        };
        let stamp = [&row["timestamp"], &p["timestamp"], &m["timestamp"]]
            .into_iter()
            .find(|v| !v.is_null())
            .and_then(timestamp);
        let codex = tool == "codex";
        let claude = tool == "claude";
        if (codex && ty == "session_meta") || (!codex && !claude && ty == "session") {
            let header = if codex { p } else { row };
            let id = label(&header["id"])?;
            if codex && self.parent.as_deref() == Some(id) {
                self.embedded = true;
                return None;
            }
            self.start = stamp?;
            if self.session != id {
                self.questions.clear();
                id.clone_into(&mut self.session);
            }
            self.parent = crate::codex::parent_id(header).map(str::to_owned);
            self.child = !header["source"]["subagent"].is_null()
                && header["source"]["subagent"] != false
                || header["forkTrigger"] == "task"
                || (self.parent.is_some()
                    && label(&header["forkTrigger"]).is_none()
                    && label(&header["forked_from_id"]).is_none());
            self.fork = label(&header["forkedAt"]).map(str::to_owned);
            self.embedded = false;
            self.inherited = false;
            return Some(Signal::new(id, self.start, 0, "session", self.child));
        }
        let metadata = claude && self.claude_session(relative, row);
        if self.session.is_empty() {
            return None;
        }
        if let Some(cut) = &self.fork {
            if row["id"].as_str() == Some(cut.as_str()) {
                self.fork = None;
            }
            return None;
        }
        // Copied Codex turns can have rewritten outer timestamps. Native starts are whole seconds.
        if codex && self.embedded && ty == "event_msg" {
            let before = count(&p["started_at"]).map(|s| (s as i64) < self.start.div_euclid(1000));
            match p["type"].as_str() {
                Some("turn_started" | "task_started") => {
                    self.inherited = before.unwrap_or(false);
                    self.embedded = self.inherited;
                }
                Some("turn_complete" | "task_complete") if before.is_some() => {
                    self.inherited = before?
                }
                _ => {}
            }
        }
        let time = stamp?;
        if self.inherited || (self.parent.is_some() && time < self.start) {
            return None;
        }
        let kind = if codex {
            self.codex(ty, p)
        } else {
            self.message(claude, ty, row, m)
        }
        .or_else(|| metadata.then_some("session"))?;
        let order = if matches!(kind, "unknown" | "session") {
            0
        } else {
            position + 1
        };
        Some(Signal::new(&self.session, time, order, kind, self.child))
    }

    fn codex(&mut self, ty: &str, p: &Value) -> Option<&'static str> {
        let event = p["type"].as_str()?;
        let call = &p["call_id"];
        if ty == "response_item" {
            return match event {
                "function_call"
                    if matches!(
                        p["name"].as_str(),
                        Some("request_user_input" | "request_permissions")
                    ) =>
                {
                    self.ask(call).then_some("waiting")
                }
                "function_call_output" | "custom_tool_call_output" => {
                    self.answered(call).then_some("active")
                }
                _ => None,
            };
        }
        if ty != "event_msg" {
            return None;
        }
        let id = if call.is_null() { &p["id"] } else { call };
        let kind = match event {
            "request_user_input"
            | "request_permissions"
            | "exec_approval_request"
            | "apply_patch_approval_request" => return self.ask(id).then_some("waiting"),
            "exec_command_begin" | "patch_apply_begin" => {
                return self.answered(id).then_some("active")
            }
            "patch_apply_end"
                if !p["success"].is_boolean()
                    && !matches!(
                        p["status"].as_str(),
                        Some("completed" | "failed" | "declined")
                    ) =>
            {
                return None
            }
            "patch_apply_end" | "exec_command_end" | "mcp_tool_call_end" => {
                return self.answered(call).then_some("active")
            }
            "user_message" => return Some(self.activity()),
            "turn_started" | "task_started" => "active",
            "turn_complete" | "task_complete" => {
                if p["error"]["message"].is_string() {
                    "failed"
                } else {
                    "completed"
                }
            }
            "turn_aborted" | "shutdown_complete" => "exited",
            _ => return None,
        };
        self.questions.clear();
        Some(kind)
    }

    fn message(&mut self, claude: bool, ty: &str, row: &Value, m: &Value) -> Option<&'static str> {
        if !claude && ty == "session_shutdown" {
            self.questions.clear();
            return Some("exited");
        }
        if !claude && ty == "custom" && row["customType"] == "tool_execution_start" {
            let data = &row["data"];
            let call = &data["toolCallId"];
            return (data["toolName"] == "ask"
                && !self.questions.contains(label(call)?)
                && self.ask(call))
            .then_some("waiting");
        }
        if !(matches!(ty, "message" | "model_usage")
            || claude && matches!(ty, "assistant" | "user"))
        {
            return None;
        }
        let blocks = m["content"]
            .as_array()
            .map(Vec::as_slice)
            .unwrap_or_default();
        match m["role"].as_str().unwrap_or(ty) {
            "user" => {
                let mut result = false;
                for block in blocks {
                    if block["type"] == "tool_result" {
                        result = true;
                        if self.answered(&block["tool_use_id"]) {
                            return Some("active");
                        }
                    }
                }
                return (!result).then(|| self.activity());
            }
            "toolResult" => return self.answered(&m["toolCallId"]).then_some("active"),
            "assistant" => {}
            _ if ty != "model_usage" => return None,
            _ => {}
        }
        let stop = m["stopReason"]
            .as_str()
            .or_else(|| m["stop_reason"].as_str());
        if ty != "model_usage" && matches!(stop, Some("aborted" | "error")) {
            self.questions.clear();
            return Some(if stop == Some("aborted") {
                "exited"
            } else {
                "failed"
            });
        }
        if row["isApiErrorMessage"] == true
            || matches!(stop, Some("aborted" | "error"))
            || m["errorMessage"].as_str().is_some_and(|s| !s.is_empty())
        {
            return None;
        }
        if ty != "model_usage" {
            let mut waiting = false;
            for block in blocks {
                let ask = if claude {
                    block["type"] == "tool_use"
                        && matches!(
                            block["name"].as_str(),
                            Some("AskUserQuestion" | "ExitPlanMode")
                        )
                } else {
                    block["type"] == "toolCall" && block["name"] == "ask"
                };
                if ask {
                    waiting |= self.ask(&block["id"]);
                }
            }
            if waiting {
                return Some("waiting");
            }
            if matches!(stop, Some("stop" | "end_turn")) {
                self.questions.clear();
                return Some("completed");
            }
        }
        if m["usage"].as_object().is_some_and(|u| !u.is_empty())
            || (claude && ty == "assistant" && row["costUSD"].as_f64().is_some_and(|n| n >= 0.0))
        {
            return None;
        }
        Some(if self.questions.is_empty() {
            "unknown"
        } else {
            "waiting"
        })
    }
}

// The usage projection validates the source path, version, and message identities first.
pub(crate) fn document(tool: &str, relative: &str, bytes: &[u8]) -> io::Result<Vec<Signal>> {
    use crate::documents::{document_label, object, records, time};
    match tool {
        "gemini" => {
            let header = if relative.ends_with(".jsonl") {
                records(bytes).next().ok_or(InvalidData)??
            } else {
                object(bytes)?
            };
            let session = document_label(&header["sessionId"]).ok_or(InvalidData)?;
            Ok(vec![Signal::new(
                session,
                time(&header["startTime"])?,
                0,
                "session",
                false,
            )])
        }
        "opencode" => {
            let row = object(bytes)?;
            if row["role"] != "idle" {
                return Ok(Vec::new());
            }
            let session = relative.rsplit('/').nth(1).ok_or(InvalidData)?;
            let kind = match row["outcome"].as_str() {
                Some("failed") => "failed",
                Some("succeeded") => "completed",
                Some("interrupted") => "exited",
                _ => "unknown",
            };
            Ok(vec![Signal::new(
                session,
                time(&row["time"]["created"])?,
                0,
                kind,
                false,
            )])
        }
        "dsh" => {
            let mut rows = records(bytes);
            let header = rows.next().ok_or(InvalidData)??;
            let session = document_label(&header["id"]).ok_or(InvalidData)?;
            let child = header["origin"] == "subagent";
            let legacy = count(&header["version"]).ok_or(InvalidData)? < 2;
            let cut = if legacy {
                count(&header["seedLength"]).unwrap_or(0)
            } else {
                0
            };
            let mut seeded = !legacy && header["isSeeded"] == true;
            let mut signals = vec![Signal::new(
                session,
                time(&header["createdAt"])?,
                0,
                "session",
                child,
            )];
            for row in rows {
                let row = row?;
                let data = &row["data"];
                if !legacy && row["type"] == "session/end-seed" && data["inherited"] == true {
                    signals.truncate(1);
                    seeded = false;
                    continue;
                }
                if seeded || row["type"] != "turn/end" || !data["reason"].is_object() {
                    continue;
                }
                let seq = count(&row["seq"]).ok_or(InvalidData)?;
                if seq < cut {
                    continue;
                }
                let kind = match data["reason"]["kind"].as_str() {
                    Some("blocked") => "waiting",
                    Some("error") => "failed",
                    Some("completed") => "completed",
                    Some("aborted" | "interrupted") => "exited",
                    _ => "unknown",
                };
                signals.push(Signal::new(session, time(&row["time"])?, seq, kind, child));
            }
            Ok(signals)
        }
        _ => Ok(Vec::new()),
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn claude_waits_for_every_matching_result_across_resume() {
        let mut tracker = Tracker::default();
        let ask = json!({"type":"assistant","sessionId":"s","timestamp":1,"message":{"content":[
            {"type":"tool_use","name":"AskUserQuestion","id":"a"},
            {"type":"tool_use","name":"ExitPlanMode","id":"b"}]}});
        let signal = tracker.line("claude", "agent-x.jsonl.gz", &ask, 0).unwrap();
        assert_eq!(signal.session, "s:x");
        assert!(signal.child);
        assert_eq!(signal.kind, "waiting");
        let mut resumed: Tracker =
            serde_json::from_value(serde_json::to_value(tracker).unwrap()).unwrap();
        for (i, id) in ["other", "a", "a", "b"].into_iter().enumerate() {
            let result = json!({"type":"user","timestamp":2,"message":{"content":[
                {"type":"tool_result","tool_use_id":id}]}});
            let signal = resumed.line("claude", "agent-x.jsonl.gz", &result, i as u64 + 1);
            assert_eq!(
                signal.as_ref().map(|s| s.kind.as_str()),
                (id == "b").then_some("active")
            );
        }
    }

    #[test]
    fn embedded_turn_does_not_seed_questions() {
        let mut tracker = Tracker::default();
        let mut next = |row| tracker.line("codex", "", &row, 1);
        next(
            json!({"type":"session_meta","timestamp":10500,"payload":{"id":"s","forked_from_id":"p"}}),
        );
        next(json!({"type":"session_meta","timestamp":1,"payload":{"id":"p"}}));
        let event = |payload| json!({"type":"event_msg","timestamp":11000,"payload":payload});
        assert!(next(event(json!({"type":"turn_started","started_at":9}))).is_none());
        assert!(next(event(json!({"type":"request_permissions","call_id":"a"}))).is_none());
        let own = next(event(json!({"type":"turn_started","started_at":10}))).unwrap();
        assert_eq!(own.session, "s");
        assert!(!own.child);
        assert_eq!(own.kind, "active");
    }

    #[test]
    fn newer_usage_invalidates_only_exit_or_dsh_waiting() {
        for (tool, kind, expected) in [
            ("dsh", "waiting", "unknown"),
            ("pi", "waiting", "waiting"),
            ("omp", "exited", "unknown"),
            ("codex", "failed", "failed"),
        ] {
            let mut status = Status::default();
            status.usage(tool, 12);
            status.apply(Signal::new("s", 11, 3, kind, false));
            status.apply(Signal::new("s", 11, 2, "completed", true));
            status.apply(Signal::new("s", 13, 4, "session", false));
            assert!(status.child());
            assert_eq!(status.kind(), expected);
            status.apply(Signal::new("s", 12, 1, kind, false));
            assert_eq!(status.kind(), kind);
        }
    }

    #[test]
    fn omp_helper_calls_and_retry_errors_preserve_waiting_until_shutdown() {
        let mut tracker = Tracker::default();
        let rows = [
            json!({"type":"session","id":"s","timestamp":1,"forkedAt":"cut"}),
            json!({"type":"message","id":"cut","timestamp":2,"message":{"role":"user"}}),
            json!({"type":"custom","customType":"tool_execution_start","timestamp":3,"data":{"toolName":"ask","toolCallId":"a"}}),
            json!({"type":"model_usage","timestamp":4,"stopReason":"stop","usage":{"input":3}}),
            json!({"type":"message","timestamp":5,"message":{"role":"assistant","errorMessage":"retry"}}),
            json!({"type":"session_shutdown","timestamp":5}),
            json!({"type":"message","timestamp":6,"message":{"role":"toolResult","toolCallId":"a"}}),
        ];
        let states: Vec<_> = rows
            .iter()
            .enumerate()
            .filter_map(|(i, row)| tracker.line("omp", "", row, i as u64).map(|s| s.kind))
            .collect();
        assert_eq!(states, ["session", "waiting", "exited"]);
    }

    #[test]
    fn seed_boundary_discards_prior_dsh_turns() {
        let rows = br#"{"type":"session","id":"s","version":4,"createdAt":1,"origin":"subagent"}
            {"seq":0,"type":"turn/end","time":20,"data":{"reason":{"kind":"completed"}}}
            {"seq":1,"type":"session/end-seed","data":{"inherited":true}}
            {"seq":2,"type":"turn/end","time":10,"data":{"reason":{"kind":"blocked"}}}"#;
        let mut status = Status::default();
        for signal in document("dsh", "session.v4.jsonl", rows).unwrap() {
            status.apply(signal);
        }
        assert_eq!(status.kind(), "waiting");
        assert!(status.child());
    }
}
