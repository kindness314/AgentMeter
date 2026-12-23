use super::*;

fn classify(reason: &str) -> &'static str {
    static RULES: LazyLock<Vec<(Regex, &str)>> = LazyLock::new(|| {
        [
            ("quota|credit|billing|balance", "配额"),
            ("429|rate.limit|too many requests", "限流"),
            ("401|403|auth|api.key|forbidden", "认证"),
            ("network|timeout|timed.out|econn|dns|fetch failed", "网络"),
            ("context|too.long|token.limit", "上下文"),
            ("model", "模型"),
            ("abort|cancel|interrupt", "中断"),
            ("5[0-9][0-9]|server|overload|unavailable", "服务"),
        ]
        .into_iter()
        .map(|(s, c)| (Regex::new(&format!("(?i){s}")).unwrap(), c))
        .collect()
    });
    RULES
        .iter()
        .find(|(re, _)| re.is_match(reason))
        .map_or("未知", |(_, c)| *c)
}

fn failure(error: &Value) -> &'static str {
    let info = &error["codex_error_info"];
    match info.as_str().unwrap_or_default() {
        "session_budget_exceeded"
        | "usage_limit_exceeded"
        | "api_key_spend_limit_exceeded"
        | "project_spend_limit_exceeded"
        | "organization_spend_limit_exceeded"
        | "gateway_spend_limit_exceeded" => return "配额",
        "rate_limit_exceeded" => return "限流",
        "context_window_exceeded" => return "上下文",
        "unauthorized" => return "认证",
        "model_not_found" => return "模型",
        "flex_unavailable"
        | "server_overloaded"
        | "policy_capacity_unavailable"
        | "internal_server_error" => return "服务",
        _ => {}
    }
    let connection = first([
        &info["http_connection_failed"],
        &info["response_stream_connection_failed"],
        &info["response_stream_disconnected"],
    ]);
    let details = first([connection, &info["response_too_many_failed_attempts"]]);
    match count(&details["http_status_code"]) {
        Some(429) => "限流",
        Some(401 | 403) => "认证",
        Some(500..=599) => "服务",
        _ if truthy(connection) => "网络",
        _ => classify(error["message"].as_str().unwrap_or_default()),
    }
}

fn window(value: &Value, time: i64, now: i64) -> Option<Value> {
    let used = value["used_percent"].as_f64()?;
    let minutes = count(&value["window_minutes"])?;
    let reset = (count(&value["resets_at"])? * 1000) as i64;
    if used < 0.0
        || !(1..=31 * 1440).contains(&minutes)
        || reset <= now
        || reset > time + minutes as i64 * 60000 + 1000
    {
        return None;
    }
    Some(json!({"usedPercent":value["used_percent"],"windowMinutes":minutes,"resetAt":reset}))
}

fn collect(quotas: &mut Vec<Value>, limits: &Value, time: i64) {
    let now = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap_or_default()
        .as_millis() as i64;
    if time <= 0 || time > now {
        return;
    }
    let id = if limits["limit_id"].is_null() {
        "codex"
    } else {
        label(&limits["limit_id"]).unwrap_or_default()
    };
    if id.trim().is_empty() {
        return;
    }
    let existing = quotas.iter_mut().find(|q| q["limitId"] == id);
    if existing
        .as_ref()
        .is_some_and(|q| q["time"].as_i64().unwrap() > time)
    {
        return;
    }
    let primary = window(&limits["primary"], time, now);
    let secondary = window(&limits["secondary"], time, now);
    if primary.is_none() && secondary.is_none() {
        return;
    }
    let mut reading = json!({"limitId":id,"time":time});
    put(&mut reading, "primary", primary);
    put(&mut reading, "secondary", secondary);
    if let Some(old) = existing {
        *old = reading;
    } else {
        quotas.push(reading);
    }
}

pub(super) fn price(e: &mut Value, cost: f64) {
    e["amount"] = cost.into();
    e["amountType"] = "estimated".into();
    e["currency"] = "USD".into();
}
fn tool_event(e: &mut Value, failed: bool) {
    e["kind"] = if failed { "tool_error" } else { "tool" }.into();
    if failed {
        e["errorClass"] = "工具".into();
    }
}
fn update(field: &mut Option<String>, value: &Value) {
    if let Some(s) = label(value) {
        *field = Some(s.to_owned());
    }
}
fn agent_id(relative: &str) -> Option<&str> {
    let name = relative.rsplit('/').next()?.strip_prefix("agent-")?;
    name.strip_suffix(".jsonl")
        .or_else(|| name.strip_suffix(".jsonl.gz"))
        .filter(|s| !s.is_empty())
}
fn stamp(value: &Value) -> Option<i64> {
    if let Some(n) = value.as_f64() {
        return (n.fract() == 0.0 && n.abs() < 9_007_199_254_740_992.0).then_some(n as i64);
    }
    datetime(value)
}

impl State {
    fn ask(&mut self, id: &Value) -> bool {
        let Some(id) = label(id) else { return false };
        self.questions.insert(id.to_owned());
        true
    }
    fn answered(&mut self, id: &Value) -> bool {
        label(id).is_some_and(|key| self.questions.remove(key) && self.questions.is_empty())
    }
    fn activity(&self) -> &'static str {
        if self.questions.is_empty() {
            "active"
        } else {
            "waiting"
        }
    }
    fn base(&self, time: Option<i64>, id: &str, kind: &str) -> Value {
        let mut event =
            json!({"session":self.session,"time":time,"origin":self.origin,"id":id,"kind":kind});
        put(&mut event, "project", self.project.as_deref());
        put(&mut event, "parent", self.parent.as_deref());
        event
    }
    fn header(&mut self, h: &Value, time: Option<i64>) -> io::Result<()> {
        let session = label(&h["id"]).ok_or(BAD)?;
        let time = time.ok_or(BAD)?;
        self.embedded = false;
        self.inherited_turn = false;
        let subagent = &h["source"]["subagent"];
        let parent = label(first([
            &subagent["thread_spawn"]["parent_thread_id"],
            &h["parentSessionId"],
            &h["parentSession"],
            &h["forked_from_id"],
            &h["branchOf"],
        ]));
        self.parent = parent.map(|_| crate::codex::parent_id(h).unwrap_or_default().to_owned());
        self.origin = if truthy(subagent)
            || h["forkTrigger"] == "task"
            || (parent.is_some() && !truthy(&h["forkTrigger"]) && !truthy(&h["forked_from_id"]))
        {
            "child"
        } else {
            "main"
        };
        if self.session != session {
            self.counters = Default::default();
            self.questions.clear();
            self.model = None;
            self.session = session.to_owned();
        }
        self.project = label(&h["cwd"]).map(str::to_owned);
        self.provider = label(&h["model_provider"]).map(str::to_owned);
        self.entry = label(&h["source"]).map(str::to_owned);
        self.start = Some(time);
        self.forked_at = label(&h["forkedAt"]).map(str::to_owned);
        Ok(())
    }
    fn claude_session(&mut self, row: &Value, relative: &str, base: &str) {
        let agent = label(&row["agentId"]).or_else(|| agent_id(relative));
        let session = agent.map_or_else(|| base.to_owned(), |id| format!("{base}:{id}"));
        if self.session != session {
            self.questions.clear();
            self.project = None;
            self.entry = None;
            self.session = session;
        }
        self.parent = if agent.is_some() {
            Some(base.to_owned())
        } else {
            label(&row["parentSessionId"]).map(str::to_owned)
        };
        self.origin = if self.parent.is_some() || truthy(&row["isSidechain"]) {
            "child"
        } else {
            "main"
        };
        update(&mut self.project, &row["cwd"]);
        update(&mut self.entry, &row["entrypoint"]);
    }

    pub(super) fn decode(
        &mut self,
        tool: &str,
        relative: &str,
        row: &Value,
        position: u64,
        quotas: Option<&mut Vec<Value>>,
    ) -> io::Result<Vec<Value>> {
        let kind = row["type"].as_str().unwrap_or_default();
        let p = &row["payload"];
        let ty = p["type"].as_str().unwrap_or_default();
        let m = if kind == "model_usage" {
            row
        } else {
            &row["message"]
        };
        let time = stamp(first([&row["timestamp"], &p["timestamp"], &m["timestamp"]]));
        let codex = tool == "codex";
        let claude = tool == "claude";
        let header = if codex {
            kind == "session_meta"
        } else {
            !claude && kind == "session"
        };
        if header {
            self.header(if codex { p } else { row }, time)?;
        } else if claude {
            if let Some(base) = label(&row["sessionId"]) {
                self.claude_session(row, relative, base);
            }
        }
        if self.session.is_empty() {
            return if claude || (tool == "omp" && kind == "title") {
                Ok(vec![])
            } else {
                Err(UNSUPPORTED.into())
            };
        }
        if matches!(kind, "turn_context" | "model_change") {
            self.model = label(first([&p["model"], &row["modelId"]])).map(str::to_owned);
            update(
                &mut self.provider,
                first([&row["provider"], &p["model_provider"]]),
            );
            update(&mut self.project, &p["cwd"]);
        }
        if !header && self.forked_at.is_some() {
            if row["id"].as_str() == self.forked_at.as_deref() {
                self.forked_at = None;
            }
            return Ok(vec![]);
        }
        if codex && self.embedded && kind == "event_msg" {
            let started = count(&p["started_at"]);
            let early = started.is_some_and(|s| (s as i64) < self.start.unwrap().div_euclid(1000));
            match ty {
                "task_started" | "turn_started" => {
                    self.inherited_turn = early;
                    self.embedded = early;
                }
                "task_complete" | "turn_complete" if started.is_some() => {
                    self.inherited_turn = early
                }
                _ => {}
            }
        }
        let inherited = self.inherited_turn
            || (self.parent.as_ref().is_some_and(|s| !s.is_empty())
                && time.zip(self.start).is_some_and(|(a, b)| a < b));
        // Count the persisted rewrite only. Codex also sends item and context notifications.
        let compaction = match tool {
            "codex" => kind == "compacted" && !self.embedded,
            "claude" => kind == "system" && row["subtype"] == "compact_boundary",
            "omp" | "pi" => kind == "compaction",
            _ => false,
        };
        let token = codex && kind == "event_msg" && ty == "token_count";
        if !header
            && !token
            && (inherited
                || (codex && !compaction && !matches!(kind, "event_msg" | "response_item")))
        {
            return Ok(vec![]);
        }
        let request = label(first([
            &row["requestId"],
            &m["requestId"],
            &p["request_id"],
        ]));
        let source_id = label(first([&row["id"], &row["uuid"], &p["event_id"]]));
        let line;
        let id: &str = if compaction {
            let Some(time) = time else { return Ok(vec![]) };
            line = match source_id {
                Some(id) => format!("compaction:id:{id}"),
                None => format!("compaction:time:{time}"),
            };
            &line
        } else if let Some(id) = source_id {
            id
        } else {
            line = format!("line-{position}");
            &line
        };
        let mut e = self.base(
            time,
            if header { "session" } else { id },
            if header { "session" } else { "unknown" },
        );
        put(&mut e, "provider", self.provider.as_deref());
        put(&mut e, "model", self.model.as_deref());
        put(&mut e, "entry", self.entry.as_deref());
        put(&mut e, "request", request);
        if header {
            return Ok(vec![e]);
        }
        if compaction {
            e["kind"] = "compaction".into();
            return Ok(vec![e]);
        }
        if token {
            if !inherited && truthy(&p["rate_limits"]) {
                if let (Some(q), Some(time)) = (quotas, time) {
                    collect(q, &p["rate_limits"], time);
                }
            }
            if !self.counters.update(&p["info"], time, inherited, &mut e) {
                return Ok(vec![]);
            }
            put(&mut e, "model", label(&p["model"]));
            return Ok(vec![e]);
        }
        if codex {
            return Ok(self.codex_event(e, p, kind, ty, id, time));
        }
        if !claude && kind == "custom" && row["customType"] == "tool_execution_start" {
            let data = &row["data"];
            let call = &data["toolCallId"];
            if data["toolName"] == "ask"
                && call.as_str().is_some_and(|s| !self.questions.contains(s))
                && self.ask(call)
            {
                e["kind"] = "waiting".into();
                return Ok(vec![e]);
            }
            return Ok(vec![]);
        }
        if !claude && kind == "session_shutdown" && time.is_some() {
            self.questions.clear();
            e["kind"] = "exited".into();
            return Ok(vec![e]);
        }
        if claude && kind == "system" && row["subtype"] == "api_error" {
            e["kind"] = "error".into();
            put(&mut e, "attempt", count(&row["retryAttempt"]));
            let reason = first([&row["error"]["status"], &row["error"]["message"]]);
            e["errorClass"] = if let Some(n) = reason.as_number() {
                classify(&n.to_string())
            } else {
                classify(reason.as_str().unwrap_or_default())
            }
            .into();
            return Ok(vec![e]);
        }
        if !(matches!(kind, "message" | "model_usage")
            || (claude && matches!(kind, "assistant" | "user")))
        {
            return Ok(vec![]);
        }
        let role = first([&m["role"], &row["type"]]);
        let content = m["content"].as_array().map_or(&[][..], Vec::as_slice);
        if role == "user" {
            let mut events = vec![];
            let mut resume = false;
            for item in content.iter().filter(|v| v["type"] == "tool_result") {
                let mut result = e.clone();
                result["id"] = format!("{id}:{}", events.len()).into();
                tool_event(&mut result, truthy(&item["is_error"]));
                events.push(result);
                resume = resume || self.answered(&item["tool_use_id"]);
            }
            if events.is_empty() {
                e["kind"] = self.activity().into();
                events.push(e);
            }
            if resume {
                events.push(self.base(time, &format!("{id}:resume"), "active"));
            }
            return Ok(events);
        }
        if role == "toolResult" {
            tool_event(&mut e, truthy(&m["isError"]));
            let mut events = vec![e];
            if self.answered(&m["toolCallId"]) {
                events.push(self.base(time, &format!("{id}:resume"), "active"));
            }
            return Ok(events);
        }
        let helper = kind == "model_usage";
        if role != "assistant" && !helper {
            return Ok(vec![]);
        }
        let usage = &m["usage"];
        let stop = first([&m["stopReason"], &m["stop_reason"]]);
        let terminal = stop == "error" || stop == "aborted";
        let error = truthy(&row["isApiErrorMessage"]) || terminal || truthy(&m["errorMessage"]);
        let recorded = row["costUSD"].as_f64().filter(|n| {
            claude && !truthy(&row["isApiErrorMessage"]) && kind == "assistant" && *n >= 0.0
        });
        let cost = recorded.or_else(|| usage["cost"]["total"].as_f64().filter(|n| *n > 0.0));
        let id = if claude {
            label(&m["id"]).or(request).unwrap_or(id)
        } else {
            id
        };
        if claude {
            e["id"] = id.into();
        }
        e["kind"] = if error {
            "error"
        } else if recorded.is_some() || nonempty(usage) {
            "usage"
        } else {
            "unknown"
        }
        .into();
        if error {
            e["errorClass"] = classify(
                first([&m["errorMessage"], &row["error"], stop])
                    .as_str()
                    .unwrap_or_default(),
            )
            .into();
        }
        if let Some(cost) = cost {
            price(&mut e, cost);
        }
        counters::measure(&mut e, usage, tool);
        put(&mut e, "model", label(&m["model"]));
        put(&mut e, "provider", label(&m["provider"]));
        put(&mut e, "protocol", label(&m["api"]));
        put(
            &mut e,
            "durationMs",
            count(first([&m["duration"], &m["durationMs"]])),
        );
        if !helper && terminal {
            self.questions.clear();
            let mut end = self.base(
                time,
                &format!("{id}:end"),
                if stop == "aborted" {
                    "exited"
                } else {
                    "failed"
                },
            );
            end["errorClass"] = e["errorClass"].clone();
            return Ok(vec![e, end]);
        }
        let mut waiting = false;
        if !error && !helper {
            for block in content {
                let question = if claude {
                    block["type"] == "tool_use"
                        && (block["name"] == "AskUserQuestion" || block["name"] == "ExitPlanMode")
                } else {
                    block["type"] == "toolCall" && block["name"] == "ask"
                };
                if question && self.ask(&block["id"]) {
                    waiting = true;
                }
            }
            if !waiting && (stop == "stop" || stop == "end_turn") {
                self.questions.clear();
                return Ok(vec![e, self.base(time, &format!("{id}:end"), "completed")]);
            }
        }
        if waiting || (!self.questions.is_empty() && e["kind"] == "unknown") {
            return Ok(vec![
                e,
                self.base(time, &format!("{id}:waiting"), "waiting"),
            ]);
        }
        Ok(vec![e])
    }

    fn codex_event(
        &mut self,
        mut e: Value,
        p: &Value,
        kind: &str,
        ty: &str,
        id: &str,
        time: Option<i64>,
    ) -> Vec<Value> {
        let call = &p["call_id"];
        if kind == "response_item" {
            let action = match ty {
                "function_call"
                    if (p["name"] == "request_user_input"
                        || p["name"] == "request_permissions")
                        && self.ask(call) =>
                {
                    "waiting"
                }
                "function_call_output" | "custom_tool_call_output" if self.answered(call) => {
                    "active"
                }
                _ => return vec![],
            };
            e["kind"] = action.into();
            return vec![e];
        }
        let approval = first([call, &p["id"]]);
        match ty {
            "request_user_input"
            | "request_permissions"
            | "exec_approval_request"
            | "apply_patch_approval_request" => {
                if !self.ask(approval) {
                    return vec![];
                }
                e["kind"] = "waiting".into();
                return vec![e];
            }
            "exec_command_begin" | "patch_apply_begin" => {
                if !self.answered(approval) {
                    return vec![];
                }
                e["kind"] = "active".into();
                return vec![e];
            }
            "user_message" => {
                e["kind"] = self.activity().into();
                return vec![e];
            }
            "task_started" | "turn_started" => e["kind"] = "active".into(),
            "task_complete" | "turn_complete" => {
                let error = &p["error"];
                if error["message"].is_string() {
                    e["kind"] = "failed".into();
                    e["errorClass"] = failure(error).into();
                } else {
                    e["kind"] = "completed".into();
                }
                put(&mut e, "durationMs", count(&p["duration_ms"]));
            }
            "shutdown_complete" => e["kind"] = "exited".into(),
            "turn_aborted" => {
                e["kind"] = "exited".into();
                e["errorClass"] = "中断".into();
            }
            "error" | "stream_error" => {
                e["kind"] = "error".into();
                e["errorClass"] = classify(p["message"].as_str().unwrap_or_default()).into();
                return vec![e];
            }
            "patch_apply_end" | "exec_command_end" | "mcp_tool_call_end" => {
                let failed = if ty == "patch_apply_end" {
                    let failed = p["success"] == false
                        || p["status"] == "failed"
                        || p["status"] == "declined";
                    if !failed && p["success"] != true && p["status"] != "completed" {
                        return vec![];
                    }
                    if let Some(call) = label(call) {
                        e["id"] = format!("patch:{}", json!([label(&p["turn_id"]), call])).into();
                    }
                    failed
                } else {
                    p["status"] == "failed"
                        || p["exit_code"].as_f64().is_some_and(|n| n != 0.0)
                        || !p["result"]["Err"].is_null()
                };
                tool_event(&mut e, failed);
                if self.answered(call) {
                    return vec![e, self.base(time, &format!("{id}:resume"), "active")];
                }
                return vec![e];
            }
            _ => return vec![],
        }
        self.questions.clear();
        vec![e]
    }
}
