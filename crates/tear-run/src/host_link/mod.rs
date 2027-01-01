//! The host protocol's tear side, once, over any link to a host.
//!
//! LinkHost speaks protocol v4 to a single-node host: request ids, describe, open, choices,
//! act (or a round's acts, sent together; its reply carries the commands the test recorded),
//! the stand-in service replies and environment changes the engine performs, a turn to quiet,
//! settle to observe, check, and close. A HostLink only carries frames: a child process on its
//! own channel (ProcessLink), or a host that dialed tear's socket (SocketLink).
//!
//! One link runs every trial: open, ..., close, open on the same connection, so a host process
//! stays warm and the stand-in services stay bound on the same ports.

#![allow(clippy::result_large_err)]

mod process;
mod socket;

pub use process::{HostCommand, ProcessLink};
pub use socket::{new_token, parse_listen_target, ListenTarget, SocketLink, TOKEN_ENV};

use crate::schedule_channel::HostScheduleChannel;
use crate::services::NativeServices;
use serde_json::value::RawValue;
use serde_json::Value;
use std::borrow::Cow;
use std::cell::RefCell;
use std::collections::{BTreeMap, HashMap};
use std::io::{BufRead, BufReader, Read};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicUsize, Ordering};
use std::sync::{mpsc, Arc};
use std::thread::{self, JoinHandle};
use std::time::{Duration, Instant};
use tear_mbt_core::run::{
    Acted, Checked, ChoicesReply, HostAdapter, HostCaps, HostError, Idle, Need, Opened, Reply,
    RoundReply, StreamLogs,
};
use tear_mbt_core::schedule::Schedule;
use tear_mbt_core::system::EPOCH_NS;
use tear_mbt_core::tape::HOST_NODE;
use tear_mbt_core::test::ReplyPart;
use tear_protocol::{
    check_reply_labels, decode_choices_result, decode_describe_result,
    decode_reassembled_driver_reply, decode_reassembled_reply, encode_request, frame_lines,
    ErrorKind, Event, FailureWire, FrameReassembler, Limits, OpenCall, Reply as WireReply,
    ReplyError, ReplyOutcome, Request, StepSchedules, TestInfo, TurnBody,
};

thread_local! {
    static WIRE_REPLY_CAPTURE: RefCell<Option<Vec<u64>>> = const { RefCell::new(None) };
    #[cfg(test)]
    pub(crate) static WIRE_REPLY_HASH_CALLS: std::cell::Cell<usize> = const { std::cell::Cell::new(0) };
}

fn wire_reply_hash(bytes: &[u8]) -> u64 {
    #[cfg(test)]
    WIRE_REPLY_HASH_CALLS.set(WIRE_REPLY_HASH_CALLS.get() + 1);
    bytes
        .trim_ascii_end()
        .iter()
        .fold(0xcbf2_9ce4_8422_2325_u64, |h, &b| {
            (h ^ u64::from(b)).wrapping_mul(0x0000_0100_0000_01b3)
        })
}

fn record_wire_reply(raw: &[u8]) {
    WIRE_REPLY_CAPTURE.with(|slot| {
        if let Some(buf) = slot.borrow_mut().as_mut() {
            buf.push(wire_reply_hash(raw));
        }
    });
}

/// Runs f with its own wire capture scope. A plain replay disables any enclosing capture
/// while it runs, so its replies do not appear in the enclosing replay's comparison.
pub(crate) fn capture_wire_hashes<T>(enabled: bool, f: impl FnOnce() -> T) -> (T, Vec<u64>) {
    struct Guard {
        prev: Option<Vec<u64>>,
    }
    impl Drop for Guard {
        fn drop(&mut self) {
            WIRE_REPLY_CAPTURE.with(|slot| {
                slot.replace(self.prev.take());
            });
        }
    }
    let prev = WIRE_REPLY_CAPTURE.with(|slot| slot.replace(enabled.then(Vec::new)));
    let _guard = Guard { prev };
    let out = f();
    let hashes = WIRE_REPLY_CAPTURE.with(|slot| slot.take().unwrap_or_default());
    (out, hashes)
}

/// Environment variable that overrides the default per-call host timeout (in milliseconds).
pub const CALL_TIMEOUT_ENV: &str = "TEAR_CALL_TIMEOUT_MS";

/// Default per-call host timeout when TEAR_CALL_TIMEOUT_MS is unset or invalid.
pub const DEFAULT_CALL_TIMEOUT: Duration = Duration::from_secs(10);

/// Environment variable that overrides a fresh host process's first open deadline.
pub const OPEN_TIMEOUT_ENV: &str = "TEAR_OPEN_TIMEOUT_MS";

/// Deadline for an open after the host process has started (its server and schema are warm).
pub const DEFAULT_OPEN_TIMEOUT: Duration = Duration::from_secs(30);

/// Deadline for a fresh host process's first open: its own startup (an owned server's data
/// directory copy, start and migrations, say) counts against it.
pub const DEFAULT_FIRST_OPEN_TIMEOUT: Duration = Duration::from_secs(120);

/// Maximum per-call host timeout (24 h) to prevent Instant arithmetic overflow.
pub const MAX_CALL_TIMEOUT: Duration = Duration::from_secs(86_400);

/// Grace period given to a timed-out host to handle `close` and clean up before it is killed.
pub const CLOSE_GRACE_TIMEOUT: Duration = Duration::from_secs(1);

#[derive(serde::Deserialize)]
struct ReplyId {
    id: u64,
}

/// Checks whether `frame` is a valid protocol v4 host or driver reply carrying `close_id`.
/// Fast-rejects frames for other request ids before validating the full reply shape, so a
/// malformed same-id frame cannot end the grace period prematurely.
pub(crate) fn is_valid_close_reply(frame: &[u8], close_id: u64, limits: Limits) -> bool {
    if serde_json::from_slice::<ReplyId>(frame).ok().map(|r| r.id) != Some(close_id) {
        return false;
    }
    decode_reassembled_reply(frame, limits).is_ok_and(|reply| reply.id == close_id)
        || decode_reassembled_driver_reply(frame, limits).is_ok_and(|reply| reply.id == close_id)
}

/// Encodes a protocol v4 `close` request frame (identical on the wire for hosts and drivers).
pub(crate) fn encode_close_frame(id: u64) -> Option<Vec<u8>> {
    encode_request(id, &Request::Close).ok()
}

/// Resolves the default host call timeout from TEAR_CALL_TIMEOUT_MS (milliseconds, > 0),
/// clamping huge values to MAX_CALL_TIMEOUT (24 h) and falling back to
/// DEFAULT_CALL_TIMEOUT (10 s) when unset, empty, zero, or unparseable.
pub fn default_call_timeout() -> Duration {
    parse_call_timeout_ms(std::env::var(CALL_TIMEOUT_ENV).ok().as_deref())
}

/// Resolves a fresh host process's first open deadline from TEAR_OPEN_TIMEOUT_MS (milliseconds,
/// > 0), with the same clamp and fallback rules as the call timeout.
pub fn default_first_open_timeout() -> Duration {
    parse_open_timeout_ms(std::env::var(OPEN_TIMEOUT_ENV).ok().as_deref())
}

pub(crate) fn parse_call_timeout_ms(raw: Option<&str>) -> Duration {
    parse_timeout_ms(raw, DEFAULT_CALL_TIMEOUT)
}

pub(crate) fn parse_open_timeout_ms(raw: Option<&str>) -> Duration {
    parse_timeout_ms(raw, DEFAULT_FIRST_OPEN_TIMEOUT)
}

fn parse_timeout_ms(raw: Option<&str>, fallback: Duration) -> Duration {
    raw.and_then(|s| s.trim().parse::<u128>().ok())
        .filter(|&ms| ms > 0)
        .map(|ms| Duration::from_millis(ms.min(MAX_CALL_TIMEOUT.as_millis()) as u64))
        .unwrap_or(fallback)
}

/// Carries host-protocol frames to one host and back.
///
/// Errors are problem descriptions (host exited with exit status: 3 before replying); a link
/// cleans up after its own transport errors. LinkHost adds the operation, the request id
/// and the link's stderr tail.
pub trait HostLink: Send {
    /// Makes sure a host is connected for the next trial, whose first frame is open. A live
    /// connection is kept; a link may restart its host (a process whose planted bug must change).
    fn start(&mut self, seed: u64, bug: Option<&str>) -> Result<(), String>;
    /// Sends one request frame (a full line).
    fn send(&mut self, frame: &[u8]) -> Result<(), String>;
    /// Sets how long each later send may block before it counts as a hang-up (at most
    /// [`MAX_CALL_TIMEOUT`]). Called before each request, with the timeout its reply gets.
    fn set_write_timeout(&mut self, _timeout: Duration) {}
    /// The next frame from the host, waiting up to timeout.
    fn recv(&mut self, timeout: Duration) -> Result<Vec<u8>, String>;
    /// Like [`recv`](Self::recv), but on a timeout, if `close` is `Some((close_id, close_frame))`,
    /// sends `close_frame` and waits up to [`CLOSE_GRACE_TIMEOUT`] for a reply with `close_id`
    /// (or EOF) before terminating the host.
    fn recv_with_timeout_close(
        &mut self,
        timeout: Duration,
        close: Option<(u64, &[u8])>,
    ) -> Result<Vec<u8>, String> {
        let _ = close;
        self.recv(timeout)
    }
    /// Sends a round's frames; the replies are read with recv.
    fn send_round(&mut self, frames: Vec<Vec<u8>>) -> Result<(), String> {
        for f in frames {
            self.send(&f)?;
        }
        Ok(())
    }
    /// The host this trial reached was left from an earlier trial and has gone (a host that
    /// serves one trial and exits): start a fresh one and say so, and open is sent again.
    fn restart(&mut self, _seed: u64, _bug: Option<&str>) -> Result<bool, String> {
        Ok(false)
    }
    /// Called after the open reply: the host has opened, so its next open is warm.
    fn opened(&mut self, _call_timeout: Duration) -> Result<(), String> {
        Ok(())
    }
    /// The host broke the protocol: fatal (a malformed frame) ends the connection; otherwise
    /// (an error reply, a stray id) the link may just let the host's stderr catch up.
    fn fault(&mut self, _fatal: bool) {}
    /// The host's recent stderr, if the link can see it.
    fn stderr_tail(&self) -> String {
        String::new()
    }
    /// Whether the host sent a frame nobody read (checked after close): the connection is out
    /// of step and must not carry another trial.
    fn pending(&mut self) -> bool {
        false
    }
    /// Ends the trial after close was answered or failed. The connection stays up.
    fn finish(&mut self) -> Result<(), String> {
        Ok(())
    }
    /// Whether a host is connected.
    fn running(&self) -> bool {
        true
    }
    /// Whether the host this trial reached hasn't answered an open yet: a process this link
    /// spawned, or a connection it accepted, that has not opened since. A host describe started
    /// is still fresh: its first open is the one that pays the process's startup. Only a fresh
    /// host pays startup, so only its open gets the first-open deadline.
    fn is_fresh_spawn(&self) -> bool {
        false
    }
    /// Gets stand-ins ready for services and returns their base URLs for open.
    fn prepare_services(
        &mut self,
        _services: &[String],
    ) -> Result<BTreeMap<String, String>, String> {
        Ok(BTreeMap::new())
    }
    /// The calls the stand-in services hold open.
    fn service_calls(&mut self) -> Result<Vec<OpenCall>, String> {
        Ok(Vec::new())
    }
    /// Answers (or ends) the open stand-in call call with part.
    fn service_step(&mut self, call: &str, _part: &ReplyPart) -> Result<(), String> {
        Err(format!("no stand-in made the call {call:?}"))
    }
    /// Registers extra loopback ports (e.g. from LinkHost::with_services) that Ring-1
    /// LoopbackOnly must allow the host process to connect to.
    fn allow_loopback_ports(&mut self, _ports: &[u16]) {}
    /// Syncs TEAR_SHM for a new trial (seed and epoch) when Ring-1 native determinism is active.
    fn sync_trial(&mut self, _seed: u64, _epoch_ns: u64) {}
    /// Syncs TEAR_SHM virtual wall clock to now_ns when Ring-1 native determinism is active.
    fn sync_clock(&mut self, _now_ns: u64) {}
    /// Updates the wire frame limits enforced by this link's frame reader.
    fn set_limits(&mut self, _limits: Limits) {}
}

/// Extracts the TCP port from a loopback HTTP/WS URL (http://127.0.0.1:PORT/...,
/// http://localhost:PORT/..., or http://[::1]:PORT/...)
pub(crate) fn parse_loopback_port(url: &str) -> Option<u16> {
    let rest = url.split_once("://").map_or(url, |(_, after)| after);
    let authority = rest.split('/').next()?;
    if let Some(after_bracket) = authority.strip_prefix("[::1]:") {
        return after_bracket.parse::<u16>().ok();
    }
    let (host, port_str) = authority.rsplit_once(':')?;
    if host == "127.0.0.1" || host == "localhost" {
        port_str.parse::<u16>().ok()
    } else {
        None
    }
}

/// Native stand-in services, bound once and reused by every trial on a link: the ports, and so
/// the URLs a warm host was given, stay the same.
#[derive(Default)]
pub(crate) struct Standins(Option<NativeServices>);

impl Standins {
    pub(crate) fn prepare(
        &mut self,
        services: &[String],
    ) -> Result<BTreeMap<String, String>, String> {
        if services.is_empty() {
            return Ok(BTreeMap::new());
        }
        if let Some(svc) = self.0.as_mut() {
            if services.iter().all(|s| svc.base_urls().contains_key(s))
                && svc.base_urls().len() == services.len()
            {
                svc.reset_trial();
                return Ok(svc.base_urls().clone());
            }
        }
        self.stop();
        let native = NativeServices::start(services)
            .map_err(|e| format!("failed to start stand-in services: {e}"))?;
        let urls = native.base_urls().clone();
        self.0 = Some(native);
        Ok(urls)
    }

    pub(crate) fn calls(&mut self) -> Result<Vec<OpenCall>, String> {
        match self.0.as_mut() {
            Some(svc) => svc.calls().map_err(|e| format!("stand-in services: {e}")),
            None => Ok(Vec::new()),
        }
    }

    pub(crate) fn deliver(&mut self, call: &str, part: &ReplyPart) -> Result<(), String> {
        match self.0.as_mut() {
            Some(svc) => svc
                .deliver(call, part)
                .map_err(|e| format!("stand-in services: {e}")),
            None => Err(format!("no stand-in made the call {call:?}")),
        }
    }

    pub(crate) fn ports(&self) -> Vec<u16> {
        let Some(svc) = self.0.as_ref() else {
            return Vec::new();
        };
        svc.base_urls()
            .values()
            .filter_map(|url| parse_loopback_port(url))
            .collect()
    }

    pub(crate) fn stop(&mut self) {
        if let Some(mut svc) = self.0.take() {
            svc.shutdown();
        }
    }
}

/// What a frame reader thread passes on.
pub(crate) enum ReaderMsg {
    Frame(Vec<u8>),
    TooLarge(usize),
    ProtocolError(String),
    Closed,
    IoError(String),
}

pub(crate) fn format_timeout(d: Duration) -> String {
    if d.subsec_nanos() == 0 {
        format!("host timed out after {}s", d.as_secs())
    } else {
        format!("host timed out after {:.3}s", d.as_secs_f64())
    }
}

/// Formats a write-stall timeout without rounding small positive durations down to `0.0s`.
pub(crate) fn format_write_timeout(d: Duration) -> String {
    if d.is_zero() || d >= Duration::from_millis(100) {
        format!("{:.1}s", d.as_secs_f64())
    } else if d >= Duration::from_millis(1) {
        format!("{:.3}s", d.as_secs_f64())
    } else if d.as_micros() > 0 {
        format!("{}us", d.as_micros())
    } else {
        format!("{}ns", d.as_nanos())
    }
}

pub(crate) fn with_timeout_hint(problem: String, env: Option<&str>) -> String {
    match env {
        Some(env) if problem.starts_with("host timed out after ") => {
            format!("{problem} (set {env} to raise it)")
        }
        _ => problem,
    }
}

/// Reads newline-terminated frames from a host's output on a thread of its own, transparently
/// reassembling multi-chunk frames and failing loudly on truncated chunked EOF.
pub(crate) fn spawn_frame_reader<R: Read + Send + 'static>(
    output: R,
    limits: Limits,
    tx: mpsc::Sender<ReaderMsg>,
    in_flight: Arc<AtomicUsize>,
) -> JoinHandle<()> {
    thread::spawn(move || {
        let mut reader = BufReader::new(output);
        let mut reassembler = FrameReassembler::with_default_cap(limits);
        let hard_cap = limits.max_frame_bytes.saturating_add(2);
        loop {
            let mut line = Vec::new();
            loop {
                let available = match reader.fill_buf() {
                    Ok(buf) => buf,
                    Err(e) => {
                        let _ = tx.send(ReaderMsg::IoError(e.to_string()));
                        return;
                    }
                };
                if available.is_empty() {
                    if line.is_empty() {
                        if reassembler.in_flight_count() > 0 {
                            let _ = tx.send(ReaderMsg::ProtocolError(format!(
                                "truncated chunked frame at EOF ({} incomplete stream(s))",
                                reassembler.in_flight_count()
                            )));
                        } else {
                            let _ = tx.send(ReaderMsg::Closed);
                        }
                        return;
                    }
                    break;
                }
                let (take, done) = match available.iter().position(|&b| b == b'\n') {
                    Some(pos) => (pos + 1, true),
                    None => (available.len(), false),
                };
                if line.len() + take > hard_cap {
                    let _ = tx.send(ReaderMsg::TooLarge(line.len() + take));
                    return;
                }
                line.extend_from_slice(&available[..take]);
                reader.consume(take);
                if done {
                    break;
                }
            }
            let res = reassembler.push_line(&line);
            in_flight.store(reassembler.in_flight_count(), Ordering::Release);
            match res {
                Ok(Some(frame)) => {
                    if tx.send(ReaderMsg::Frame(frame)).is_err() {
                        return;
                    }
                }
                Ok(None) => {}
                Err(err) => {
                    let _ = tx.send(ReaderMsg::ProtocolError(err.to_string()));
                    return;
                }
            }
        }
    })
}

fn raw(value: &Value) -> Result<Box<RawValue>, serde_json::Error> {
    serde_json::value::to_raw_value(value)
}

fn value(raw: &RawValue) -> Result<Value, String> {
    serde_json::from_str(raw.get()).map_err(|e| format!("invalid JSON from the host: {e}"))
}

fn opt_value(raw: &Option<Box<RawValue>>) -> Option<Value> {
    raw.as_deref().and_then(|raw| value(raw).ok())
}

fn error_kind(k: ErrorKind) -> &'static str {
    match k {
        ErrorKind::Defect => "defect",
        ErrorKind::SettleDidWork => "settle-did-work",
        ErrorKind::NoQuiet => "no-quiet",
        ErrorKind::UnknownNode => "unknown-node",
        ErrorKind::NotOpen => "not-open",
        ErrorKind::UnhookedTraffic => "unhooked-traffic",
        ErrorKind::UnhookedTime => "unhooked-time",
        ErrorKind::WebgpuRefused => "webgpu-refused",
        ErrorKind::Protocol => "protocol",
        ErrorKind::Assert => "assert",
    }
}

/// One stand-in service step a trial executed: the call it answered, the request's method and
/// path, and the part it delivered. Replays keep these for export.
#[derive(Clone, Debug)]
pub struct ServiceStepRecord {
    pub call: String,
    pub service: String,
    pub method: String,
    pub path: String,
    pub part: ReplyPart,
}

/// A HostAdapter speaking host protocol v4 over a HostLink to a single-node host, which
/// holds one node, HOST_NODE.
///
/// Act answers with the action's reply and the commands the test recorded; a round's acts are
/// sent together and answered once each. Choices, checks and settles carry the calls the
/// stand-in services hold open, which the test addresses by id. Every reply carries its events
/// and the test's state.
pub struct LinkHost<L> {
    link: L,
    bug: Option<String>,
    record_dir: Option<PathBuf>,
    services: BTreeMap<String, String>,
    sched: HostScheduleChannel,
    db_sched: HostScheduleChannel,
    next_id: u64,
    now_ns: u64,
    data_dir: PathBuf,
    limits: Limits,
    call_timeout: Duration,
    open_timeout: Duration,
    first_open_timeout: Duration,
    /// No trial has opened yet on this link (a dialed-in host is already connected).
    first_open: bool,
    started: Instant,
    /// The service steps this trial has executed, in order.
    service_steps: Vec<ServiceStepRecord>,
}

/// Pure Windows verbatim-prefix stripper matching `tear-cli`'s rules: converts `\\?\<drive>:\...`
/// to `<drive>:\...` and valid `\\?\UNC\<server>\<share>...` to `\\<server>\<share>...`, leaving
/// non-verbatim paths, device/volume namespaces, bare `\\?\C:`, non-UTF-8 paths, and UNC paths
/// with malformed root structure (empty `server`/`share`, `.`, `..`, `?`, or `/` in those root
/// segments) untouched.
#[cfg_attr(not(windows), allow(dead_code))]
fn strip_windows_verbatim_prefix(path: PathBuf) -> PathBuf {
    let Some(s) = path.to_str() else {
        return path;
    };
    let Some(rest) = s.strip_prefix(r"\\?\") else {
        return path;
    };
    let bytes = rest.as_bytes();
    if bytes.len() >= 4 && bytes[..4].eq_ignore_ascii_case(br"UNC\") {
        let unc_rest = &rest[4..];
        if let Some((server, after_server)) = unc_rest.split_once('\\') {
            let share = after_server
                .split_once('\\')
                .map_or(after_server, |(s, _)| s);
            let valid_segment = |seg: &str| {
                !seg.is_empty() && !matches!(seg, "." | ".." | "?") && !seg.contains('/')
            };
            if valid_segment(server) && valid_segment(share) {
                return PathBuf::from(format!(r"\\{unc_rest}"));
            }
        }
        return path;
    }
    if bytes.len() >= 3 && bytes[0].is_ascii_alphabetic() && bytes[1] == b':' && bytes[2] == b'\\' {
        return PathBuf::from(rest);
    }
    path
}

/// Formats a canonical `record_dir` for the host protocol (`Request::Open.record_dir`): on
/// Windows, strips the verbatim prefix only when the simplified spelling resolves back to the
/// exact same canonical directory (`fs::canonicalize(&stripped) == Ok(dir)`), so trailing-dot
/// directories stay verbatim instead of aliasing a sibling directory. No-op on non-Windows.
fn host_record_dir_value(dir: &Path) -> String {
    #[cfg(windows)]
    {
        let stripped = strip_windows_verbatim_prefix(dir.to_path_buf());
        if stripped != dir
            && std::fs::canonicalize(&stripped)
                .ok()
                .as_deref()
                .is_some_and(|resolved| resolved == dir)
        {
            return stripped.to_string_lossy().into_owned();
        }
    }
    dir.to_string_lossy().into_owned()
}

impl<L: HostLink> LinkHost<L> {
    pub fn new(link: impl Into<L>) -> Self {
        Self {
            link: link.into(),
            bug: None,
            record_dir: None,
            services: BTreeMap::new(),
            sched: HostScheduleChannel::default(),
            db_sched: HostScheduleChannel::default(),
            next_id: 1,
            now_ns: EPOCH_NS,
            data_dir: PathBuf::new(),
            limits: Limits::default(),
            call_timeout: default_call_timeout(),
            open_timeout: DEFAULT_OPEN_TIMEOUT,
            first_open_timeout: default_first_open_timeout(),
            first_open: true,
            started: Instant::now(),
            service_steps: Vec::new(),
        }
    }

    /// Base URLs sent with open for services the link doesn't stand in for.
    pub fn with_services(mut self, services: BTreeMap<String, String>) -> Self {
        let ports: Vec<u16> = services
            .values()
            .filter_map(|url| parse_loopback_port(url))
            .collect();
        if !ports.is_empty() {
            self.link.allow_loopback_ports(&ports);
        }
        self.services = services;
        self
    }

    /// The directory sent with every open as the trial's dataDir.
    pub fn with_data_dir(mut self, dir: impl AsRef<Path>) -> Self {
        self.data_dir = dir.as_ref().to_path_buf();
        self
    }

    /// The directory sent with every open as the trial's recordDir, emptied when a trial opens
    /// so it holds the last trial's recording. A relative path is from the current directory.
    pub fn with_record_dir(mut self, dir: impl AsRef<Path>) -> Self {
        self.record_dir = Some(dir.as_ref().to_path_buf());
        self
    }

    /// Sets (or clears) the recordDir sent with every open.
    pub fn set_record_dir(&mut self, dir: Option<&Path>) {
        self.record_dir = dir.map(Path::to_path_buf);
    }

    /// How long to wait for each reply (default 10 s, at most 24 h).
    pub fn with_call_timeout(mut self, d: Duration) -> Self {
        self.call_timeout = d.min(MAX_CALL_TIMEOUT);
        self
    }

    /// How long to wait for an open reply once the host process has started (default 30 s, at
    /// most 24 h).
    pub fn with_open_timeout(mut self, d: Duration) -> Self {
        self.open_timeout = d.min(MAX_CALL_TIMEOUT);
        self
    }

    /// How long to wait for the first open reply of a freshly started host process (default
    /// 120 s, from TEAR_OPEN_TIMEOUT_MS, at most 24 h): its startup counts against this deadline.
    pub fn with_first_open_timeout(mut self, d: Duration) -> Self {
        self.first_open_timeout = d.min(MAX_CALL_TIMEOUT);
        self
    }

    pub fn with_limits(mut self, limits: Limits) -> Self {
        self.limits = limits;
        self.link.set_limits(limits);
        self
    }

    pub fn link(&self) -> &L {
        &self.link
    }

    pub fn link_mut(&mut self) -> &mut L {
        &mut self.link
    }

    /// The host's recent stderr, if the link can see it.
    pub fn stderr_tail(&self) -> String {
        self.link.stderr_tail()
    }

    /// How long the trial has run so far.
    pub fn elapsed(&self) -> Duration {
        self.started.elapsed()
    }

    /// The stand-in service steps this trial executed, in order.
    pub fn service_steps(&self) -> &[ServiceStepRecord] {
        &self.service_steps
    }

    fn alloc_id(&mut self) -> u64 {
        let id = self.next_id;
        self.next_id += 1;
        id
    }

    /// Starts the next trial's request ids at 1, so one replay's frames compare with another's.
    pub(crate) fn reset_request_ids(&mut self) {
        self.next_id = 1;
    }

    fn error(&self, op: &str, id: u64, problem: &str) -> HostError {
        let tail = self.link.stderr_tail();
        if tail.is_empty() {
            HostError::other(format!("{op} (id {id}): {problem}"))
        } else {
            HostError::other(format!(
                "{op} (id {id}): {problem}\nhost output (last {} bytes):\n{tail}",
                tail.len()
            ))
        }
    }

    fn fault(&mut self, op: &str, id: u64, problem: &str, fatal: bool) -> HostError {
        self.link.fault(fatal);
        self.error(op, id, problem)
    }

    fn encode(&self, id: u64, req: &Request) -> Result<Vec<Vec<u8>>, HostError> {
        let frame =
            encode_request(id, req).map_err(|e| self.error(req.op(), id, &e.to_string()))?;
        Ok(frame_lines(frame, id, self.limits)
            .map_err(|e| self.error(req.op(), id, &e.to_string()))?
            .into_iter()
            .map(Cow::into_owned)
            .collect())
    }

    /// Reads one reply, keeping what every reply carries (the host's clock and its runtime and
    /// database decisions).
    fn recv_reply(
        &mut self,
        op: &str,
        id: u64,
        timeout: Duration,
        timeout_env: Option<&str>,
        close_on_timeout: bool,
    ) -> Result<WireReply, HostError> {
        let close = if close_on_timeout {
            let close_id = self.next_id;
            encode_close_frame(close_id).map(|frame| (close_id, frame))
        } else {
            None
        };
        let close_ref = close.as_ref().map(|(cid, frame)| (*cid, frame.as_slice()));
        let raw = self
            .link
            .recv_with_timeout_close(timeout, close_ref)
            .map_err(|problem| {
                let problem = with_timeout_hint(problem, timeout_env);
                self.error(op, id, &problem)
            })?;
        record_wire_reply(&raw);
        let mut reply = decode_reassembled_reply(&raw, self.limits)
            .map_err(|e| self.fault(op, id, &e.to_string(), true))?;
        check_reply_labels(op, &reply).map_err(|e| self.fault(op, id, &e.to_string(), true))?;
        if let Some(t) = reply.now_ns {
            self.now_ns = self.now_ns.max(t);
        }
        self.sched
            .absorb(std::mem::take(&mut reply.decisions.runtime));
        self.db_sched
            .absorb(std::mem::take(&mut reply.decisions.db));
        Ok(reply)
    }

    /// Sends one request and returns its reply; a reply for another id retires the connection.
    fn exchange(
        &mut self,
        id: u64,
        req: &Request,
        timeout: Duration,
        timeout_env: Option<&str>,
    ) -> Result<WireReply, HostError> {
        let op = req.op();
        let chunks = self.encode(id, req)?;
        self.link.set_write_timeout(timeout);
        for chunk in chunks {
            self.link
                .send(&chunk)
                .map_err(|problem| self.error(op, id, &problem))?;
        }
        let close_on_timeout = !matches!(req, Request::Close | Request::Describe);
        let reply = self.recv_reply(op, id, timeout, timeout_env, close_on_timeout)?;
        if reply.id != id {
            return Err(self.fault(op, id, &format!("unexpected reply id {}", reply.id), true));
        }
        Ok(reply)
    }

    /// The error a failed reply is: an assertion with its failure, or the host's problem.
    fn host_error(&mut self, op: &str, id: u64, reply: &WireReply, e: &ReplyError) -> HostError {
        let mut err = match &e.failure {
            Some(failure) => HostError::assertion(failure.clone()),
            None => self.error(
                op,
                id,
                &format!("host error ({}): {}", error_kind(e.kind), e.message),
            ),
        };
        err = err
            .with_kind(Some(e.kind))
            .with_state(opt_value(&reply.state))
            .with_events(reply.events.clone())
            .with_log(self.logs())
            .with_phase(e.phase.clone())
            .with_stack(e.stack.clone());
        err
    }

    fn schedules(&mut self) -> StepSchedules {
        StepSchedules {
            platform: None,
            runtime: self.sched.take_for_request(),
            db: self.db_sched.take_for_request(),
        }
    }

    /// The decisions the host made in this step, per stream.
    fn logs(&self) -> Option<StreamLogs> {
        let logs = StreamLogs {
            runtime: self.sched.log(),
            db: self.db_sched.log(),
        };
        (logs.runtime.is_some() || logs.db.is_some()).then_some(logs)
    }

    fn reply_now(&self, reply: &WireReply) -> u64 {
        reply.now_ns.unwrap_or(self.now_ns)
    }

    fn ensure_running(&mut self) -> Result<(), HostError> {
        if self.link.running() {
            return Ok(());
        }
        self.link
            .start(0, self.bug.as_deref())
            .map_err(|problem| self.error("connect", 0, &problem))
    }

    fn describe(&mut self) -> Result<Vec<TestInfo>, HostError> {
        self.ensure_running()?;
        self.sched.set(None);
        self.db_sched.set(None);
        let id = self.alloc_id();
        let reply = self.exchange(
            id,
            &Request::Describe,
            self.call_timeout,
            Some(CALL_TIMEOUT_ENV),
        )?;
        match &reply.outcome {
            ReplyOutcome::Result(raw) => decode_describe_result(raw)
                .map(|r| r.tests)
                .map_err(|e| self.fault("describe", id, &e.to_string(), false)),
            ReplyOutcome::Failed(e) => Err(self.host_error("describe", id, &reply, e)),
            ReplyOutcome::Plain | ReplyOutcome::Pending => {
                Err(self.fault("describe", id, "the reply has no result", false))
            }
        }
    }

    /// Makes the recordDir absolute from the current directory, so it's the same path tear
    /// clears and the host writes, and empties it for the trial.
    fn prepare_record_dir(&mut self) -> Result<(), HostError> {
        let Some(dir) = self.record_dir.clone() else {
            return Ok(());
        };
        let dir = if dir.is_absolute() {
            dir
        } else {
            std::env::current_dir()
                .map_err(|e| self.error("open", 1, &format!("the current directory: {e}")))?
                .join(dir)
        };
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).map_err(|e| {
            self.error(
                "open",
                1,
                &format!("record directory {}: {e}", dir.display()),
            )
        })?;
        let dir = std::fs::canonicalize(&dir).map_err(|e| {
            self.error(
                "open",
                1,
                &format!("record directory {}: {e}", dir.display()),
            )
        })?;
        // Keep the native canonical path in `self.record_dir` so repeated trial clears
        // (`remove_dir_all` / `create_dir_all`) always hit the exact same filesystem object,
        // even under Windows trailing-dot directories.
        self.record_dir = Some(dir);
        Ok(())
    }

    fn open(
        &mut self,
        test: &str,
        seed: u64,
        bug: Option<&str>,
        services: &[String],
    ) -> Result<Opened, HostError> {
        self.sched.reset();
        self.db_sched.reset();
        self.next_id = 1;
        self.now_ns = EPOCH_NS;
        self.bug = bug.map(str::to_owned);
        self.service_steps.clear();
        self.prepare_record_dir()?;
        let urls = self
            .link
            .prepare_services(services)
            .map_err(|problem| self.error("open", 1, &problem))?;
        let mut urls_all = urls.clone();
        urls_all.extend(self.services.clone());
        self.link
            .start(seed, self.bug.as_deref())
            .map_err(|problem| self.error("open", 1, &problem))?;
        // A process that is already running has its server warm; only a fresh one pays startup.
        // A host that dialed in is connected before its first trial, so count that open too.
        // Read freshness after start: start may stop a warm host and spawn a cold one (a
        // planted bug whose environment variable changed).
        let fresh = self.first_open || self.link.is_fresh_spawn();
        self.link.sync_trial(seed, self.now_ns);
        let id = self.alloc_id();
        let req = Request::Open {
            seed,
            now_ns: self.now_ns,
            nodes: vec![HOST_NODE.to_owned()],
            urls: urls_all.clone(),
            data_dir: self.data_dir.to_string_lossy().into_owned(),
            shared_dir: None,
            record_dir: self.record_dir.as_deref().map(host_record_dir_value),
            test: Some(test.to_owned()),
            bug: self.bug.clone(),
            restart: false,
        };
        let open_timeout = if fresh {
            self.first_open_timeout
        } else {
            self.open_timeout
        };
        let open_env = fresh.then_some(OPEN_TIMEOUT_ENV);
        let reply = match self.exchange(id, &req, open_timeout, open_env) {
            Ok(reply) => reply,
            Err(first) => {
                let restarted = self
                    .link
                    .restart(seed, self.bug.as_deref())
                    .map_err(|problem| self.error("open", id, &problem))?;
                if !restarted {
                    return Err(first);
                }
                // restart reached a brand-new host, whose startup counts against this open.
                self.exchange(id, &req, self.first_open_timeout, Some(OPEN_TIMEOUT_ENV))?
            }
        };
        if let ReplyOutcome::Failed(e) = &reply.outcome {
            return Err(self.host_error("open", id, &reply, e));
        }
        let now_ns = self.reply_now(&reply);
        let opened = Opened {
            caps: HostCaps { schedules: true },
            state: opt_value(&reply.state),
            events: reply.events.clone(),
            log: self.logs(),
            now_ns: Some(now_ns),
            labels: reply.labels.clone(),
        };
        self.sched.reset();
        self.db_sched.reset();
        self.first_open = false;
        self.link
            .opened(self.call_timeout)
            .map_err(|problem| self.error("open", id, &problem))?;
        Ok(opened)
    }

    fn choices(&mut self, now_ns: u64, calls: Vec<OpenCall>) -> Result<ChoicesReply, HostError> {
        self.now_ns = self.now_ns.max(now_ns);
        self.link.sync_clock(self.now_ns);
        self.sched.set(None);
        self.db_sched.set(None);
        let id = self.alloc_id();
        let req = Request::Choices { now_ns, calls };
        let reply = self.exchange(id, &req, self.call_timeout, Some(CALL_TIMEOUT_ENV))?;
        match &reply.outcome {
            ReplyOutcome::Result(raw) => {
                let result = decode_choices_result(raw)
                    .map_err(|e| self.fault("choices", id, &e.to_string(), false))?;
                Ok(ChoicesReply {
                    choices: result.choices,
                    state: opt_value(&reply.state),
                    events: reply.events.clone(),
                    log: self.logs(),
                })
            }
            ReplyOutcome::Failed(e) => Err(self.host_error("choices", id, &reply, e)),
            ReplyOutcome::Plain | ReplyOutcome::Pending => {
                Err(self.fault("choices", id, "the reply has no result", false))
            }
        }
    }

    fn act(&mut self, action: &Value, schedules: StepSchedules) -> Result<Acted, HostError> {
        self.link.sync_clock(self.now_ns);
        self.sched.set(schedules.runtime);
        self.db_sched.set(schedules.db);
        let id = self.alloc_id();
        let action = raw(action).map_err(|e| self.error("act", id, &e.to_string()))?;
        let req = Request::Act {
            node: HOST_NODE.to_owned(),
            now_ns: self.now_ns,
            action,
            schedules: self.schedules(),
        };
        let reply = self.exchange(id, &req, self.call_timeout, Some(CALL_TIMEOUT_ENV))?;
        let log = self.logs();
        match &reply.outcome {
            ReplyOutcome::Result(raw) => Ok(Acted {
                result: value(raw).map_err(|e| self.fault("act", id, &e, false))?,
                commands: reply.commands.clone(),
                state: opt_value(&reply.state),
                events: reply.events.clone(),
                log,
            }),
            ReplyOutcome::Plain => Ok(Acted {
                result: Value::Null,
                commands: reply.commands.clone(),
                state: opt_value(&reply.state),
                events: reply.events.clone(),
                log,
            }),
            ReplyOutcome::Failed(e) => Err(self.host_error("act", id, &reply, e)),
            ReplyOutcome::Pending => Err(self.fault(
                "act",
                id,
                "a single-node host's act finishes before it replies",
                false,
            )),
        }
    }

    fn round(
        &mut self,
        actions: &[Value],
        schedules: StepSchedules,
    ) -> Result<RoundReply, HostError> {
        if actions.is_empty() {
            return Ok(RoundReply {
                results: Vec::new(),
                commands: Vec::new(),
                state: None,
                events: Vec::new(),
                log: None,
            });
        }
        self.link.sync_clock(self.now_ns);
        let calls = u32::try_from(actions.len()).unwrap_or(u32::MAX);
        let round_schedules = if actions.len() == 1 {
            schedules
        } else {
            StepSchedules {
                platform: schedules.platform.map(|s| s.with_calls(calls)),
                runtime: Some(
                    schedules
                        .runtime
                        .unwrap_or_else(Schedule::default_order)
                        .with_calls(calls),
                ),
                db: Some(
                    schedules
                        .db
                        .unwrap_or_else(Schedule::default_order)
                        .with_calls(calls),
                ),
            }
        };
        self.sched.set(round_schedules.runtime);
        self.db_sched.set(round_schedules.db);
        let first = self.next_id;
        let mut index = HashMap::with_capacity(actions.len());
        let mut frames = Vec::new();
        for (i, action) in actions.iter().enumerate() {
            let id = self.alloc_id();
            index.insert(id, i);
            let action = raw(action).map_err(|e| self.error("round", id, &e.to_string()))?;
            let req = Request::Act {
                node: HOST_NODE.to_owned(),
                now_ns: self.now_ns,
                action,
                schedules: if i == 0 {
                    self.schedules()
                } else {
                    StepSchedules::default()
                },
            };
            frames.extend(self.encode(id, &req)?);
        }
        self.link.set_write_timeout(self.call_timeout);
        self.link
            .send_round(frames)
            .map_err(|problem| self.error("round", first, &problem))?;
        let deadline = Instant::now() + self.call_timeout;
        let mut results: Vec<Option<Result<Value, FailureWire>>> = vec![None; actions.len()];
        let mut commands: Vec<Vec<tear_protocol::Command>> = vec![Vec::new(); actions.len()];
        let mut state = None;
        let mut events: Vec<Event> = Vec::new();
        let mut problem: Option<HostError> = None;
        let mut left = actions.len();
        while left > 0 {
            let wait = deadline.saturating_duration_since(Instant::now());
            let reply = self.recv_reply("round", first, wait, Some(CALL_TIMEOUT_ENV), true)?;
            let Some(&i) = index.get(&reply.id) else {
                return Err(self.fault(
                    "round",
                    reply.id,
                    &format!("unexpected reply id {}", reply.id),
                    true,
                ));
            };
            if results[i].is_some() {
                return Err(self.fault(
                    "round",
                    reply.id,
                    &format!("a second reply for act {i}"),
                    true,
                ));
            }
            if let Some(s) = opt_value(&reply.state) {
                state = Some(s);
            }
            commands[i].clone_from(&reply.commands);
            events.extend(reply.events.clone());
            match &reply.outcome {
                ReplyOutcome::Result(raw) => {
                    results[i] = Some(Ok(
                        value(raw).map_err(|e| self.fault("round", reply.id, &e, false))?
                    ));
                }
                ReplyOutcome::Plain => results[i] = Some(Ok(Value::Null)),
                ReplyOutcome::Pending => {
                    problem.get_or_insert_with(|| {
                        self.error("round", reply.id, "a round's act replied pending")
                    });
                    results[i] = Some(Ok(Value::Null));
                }
                ReplyOutcome::Failed(e) => {
                    if let (ErrorKind::Assert, Some(failure)) = (e.kind, &e.failure) {
                        results[i] = Some(Err(failure.clone()));
                    } else {
                        problem
                            .get_or_insert_with(|| self.host_error("round", reply.id, &reply, e));
                        results[i] = Some(Ok(Value::Null));
                    }
                }
            }
            left -= 1;
        }
        if let Some(err) = problem {
            return Err(err);
        }
        Ok(RoundReply {
            results: results
                .into_iter()
                .map(|r| r.expect("every act of the round replied"))
                .collect(),
            commands: commands.into_iter().flatten().collect(),
            state,
            events,
            log: self.logs(),
        })
    }

    fn turn(&mut self, schedules: StepSchedules) -> Result<Idle, HostError> {
        self.link.sync_clock(self.now_ns);
        self.sched.set(schedules.runtime);
        self.db_sched.set(schedules.db);
        let id = self.alloc_id();
        let req = Request::Turn {
            node: HOST_NODE.to_owned(),
            now_ns: self.now_ns,
            body: TurnBody::Timers,
            schedules: self.schedules(),
        };
        let reply = self
            .exchange(id, &req, self.call_timeout, Some(CALL_TIMEOUT_ENV))
            .map_err(|e| e.with_log(self.logs()))?;
        if let ReplyOutcome::Failed(e) = &reply.outcome {
            return Err(self.host_error("turn", id, &reply, e));
        }
        let calls = self
            .link
            .service_calls()
            .map_err(|problem| self.error("turn", id, &problem))?;
        Ok(Idle {
            events: reply.events.clone(),
            snapshot: None,
            state: opt_value(&reply.state),
            calls,
            log: self.logs(),
            now_ns: Some(self.reply_now(&reply)),
        })
    }

    fn settle(&mut self) -> Result<Idle, HostError> {
        self.link.sync_clock(self.now_ns);
        self.sched.set(None);
        self.db_sched.set(None);
        let id = self.alloc_id();
        let req = Request::Settle {
            node: HOST_NODE.to_owned(),
            now_ns: self.now_ns,
        };
        let reply = self
            .exchange(id, &req, self.call_timeout, Some(CALL_TIMEOUT_ENV))
            .map_err(|e| e.with_log(self.logs()))?;
        let snapshot = match &reply.outcome {
            ReplyOutcome::Result(raw) => {
                Some(value(raw).map_err(|e| self.fault("settle", id, &e, false))?)
            }
            ReplyOutcome::Failed(e) => {
                return Err(self.host_error("settle", id, &reply, e));
            }
            ReplyOutcome::Plain | ReplyOutcome::Pending => None,
        };
        let calls = self
            .link
            .service_calls()
            .map_err(|problem| self.error("settle", id, &problem))?;
        Ok(Idle {
            events: reply.events.clone(),
            snapshot,
            state: opt_value(&reply.state),
            calls,
            log: self.logs(),
            now_ns: Some(self.reply_now(&reply)),
        })
    }

    fn reply(&mut self, now_ns: u64, calls: Vec<OpenCall>) -> Result<Idle, HostError> {
        self.now_ns = self.now_ns.max(now_ns);
        self.link.sync_clock(self.now_ns);
        self.sched.set(None);
        self.db_sched.set(None);
        let id = self.alloc_id();
        let req = Request::Reply {
            node: HOST_NODE.to_owned(),
            now_ns,
            calls,
        };
        let reply = self.exchange(id, &req, self.call_timeout, Some(CALL_TIMEOUT_ENV))?;
        match &reply.outcome {
            ReplyOutcome::Plain => {
                let calls = self
                    .link
                    .service_calls()
                    .map_err(|problem| self.error("reply", id, &problem))?;
                Ok(Idle {
                    events: reply.events.clone(),
                    state: opt_value(&reply.state),
                    calls,
                    log: self.logs(),
                    now_ns: Some(self.reply_now(&reply)),
                    ..Idle::default()
                })
            }
            ReplyOutcome::Failed(e) => Err(self.host_error("reply", id, &reply, e)),
            ReplyOutcome::Result(_) | ReplyOutcome::Pending => Err(self.fault(
                "reply",
                id,
                "a reply hook replies plain, with its state",
                false,
            )),
        }
    }

    fn check(&mut self, now_ns: u64, calls: Vec<OpenCall>) -> Result<Checked, HostError> {
        self.now_ns = self.now_ns.max(now_ns);
        self.link.sync_clock(self.now_ns);
        self.sched.set(None);
        self.db_sched.set(None);
        let id = self.alloc_id();
        let req = Request::Check { now_ns, calls };
        let reply = self.exchange(id, &req, self.call_timeout, Some(CALL_TIMEOUT_ENV))?;
        match &reply.outcome {
            ReplyOutcome::Plain => Ok(Checked {
                failures: Vec::new(),
                state: opt_value(&reply.state),
                events: reply.events.clone(),
                log: self.logs(),
                labels: reply.labels.clone(),
            }),
            ReplyOutcome::Failed(e) if e.kind == ErrorKind::Assert => match &e.failure {
                Some(failure) => Ok(Checked {
                    failures: vec![failure.clone()],
                    state: opt_value(&reply.state),
                    events: reply.events.clone(),
                    log: self.logs(),
                    labels: Vec::new(),
                }),
                None => Err(self.fault("check", id, "an assert error carries its failure", false)),
            },
            ReplyOutcome::Failed(e) => Err(self.host_error("check", id, &reply, e)),
            ReplyOutcome::Result(_) | ReplyOutcome::Pending => Err(self.fault(
                "check",
                id,
                "a passed check replies plain, with its state",
                false,
            )),
        }
    }

    fn close(&mut self) -> Result<(), String> {
        if !self.link.running() {
            return self.link.finish();
        }
        self.sched.set(None);
        self.db_sched.set(None);
        let id = self.alloc_id();
        let mut reply = match self.exchange(
            id,
            &Request::Close,
            self.call_timeout,
            Some(CALL_TIMEOUT_ENV),
        ) {
            Ok(reply) => match &reply.outcome {
                ReplyOutcome::Failed(e) => Err(self.host_error("close", id, &reply, e).message()),
                _ => Ok(()),
            },
            Err(e) => Err(e.message()),
        };
        if reply.is_ok() && self.link.pending() {
            reply = Err("close: the host sent a frame after its close reply".to_owned());
        }
        if reply.is_err() {
            // A host that couldn't close cleanly, or is out of step, doesn't carry another trial.
            self.link.fault(true);
        }
        let finished = self
            .link
            .finish()
            .map_err(|problem| format!("close: {problem}"));
        reply.and(finished)
    }
}

impl<L: HostLink> HostAdapter for LinkHost<L> {
    fn answer(&mut self, need: Need) -> Reply {
        match need {
            Need::Describe => Reply::Described(self.describe()),
            Need::Open {
                test,
                seed,
                bug,
                services,
            } => Reply::Opened(self.open(&test, seed, bug.as_deref(), &services)),
            Need::Choices { now_ns, calls } => Reply::Choices(self.choices(now_ns, calls)),
            Need::Act { action, schedules } => Reply::Acted(self.act(&action, schedules)),
            Need::Round { actions, schedules } => Reply::Rounded(self.round(&actions, schedules)),
            Need::ServiceReply {
                service,
                call,
                part,
            } => {
                self.service_steps.push(ServiceStepRecord {
                    call: call.clone(),
                    service: service.clone(),
                    method: String::new(),
                    path: String::new(),
                    part: part.clone(),
                });
                if let Some(last) = self.service_steps.last_mut() {
                    if let Ok(calls) = self.link.service_calls() {
                        if let Some(request) = calls.iter().find(|c| c.id == call) {
                            last.method.clone_from(&request.method);
                            last.path.clone_from(&request.path);
                        }
                    }
                }
                Reply::ServiceReplied(
                    self.link
                        .service_step(&call, &part)
                        .map_err(|problem| format!("service reply {service}/{call}: {problem}")),
                )
            }
            Need::Advance { .. } => Reply::Advanced(Ok(Idle {
                now_ns: Some(self.now_ns),
                ..Idle::default()
            })),
            Need::Turn { schedules } => Reply::Turned(self.turn(schedules)),
            Need::Settle => Reply::Settled(self.settle()),
            Need::Reply { now_ns, calls } => Reply::Replied(self.reply(now_ns, calls)),
            Need::Check { now_ns, calls } => Reply::Checked(self.check(now_ns, calls)),
            Need::Close => Reply::Done(self.close()),
        }
    }
}

impl LinkHost<ProcessLink> {
    /// Names the environment variable that carries the planted bug's name to the process.
    pub fn with_bug_env(mut self, env_var: impl Into<String>) -> Self {
        self.link_mut().bug_env_var = Some(env_var.into());
        self
    }
}

impl LinkHost<SocketLink> {
    /// Listens at path (replacing a stale socket file) for a host to dial in.
    #[cfg(unix)]
    pub fn listen(path: impl AsRef<Path>) -> std::io::Result<Self> {
        Ok(Self::new(SocketLink::listen(path)?))
    }

    /// Listens on a loopback TCP address for a host to dial in (port 0 for an ephemeral one).
    pub fn listen_addr(addr: std::net::SocketAddr) -> std::io::Result<Self> {
        Ok(Self::new(SocketLink::listen_addr(addr)?))
    }

    /// Listens on what a `--listen` value names: a loopback TCP address or a Unix socket path.
    pub fn listen_on(target: &str) -> Result<Self, String> {
        Ok(Self::new(SocketLink::listen_on(target)?))
    }
}

/// A host that reads nothing for 400 ms, answers the first request it is sent (a trial's open),
/// then never reads again.
#[cfg(all(test, unix))]
pub(crate) fn late_host() -> HostCommand {
    let reply = tear_protocol::encode_reply(&WireReply::quiet(1)).expect("the reply encodes");
    HostCommand::new("sh")
        .arg("-c")
        .arg(r#"sleep 0.4; head -n 1 <&3 >/dev/null; printf %s "$1" >&4; exec sleep 30"#)
        .arg("sh")
        .arg(String::from_utf8(reply).expect("the reply is JSON"))
        .ring2_only()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_round_keeps_the_last_state_and_both_streams_in_reply_order() {
        use tear_protocol::ScheduleDecision;

        struct Scripted {
            replies: std::collections::VecDeque<Vec<u8>>,
        }

        impl Scripted {
            fn state(n: u64) -> Option<Box<RawValue>> {
                Some(serde_json::value::to_raw_value(&serde_json::json!({ "n": n })).unwrap())
            }
        }

        impl HostLink for Scripted {
            fn start(&mut self, _seed: u64, _bug: Option<&str>) -> Result<(), String> {
                Ok(())
            }

            fn send(&mut self, frame: &[u8]) -> Result<(), String> {
                let (id, _) = tear_protocol::decode_request(frame, Limits::default())
                    .map_err(|e| e.to_string())?;
                let mut reply = WireReply::quiet(id);
                reply.state = Self::state(0);
                self.replies
                    .push_back(tear_protocol::encode_reply(&reply).map_err(|e| e.to_string())?);
                Ok(())
            }

            fn send_round(&mut self, frames: Vec<Vec<u8>>) -> Result<(), String> {
                let ids: Vec<u64> = frames
                    .iter()
                    .map(|frame| {
                        tear_protocol::decode_request(frame, Limits::default())
                            .map(|(id, _)| id)
                            .map_err(|e| e.to_string())
                    })
                    .collect::<Result<_, _>>()?;
                for (id, n) in ids.into_iter().rev().zip([2, 1]) {
                    let mut reply = WireReply::quiet(id);
                    reply.outcome =
                        ReplyOutcome::Result(serde_json::value::to_raw_value(&n).unwrap());
                    reply.state = Self::state(u64::from(n));
                    reply.decisions.runtime.decisions.push(ScheduleDecision {
                        pick: n - 1,
                        runnable: vec!["r1".into(), "r2".into()],
                    });
                    reply.decisions.runtime.forced = u64::from(n);
                    if n == 2 {
                        reply
                            .decisions
                            .db
                            .labels
                            .insert("d1".into(), "query".into());
                    } else {
                        reply.decisions.db.decisions.push(ScheduleDecision {
                            pick: 1,
                            runnable: vec!["d1".into(), "d2".into()],
                        });
                    }
                    self.replies
                        .push_back(tear_protocol::encode_reply(&reply).map_err(|e| e.to_string())?);
                }
                Ok(())
            }

            fn recv(&mut self, _timeout: Duration) -> Result<Vec<u8>, String> {
                self.replies
                    .pop_front()
                    .ok_or_else(|| "no reply".to_owned())
            }
        }

        let mut host: LinkHost<Scripted> = LinkHost::new(Scripted {
            replies: std::collections::VecDeque::new(),
        });
        host.open("t", 1, None, &[]).expect("opens");
        let round = host
            .round(
                &[serde_json::json!(1), serde_json::json!(2)],
                StepSchedules::default(),
            )
            .expect("the round replies");
        assert_eq!(
            round.state,
            Some(serde_json::json!({ "n": 1 })),
            "the state after every reply, not the first reply's"
        );
        assert_eq!(
            round
                .results
                .into_iter()
                .map(Result::unwrap)
                .collect::<Vec<_>>(),
            [serde_json::json!(1), serde_json::json!(2)],
            "results stay in request order"
        );
        let logs = round.log.expect("both replies contributed decisions");
        let runtime = logs.runtime.unwrap();
        let db = logs.db.unwrap();
        assert_eq!(runtime.forced, 3);
        assert_eq!(
            runtime
                .decisions
                .iter()
                .map(ScheduleDecision::ran)
                .collect::<Vec<_>>(),
            ["r2", "r1"]
        );
        assert_eq!(db.labels, BTreeMap::from([("d1".into(), "query".into())]));
        assert_eq!(db.decisions.len(), 1);
        assert_eq!(db.decisions[0].ran(), "d2");
    }

    /// A link that answers every request with a quiet reply, keeping the recordDir each open
    /// sent, and the write timeout and reply timeout of every request.
    struct Quiet {
        replies: std::collections::VecDeque<Vec<u8>>,
        record_dirs: Vec<Option<String>>,
        write_timeout: Duration,
        write_timeouts: Vec<Duration>,
        reply_timeouts: Vec<Duration>,
    }

    impl Quiet {
        fn new() -> Self {
            Self {
                replies: std::collections::VecDeque::new(),
                record_dirs: Vec::new(),
                write_timeout: Duration::ZERO,
                write_timeouts: Vec::new(),
                reply_timeouts: Vec::new(),
            }
        }
    }

    /// A path as the host sees it: canonical, without Windows' verbatim prefix when equivalent.
    fn host_path(path: impl AsRef<Path>) -> String {
        let path = std::fs::canonicalize(path).unwrap();
        host_record_dir_value(&path)
    }

    impl HostLink for Quiet {
        fn start(&mut self, _seed: u64, _bug: Option<&str>) -> Result<(), String> {
            Ok(())
        }

        fn send(&mut self, frame: &[u8]) -> Result<(), String> {
            let (id, request) = tear_protocol::decode_request(frame, Limits::default())
                .map_err(|e| e.to_string())?;
            if let Request::Open { record_dir, .. } = request {
                self.record_dirs.push(record_dir);
            }
            self.write_timeouts.push(self.write_timeout);
            self.replies.push_back(
                tear_protocol::encode_reply(&WireReply::quiet(id)).map_err(|e| e.to_string())?,
            );
            Ok(())
        }

        fn set_write_timeout(&mut self, timeout: Duration) {
            self.write_timeout = timeout;
        }

        fn recv(&mut self, timeout: Duration) -> Result<Vec<u8>, String> {
            self.reply_timeouts.push(timeout);
            self.replies
                .pop_front()
                .ok_or_else(|| "no reply".to_owned())
        }
    }

    #[test]
    fn every_request_is_sent_with_the_timeout_its_reply_gets() {
        let first_open = Duration::from_secs(3);
        let open = Duration::from_secs(2);
        let call = Duration::from_secs(1);
        let mut host = LinkHost::<Quiet>::new(Quiet::new())
            .with_call_timeout(call)
            .with_open_timeout(open)
            .with_first_open_timeout(first_open);
        let act = serde_json::json!(1);
        host.describe()
            .expect_err("a quiet reply describes nothing");
        host.open("t", 1, None, &[]).expect("opens");
        host.round(&[act.clone(), act.clone()], StepSchedules::default())
            .expect("the round replies");
        host.close().expect("closes");
        host.open("t", 2, None, &[]).expect("opens again");
        host.act(&act, StepSchedules::default()).expect("acts");
        assert_eq!(
            host.link().write_timeouts,
            [call, first_open, call, call, call, open, call],
            "describe, a first open, a round of two, close, a warm open and an act"
        );
    }

    #[test]
    fn a_timeout_above_the_maximum_is_clamped() {
        let mut host = LinkHost::<Quiet>::new(Quiet::new())
            .with_call_timeout(Duration::MAX)
            .with_open_timeout(Duration::MAX)
            .with_first_open_timeout(Duration::MAX);
        host.open("t", 1, None, &[]).expect("opens");
        host.open("t", 2, None, &[]).expect("opens again");
        host.close().expect("closes");
        assert_eq!(host.link().write_timeouts, [MAX_CALL_TIMEOUT; 3]);
        assert_eq!(host.link().reply_timeouts, [MAX_CALL_TIMEOUT; 3]);
    }

    /// More than a pipe or a Unix socket holds: writing it takes a host that reads.
    #[cfg(unix)]
    const BIG: usize = 768 * 1024;

    /// A host that is still starting gets the first-open timeout to read its open, however short
    /// a call's is. A call after it gets the call timeout again. `replace` ends the first
    /// trial's host, a [`late_host`] like the one that follows it.
    #[cfg(unix)]
    fn assert_a_cold_open_outlasts_a_call<L: HostLink>(
        host: LinkHost<L>,
        replace: impl FnOnce(&mut L),
    ) {
        let mut host = host
            .with_call_timeout(Duration::from_millis(100))
            .with_first_open_timeout(Duration::from_secs(30));
        host.open("t", 1, None, &[]).expect("the first trial opens");
        replace(host.link_mut());
        host.data_dir = "x".repeat(BIG).into();
        host.open("t", 2, None, &[])
            .expect("a cold host may take longer than a call to read its open");
        let started = Instant::now();
        let action = serde_json::json!("x".repeat(BIG));
        let Err(err) = host.act(&action, StepSchedules::default()) else {
            panic!("the host stopped reading");
        };
        let problem = err.message();
        assert!(problem.contains("no write for 0.1s"), "{problem}");
        assert!(started.elapsed() < Duration::from_secs(10), "{problem}");
    }

    /// A warm host that stopped reading is given up on after the open timeout, however long a
    /// call's is, and its replacement opens the trial.
    #[cfg(unix)]
    fn assert_a_warm_open_gives_up_before_a_call<L: HostLink>(
        host: LinkHost<L>,
        between: impl FnOnce(&mut L),
    ) {
        let call = Duration::from_secs(10);
        let mut host = host
            .with_call_timeout(call)
            .with_open_timeout(Duration::from_millis(100))
            .with_first_open_timeout(Duration::from_secs(30));
        host.open("t", 1, None, &[]).expect("the first trial opens");
        between(host.link_mut());
        host.data_dir = "x".repeat(BIG).into();
        let started = Instant::now();
        host.open("t", 2, None, &[]).expect("a fresh host opens it");
        let waited = started.elapsed();
        assert!(waited < call, "the open waited {waited:?}");
    }

    #[cfg(unix)]
    #[test]
    fn a_cold_process_gets_the_first_open_timeout_to_read_its_open() {
        assert_a_cold_open_outlasts_a_call(
            LinkHost::<ProcessLink>::new(late_host()),
            ProcessLink::retire,
        );
    }

    #[cfg(unix)]
    #[test]
    fn a_warm_process_gets_the_open_timeout_to_read_its_open() {
        assert_a_warm_open_gives_up_before_a_call(
            LinkHost::<ProcessLink>::new(late_host()),
            |_| {},
        );
    }

    /// A [`late_host`] that dials `link`, and the connection it leaves open.
    #[cfg(unix)]
    fn dial_late(link: &SocketLink) -> JoinHandle<std::os::unix::net::UnixStream> {
        use std::io::Write;
        let path = link.path().expect("a Unix listener").to_path_buf();
        let hello = tear_protocol::Hello::host("main").with_token(link.token());
        thread::spawn(move || {
            let mut stream = std::os::unix::net::UnixStream::connect(path).expect("dials");
            stream
                .write_all(&tear_protocol::encode_hello(&hello))
                .expect("says hello");
            thread::sleep(Duration::from_millis(400));
            let mut open = Vec::new();
            BufReader::new(&stream)
                .read_until(b'\n', &mut open)
                .expect("reads its open");
            let reply = tear_protocol::encode_reply(&WireReply::quiet(1)).expect("encodes");
            stream.write_all(&reply).expect("answers it");
            stream
        })
    }

    /// The first host hangs up after its trial, so its replacement dials in cold.
    #[cfg(unix)]
    #[test]
    fn a_cold_socket_host_gets_the_first_open_timeout_to_read_its_open() {
        let dir = tempfile::tempdir().unwrap();
        let host = LinkHost::listen(dir.path().join("host.sock")).unwrap();
        let first = dial_late(host.link());
        let mut second = None;
        assert_a_cold_open_outlasts_a_call(host, |link| {
            drop(first.join().unwrap());
            second = Some(dial_late(link));
        });
        drop(second.map(JoinHandle::join));
    }

    #[cfg(unix)]
    #[test]
    fn a_warm_socket_host_gets_the_open_timeout_to_read_its_open() {
        let dir = tempfile::tempdir().unwrap();
        let host = LinkHost::listen(dir.path().join("host.sock")).unwrap();
        let first = dial_late(host.link());
        let mut hosts = Vec::new();
        assert_a_warm_open_gives_up_before_a_call(host, |link| {
            hosts.push(first);
            hosts.push(dial_late(link));
        });
        for host in hosts {
            drop(host.join().unwrap());
        }
    }

    #[test]
    fn capture_includes_invalid_replies_and_restores_its_parent_on_unwind() {
        let malformed = b"{not-json}\r\n";
        let wrong_id = tear_protocol::encode_reply(&WireReply::quiet(7)).unwrap();
        let mut link = Quiet::new();
        link.replies.push_back(malformed.to_vec());
        link.replies.push_back(wrong_id.clone());
        let mut host = LinkHost::<Quiet>::new(link);
        let ((), hashes) = capture_wire_hashes(true, || {
            assert!(host
                .recv_reply("close", 1, Duration::ZERO, None, false)
                .is_err());
            let inner = std::panic::catch_unwind(|| {
                capture_wire_hashes(false, || panic!("abort nested replay"))
            });
            assert!(inner.is_err());
            let error = host
                .exchange(1, &Request::Close, Duration::ZERO, None)
                .unwrap_err();
            assert!(error.message().contains("unexpected reply id 7"));
        });
        assert_eq!(
            hashes,
            [wire_reply_hash(malformed), wire_reply_hash(&wrong_id)]
        );
    }

    #[test]
    fn a_failed_turn_still_reports_its_schedule_logs() {
        let mut reply = WireReply::quiet(1);
        reply.outcome = ReplyOutcome::Failed(ReplyError {
            kind: ErrorKind::Defect,
            message: "turn failed".into(),
            stack: None,
            phase: None,
            failure: None,
        });
        reply.decisions.runtime.forced = 1;
        reply
            .decisions
            .db
            .labels
            .insert("task".into(), "query".into());
        let expected = reply.decisions.clone();
        let mut link = Quiet::new();
        link.replies
            .push_back(tear_protocol::encode_reply(&reply).unwrap());
        let mut host = LinkHost::<Quiet>::new(link);
        let Err(failed) = host.turn(StepSchedules::default()) else {
            panic!("the turn should fail");
        };
        let logs = failed.log.unwrap();
        assert_eq!(logs.runtime, Some(expected.runtime));
        assert_eq!(logs.db, Some(expected.db));
    }

    #[test]
    fn open_sends_the_record_dir_and_starts_a_fresh_recording() {
        let tmp = tempfile::tempdir().unwrap();
        let dir = tmp.path().join("rec/host");
        let mut host: LinkHost<Quiet> = LinkHost::new(Quiet::new());
        std::fs::create_dir_all(&dir).unwrap();
        std::fs::write(dir.join("stale.png"), "old").unwrap();
        host.set_record_dir(Some(&dir));
        host.open("t", 1, None, &[]).expect("opens");
        assert!(
            !dir.join("stale.png").exists(),
            "a stale recording is cleared"
        );
        assert!(dir.is_dir(), "the record directory is ready for the host");
        std::fs::write(dir.join("kept.png"), "new").unwrap();
        host.open("t", 2, None, &[]).expect("opens again");
        assert!(
            !dir.join("kept.png").exists(),
            "every trial starts with an empty recording"
        );
        let wanted = Some(host_path(&dir));
        assert_eq!(host.link().record_dirs, [wanted.clone(), wanted]);
    }

    #[test]
    fn a_relative_record_dir_is_resolved_before_the_host_sees_it() {
        let cwd = std::env::current_dir().unwrap();
        let tmp = tempfile::Builder::new()
            .prefix(".tear-record-dir-")
            .tempdir_in(&cwd)
            .unwrap();
        let rel = tmp.path().strip_prefix(&cwd).unwrap().join("rec/host");
        let mut host: LinkHost<Quiet> = LinkHost::new(Quiet::new());
        host.set_record_dir(Some(&rel));
        host.open("t", 1, None, &[]).expect("opens");
        let wanted = cwd.join(&rel);
        assert_eq!(
            host.link().record_dirs,
            [Some(host_path(&wanted))],
            "the host is told the directory tear made, not the relative path"
        );
        assert!(wanted.is_dir(), "that directory was made for the host");
    }

    #[test]
    fn strip_windows_verbatim_prefix_handles_drive_unc_and_malformed_roots() {
        for (input, expected) in [
            (r"\\?\C:\repo\rec\host", r"C:\repo\rec\host"),
            (r"\\?\c:\repo\rec\host", r"c:\repo\rec\host"),
            (r"\\?\UNC\srv\share\rec\host", r"\\srv\share\rec\host"),
            (r"\\?\unc\srv\share\rec\host", r"\\srv\share\rec\host"),
            (r"\\?\UNC\srv\share", r"\\srv\share"),
        ] {
            let out = strip_windows_verbatim_prefix(PathBuf::from(input));
            assert_eq!(out, PathBuf::from(expected), "input: {input:?}");
            assert_eq!(
                strip_windows_verbatim_prefix(out.clone()),
                out,
                "idempotent: {input:?}"
            );
        }
        for unchanged in [
            r"\\?\Volume{01234567-89ab-cdef-0123-456789abcdef}\rec",
            r"\\?\pipe\my-pipe",
            r"\\?\C:",
            r"\\?\UNC\",
            r"\\?\UNC\srv",
            r"\\?\UNC\.\pipe\test",
            r"\\?\UNC\?\C:\x",
            r"\\?\UNC\srv\/share",
            r"C:\repo\rec\host",
            "/tmp/rec/host",
        ] {
            assert_eq!(
                strip_windows_verbatim_prefix(PathBuf::from(unchanged)),
                PathBuf::from(unchanged),
                "should keep unchanged: {unchanged:?}"
            );
        }
    }

    #[cfg(windows)]
    #[test]
    fn open_keeps_trailing_dot_record_dir_verbatim_and_isolated_across_trials() {
        let target_dir = std::env::current_exe()
            .expect("current test exe")
            .parent()
            .expect("target dir")
            .to_path_buf();
        let base = tempfile::tempdir_in(target_dir).unwrap();
        let base_canon = std::fs::canonicalize(base.path()).unwrap();
        let plain_root = base_canon.join("demo");
        let dotted_root = base_canon.join("demo.");
        struct DottedCleanup(PathBuf);
        impl Drop for DottedCleanup {
            fn drop(&mut self) {
                let _ = std::fs::remove_dir_all(&self.0);
            }
        }
        let _cleanup = DottedCleanup(dotted_root.clone());

        let plain_host = plain_root.join("rec/host");
        let dotted_host = dotted_root.join("rec/host");
        std::fs::create_dir_all(&plain_host).unwrap();
        std::fs::create_dir_all(&dotted_host).unwrap();
        std::fs::write(plain_host.join("plain-keep.txt"), "sentinel").unwrap();
        std::fs::write(dotted_host.join("stale.png"), "old").unwrap();

        let mut host: LinkHost<Quiet> = LinkHost::new(Quiet::new());
        host.set_record_dir(Some(&dotted_host));
        host.open("t", 1, None, &[]).expect("first open");
        assert!(
            !dotted_host.join("stale.png").exists(),
            "stale file in demo.\\rec\\host is cleared"
        );
        assert!(
            plain_host.join("plain-keep.txt").is_file(),
            "first open must not touch sibling demo\\rec\\host"
        );

        std::fs::write(dotted_host.join("trial1.png"), "from trial 1").unwrap();
        host.open("t", 2, None, &[]).expect("second open (--twice)");
        assert!(
            !dotted_host.join("trial1.png").exists(),
            "second open clears demo.\\rec\\host"
        );
        assert!(
            plain_host.join("plain-keep.txt").is_file(),
            "second open must still never touch sibling demo\\rec\\host"
        );

        let expected_dotted = std::fs::canonicalize(&dotted_host)
            .unwrap()
            .to_string_lossy()
            .into_owned();
        assert!(
            expected_dotted.starts_with(r"\\?\"),
            "canonical dotted path should be verbatim: {expected_dotted}"
        );
        assert_eq!(
            host.link().record_dirs,
            [Some(expected_dotted.clone()), Some(expected_dotted)],
            "Open.record_dir must stay verbatim for trailing-dot directory"
        );

        // Ordinary path strips `\\?\` for Open.record_dir while clearing its own directory.
        let mut plain_link: LinkHost<Quiet> = LinkHost::new(Quiet::new());
        plain_link.set_record_dir(Some(&plain_host));
        plain_link.open("t", 1, None, &[]).expect("plain open");
        let sent_plain = plain_link.link().record_dirs[0].as_ref().unwrap();
        assert!(
            !sent_plain.starts_with(r"\\?\"),
            "ordinary Open.record_dir leaked verbatim prefix: {sent_plain}"
        );
        assert_eq!(
            sent_plain,
            &strip_windows_verbatim_prefix(std::fs::canonicalize(&plain_host).unwrap())
                .to_string_lossy()
        );
    }

    /// A link that answers open after a fixed delay, recording every deadline it was given.
    struct SlowStart {
        running: bool,
        fresh: bool,
        delay: Duration,
        timeouts: Vec<Duration>,
        replies: std::collections::VecDeque<Vec<u8>>,
    }

    impl HostLink for SlowStart {
        fn start(&mut self, _seed: u64, _bug: Option<&str>) -> Result<(), String> {
            self.fresh = !self.running;
            self.running = true;
            Ok(())
        }

        fn send(&mut self, frame: &[u8]) -> Result<(), String> {
            let (id, _) = tear_protocol::decode_request(frame, Limits::default())
                .map_err(|e| e.to_string())?;
            self.replies.push_back(
                tear_protocol::encode_reply(&WireReply::quiet(id)).map_err(|e| e.to_string())?,
            );
            Ok(())
        }

        fn recv(&mut self, timeout: Duration) -> Result<Vec<u8>, String> {
            self.timeouts.push(timeout);
            if timeout < self.delay {
                std::thread::sleep(timeout);
                return Err(format!(
                    "host timed out after {:.3}s",
                    timeout.as_secs_f64()
                ));
            }
            std::thread::sleep(self.delay);
            self.replies
                .pop_front()
                .ok_or_else(|| "no reply".to_owned())
        }

        fn running(&self) -> bool {
            self.running
        }

        fn is_fresh_spawn(&self) -> bool {
            self.fresh
        }
    }

    #[test]
    fn a_fresh_hosts_first_open_gets_the_longer_deadline() {
        let link = SlowStart {
            running: false,
            fresh: false,
            delay: Duration::from_millis(80),
            timeouts: Vec::new(),
            replies: std::collections::VecDeque::new(),
        };
        let mut host: LinkHost<SlowStart> = LinkHost::new(link)
            .with_open_timeout(Duration::from_millis(30))
            .with_first_open_timeout(Duration::from_millis(300));
        host.open("t", 1, None, &[])
            .expect("a fresh host's startup may take longer than a later open");
        host.open("t", 2, None, &[])
            .expect_err("a running host keeps the shorter deadline");
        assert_eq!(
            host.link().timeouts,
            [Duration::from_millis(300), Duration::from_millis(30)],
            "the deadlines are the fresh process's, then the warm one's"
        );
    }

    /// A link standing in for a process host: start reuses the running process unless the
    /// planted bug changed, and restart spawns a new one. A cold process takes `delay` before
    /// it answers.
    struct Cold {
        bug: Option<String>,
        running: bool,
        fresh: bool,
        /// The host exited before answering the next open (between trials).
        expired: bool,
        delay: Duration,
        timeouts: Vec<Duration>,
        replies: std::collections::VecDeque<Vec<u8>>,
    }

    impl Cold {
        fn new() -> Self {
            Self {
                bug: None,
                running: true,
                fresh: false,
                expired: false,
                delay: Duration::from_millis(80),
                timeouts: Vec::new(),
                replies: std::collections::VecDeque::new(),
            }
        }
    }

    impl HostLink for Cold {
        fn start(&mut self, _seed: u64, bug: Option<&str>) -> Result<(), String> {
            let bug = bug.map(str::to_owned);
            if self.running && self.bug == bug {
                self.fresh = false;
                return Ok(());
            }
            self.bug = bug;
            self.running = true;
            self.fresh = true;
            Ok(())
        }

        fn send(&mut self, frame: &[u8]) -> Result<(), String> {
            let (id, _) = tear_protocol::decode_request(frame, Limits::default())
                .map_err(|e| e.to_string())?;
            self.replies.push_back(
                tear_protocol::encode_reply(&WireReply::quiet(id)).map_err(|e| e.to_string())?,
            );
            Ok(())
        }

        fn recv(&mut self, timeout: Duration) -> Result<Vec<u8>, String> {
            self.timeouts.push(timeout);
            if self.expired {
                self.expired = false;
                self.running = false;
                return Err("host exited with exit status: 0 before replying".to_owned());
            }
            if timeout < self.delay {
                // The cold process is still starting when the deadline passes.
                return Err(format_timeout(timeout));
            }
            std::thread::sleep(self.delay);
            self.replies
                .pop_front()
                .ok_or_else(|| "no reply".to_owned())
        }

        fn restart(&mut self, seed: u64, bug: Option<&str>) -> Result<bool, String> {
            if self.running {
                return Ok(false);
            }
            self.start(seed, bug)?;
            Ok(true)
        }

        fn is_fresh_spawn(&self) -> bool {
            self.fresh
        }
    }

    #[test]
    fn an_open_after_a_respawn_gets_the_first_open_deadline() {
        let mut host: LinkHost<Cold> = LinkHost::new(Cold::new())
            .with_open_timeout(Duration::from_millis(30))
            .with_first_open_timeout(Duration::from_millis(300));
        host.open("t", 1, None, &[])
            .expect("the first trial's host answers");
        host.open("t", 2, Some("bug"), &[]).expect(
            "start spawned a cold process for the changed bug, which gets a first open's time",
        );
        assert_eq!(
            host.link().timeouts,
            [Duration::from_millis(300), Duration::from_millis(300)],
            "freshness is read after start, so a respawned process's open waits a first open's time"
        );
    }

    #[test]
    fn the_open_retried_after_a_restart_gets_the_first_open_deadline() {
        let mut host: LinkHost<Cold> = LinkHost::new(Cold::new())
            .with_open_timeout(Duration::from_millis(30))
            .with_first_open_timeout(Duration::from_millis(300));
        host.open("t", 1, None, &[])
            .expect("the first trial's host answers");
        host.link_mut().expired = true;
        host.open("t", 2, None, &[])
            .expect("the host that died between trials is restarted, and the new process gets a first open's time");
        assert_eq!(
            host.link().timeouts,
            [
                Duration::from_millis(300),
                Duration::from_millis(30),
                Duration::from_millis(300)
            ],
            "a warm host keeps the shorter deadline; the restarted process's retry gets the first-open one"
        );
    }

    /// A link over a real process: describe's start spawns it, and the open that follows
    /// reuses it. That open is still the process's first, so it keeps the first-open deadline.
    #[test]
    #[cfg(unix)]
    fn a_process_started_by_describe_keeps_the_first_open_deadline() {
        let mut link = ProcessLink::new(HostCommand::new("sleep").arg("10"));
        link.start(0, None).expect("describe starts the process");
        assert!(
            link.is_fresh_spawn(),
            "a process that just spawned hasn't opened yet"
        );
        link.start(1, None)
            .expect("open reuses the running process");
        assert!(
            link.is_fresh_spawn(),
            "a process started by describe still gets a first open's time"
        );
        link.opened(Duration::from_secs(1))
            .expect("its open answered");
        assert!(!link.is_fresh_spawn(), "after its open the process is warm");
        link.start(2, None).expect("the next trial reuses it");
        assert!(
            !link.is_fresh_spawn(),
            "a host that has opened keeps the shorter deadline"
        );
        link.retire();
        link.start(3, None).expect("a later trial starts it again");
        assert!(
            link.is_fresh_spawn(),
            "a process started again gets a first open's time"
        );
    }

    #[test]
    fn parse_call_timeout_ms_uses_override_or_safe_default() {
        assert_eq!(parse_call_timeout_ms(None), DEFAULT_CALL_TIMEOUT);
        assert_eq!(parse_call_timeout_ms(Some("")), DEFAULT_CALL_TIMEOUT);
        assert_eq!(parse_call_timeout_ms(Some("0")), DEFAULT_CALL_TIMEOUT);
        assert_eq!(parse_call_timeout_ms(Some("-50")), DEFAULT_CALL_TIMEOUT);
        assert_eq!(
            parse_call_timeout_ms(Some("not-a-number")),
            DEFAULT_CALL_TIMEOUT
        );
        assert_eq!(
            parse_call_timeout_ms(Some("250")),
            Duration::from_millis(250)
        );
        assert_eq!(
            parse_call_timeout_ms(Some(" 1500 ")),
            Duration::from_millis(1500)
        );
        assert_eq!(
            parse_call_timeout_ms(Some("999999999999")),
            MAX_CALL_TIMEOUT
        );
        assert_eq!(
            parse_call_timeout_ms(Some("99999999999999999999999999")),
            MAX_CALL_TIMEOUT
        );
    }

    #[test]
    fn timeout_hint_names_the_env_var() {
        assert_eq!(
            format_timeout(Duration::from_secs(10)),
            "host timed out after 10s"
        );
        assert_eq!(
            with_timeout_hint(
                format_timeout(Duration::from_secs(10)),
                Some(CALL_TIMEOUT_ENV)
            ),
            "host timed out after 10s (set TEAR_CALL_TIMEOUT_MS to raise it)"
        );
        assert_eq!(
            format_timeout(Duration::from_millis(250)),
            "host timed out after 0.250s"
        );
        assert_eq!(
            with_timeout_hint(
                format_timeout(Duration::from_secs(120)),
                Some(OPEN_TIMEOUT_ENV)
            ),
            "host timed out after 120s (set TEAR_OPEN_TIMEOUT_MS to raise it)"
        );
        assert_eq!(
            with_timeout_hint(format_timeout(Duration::from_secs(30)), None),
            "host timed out after 30s"
        );
        assert_eq!(
            with_timeout_hint("other error".to_owned(), Some(CALL_TIMEOUT_ENV)),
            "other error"
        );
    }

    #[test]
    fn format_write_timeout_preserves_small_positive_durations() {
        assert_eq!(format_write_timeout(Duration::ZERO), "0.0s");
        assert_eq!(format_write_timeout(Duration::from_nanos(1)), "1ns");
        assert_eq!(format_write_timeout(Duration::from_micros(500)), "500us");
        assert_eq!(format_write_timeout(Duration::from_millis(1)), "0.001s");
        assert_eq!(format_write_timeout(Duration::from_millis(20)), "0.020s");
        assert_eq!(format_write_timeout(Duration::from_millis(49)), "0.049s");
        assert_eq!(format_write_timeout(Duration::from_millis(100)), "0.1s");
        assert_eq!(format_write_timeout(MAX_CALL_TIMEOUT), "86400.0s");
    }

    #[test]
    fn parse_open_timeout_ms_uses_override_or_safe_default() {
        assert_eq!(parse_open_timeout_ms(None), DEFAULT_FIRST_OPEN_TIMEOUT);
        assert_eq!(parse_open_timeout_ms(Some("")), DEFAULT_FIRST_OPEN_TIMEOUT);
        assert_eq!(parse_open_timeout_ms(Some("0")), DEFAULT_FIRST_OPEN_TIMEOUT);
        assert_eq!(
            parse_open_timeout_ms(Some("200")),
            Duration::from_millis(200)
        );
        assert_eq!(
            parse_open_timeout_ms(Some("999999999999")),
            MAX_CALL_TIMEOUT
        );
    }

    #[test]
    fn host_error_preserves_reply_stack() {
        let mut host = LinkHost::<Quiet>::new(Quiet::new());
        let reply = WireReply::quiet(1);
        let err = host.host_error(
            "act",
            1,
            &reply,
            &ReplyError {
                kind: ErrorKind::Defect,
                message: "boom".to_owned(),
                stack: Some("at boom (app/test.ts:4:7)".to_owned()),
                phase: None,
                failure: None,
            },
        );
        assert_eq!(err.stack.as_deref(), Some("at boom (app/test.ts:4:7)"));
    }
}
