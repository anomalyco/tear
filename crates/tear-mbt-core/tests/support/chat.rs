//! An in-memory chat system for the systems engine's tests: a TUI and its server (two hosts),
//! a fake LLM the driver answers through open-call ids, and a driver holding the test's state.
//!
//! The TUI opens an SSE stream at boot. Typing posts a message; the server marks the session
//! busy, calls the LLM, answers the post and publishes session.busy on the stream. The LLM's
//! reply streams back; at its end the server publishes the message and session.idle. Escape
//! posts an abort. The driver compares the two nodes' snapshots at global quiet.
//!
//! Planted bugs:
//! - response-clobbers-sse: the TUI's response handler clears busy, so an SSE session.busy
//!   chunk that overtakes the post's response leaves the TUI idle while the server is busy.
//! - abort-before-prompt: the server drops an abort that arrives before its prompt.

#![allow(dead_code)]

use serde_json::{json, Value};
use std::collections::BTreeMap;
use tear_mbt_core::schedule::Schedule;
use tear_mbt_core::services::codec;
use tear_mbt_core::system::{
    Body, HostErrorKind, HostReply, Links, Message, MessageKind, SystemAdapter, SystemAnswer,
    SystemConfig, SystemNeed, SystemReply, TurnItem,
};
use tear_mbt_core::test::{ChoiceWire, FailureWire, ReplyPart};
use tear_protocol::{DriverReply, DriverReplyOutcome, ErrorKind, ReplyError, World};

pub const RESPONSE_CLOBBERS_SSE: &str = "response-clobbers-sse";
pub const ABORT_BEFORE_PROMPT: &str = "abort-before-prompt";

const LINK: &str = "tui>server";

pub fn system() -> SystemConfig {
    SystemConfig::new([("tui", vec!["tui"]), ("server", vec!["server"])], ["llm"]).links(
        Links::default()
            .allow("tui", ["server"])
            .allow("server", ["llm"]),
    )
}

fn raw(value: &Value) -> Box<serde_json::value::RawValue> {
    serde_json::value::to_raw_value(value).expect("a JSON value")
}

fn exact(action: Value) -> ChoiceWire {
    ChoiceWire::Exact {
        weight: None,
        action: raw(&action),
    }
}

fn driver_reply(outcome: DriverReplyOutcome, state: &Value) -> SystemReply {
    Ok(SystemAnswer::Driver(DriverReply {
        id: 0,
        outcome,
        state: Some(raw(state)),
        labels: Vec::new(),
    }))
}

fn plain(state: &Value) -> SystemReply {
    driver_reply(DriverReplyOutcome::Plain, state)
}

fn result(value: &Value, state: &Value) -> SystemReply {
    driver_reply(DriverReplyOutcome::Result(raw(value)), state)
}

fn failed(failure: FailureWire, state: &Value) -> SystemReply {
    let message = failure.message.clone();
    driver_reply(
        DriverReplyOutcome::Failed(ReplyError {
            kind: ErrorKind::Assert,
            message,
            stack: None,
            failure: Some(failure),
            phase: None,
        }),
        state,
    )
}

// ---- the driver ----

#[derive(Clone, Debug, Default, PartialEq)]
enum Run {
    #[default]
    Idle,
    Waiting {
        started: bool,
        partial: String,
    },
}

#[derive(Clone, Debug, Default, PartialEq)]
struct ChatState {
    tui: Vec<String>,
    server: Vec<String>,
    run: Run,
    next: u32,
    held: bool,
    held_prompt: Option<String>,
    held_abort: bool,
}

impl ChatState {
    fn busy(&self) -> bool {
        matches!(self.run, Run::Waiting { .. }) && !self.held
    }

    fn json(&self) -> Value {
        json!({
            "tui": self.tui,
            "server": self.server,
            "busy": self.busy(),
            "run": match self.run {
                Run::Idle => "idle",
                Run::Waiting { .. } => "waiting",
            },
        })
    }
}

#[derive(Default)]
pub struct Driver {
    state: ChatState,
    sends: u32,
    pub closed: bool,
}

impl Driver {
    fn choices(&self, world: &World) -> Vec<ChoiceWire> {
        let call = world
            .calls
            .iter()
            .find(|c| c.service == "llm")
            .map(|c| c.id.clone());
        let service = |part: ReplyPart| {
            let part = serde_json::to_value(part).expect("a reply part");
            json!({ "llm": { "call": call.clone(), "part": part } })
        };
        let mut out = Vec::new();
        if self.state.held {
            match (&self.state.held_prompt, self.state.held_abort) {
                (None, _) => {
                    out.push(exact(json!({ "tui": { "kind": "type", "text": "hi" } })));
                }
                (Some(_), false) => {
                    out.push(exact(json!({ "tui": { "kind": "esc" } })));
                }
                (Some(_), true) => {}
            }
            out.push(exact(json!({ "env": { "kind": "release", "link": LINK } })));
            return out;
        }
        match &self.state.run {
            Run::Idle => {
                out.push(exact(json!({ "tui": { "kind": "type", "text": "hi" } })));
                out.push(exact(json!({ "env": { "kind": "hold", "link": LINK } })));
            }
            Run::Waiting { started, .. } => {
                if call.is_some() {
                    if *started {
                        out.push(exact(service(ReplyPart::Send {
                            bytes: codec::sse_json(&json!({ "delta": "Hel" })),
                        })));
                    } else {
                        out.push(exact(service(ReplyPart::Send {
                            bytes: codec::sse_head(),
                        })));
                    }
                    out.push(exact(service(ReplyPart::End)));
                    out.push(exact(service(ReplyPart::Cut)));
                }
                out.push(exact(json!({ "tui": { "kind": "type", "text": "more" } })));
                out.push(exact(json!({ "tui": { "kind": "esc" } })));
            }
        }
        out
    }

    /// The test's act: what commands an action records, updating the reference state for the
    /// actions whose effect is the command itself (a service reply, an environment change).
    fn act(&mut self, actions: &[Value]) -> Vec<Value> {
        let mut commands = Vec::new();
        for action in actions {
            let Some((route, inner)) = action
                .as_object()
                .and_then(|o| (o.len() == 1).then(|| o.iter().next()).flatten())
            else {
                continue;
            };
            match route.as_str() {
                "tui" => {
                    self.sends += 1;
                    commands.push(json!({
                        "send": {
                            "host": "tui",
                            "action": inner,
                            "id": format!("tui#{}", self.sends),
                        }
                    }));
                }
                "llm" => {
                    self.apply("llm", inner);
                    commands.push(json!({
                        "serviceReply": {
                            "service": "llm",
                            "call": inner["call"],
                            "part": inner["part"],
                        }
                    }));
                }
                "env" => {
                    self.apply("env", inner);
                    commands.push(json!({ "env": inner }));
                }
                _ => {}
            }
        }
        commands
    }

    /// The test's reply: the node's action took effect.
    fn reply(&mut self, host: &str, action: &Value) {
        self.apply(host, action);
    }

    fn apply(&mut self, route: &str, inner: &Value) {
        match route {
            "tui" => match inner["kind"].as_str() {
                Some("type") => {
                    let text = inner["text"].as_str().unwrap_or_default().to_owned();
                    if self.state.held {
                        self.state.tui.push(format!("user: {text}"));
                        self.state.held_prompt = Some(text);
                        return;
                    }
                    if self.state.run != Run::Idle {
                        return;
                    }
                    self.state.tui.push(format!("user: {text}"));
                    self.state.server.push(format!("user: {text}"));
                    self.state.run = Run::Waiting {
                        started: false,
                        partial: String::new(),
                    };
                    self.state.next += 1;
                }
                Some("esc") => {
                    if self.state.held {
                        self.state.held_abort = true;
                    } else {
                        self.state.run = Run::Idle;
                    }
                }
                _ => {}
            },
            "env" => match inner["kind"].as_str() {
                Some("hold") => self.state.held = true,
                Some("release") => {
                    let aborted = self.state.held_abort;
                    self.state.held = false;
                    self.state.held_abort = false;
                    if let Some(text) = self.state.held_prompt.take() {
                        self.state.server.push(format!("user: {text}"));
                        if !aborted {
                            self.state.run = Run::Waiting {
                                started: false,
                                partial: String::new(),
                            };
                        }
                    }
                }
                _ => {}
            },
            "llm" => {
                let part = &inner["part"];
                match part["kind"].as_str() {
                    Some("send") => {
                        if let Run::Waiting { started, partial } = &mut self.state.run {
                            if *started {
                                partial.push_str("Hel");
                            } else {
                                *started = true;
                            }
                        }
                    }
                    Some("end") => {
                        if let Run::Waiting { partial, .. } = &self.state.run {
                            let line = format!("assistant: {partial}");
                            self.state.tui.push(line.clone());
                            self.state.server.push(line);
                        }
                        self.state.run = Run::Idle;
                    }
                    Some("cut") => {
                        self.state.tui.push("error: llm failed".to_owned());
                        self.state.server.push("error: llm failed".to_owned());
                        self.state.run = Run::Idle;
                    }
                    _ => {}
                }
            }
            _ => {}
        }
    }

    fn check(&self, world: &World) -> Vec<FailureWire> {
        let snapshot = |node: &str| {
            world
                .snapshots
                .get(node)
                .and_then(|raw| serde_json::from_str::<Value>(raw.get()).ok())
                .unwrap_or(Value::Null)
        };
        let tui = snapshot("tui");
        let server = snapshot("server");
        let mut failures = Vec::new();
        let busy = json!({ "busy": self.state.busy() });
        let observed = json!({ "busy": tui["busy"].clone() });
        if busy != observed {
            failures.push(failure("busy-agrees", &busy, &observed));
        }
        let server_busy = json!({ "busy": server["busy"].clone() });
        if busy != server_busy {
            failures.push(failure("server-busy-agrees", &busy, &server_busy));
        }
        let tui_want = json!({ "transcript": self.state.tui });
        let tui_got = json!({ "transcript": tui["transcript"].clone() });
        if tui_want != tui_got {
            failures.push(failure("tui-transcript", &tui_want, &tui_got));
        }
        let server_want = json!({ "transcript": self.state.server });
        let server_got = json!({ "transcript": server["transcript"].clone() });
        if server_want != server_got {
            failures.push(failure("server-transcript", &server_want, &server_got));
        }
        let connected = json!({ "connected": true });
        let connected_got = json!({ "connected": tui["connected"].clone() });
        if connected != connected_got {
            failures.push(failure("tui-connected", &connected, &connected_got));
        }
        failures
    }
}

fn failure(name: &str, expected: &Value, observed: &Value) -> FailureWire {
    FailureWire {
        name: Some(name.to_owned()),
        message: format!("{expected} != {observed}"),
        expected: Some(raw(expected)),
        observed: Some(raw(observed)),
        pattern: None,
        known_bug: false,
        issue: None,
    }
}

// ---- the hosts ----

#[derive(Default)]
struct Tui {
    connected: bool,
    busy: bool,
    transcript: Vec<String>,
    in_flight: u32,
    conns: u32,
    sent: u32,
    waiting: BTreeMap<String, u64>,
}

#[derive(Default)]
struct Server {
    busy: bool,
    transcript: Vec<String>,
    sse: Option<String>,
    llm: Option<String>,
    partial: String,
    received: u32,
    aborted_upto: u32,
    conns: u32,
    sched: tear_protocol::StepScheduler,
}

/// The chat system's hosts and its driver, in memory.
#[derive(Default)]
pub struct Chat {
    pub bugs: Vec<String>,
    pub holds: bool,
    /// The TUI's type waits for the post's response (a pending act).
    pub pending_acts: bool,
    /// Every world the driver was handed, in request order.
    pub worlds: Vec<World>,
    tui: Tui,
    server: Server,
    pub driver: Driver,
}

impl Chat {
    pub fn new(bug: Option<&str>, holds: bool) -> Self {
        Self {
            bugs: bug.map(str::to_owned).into_iter().collect(),
            holds,
            ..Self::default()
        }
    }

    pub fn with_bugs(bugs: &[&str], holds: bool) -> Self {
        Self {
            bugs: bugs.iter().map(|b| (*b).to_owned()).collect(),
            holds,
            ..Self::default()
        }
    }

    fn bug(&self, b: &str) -> bool {
        self.bugs.iter().any(|x| x == b)
    }
}

pub fn msg(conn: &str, to: &str, kind: Value) -> Message {
    let mut v = kind;
    v["conn"] = json!(conn);
    if !to.is_empty() {
        v["to"] = json!(to);
    }
    serde_json::from_value(v).expect("message")
}

fn sse(events: &[Value]) -> String {
    events.iter().map(|e| format!("data: {e}\n\n")).collect()
}

impl Chat {
    fn tui_act(&mut self, id: u64, action: &Value) -> HostReply {
        let mut r = HostReply::quiet();
        match action["kind"].as_str() {
            Some("type") => {
                let text = action["text"].as_str().unwrap_or_default();
                if self.tui.busy {
                    r.result = Some(json!({ "submitted": false }));
                    return r;
                }
                self.tui.transcript.push(format!("user: {text}"));
                self.tui.conns += 1;
                self.tui.sent += 1;
                self.tui.in_flight += 1;
                let conn = format!("tui/{}", self.tui.conns);
                r.out.push(msg(
                    &conn,
                    "server",
                    json!({
                        "kind": "request", "method": "POST",
                        "url": "http://server.tear.test/session/s1/message",
                        "body": { "text": json!({ "text": text, "n": self.tui.sent }).to_string() },
                    }),
                ));
                r.events
                    .push(serde_json::from_value(json!({ "name": "submitted" })).unwrap());
                if self.pending_acts {
                    self.tui.waiting.insert(conn, id);
                    r.pending = true;
                } else {
                    r.result = Some(json!({ "submitted": true }));
                }
            }
            Some("esc") => {
                self.tui.conns += 1;
                self.tui.in_flight += 1;
                let conn = format!("tui/{}", self.tui.conns);
                r.out.push(msg(
                    &conn,
                    "server",
                    json!({
                        "kind": "request", "method": "POST",
                        "url": "http://server.tear.test/session/s1/abort",
                        "body": { "text": json!({ "upTo": self.tui.sent }).to_string() },
                    }),
                ));
                r.result = Some(json!({}));
            }
            _ => {
                return HostReply::failed(
                    HostErrorKind::Defect,
                    format!("unknown tui action {action}"),
                )
            }
        }
        r
    }

    fn tui_turn(&mut self, m: Message) -> HostReply {
        let mut r = HostReply::quiet();
        match &m.kind {
            MessageKind::Response { stream: true, .. } if m.conn == "tui/0" => {
                self.tui.connected = true
            }
            MessageKind::Response { .. } => {
                self.tui.in_flight = self.tui.in_flight.saturating_sub(1);
                if self.bug(RESPONSE_CLOBBERS_SSE) {
                    self.tui.busy = false;
                }
                if let Some(id) = self.tui.waiting.remove(&m.conn) {
                    r.done.push(
                        serde_json::from_value(
                            json!({ "id": id, "result": { "submitted": true } }),
                        )
                        .unwrap(),
                    );
                }
            }
            MessageKind::Chunk { body } if m.conn == "tui/0" => {
                for e in body.json_payloads() {
                    match e["type"].as_str() {
                        Some("session.busy") => self.tui.busy = true,
                        Some("session.idle") => {
                            self.tui.busy = false;
                            r.events
                                .push(serde_json::from_value(json!({ "name": "idle" })).unwrap());
                        }
                        Some("message") => self
                            .tui
                            .transcript
                            .push(e["line"].as_str().unwrap_or("").to_owned()),
                        _ => {}
                    }
                }
            }
            _ => {}
        }
        r
    }

    fn server_runtime(&mut self, schedules: &BTreeMap<String, Schedule>, r: &mut HostReply) {
        if let Some(s) = schedules.get("runtime") {
            self.server.sched.begin(Some(s.clone()));
            let tasks = [
                tear_protocol::Task::new("1").labeled("log"),
                tear_protocol::Task::new("2").labeled("metrics"),
            ];
            self.server.sched.pick(&tasks);
            self.server.sched.pick(&tasks);
            r.decisions
                .insert("runtime".to_owned(), self.server.sched.log());
        }
    }

    fn server_turn(&mut self, m: Message, schedules: &BTreeMap<String, Schedule>) -> HostReply {
        let mut r = HostReply::quiet();
        self.server_runtime(schedules, &mut r);
        let sse_to = |s: &Server, events: &[Value], r: &mut HostReply| {
            if let Some(c) = &s.sse {
                r.out.push(msg(
                    c,
                    "tui",
                    json!({ "kind": "chunk", "body": { "text": sse(events) } }),
                ));
            }
        };
        match &m.kind {
            MessageKind::Request { url, .. } if url.ends_with("/event") => {
                self.server.sse = Some(m.conn.clone());
                r.out.push(msg(
                    &m.conn,
                    "tui",
                    json!({ "kind": "response", "status": 200, "stream": true }),
                ));
            }
            MessageKind::Request { url, body, .. } if url.ends_with("/message") => {
                let v: Value =
                    serde_json::from_str(body.as_ref().and_then(Body::as_text).unwrap_or("{}"))
                        .unwrap_or_default();
                let text = v["text"].as_str().unwrap_or_default().to_owned();
                let n = v["n"].as_u64().unwrap_or(0) as u32;
                self.server.received = n;
                self.server.transcript.push(format!("user: {text}"));
                let aborted = n <= self.server.aborted_upto;
                r.events.push(
                    serde_json::from_value(
                        json!({ "name": "prompt.started", "data": { "aborted": aborted } }),
                    )
                    .unwrap(),
                );
                if !aborted {
                    self.server.busy = true;
                    self.server.conns += 1;
                    self.server.partial.clear();
                    let llm = format!("server/{}", self.server.conns);
                    r.out.push(msg(&llm, "llm", json!({
                        "kind": "request", "method": "POST", "url": "http://llm.tear.test/v1/chat",
                        "headers": { "content-type": "application/json" },
                        "body": { "text": json!({ "messages": [{ "role": "user", "content": text }] }).to_string() },
                    })));
                    self.server.llm = Some(llm);
                }
                r.out.push(msg(&m.conn, "tui", json!({ "kind": "response", "status": 200, "body": { "text": "{\"ok\":true}" } })));
                if !aborted {
                    sse_to(&self.server, &[json!({ "type": "session.busy" })], &mut r);
                }
            }
            MessageKind::Request { url, body, .. } if url.ends_with("/abort") => {
                let v: Value =
                    serde_json::from_str(body.as_ref().and_then(Body::as_text).unwrap_or("{}"))
                        .unwrap_or_default();
                let up_to = v["upTo"].as_u64().unwrap_or(0) as u32;
                if let Some(llm) = self.server.llm.take() {
                    r.out.push(msg(
                        &llm,
                        "llm",
                        json!({ "kind": "reset", "reason": "aborted" }),
                    ));
                    self.server.busy = false;
                    sse_to(&self.server, &[json!({ "type": "session.idle" })], &mut r);
                } else if up_to > self.server.received && !self.bug(ABORT_BEFORE_PROMPT) {
                    self.server.aborted_upto = up_to;
                }
                r.out.push(msg(
                    &m.conn,
                    "tui",
                    json!({ "kind": "response", "status": 200, "body": { "text": "{}" } }),
                ));
            }
            MessageKind::Response { .. } => {}
            MessageKind::Chunk { body } => {
                for e in body.json_payloads() {
                    self.server
                        .partial
                        .push_str(e["delta"].as_str().unwrap_or(""));
                }
            }
            MessageKind::End => {
                self.server.llm = None;
                self.server.busy = false;
                let line = format!("assistant: {}", self.server.partial);
                self.server.transcript.push(line.clone());
                sse_to(
                    &self.server,
                    &[
                        json!({ "type": "message", "line": line }),
                        json!({ "type": "session.idle" }),
                    ],
                    &mut r,
                );
            }
            MessageKind::Reset { .. } if Some(&m.conn) == self.server.llm.as_ref() => {
                self.server.llm = None;
                self.server.busy = false;
                let line = "error: llm failed".to_owned();
                self.server.transcript.push(line.clone());
                sse_to(
                    &self.server,
                    &[
                        json!({ "type": "message", "line": line }),
                        json!({ "type": "session.idle" }),
                    ],
                    &mut r,
                );
            }
            _ => {}
        }
        r
    }

    fn host_answer(&mut self, need: SystemNeed) -> HostReply {
        match need {
            SystemNeed::Open { host, bug, .. } => {
                if let Some(b) = bug {
                    if !self.bugs.contains(&b) {
                        self.bugs.push(b);
                    }
                }
                let mut r = HostReply::quiet();
                if host == "tui" {
                    self.tui = Tui::default();
                    r.out.push(msg("tui/0", "server", json!({ "kind": "request", "method": "GET", "url": "http://server.tear.test/event" })));
                } else {
                    self.server = Server::default();
                }
                r
            }
            SystemNeed::Act {
                id, node, action, ..
            } if node == "tui" => self.tui_act(id, &action),
            SystemNeed::Act { node, .. } => {
                HostReply::failed(HostErrorKind::Defect, format!("{node} has no actions"))
            }
            SystemNeed::Turn {
                node,
                item: TurnItem::Deliver(m),
                schedules,
                ..
            } => match node.as_str() {
                "tui" => self.tui_turn(*m),
                _ => self.server_turn(*m, &schedules),
            },
            SystemNeed::Turn { .. } => HostReply::quiet(),
            SystemNeed::Settle { node, .. } => {
                let snapshot = if node == "tui" {
                    json!({ "connected": self.tui.connected, "busy": self.tui.busy, "transcript": self.tui.transcript, "inFlight": self.tui.in_flight })
                } else {
                    json!({ "busy": self.server.busy, "transcript": self.server.transcript })
                };
                HostReply {
                    result: Some(snapshot),
                    ..HostReply::quiet()
                }
            }
            SystemNeed::Close { .. } => HostReply::quiet(),
            other => panic!("unexpected host need {other:?}"),
        }
    }
}

impl SystemAdapter for Chat {
    fn answer(&mut self, need: SystemNeed) -> SystemReply {
        match need {
            SystemNeed::DriverOpen { bug, .. } => {
                self.driver = Driver::default();
                if let Some(b) = bug {
                    if !self.bugs.contains(&b) {
                        self.bugs.push(b);
                    }
                }
                let state = self.driver.state.json();
                plain(&state)
            }
            SystemNeed::DriverChoices { world } => {
                self.worlds.push(world.clone());
                let choices = self.driver.choices(&world);
                let state = self.driver.state.json();
                result(&json!({ "choices": choices }), &state)
            }
            SystemNeed::DriverAct { world, actions } => {
                self.worlds.push(world);
                let commands = self.driver.act(&actions);
                let state = self.driver.state.json();
                result(&json!({ "commands": commands }), &state)
            }
            SystemNeed::DriverReply {
                world, sent, reply, ..
            } => {
                self.worlds.push(world);
                let action: Value = serde_json::from_str(sent.action.get()).unwrap_or(Value::Null);
                let _ = reply;
                self.driver.reply(&sent.host, &action);
                let state = self.driver.state.json();
                plain(&state)
            }
            SystemNeed::DriverCheck { world } => {
                self.worlds.push(world.clone());
                let failures = self.driver.check(&world);
                let state = self.driver.state.json();
                match failures.first() {
                    Some(failure) => failed(failure.clone(), &state),
                    None => plain(&state),
                }
            }
            SystemNeed::DriverClose => {
                self.driver.closed = true;
                let state = self.driver.state.json();
                plain(&state)
            }
            other => Ok(SystemAnswer::Host(self.host_answer(other))),
        }
    }
}
