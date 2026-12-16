//! A chat app that retries a dropped model call once after a backoff, served as a tear test.
//!
//! The app streams the model's reply over Server-Sent Events. A call dropped before any text is
//! retried once, after 500 ms, reusing the reply's entry. The test treats the backoff as quiet,
//! so an interrupt can land inside it and must finish the entry as `"aborted"`.
//!
//! `--plant-bug` turns on `orphan_row`: an interrupt during the backoff stops the retry but
//! leaves the entry unfinished.

use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::io::{BufRead, BufReader, Read, Write};
use std::net::{Shutdown, TcpStream};
use std::sync::{Arc, Mutex, MutexGuard};
use std::thread;
use std::time::{Duration, Instant};
use tear_host::{
    expect_eq, serve_tests, Choice, Failure, Host, HostCtx, Hosts, Sent, Test, TestInfo, World,
};

/// The planted bug: interrupting during the backoff leaves the reply unfinished.
const BUG: &str = "orphan_row";

/// How long the app waits before retrying a dropped call.
const BACKOFF_MS: u64 = 500;

/// One reply's entry in the transcript: `finished` is `None` until the reply ends.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
struct Entry {
    text: String,
    /// `None` while the reply is unfinished; `"done"`, `"error"` or `"aborted"` after.
    finished: Option<String>,
}

/// What the test may do: act on the app, or answer the LLM call it holds open.
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
enum RetryAction {
    Send {
        text: String,
    },
    Interrupt,
    Read,
    /// A step at the `llm` stand-in, addressed to one of the calls it holds open.
    #[serde(rename = "llm")]
    Llm {
        call: String,
        part: Value,
    },
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
enum RetryObs {
    Accepted,
    Interrupted,
    NothingToInterrupt,
    Transcript { entries: Vec<Entry>, busy: bool },
}

/// The oracle: what the app's transcript must say, kept by the test and updated with each step.
#[derive(Clone, Debug, Default, PartialEq, Serialize)]
struct Oracle {
    /// Each entry's finished status, in order.
    finished: Vec<Option<String>>,
    busy: bool,
    /// The attempt the open call belongs to: 0 is the first, 1 the retry.
    attempt: u8,
    /// Whether the open attempt has streamed text.
    text: bool,
    /// Whether the last interrupt found the app busy.
    interrupted: bool,
}

#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
enum Phase {
    #[default]
    Idle,
    Requesting,
    BackingOff,
}

#[derive(Default)]
struct Inner {
    entries: Vec<Entry>,
    phase: Phase,
    /// Bumped on every send and interrupt so a stale worker leaves the app alone.
    run_id: u64,
    conn: Option<TcpStream>,
    /// Bumped on every change, for settling.
    version: u64,
    /// Whether the current attempt has seen the response head and may stream.
    streaming: bool,
}

/// The chat app, shared with the reply worker a send starts.
#[derive(Clone)]
struct Chat {
    inner: Arc<Mutex<Inner>>,
    orphan_row: bool,
    llm: String,
}

enum Outcome {
    Ended,
    Broken { got_text: bool },
}

impl Chat {
    fn new(llm: String, orphan_row: bool) -> Self {
        Self {
            inner: Arc::new(Mutex::new(Inner::default())),
            orphan_row,
            llm,
        }
    }

    fn lock(&self) -> MutexGuard<'_, Inner> {
        self.inner.lock().unwrap_or_else(|e| e.into_inner())
    }

    fn phase(&self) -> Phase {
        self.lock().phase
    }

    fn streaming(&self) -> bool {
        self.lock().streaming
    }

    fn entries(&self) -> Vec<Entry> {
        self.lock().entries.clone()
    }

    fn send(&self, text: &str) -> Result<(), Failure> {
        let run_id = {
            let mut st = self.lock();
            if st.phase != Phase::Idle {
                return Err(Failure::assert("send", "the app is busy"));
            }
            st.entries.push(Entry {
                text: String::new(),
                finished: None,
            });
            st.phase = Phase::Requesting;
            st.run_id += 1;
            st.version += 1;
            st.run_id
        };
        let app = self.clone();
        let addr = self.llm.clone();
        let prompt = text.to_owned();
        thread::spawn(move || app.reply(addr, prompt, run_id));
        Ok(())
    }

    /// Stops the reply (the open request or the backoff timer) and marks the entry `"aborted"`.
    /// With the planted bug, an interrupt during the backoff leaves the entry unfinished.
    fn interrupt(&self) -> bool {
        let mut st = self.lock();
        if st.phase == Phase::Idle {
            return false;
        }
        let during_backoff = st.phase == Phase::BackingOff;
        st.run_id += 1;
        if let Some(conn) = st.conn.take() {
            let _ = conn.shutdown(Shutdown::Both);
        }
        st.phase = Phase::Idle;
        st.streaming = false;
        if !(self.orphan_row && during_backoff) {
            if let Some(e) = st.entries.last_mut() {
                e.finished = Some("aborted".to_owned());
            }
        }
        st.version += 1;
        true
    }

    fn stop(&self) {
        let mut st = self.lock();
        st.run_id += 1;
        if let Some(conn) = st.conn.take() {
            let _ = conn.shutdown(Shutdown::Both);
        }
        st.phase = Phase::Idle;
        st.streaming = false;
        st.version += 1;
    }

    /// Waits until the app stops changing, or is backing off: the retry is a scheduled call, so
    /// the test may act inside the window instead of waiting it out.
    fn quiet(&self) -> Result<(), String> {
        let cap = Instant::now() + Duration::from_secs(3);
        let mut last = self.lock().version;
        let mut quiet_since = Instant::now();
        while Instant::now() < cap {
            thread::sleep(Duration::from_millis(2));
            {
                let st = self.lock();
                if st.phase == Phase::BackingOff {
                    return Ok(());
                }
                if st.version != last {
                    last = st.version;
                    quiet_since = Instant::now();
                    continue;
                }
            }
            if quiet_since.elapsed() >= Duration::from_millis(30) {
                return Ok(());
            }
        }
        Ok(())
    }

    fn snapshot(&self) -> Value {
        let st = self.lock();
        json!({
            "entries": st.entries.len(),
            "busy": st.phase != Phase::Idle,
            "backingOff": st.phase == Phase::BackingOff,
        })
    }

    fn reply(self, addr: String, prompt: String, run_id: u64) {
        for n in 0..=1u8 {
            if n == 1 {
                {
                    let mut st = self.lock();
                    if st.run_id != run_id {
                        return;
                    }
                    st.phase = Phase::BackingOff;
                    st.streaming = false;
                    st.version += 1;
                }
                let until = Instant::now() + Duration::from_millis(BACKOFF_MS);
                while Instant::now() < until {
                    thread::sleep(Duration::from_millis(5));
                    if self.lock().run_id != run_id {
                        return;
                    }
                }
                let mut st = self.lock();
                if st.run_id != run_id {
                    return;
                }
                st.phase = Phase::Requesting;
                st.version += 1;
            }
            let Some(outcome) = self.attempt(&addr, &prompt, n, run_id) else {
                return;
            };
            let mut st = self.lock();
            if st.run_id != run_id {
                return;
            }
            st.conn = None;
            match outcome {
                Outcome::Broken { got_text: false } if n == 0 => continue,
                Outcome::Ended | Outcome::Broken { .. } => {
                    let how = if matches!(outcome, Outcome::Ended) {
                        "done"
                    } else {
                        "error"
                    };
                    if let Some(e) = st.entries.last_mut() {
                        e.finished = Some(how.to_owned());
                    }
                    st.phase = Phase::Idle;
                    st.streaming = false;
                    st.version += 1;
                    return;
                }
            }
        }
    }

    /// Runs one attempt: sends the call and streams the reply into the last entry.
    fn attempt(&self, addr: &str, prompt: &str, n: u8, run_id: u64) -> Option<Outcome> {
        let body = json!({ "prompt": prompt, "attempt": n }).to_string();
        let Ok(mut stream) = TcpStream::connect(addr) else {
            return Some(Outcome::Broken { got_text: false });
        };
        {
            let mut st = self.lock();
            if st.run_id != run_id {
                return None;
            }
            st.conn = stream.try_clone().ok();
        }
        let head = format!(
            "POST /v1/chat HTTP/1.1\r\nHost: {addr}\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{body}",
            body.len()
        );
        if stream.write_all(head.as_bytes()).is_err() {
            return Some(Outcome::Broken { got_text: false });
        }
        let mut reader = BufReader::new(stream);
        let mut line = String::new();
        // Status line and headers.
        loop {
            line.clear();
            match reader.read_line(&mut line) {
                Ok(0) | Err(_) => return Some(Outcome::Broken { got_text: false }),
                Ok(_) if line == "\r\n" => break,
                Ok(_) => {}
            }
        }
        {
            let mut st = self.lock();
            if st.run_id != run_id {
                return None;
            }
            st.streaming = true;
            st.version += 1;
        }
        let mut got_text = false;
        let mut sse = Vec::new();
        loop {
            line.clear();
            if !matches!(reader.read_line(&mut line), Ok(n) if n > 0) {
                return Some(Outcome::Broken { got_text });
            }
            let Ok(len) = usize::from_str_radix(line.trim(), 16) else {
                return Some(Outcome::Broken { got_text });
            };
            if len == 0 {
                return Some(Outcome::Ended);
            }
            let mut chunk = vec![0u8; len + 2];
            if reader.read_exact(&mut chunk).is_err() {
                return Some(Outcome::Broken { got_text });
            }
            sse.extend_from_slice(&chunk[..len]);
            while let Some(pos) = sse.iter().position(|&b| b == b'\n') {
                let raw: Vec<u8> = sse.drain(..=pos).collect();
                let text = String::from_utf8_lossy(&raw);
                let Some(data) = text.trim_end().strip_prefix("data: ") else {
                    continue;
                };
                let Some(delta) = serde_json::from_str::<Value>(data)
                    .ok()
                    .and_then(|v| v.get("delta").and_then(Value::as_str).map(str::to_owned))
                else {
                    continue;
                };
                let mut st = self.lock();
                if st.run_id != run_id {
                    return None;
                }
                if let Some(e) = st.entries.last_mut() {
                    e.text.push_str(&delta);
                }
                st.version += 1;
                got_text = true;
            }
        }
    }
}

/// A reply action's part: bytes to send, or the end of a stream or a cut.
fn part(kind: &str, bytes: &[u8]) -> Value {
    json!({ "kind": kind, "bytes": bytes })
}

fn sse_head() -> Value {
    part(
        "send",
        b"HTTP/1.1 200 OK\r\nContent-Type: text/event-stream\r\nTransfer-Encoding: chunked\r\nConnection: close\r\n\r\n",
    )
}

fn sse_delta(delta: &str) -> Value {
    let line = format!("data: {}\n\n", json!({ "delta": delta }));
    part("send", format!("{:x}\r\n{line}\r\n", line.len()).as_bytes())
}

fn end_part() -> Value {
    json!({ "kind": "end" })
}

fn cut_part() -> Value {
    json!({ "kind": "cut" })
}

/// Updates the oracle with one reply part the test answered a call with.
fn record_part(state: &mut Oracle, part: &Value) {
    match part.get("kind").and_then(Value::as_str) {
        Some("send") => {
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
            if String::from_utf8_lossy(&bytes).contains("data: ") {
                state.text = true;
            }
        }
        Some("end") => {
            if let Some(last) = state.finished.last_mut() {
                *last = Some("done".to_owned());
            }
            state.busy = false;
        }
        Some("cut") => {
            if state.attempt == 0 && !state.text {
                // The app retries after the backoff; the entry stays unfinished until then.
                state.attempt = 1;
                state.text = false;
            } else {
                if let Some(last) = state.finished.last_mut() {
                    *last = Some("error".to_owned());
                }
                state.busy = false;
            }
        }
        _ => {}
    }
}

/// Checks a read's transcript against the oracle.
fn check_transcript(reply: &RetryObs, state: &Oracle) -> Result<(), Failure> {
    let RetryObs::Transcript { entries, busy } = reply else {
        return Err(Failure::assert(
            "transcript",
            "a read returned no transcript",
        ));
    };
    let observed = json!({
        "finished": entries.iter().map(|e| e.finished.clone()).collect::<Vec<_>>(),
        "busy": busy,
    });
    let expected = json!({ "finished": state.finished, "busy": state.busy });
    expect_eq!("transcript", observed, expected);
    Ok(())
}

/// The chat app a test opens.
struct ChatHost;

impl Host for ChatHost {
    type App = Chat;
    type Action = RetryAction;
    type Reply = RetryObs;
    type Snap = Value;

    fn open(&self, ctx: &HostCtx) -> Result<Chat, Failure> {
        let url = ctx
            .services
            .get("llm")
            .ok_or_else(|| Failure::assert("services", "open gave no 'llm' service"))?;
        let addr = url.strip_prefix("http://").ok_or_else(|| {
            Failure::assert("services", format!("expected an http:// URL, got {url:?}"))
        })?;
        Ok(Chat::new(
            addr.trim_end_matches('/').to_owned(),
            ctx.bug.as_deref() == Some(BUG),
        ))
    }

    fn act(
        &self,
        app: &mut Chat,
        action: RetryAction,
        _ctx: &HostCtx,
    ) -> Result<RetryObs, Failure> {
        match action {
            RetryAction::Send { text } => {
                app.send(&text)?;
                Ok(RetryObs::Accepted)
            }
            RetryAction::Interrupt => Ok(if app.interrupt() {
                RetryObs::Interrupted
            } else {
                RetryObs::NothingToInterrupt
            }),
            RetryAction::Read => {
                let entries = app.entries();
                let busy = app.phase() != Phase::Idle;
                Ok(RetryObs::Transcript { entries, busy })
            }
            RetryAction::Llm { .. } => Err(Failure::assert(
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

struct RetryTest;

impl Test for RetryTest {
    type State = Oracle;
    type Action = RetryAction;

    fn info(&self) -> TestInfo {
        TestInfo {
            id: "retry-backoff".to_owned(),
            description: Some(
                "chat app retrying a dropped model call once after a backoff".to_owned(),
            ),
            max_steps: Some(10),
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

    fn choices(&self, w: &World<'_, Oracle>) -> Vec<Choice<RetryAction>> {
        let app = w.app::<Chat>("chat");
        let mut out = Vec::new();
        if app.phase() == Phase::Idle {
            out.push(
                Choice::exact(RetryAction::Send {
                    text: "hi".to_owned(),
                })
                .weight(3),
            );
            out.push(
                Choice::exact(RetryAction::Send {
                    text: "why?".to_owned(),
                })
                .weight(3),
            );
        }
        for call in w.calls {
            if call.service != "llm" {
                continue;
            }
            if app.streaming() {
                out.push(
                    Choice::exact(RetryAction::Llm {
                        call: call.id.clone(),
                        part: sse_delta("Hel"),
                    })
                    .weight(2),
                );
                out.push(Choice::exact(RetryAction::Llm {
                    call: call.id.clone(),
                    part: end_part(),
                }));
            } else {
                out.push(
                    Choice::exact(RetryAction::Llm {
                        call: call.id.clone(),
                        part: sse_head(),
                    })
                    .weight(2),
                );
            }
            out.push(
                Choice::exact(RetryAction::Llm {
                    call: call.id.clone(),
                    part: cut_part(),
                })
                .weight(3),
            );
        }
        out.push(Choice::exact(RetryAction::Interrupt));
        out.push(Choice::exact(RetryAction::Read).weight(2));
        out
    }

    fn act(&self, w: &mut World<'_, Oracle>, action: RetryAction) -> Result<(), Failure> {
        match action {
            RetryAction::Send { text } => {
                w.state.finished.push(None);
                w.state.busy = true;
                w.state.attempt = 0;
                w.state.text = false;
                w.send("chat", RetryAction::Send { text });
            }
            RetryAction::Interrupt => {
                w.state.interrupted = w.state.busy;
                if w.state.busy {
                    if let Some(last) = w.state.finished.last_mut() {
                        *last = Some("aborted".to_owned());
                    }
                    w.state.busy = false;
                }
                w.send("chat", RetryAction::Interrupt);
            }
            RetryAction::Read => {
                w.send("chat", RetryAction::Read);
            }
            RetryAction::Llm { call, part } => {
                record_part(w.state, &part);
                w.reply_service("llm", &call, part);
            }
        }
        Ok(())
    }

    fn reply(&self, w: &mut World<'_, Oracle>, sent: &Sent, reply: Value) -> Result<(), Failure> {
        let reply: RetryObs = serde_json::from_value(reply)
            .map_err(|e| Failure::assert("reply", format!("invalid retry reply: {e}")))?;
        match sent.decode::<RetryAction>()? {
            RetryAction::Send { .. } => expect_eq!("accepted", reply, RetryObs::Accepted),
            RetryAction::Interrupt => {
                let expected = if w.state.interrupted {
                    RetryObs::Interrupted
                } else {
                    RetryObs::NothingToInterrupt
                };
                expect_eq!("interrupt-agrees", reply, expected);
            }
            RetryAction::Read => check_transcript(&reply, w.state)?,
            RetryAction::Llm { .. } => {}
        }
        Ok(())
    }

    fn check(&self, w: &World<'_, Oracle>) -> Result<(), Failure> {
        expect_eq!(
            "entry-count",
            w.app::<Chat>("chat").entries().len(),
            w.state.finished.len()
        );
        Ok(())
    }
}

fn main() {
    let tests: Vec<Box<dyn tear_host::ErasedTest>> = vec![Box::new(RetryTest)];
    if let Err(err) = serve_tests(tests) {
        eprintln!("retry-backoff host error: {err}");
        std::process::exit(1);
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    /// An app one cut into the run: the first call was dropped before any text, and the retry
    /// is backing off.
    fn backoff(orphan_row: bool) -> Chat {
        let chat = Chat::new("127.0.0.1:1".to_owned(), orphan_row);
        {
            let mut st = chat.lock();
            st.entries.push(Entry {
                text: String::new(),
                finished: None,
            });
            st.phase = Phase::BackingOff;
        }
        chat
    }

    #[test]
    fn interrupt_in_the_backoff_aborts_the_entry() {
        let chat = backoff(false);
        assert!(chat.interrupt());
        assert_eq!(chat.entries()[0].finished.as_deref(), Some("aborted"));
    }

    #[test]
    fn the_planted_bug_leaves_the_entry_unfinished() {
        let chat = backoff(true);
        assert!(chat.interrupt());
        assert_eq!(chat.entries()[0].finished, None);
    }

    #[test]
    fn a_first_cut_arms_the_retry() {
        let mut state = Oracle::default();
        state.finished.push(None);
        state.busy = true;
        record_part(&mut state, &cut_part());
        assert_eq!(state.attempt, 1);
        assert!(state.busy);
        assert_eq!(state.finished, vec![None]);
    }

    #[test]
    fn read_fails_on_the_entry_the_bug_left_unfinished() {
        let mut app = backoff(true);
        app.interrupt();
        let reply = ChatHost
            .act(&mut app, RetryAction::Read, &HostCtx::default())
            .expect("read");
        let mut state = Oracle::default();
        state.finished.push(Some("aborted".to_owned()));
        state.busy = false;
        let err = check_transcript(&reply, &state)
            .expect_err("the oracle must catch the unfinished entry");
        assert_eq!(err.name.as_deref(), Some("transcript"));
    }

    #[test]
    fn read_agrees_when_the_interrupt_aborted_the_entry() {
        let mut app = backoff(false);
        app.interrupt();
        let reply = ChatHost
            .act(&mut app, RetryAction::Read, &HostCtx::default())
            .expect("read");
        let mut state = Oracle::default();
        state.finished.push(Some("aborted".to_owned()));
        state.busy = false;
        check_transcript(&reply, &state).expect("the fixed app keeps the transcript");
    }
}
