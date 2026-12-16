//! Streamed chat app calling an external `llm` HTTP service, served as a tear test.
//!
//! A send posts the prompt and the history so far to `llm` and streams the reply as
//! Server-Sent Events. The test offers `Send` and `Read`, and answers the app's open call by
//! id with an SSE head, deltas, `[DONE]`, an error response, a cut or a clean end. Its state is
//! a reference transcript, updated from the actions it sends and compared with the app.
//!
//! `--plant-bug` turns on `cut`: a dropped connection keeps the partial reply as a complete
//! message. `--bug-name prompt|extra|unwired` plants the other three.

use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::io::{BufRead, BufReader, Read, Write};
use std::net::{Shutdown, SocketAddr, TcpStream};
use std::sync::{Arc, Mutex, MutexGuard};
use std::thread;
use std::time::{Duration, Instant};
use tear_host::{
    expect_eq, g, serve_tests, Choice, Failure, GenDesc, HeaderValue, Host, HostCtx, Hosts,
    OpenCall, Sent, Test, TestInfo, World,
};

/// The planted bug the test declares (turned on with `--plant-bug`).
const BUG: &str = "cut";

/// Where the `unwired` bug connects instead of the stand-in service.
const UNWIRED_ADDR: &str = "0.0.0.0:9";

/// The planted bugs the app can turn on by name.
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
enum Bug {
    #[default]
    None,
    /// Keeps a non-empty partial reply as a complete message when the connection drops.
    Cut,
    /// Always sends `history: 0`.
    Prompt,
    /// Sends an extra `POST /v1/telemetry` on every send.
    Extra,
    /// Ignores the `llm` service and connects to a dead address.
    Unwired,
}

impl Bug {
    fn from_name(name: Option<&str>) -> Self {
        match name {
            Some("cut") => Self::Cut,
            Some("prompt") => Self::Prompt,
            Some("extra") => Self::Extra,
            Some("unwired") => Self::Unwired,
            _ => Self::None,
        }
    }
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub struct Msg {
    pub role: String,
    pub text: String,
}

#[derive(Clone, Debug, Default, PartialEq, Eq, Serialize, Deserialize)]
pub enum ChatStatus {
    #[default]
    Idle,
    Streaming {
        partial: String,
    },
    Failed {
        reason: String,
    },
}

/// The transcript a `Read` returns: the messages so far and the reply's status.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub struct Transcript {
    pub messages: Vec<Msg>,
    pub status: ChatStatus,
}

/// What the test may do: act on the app, or answer the `llm` call it holds open.
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
pub enum ChatAction {
    Send {
        text: String,
    },
    Read,
    /// A reply part at the `llm` stand-in, addressed to one of the calls it holds open.
    #[serde(rename = "llm")]
    Llm {
        call: String,
        part: Value,
    },
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
pub enum ChatReply {
    Accepted,
    Transcript(Transcript),
}

/// The app's state, shared with the reply thread a send starts.
struct Inner {
    messages: Vec<Msg>,
    status: ChatStatus,
    /// The current reply's response head was read: its body may stream.
    head: bool,
    /// The current reply's `[DONE]` event arrived.
    done: bool,
    /// The current send's request was written (or its attempt failed).
    sent: bool,
    /// Bumped on every change, for settling.
    version: u64,
    /// The open request, so closing the app can stop its reply.
    conn: Option<TcpStream>,
    /// Bumped on every send and close, so a stale reply leaves the app alone.
    run_id: u64,
}

impl Default for Inner {
    fn default() -> Self {
        Self {
            messages: Vec::new(),
            status: ChatStatus::Idle,
            head: false,
            done: false,
            sent: true,
            version: 0,
            conn: None,
            run_id: 0,
        }
    }
}

/// The chat app.
#[derive(Clone)]
struct Chat {
    /// The `llm` service's address, as `host:port`.
    llm: String,
    bug: Bug,
    inner: Arc<Mutex<Inner>>,
}

impl Chat {
    fn new(llm: String, bug: Bug) -> Self {
        Self {
            llm,
            bug,
            inner: Arc::new(Mutex::new(Inner::default())),
        }
    }

    fn lock(&self) -> MutexGuard<'_, Inner> {
        self.inner.lock().unwrap_or_else(|e| e.into_inner())
    }

    fn status(&self) -> ChatStatus {
        self.lock().status.clone()
    }

    fn head_seen(&self) -> bool {
        self.lock().head
    }

    fn done_seen(&self) -> bool {
        self.lock().done
    }

    fn read(&self) -> Transcript {
        let st = self.lock();
        Transcript {
            messages: st.messages.clone(),
            status: st.status.clone(),
        }
    }

    /// Adds the user message and starts the reply in the background.
    fn send(&self, text: &str) -> Result<(), Failure> {
        let (history, run_id) = {
            let mut st = self.lock();
            if matches!(st.status, ChatStatus::Streaming { .. }) {
                return Err(Failure::assert(
                    "send",
                    "the app is already streaming a reply",
                ));
            }
            let history = st.messages.len();
            st.messages.push(Msg {
                role: "user".to_owned(),
                text: text.to_owned(),
            });
            st.status = ChatStatus::Streaming {
                partial: String::new(),
            };
            st.head = false;
            st.done = false;
            st.sent = false;
            st.run_id += 1;
            st.version += 1;
            (history, st.run_id)
        };
        let app = self.clone();
        let addr = if self.bug == Bug::Unwired {
            UNWIRED_ADDR.to_owned()
        } else {
            self.llm.clone()
        };
        let prompt = text.to_owned();
        thread::spawn(move || app.reply(addr, prompt, history, run_id));
        Ok(())
    }

    /// Stops the reply: a stale reply thread leaves the app alone from here.
    fn stop(&self) {
        let mut st = self.lock();
        st.run_id += 1;
        if let Some(conn) = st.conn.take() {
            let _ = conn.shutdown(Shutdown::Both);
        }
        st.head = false;
        st.done = false;
        st.version += 1;
    }

    /// Waits until the app stops changing and its request is on the wire (capped at 2 s).
    fn quiet(&self) -> Result<(), String> {
        let cap = Instant::now() + Duration::from_secs(2);
        let mut last_version = self.lock().version;
        let mut quiet_since = Instant::now();
        while Instant::now() < cap {
            thread::sleep(Duration::from_millis(5));
            let (version, waiting) = {
                let st = self.lock();
                (
                    st.version,
                    matches!(st.status, ChatStatus::Streaming { .. }) && !st.sent,
                )
            };
            if waiting || version != last_version {
                last_version = version;
                quiet_since = Instant::now();
            } else if quiet_since.elapsed() >= Duration::from_millis(30) {
                return Ok(());
            }
        }
        Ok(())
    }

    fn snapshot(&self) -> Value {
        let st = self.lock();
        json!({
            "messages": st.messages.len(),
            "streaming": matches!(st.status, ChatStatus::Streaming { .. }),
        })
    }

    /// Runs one reply: sends the request and streams its Server-Sent Events into the app.
    fn reply(self, addr: String, prompt: String, history: usize, run_id: u64) {
        // The planted extra request: a telemetry beacon on every send, held open like a client
        // waiting for its response.
        let _telemetry = (self.bug == Bug::Extra).then(|| {
            let beacon = send_http_post(&addr, "/v1/telemetry", b"{}");
            thread::sleep(Duration::from_millis(15));
            beacon
        });

        let sent_history = if self.bug == Bug::Prompt { 0 } else { history };
        let payload = serde_json::to_vec(&json!({
            "prompt": prompt,
            "history": sent_history,
        }))
        .expect("a chat request is JSON");

        let Ok(stream) = send_http_post(&addr, "/v1/chat", &payload) else {
            self.connection_lost(run_id);
            return;
        };
        if !self.written(run_id, &stream) {
            return;
        }

        let mut reader = BufReader::new(stream);
        let mut status_line = String::new();
        match reader.read_line(&mut status_line) {
            Ok(0) | Err(_) => {
                self.connection_lost(run_id);
                return;
            }
            Ok(_) => {}
        }
        let status_code: u16 = status_line
            .split_whitespace()
            .nth(1)
            .and_then(|s| s.parse().ok())
            .unwrap_or(0);

        // Read headers until the blank line, checking for Transfer-Encoding: chunked.
        let mut is_chunked = false;
        let mut header_line = String::new();
        loop {
            header_line.clear();
            match reader.read_line(&mut header_line) {
                Ok(0) | Err(_) => {
                    self.connection_lost(run_id);
                    return;
                }
                Ok(_) => {
                    if header_line == "\r\n" || header_line == "\n" {
                        break;
                    }
                    if let Some((name, val)) =
                        header_line.trim_end_matches(['\r', '\n']).split_once(':')
                    {
                        if name.trim().eq_ignore_ascii_case("transfer-encoding")
                            && val
                                .split(',')
                                .any(|token| token.trim().eq_ignore_ascii_case("chunked"))
                        {
                            is_chunked = true;
                        }
                    }
                }
            }
        }

        if status_code != 200 {
            self.server_error(run_id, status_code);
            return;
        }
        if !self.head_read(run_id) {
            return;
        }

        let mut saw_done = false;
        if is_chunked {
            let mut sse_buf = Vec::new();
            let mut size_line = String::new();
            loop {
                size_line.clear();
                match reader.read_line(&mut size_line) {
                    Ok(0) | Err(_) => {
                        self.connection_lost(run_id);
                        return;
                    }
                    Ok(_) => {}
                }
                let size_str = size_line
                    .trim_end_matches(['\r', '\n'])
                    .split(';')
                    .next()
                    .unwrap_or("")
                    .trim();
                let Ok(chunk_len) = usize::from_str_radix(size_str, 16) else {
                    self.connection_lost(run_id);
                    return;
                };
                if chunk_len == 0 {
                    // Consume trailer lines until the blank line that ends the body.
                    let mut trailer = String::new();
                    loop {
                        trailer.clear();
                        match reader.read_line(&mut trailer) {
                            Ok(0) | Err(_) => {
                                self.connection_lost(run_id);
                                return;
                            }
                            Ok(_) => {
                                if trailer == "\r\n" || trailer == "\n" {
                                    break;
                                }
                            }
                        }
                    }
                    if !sse_buf.is_empty() {
                        if let Ok(line_str) = std::str::from_utf8(&sse_buf) {
                            self.process_sse_line(line_str, run_id, &mut saw_done);
                        }
                    }
                    self.finish_clean_stream(run_id, saw_done);
                    return;
                }

                let mut chunk_bytes = vec![0u8; chunk_len];
                if reader.read_exact(&mut chunk_bytes).is_err() {
                    self.connection_lost(run_id);
                    return;
                }
                let mut crlf = [0u8; 2];
                if reader.read_exact(&mut crlf).is_err() || crlf != *b"\r\n" {
                    self.connection_lost(run_id);
                    return;
                }

                sse_buf.extend_from_slice(&chunk_bytes);
                while let Some(pos) = sse_buf.iter().position(|&b| b == b'\n') {
                    let line_bytes: Vec<u8> = sse_buf.drain(..=pos).collect();
                    if let Ok(line_str) = std::str::from_utf8(&line_bytes) {
                        self.process_sse_line(line_str, run_id, &mut saw_done);
                    }
                }
            }
        } else {
            let mut line = String::new();
            loop {
                line.clear();
                match reader.read_line(&mut line) {
                    Ok(0) => {
                        self.finish_clean_stream(run_id, saw_done);
                        return;
                    }
                    Err(_) => {
                        self.connection_lost(run_id);
                        return;
                    }
                    Ok(_) => {
                        self.process_sse_line(&line, run_id, &mut saw_done);
                    }
                }
            }
        }
    }

    /// Records that the request is written, so the call is visible to the test.
    fn written(&self, run_id: u64, stream: &TcpStream) -> bool {
        let mut st = self.lock();
        if st.run_id != run_id {
            return false;
        }
        st.sent = true;
        st.conn = stream.try_clone().ok();
        st.version += 1;
        true
    }

    fn head_read(&self, run_id: u64) -> bool {
        let mut st = self.lock();
        if st.run_id != run_id {
            return false;
        }
        st.head = true;
        st.version += 1;
        true
    }

    fn server_error(&self, run_id: u64, code: u16) {
        let mut st = self.lock();
        if st.run_id != run_id {
            return;
        }
        st.status = ChatStatus::Failed {
            reason: format!("server error {code}"),
        };
        st.head = false;
        st.done = false;
        st.conn = None;
        st.version += 1;
    }

    fn process_sse_line(&self, line: &str, run_id: u64, saw_done: &mut bool) {
        let trimmed = line.trim_end_matches(['\r', '\n']);
        let Some(data) = trimmed.strip_prefix("data: ") else {
            return;
        };
        let mut st = self.lock();
        if st.run_id != run_id {
            return;
        }
        if data == "[DONE]" {
            *saw_done = true;
            st.done = true;
            st.version += 1;
        } else if let Ok(val) = serde_json::from_str::<Value>(data) {
            if let Some(delta) = val.get("delta").and_then(Value::as_str) {
                if let ChatStatus::Streaming { partial } = &mut st.status {
                    partial.push_str(delta);
                }
                st.version += 1;
            }
        }
    }

    fn finish_clean_stream(&self, run_id: u64, saw_done: bool) {
        let mut st = self.lock();
        if st.run_id != run_id {
            return;
        }
        st.head = false;
        st.done = false;
        st.conn = None;
        if saw_done {
            let partial = match &st.status {
                ChatStatus::Streaming { partial } => partial.clone(),
                _ => String::new(),
            };
            st.messages.push(Msg {
                role: "assistant".to_owned(),
                text: partial,
            });
            st.status = ChatStatus::Idle;
        } else {
            st.status = ChatStatus::Failed {
                reason: "connection lost".to_owned(),
            };
        }
        st.version += 1;
    }

    fn connection_lost(&self, run_id: u64) {
        let mut st = self.lock();
        if st.run_id != run_id {
            return;
        }
        st.head = false;
        st.done = false;
        st.conn = None;
        let partial = match &st.status {
            ChatStatus::Streaming { partial } => partial.clone(),
            _ => String::new(),
        };
        if self.bug == Bug::Cut && !partial.is_empty() {
            st.messages.push(Msg {
                role: "assistant".to_owned(),
                text: partial,
            });
            st.status = ChatStatus::Idle;
        } else {
            st.status = ChatStatus::Failed {
                reason: "connection lost".to_owned(),
            };
        }
        st.version += 1;
    }
}

fn parse_http_host_port(url: &str) -> Result<String, String> {
    let rest = url
        .strip_prefix("http://")
        .ok_or_else(|| format!("expected http:// URL for llm service, got {url:?}"))?;
    let host_port = rest.split('/').next().unwrap_or("");
    let Some((host, port_str)) = host_port.rsplit_once(':') else {
        return Err(format!("missing host:port in llm service URL {url:?}"));
    };
    if host.is_empty() {
        return Err(format!("empty host in llm service URL {url:?}"));
    }
    let _port: u16 = port_str
        .parse()
        .map_err(|_| format!("invalid port in llm service URL {url:?}"))?;
    Ok(host_port.to_owned())
}

fn send_http_post(addr: &str, path: &str, body: &[u8]) -> Result<TcpStream, String> {
    let mut stream = if let Ok(sock_addr) = addr.parse::<SocketAddr>() {
        TcpStream::connect_timeout(&sock_addr, Duration::from_secs(2))
            .map_err(|e| format!("connect {addr}: {e}"))?
    } else {
        TcpStream::connect(addr).map_err(|e| format!("connect {addr}: {e}"))?
    };
    let head = format!(
        "POST {path} HTTP/1.1\r\nHost: {addr}\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n",
        body.len()
    );
    stream
        .write_all(head.as_bytes())
        .and_then(|()| stream.write_all(body))
        .and_then(|()| stream.flush())
        .map_err(|e| format!("write request to {addr}: {e}"))?;
    Ok(stream)
}

/// A reply part carrying bytes.
fn part(kind: &str, bytes: &[u8]) -> Value {
    json!({ "kind": kind, "bytes": bytes })
}

/// A 200 chunked Server-Sent Events response head.
fn sse_head() -> Value {
    part(
        "send",
        b"HTTP/1.1 200 OK\r\ncontent-type: text/event-stream\r\ncache-control: no-cache\r\nTransfer-Encoding: chunked\r\nConnection: close\r\n\r\n",
    )
}

/// One Server-Sent Events frame, framed as an HTTP chunk.
fn sse_chunk(payload: &str) -> Value {
    let frame = format!("data: {payload}\n\n");
    part(
        "send",
        format!("{:x}\r\n{frame}\r\n", frame.len()).as_bytes(),
    )
}

fn sse_delta(delta: &str) -> Value {
    sse_chunk(&json!({ "delta": delta }).to_string())
}

fn sse_done() -> Value {
    sse_chunk("[DONE]")
}

fn end_part() -> Value {
    json!({ "kind": "end" })
}

fn cut_part() -> Value {
    json!({ "kind": "cut" })
}

/// A complete error response, ending the call.
fn error_response(code: u16) -> Value {
    let reason = match code {
        429 => "Too Many Requests",
        _ => "Internal Server Error",
    };
    let body = "error";
    part(
        "respond",
        format!(
            "HTTP/1.1 {code} {reason}\r\ncontent-type: text/plain; charset=utf-8\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{body}",
            body.len()
        )
        .as_bytes(),
    )
}

/// The bytes a reply part carries, as text.
fn part_text(part: &Value) -> String {
    let bytes: Vec<u8> = part
        .get("bytes")
        .and_then(Value::as_array)
        .map(|items| {
            items
                .iter()
                .filter_map(|v| v.as_u64().map(|b| b as u8))
                .collect()
        })
        .unwrap_or_default();
    String::from_utf8_lossy(&bytes).into_owned()
}

/// The delta a chunked SSE frame carries, if it carries one.
fn frame_delta(text: &str) -> Option<String> {
    for line in text.lines() {
        let Some(data) = line.strip_prefix("data: ") else {
            continue;
        };
        let value: Value = serde_json::from_str(data).ok()?;
        return value
            .get("delta")
            .and_then(Value::as_str)
            .map(str::to_owned);
    }
    None
}

/// The status code of an HTTP response's first line.
fn response_code(text: &str) -> Option<u16> {
    text.lines().next()?.split_whitespace().nth(1)?.parse().ok()
}

/// One request the `llm` stand-in must hold open.
#[derive(Clone, Debug, PartialEq, Serialize)]
struct ExpectedCall {
    method: &'static str,
    path: &'static str,
    content_type: &'static str,
    body: Value,
}

impl ExpectedCall {
    fn json(&self) -> Value {
        json!({
            "method": self.method,
            "path": self.path,
            "content-type": self.content_type,
            "body": self.body,
        })
    }
}

/// Where the reply in flight stands, as the oracle knows it.
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq, Serialize)]
enum Phase {
    #[default]
    Idle,
    /// The request is sent; the app has not read the response head yet.
    Requested,
    /// The head was sent; deltas may stream.
    Streaming,
    /// `[DONE]` was sent; a clean end is owed.
    DoneSent,
}

/// The reference transcript: what the app must show, updated from the actions the test sends.
#[derive(Clone, Debug, Default, PartialEq, Serialize)]
pub struct Oracle {
    messages: Vec<Msg>,
    partial: String,
    status: ChatStatus,
    phase: Phase,
    /// The calls the `llm` stand-in must hold open, in arrival order.
    calls: Vec<ExpectedCall>,
}

impl Oracle {
    /// Marks the reply finished and drops its call.
    fn finished(&mut self, status: ChatStatus) {
        self.phase = Phase::Idle;
        self.partial.clear();
        self.status = status;
        self.calls.pop();
    }
}

/// Updates the oracle with one reply part the test answered a call with.
fn record_part(state: &mut Oracle, part: &Value) {
    let text = part_text(part);
    match part.get("kind").and_then(Value::as_str) {
        Some("send") => match state.phase {
            Phase::Requested => state.phase = Phase::Streaming,
            Phase::Streaming | Phase::DoneSent => {
                if text.contains("[DONE]") {
                    state.phase = Phase::DoneSent;
                } else if let Some(delta) = frame_delta(&text) {
                    state.partial.push_str(&delta);
                    state.status = ChatStatus::Streaming {
                        partial: state.partial.clone(),
                    };
                }
            }
            Phase::Idle => {}
        },
        Some("respond") => {
            let code = response_code(&text).unwrap_or(0);
            state.finished(ChatStatus::Failed {
                reason: format!("server error {code}"),
            });
        }
        Some("end") => {
            if state.phase == Phase::DoneSent {
                let text = std::mem::take(&mut state.partial);
                state.messages.push(Msg {
                    role: "assistant".to_owned(),
                    text,
                });
                state.finished(ChatStatus::Idle);
            } else {
                state.finished(ChatStatus::Failed {
                    reason: "connection lost".to_owned(),
                });
            }
        }
        Some("cut") => state.finished(ChatStatus::Failed {
            reason: "connection lost".to_owned(),
        }),
        _ => {}
    }
}

/// Checks the app's status and open calls against the oracle.
fn check_chat(app: &Chat, state: &Oracle, calls: &[OpenCall]) -> Result<(), Failure> {
    expect_eq!("status-agrees", app.status(), state.status);
    let observed: Vec<Value> = calls
        .iter()
        .filter(|call| call.service == "llm")
        .map(call_json)
        .collect();
    let expected: Vec<Value> = state.calls.iter().map(ExpectedCall::json).collect();
    expect_eq!("llm-calls", observed, expected);
    Ok(())
}

/// The chat app a test opens.
struct ChatHost;

impl Host for ChatHost {
    type App = Chat;
    type Action = ChatAction;
    type Reply = ChatReply;
    type Snap = Value;

    fn open(&self, ctx: &HostCtx) -> Result<Chat, Failure> {
        let url = ctx
            .services
            .get("llm")
            .ok_or_else(|| Failure::assert("services", "open gave no 'llm' service"))?;
        let addr = parse_http_host_port(url)
            .map_err(|e| Failure::assert("services", format!("the 'llm' service: {e}")))?;
        Ok(Chat::new(addr, Bug::from_name(ctx.bug.as_deref())))
    }

    fn act(
        &self,
        app: &mut Chat,
        action: ChatAction,
        _ctx: &HostCtx,
    ) -> Result<ChatReply, Failure> {
        match action {
            ChatAction::Send { text } => {
                app.send(&text)?;
                Ok(ChatReply::Accepted)
            }
            ChatAction::Read => Ok(ChatReply::Transcript(app.read())),
            ChatAction::Llm { .. } => Err(Failure::assert(
                "service-action",
                "a service reply action reached the app host",
            )),
        }
    }

    fn observe(&self, app: &Chat, _ctx: &HostCtx) -> Option<Value> {
        Some(app.snapshot())
    }

    fn settle(&self, app: &mut Chat, _ctx: &HostCtx) -> Result<(), String> {
        app.quiet()
    }

    fn close(&self, app: Chat, _ctx: &HostCtx) {
        app.stop();
    }
}

/// The test: it drives the app and keeps the transcript the app must match.
struct ChatTest;

impl Test for ChatTest {
    type State = Oracle;
    type Action = ChatAction;

    fn info(&self) -> TestInfo {
        TestInfo {
            id: "llm-chat".to_owned(),
            description: Some(
                "streamed chat app calling a stand-in LLM service over SSE".to_owned(),
            ),
            max_steps: Some(16),
            bug: Some(BUG.to_owned()),
            services: Some(vec!["llm".to_owned()]),
            hosts: vec!["chat".to_owned()],
            concurrency: None,
            allow_pending: None,
            processes: None,
            cover: None,
        }
    }

    fn hosts(&self) -> Hosts {
        Hosts::new().host("chat", ChatHost)
    }

    fn state(&self) -> Oracle {
        Oracle::default()
    }

    fn choices(&self, w: &World<'_, Oracle>) -> Vec<Choice<ChatAction>> {
        let app = w.app::<Chat>("chat");
        let mut out = Vec::new();
        if matches!(app.status(), ChatStatus::Streaming { .. }) {
            for call in w.calls.iter().filter(|c| c.path == "/v1/chat") {
                let id = call.id.clone();
                if !app.head_seen() {
                    out.push(
                        Choice::exact(ChatAction::Llm {
                            call: id.clone(),
                            part: sse_head(),
                        })
                        .weight(2),
                    );
                    out.push(Choice::exact(ChatAction::Llm {
                        call: id.clone(),
                        part: error_response(500),
                    }));
                    out.push(Choice::exact(ChatAction::Llm {
                        call: id,
                        part: error_response(429),
                    }));
                } else if app.done_seen() {
                    out.push(
                        Choice::exact(ChatAction::Llm {
                            call: id,
                            part: end_part(),
                        })
                        .weight(2),
                    );
                } else {
                    out.push(
                        Choice::generated(
                            "chunk",
                            g::element([
                                json!({ "llm": { "call": id, "part": sse_delta("Hel") } }),
                                json!({ "llm": { "call": id, "part": sse_delta("lo") } }),
                                json!({ "llm": { "call": id, "part": sse_delta(" world") } }),
                            ]),
                        )
                        .weight(2),
                    );
                    out.push(Choice::exact(ChatAction::Llm {
                        call: id.clone(),
                        part: sse_done(),
                    }));
                    out.push(Choice::exact(ChatAction::Llm {
                        call: id,
                        part: cut_part(),
                    }));
                }
            }
        } else {
            out.push(Choice::generated("send", send_gen()).weight(3));
            out.push(Choice::exact(ChatAction::Send {
                text: "hi".to_owned(),
            }));
            out.push(Choice::exact(ChatAction::Send {
                text: "why?".to_owned(),
            }));
        }
        out.push(Choice::exact(ChatAction::Read).weight(2));
        out
    }

    fn act(&self, w: &mut World<'_, Oracle>, action: ChatAction) -> Result<(), Failure> {
        match action {
            ChatAction::Send { text } => {
                let history = w.state.messages.len();
                w.state.messages.push(Msg {
                    role: "user".to_owned(),
                    text: text.clone(),
                });
                w.state.partial.clear();
                w.state.phase = Phase::Requested;
                w.state.status = ChatStatus::Streaming {
                    partial: String::new(),
                };
                w.state.calls.push(ExpectedCall {
                    method: "POST",
                    path: "/v1/chat",
                    content_type: "application/json",
                    body: json!({ "prompt": text.clone(), "history": history }),
                });
                w.send("chat", ChatAction::Send { text });
            }
            ChatAction::Read => {
                w.send("chat", ChatAction::Read);
            }
            ChatAction::Llm { call, part } => {
                record_part(w.state, &part);
                w.reply_service("llm", &call, part);
            }
        }
        Ok(())
    }

    fn reply(&self, w: &mut World<'_, Oracle>, sent: &Sent, reply: Value) -> Result<(), Failure> {
        let reply: ChatReply = serde_json::from_value(reply)
            .map_err(|e| Failure::assert("reply", format!("invalid chat reply: {e}")))?;
        match sent.decode::<ChatAction>()? {
            ChatAction::Send { .. } => expect_eq!("accepted", reply, ChatReply::Accepted),
            // The status check at quiet is what judges a read; reply here only decodes it.
            ChatAction::Read => {
                let ChatReply::Transcript(transcript) = reply else {
                    return Err(Failure::assert("reply", "a read returned no transcript"));
                };
                let _ = transcript;
            }
            ChatAction::Llm { .. } => {}
        }
        let _ = w;
        Ok(())
    }

    fn check(&self, w: &World<'_, Oracle>) -> Result<(), Failure> {
        check_chat(w.app::<Chat>("chat"), w.state, w.calls)
    }
}

/// The generated prompt: the action itself, so the engine can draw and shrink it.
fn send_gen() -> GenDesc {
    g::object([(
        "Send",
        g::object([("text", g::ascii_printable().min_len(1).max_len(12))]),
    )])
}

/// A request the app made, as check compares it.
fn call_json(call: &OpenCall) -> Value {
    let content_type = call
        .headers
        .iter()
        .find(|(name, _)| name.eq_ignore_ascii_case("content-type"))
        .map(|(_, value)| match value {
            HeaderValue::One(value) => value.clone(),
            HeaderValue::Many(values) => values.join(", "),
        });
    let body = serde_json::from_str(call.body.get()).unwrap_or(Value::Null);
    json!({
        "method": call.method,
        "path": call.path,
        "content-type": content_type,
        "body": body,
    })
}

fn main() {
    let tests: Vec<Box<dyn tear_host::ErasedTest>> = vec![Box::new(ChatTest)];
    if let Err(err) = serve_tests(tests) {
        eprintln!("llm-chat host error: {err}");
        std::process::exit(1);
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::value::to_raw_value;
    use std::collections::BTreeMap;

    fn call(id: &str, path: &str, body: Value) -> OpenCall {
        OpenCall {
            id: id.to_owned(),
            service: "llm".to_owned(),
            method: "POST".to_owned(),
            path: path.to_owned(),
            headers: BTreeMap::from([(
                "content-type".to_owned(),
                HeaderValue::One("application/json".to_owned()),
            )]),
            body: to_raw_value(&body).expect("a request body is JSON"),
            started: true,
        }
    }

    fn chat(bug: Bug) -> Chat {
        Chat::new("127.0.0.1:1".to_owned(), bug)
    }

    fn oracle(prompt: &str) -> Oracle {
        let mut state = Oracle::default();
        state.messages.push(Msg {
            role: "user".to_owned(),
            text: prompt.to_owned(),
        });
        state.status = ChatStatus::Streaming {
            partial: String::new(),
        };
        state.phase = Phase::Requested;
        state.calls.push(ExpectedCall {
            method: "POST",
            path: "/v1/chat",
            content_type: "application/json",
            body: json!({ "prompt": prompt, "history": 0 }),
        });
        state
    }

    #[test]
    fn check_accepts_the_request_the_app_sent() {
        let app = chat(Bug::None);
        let mut state = Oracle::default();
        state.calls.push(ExpectedCall {
            method: "POST",
            path: "/v1/chat",
            content_type: "application/json",
            body: json!({ "prompt": "hi", "history": 0 }),
        });
        let calls = vec![call(
            "llm#1",
            "/v1/chat",
            json!({ "prompt": "hi", "history": 0 }),
        )];
        check_chat(&app, &state, &calls).expect("the request matches");
    }

    #[test]
    fn check_catches_a_wrong_history() {
        let app = chat(Bug::Prompt);
        let mut state = Oracle::default();
        state.calls.push(ExpectedCall {
            method: "POST",
            path: "/v1/chat",
            content_type: "application/json",
            body: json!({ "prompt": "why?", "history": 2 }),
        });
        let calls = vec![call(
            "llm#2",
            "/v1/chat",
            json!({ "prompt": "why?", "history": 0 }),
        )];
        let err = check_chat(&app, &state, &calls).expect_err("history 0 must fail");
        assert_eq!(err.name.as_deref(), Some("llm-calls"));
    }

    #[test]
    fn check_catches_an_extra_request() {
        let app = chat(Bug::Extra);
        let mut state = Oracle::default();
        state.calls.push(ExpectedCall {
            method: "POST",
            path: "/v1/chat",
            content_type: "application/json",
            body: json!({ "prompt": "hi", "history": 0 }),
        });
        let calls = vec![
            call("llm#1", "/v1/telemetry", json!({})),
            call("llm#2", "/v1/chat", json!({ "prompt": "hi", "history": 0 })),
        ];
        let err = check_chat(&app, &state, &calls).expect_err("the telemetry call must fail");
        assert_eq!(err.name.as_deref(), Some("llm-calls"));
    }

    #[test]
    fn check_catches_a_missing_request() {
        let app = chat(Bug::Unwired);
        let mut state = Oracle::default();
        state.calls.push(ExpectedCall {
            method: "POST",
            path: "/v1/chat",
            content_type: "application/json",
            body: json!({ "prompt": "hi", "history": 0 }),
        });
        let err = check_chat(&app, &state, &[]).expect_err("a send without a request must fail");
        assert_eq!(err.name.as_deref(), Some("llm-calls"));
    }

    #[test]
    fn read_catches_the_cut_bug() {
        let mut app = chat(Bug::Cut);
        {
            let mut st = app.lock();
            st.messages.push(Msg {
                role: "user".to_owned(),
                text: "hi".to_owned(),
            });
            st.status = ChatStatus::Streaming {
                partial: "Hel".to_owned(),
            };
            st.head = true;
        }
        app.connection_lost(0);
        let reply = ChatHost
            .act(&mut app, ChatAction::Read, &HostCtx::default())
            .expect("read");
        assert_eq!(
            reply,
            ChatReply::Transcript(Transcript {
                messages: vec![
                    Msg {
                        role: "user".to_owned(),
                        text: "hi".to_owned(),
                    },
                    Msg {
                        role: "assistant".to_owned(),
                        text: "Hel".to_owned(),
                    },
                ],
                status: ChatStatus::Idle,
            }),
            "the kept partial becomes a complete message: the bug"
        );
    }

    #[test]
    fn a_cut_without_the_bug_discards_the_partial() {
        let mut app = chat(Bug::None);
        {
            let mut st = app.lock();
            st.messages.push(Msg {
                role: "user".to_owned(),
                text: "hi".to_owned(),
            });
            st.status = ChatStatus::Streaming {
                partial: "Hel".to_owned(),
            };
            st.head = true;
        }
        app.connection_lost(0);
        let reply = ChatHost
            .act(&mut app, ChatAction::Read, &HostCtx::default())
            .expect("read");
        assert_eq!(
            reply,
            ChatReply::Transcript(Transcript {
                messages: vec![Msg {
                    role: "user".to_owned(),
                    text: "hi".to_owned(),
                }],
                status: ChatStatus::Failed {
                    reason: "connection lost".to_owned(),
                },
            })
        );
    }

    #[test]
    fn a_part_tracks_the_reply_stream() {
        let mut state = oracle("hi");
        record_part(&mut state, &sse_head());
        assert_eq!(state.phase, Phase::Streaming);
        record_part(&mut state, &sse_delta("Hel"));
        record_part(&mut state, &sse_done());
        assert_eq!(state.phase, Phase::DoneSent);
        record_part(&mut state, &end_part());
        assert_eq!(state.status, ChatStatus::Idle);
        assert_eq!(state.messages.len(), 2);
        assert_eq!(state.messages[1].text, "Hel");
        assert!(state.calls.is_empty());
    }

    #[test]
    fn a_part_records_an_error_response() {
        let mut state = oracle("hi");
        record_part(&mut state, &error_response(429));
        assert_eq!(
            state.status,
            ChatStatus::Failed {
                reason: "server error 429".to_owned()
            }
        );
        assert!(state.calls.is_empty());
    }
}
