//! The Rust host helper: one process serving one or more tests over tear's host protocol (v4)
//! on the channel tear gave it.

use crate::erased::{ActOutcome, ErasedTest, OpenParams, RequestInfo, TestError};
use crate::json;
use serde_json::value::RawValue;
use std::any::Any;
use std::collections::BTreeSet;
use std::io::{self, BufRead, Write};
use std::sync::Mutex;
use tear_protocol::{
    decode_reassembled_request, encode_chunked_frame, encode_reply, DescribeResult, ErrorKind,
    FrameReassembler, Limits, ProtocolError, Reply, ReplyError, ReplyOutcome, Request, Schedule,
    ScheduleLog, TestInfo,
};

/// Serves the tests over the channel tear gave this process.
///
/// - Started by tear: TEAR_CHANNEL_FDS names two descriptors (3,4): requests come in on the
///   first and frames go out on the second. stdin, stdout and stderr stay the app's, so nothing
///   it prints, before or after serve_tests, can reach the channel.
/// - Started elsewhere, with TEAR_SOCKET set: the host dials tear and says hello (dial, named
///   TEAR_HOST or main, carrying TEAR_SOCKET_TOKEN). TEAR_SOCKET is a Unix socket path where the
///   platform has one, or a loopback TCP address (`127.0.0.1:PORT`, `[::1]:PORT`,
///   `localhost:PORT`, each with an optional `tcp://` prefix), which is what
///   `tear test --listen 127.0.0.1:0` prints next to the run's token.
/// - Neither: stdin and stdout, for driving a host by hand.
pub fn serve_tests(tests: Vec<Box<dyn ErasedTest>>) -> io::Result<()> {
    #[cfg(unix)]
    if let Some((r, w)) = tear_protocol::take_channel() {
        use std::os::fd::FromRawFd;
        // The app's own children shouldn't inherit the channel.
        for fd in [r, w] {
            unsafe { libc::fcntl(fd, libc::F_SETFD, libc::FD_CLOEXEC) };
        }
        // SAFETY: tear opened these descriptors for this process and nothing else owns them.
        let (input, output) =
            unsafe { (std::fs::File::from_raw_fd(r), std::fs::File::from_raw_fd(w)) };
        return serve_on_inner(tests, io::BufReader::new(input), output, true);
    }
    if let Some(addr) = std::env::var_os("TEAR_CHANNEL_ADDR") {
        std::env::remove_var("TEAR_CHANNEL_ADDR");
        let stream = std::net::TcpStream::connect(addr.to_string_lossy().as_ref())?;
        let _ = stream.set_nodelay(true);
        let input = io::BufReader::new(stream.try_clone()?);
        return serve_on_inner(tests, input, stream, true);
    }
    if let Some(target) = std::env::var_os("TEAR_SOCKET") {
        let name = std::env::var("TEAR_HOST").unwrap_or_else(|_| "main".to_owned());
        return dial(tests, std::path::Path::new(&target), &name);
    }
    let stdin = io::stdin();
    serve_tests_on_chunked(tests, stdin.lock(), io::stdout())
}

/// Dials tear at `target`, says hello as host name, and serves the tests on that connection
/// until tear hangs up: for a host started outside tear that tear is listening for.
///
/// `target` is a Unix socket path where the platform has one, or a loopback TCP address:
/// `127.0.0.1:PORT`, `[::1]:PORT` or `localhost:PORT`, each with an optional `tcp://` prefix.
pub fn dial(
    tests: Vec<Box<dyn ErasedTest>>,
    target: impl AsRef<std::path::Path>,
    name: &str,
) -> io::Result<()> {
    let target = target.as_ref();
    let token = std::env::var("TEAR_SOCKET_TOKEN")
        .ok()
        .filter(|token| !token.is_empty());
    // The token is this host's credential, not the app's: the app's children must not inherit it.
    std::env::remove_var("TEAR_SOCKET_TOKEN");
    let hello = tear_protocol::Hello::host(name);
    let hello = match token {
        Some(token) => hello.with_token(token),
        None => hello,
    };
    let hello = tear_protocol::encode_hello(&hello);
    // A value that names a port is a TCP address; anything else is a Unix socket path (and a path
    // that isn't UTF-8 is never an address).
    let tcp = match target.to_str() {
        Some(text) => tcp_dial_addr(text)?,
        None => None,
    };
    if let Some(addr) = tcp {
        let mut stream = std::net::TcpStream::connect(addr)?;
        // Nagle would batch a frame behind a delayed ACK and stall the next step.
        let _ = stream.set_nodelay(true);
        stream.write_all(&hello)?;
        let input = io::BufReader::new(stream.try_clone()?);
        return serve_on_inner(tests, input, stream, true);
    }
    #[cfg(unix)]
    {
        let mut stream = std::os::unix::net::UnixStream::connect(target)?;
        stream.write_all(&hello)?;
        let input = io::BufReader::new(stream.try_clone()?);
        serve_on_inner(tests, input, stream, true)
    }
    #[cfg(not(unix))]
    {
        Err(invalid(format!(
            "TEAR_SOCKET {}: this platform has no Unix sockets; give a loopback TCP address like \
             127.0.0.1:54321 (or tcp://127.0.0.1:PORT)",
            target.display()
        )))
    }
}

/// The loopback TCP address a dial target names, if it names one: `tcp://HOST:PORT`, or a
/// `HOST:PORT` with a numeric port. `None` when the value is a Unix socket path.
fn tcp_dial_addr(raw: &str) -> io::Result<Option<std::net::SocketAddr>> {
    let text = raw.trim();
    let prefixed = text.starts_with("tcp://");
    let rest = text.strip_prefix("tcp://").unwrap_or(text);
    let rest = rest.strip_suffix('/').unwrap_or(rest);
    // A value with a path separator (`/` or `\`), a leading `.`/`~`, or a Windows drive prefix
    // (like `D:`) is a socket path, not `HOST:PORT`: `/tmp/tear:1` and `D:\tmp\tear:1` are paths,
    // and must dial as such.
    if !prefixed && (names_a_path(rest) || !names_a_port(rest)) {
        return Ok(None);
    }
    let addr = parse_dial_addr(raw, rest)?;
    if !addr.ip().is_loopback() {
        return Err(invalid(format!(
            "TEAR_SOCKET {raw}: a host dials a loopback address only (127.0.0.1:PORT, [::1]:PORT \
             or localhost:PORT); reach another machine with adb reverse or a tunnel"
        )));
    }
    Ok(Some(addr))
}

/// Whether the value names a socket path rather than an address.
fn names_a_path(text: &str) -> bool {
    let bytes = text.as_bytes();
    let drive_prefix = bytes.len() >= 2 && bytes[0].is_ascii_alphabetic() && bytes[1] == b':';
    text.contains('/')
        || text.contains('\\')
        || text.starts_with('~')
        || text.starts_with('.')
        || drive_prefix
}

/// Whether the value looks like `HOST:PORT` with a numeric port (so a TCP address, not a path).
fn names_a_port(text: &str) -> bool {
    match text.rsplit_once(':') {
        Some((host, port)) => {
            !host.is_empty() && !port.is_empty() && port.chars().all(|c| c.is_ascii_digit())
        }
        None => false,
    }
}

/// Parses `HOST:PORT` (an IPv4 address, a bracketed IPv6 one, or `localhost`).
fn parse_dial_addr(raw: &str, text: &str) -> io::Result<std::net::SocketAddr> {
    use std::net::{IpAddr, SocketAddr};
    if let Ok(addr) = text.parse::<SocketAddr>() {
        return Ok(addr);
    }
    let (host, port) = text.rsplit_once(':').ok_or_else(|| {
        invalid(format!(
            "TEAR_SOCKET {raw}: expected HOST:PORT (127.0.0.1:54321) or a Unix socket path"
        ))
    })?;
    let port: u16 = port.parse().map_err(|_| {
        invalid(format!(
            "TEAR_SOCKET {raw}: {port:?} is not a TCP port (0-65535)"
        ))
    })?;
    if host.eq_ignore_ascii_case("localhost") {
        return Ok(SocketAddr::from(([127, 0, 0, 1], port)));
    }
    match host.parse::<IpAddr>() {
        Ok(ip) => Ok(SocketAddr::new(ip, port)),
        Err(_) => Err(invalid(format!(
            "TEAR_SOCKET {raw}: a TCP dial target is 127.0.0.1:PORT, [::1]:PORT or localhost:PORT"
        ))),
    }
}

/// The serve loop over any reader and writer (used by serve_tests and by tests). A reply over
/// the frame limit isn't chunked; use serve_tests_on_chunked for that.
pub fn serve_tests_on(
    tests: Vec<Box<dyn ErasedTest>>,
    input: impl BufRead,
    output: impl Write + Send,
) -> io::Result<()> {
    serve_on_inner(tests, input, output, false)
}

/// Like serve_tests_on, but chunks outgoing replies larger than Limits::default().max_frame_bytes
/// across chunk frames.
pub fn serve_tests_on_chunked(
    tests: Vec<Box<dyn ErasedTest>>,
    input: impl BufRead,
    output: impl Write + Send,
) -> io::Result<()> {
    serve_on_inner(tests, input, output, true)
}

fn invalid(msg: impl Into<String>) -> io::Error {
    io::Error::new(io::ErrorKind::InvalidData, msg.into())
}

/// The reply sink, with optional chunking of frames over the size limit.
struct Out<W> {
    sink: Mutex<W>,
    limits: Limits,
    chunked: bool,
}

impl<W: Write> Out<W> {
    fn write(&self, reply: &Reply) -> io::Result<()> {
        let line = encode_reply(reply).map_err(|e| invalid(e.to_string()))?;
        let mut sink = self.sink.lock().unwrap_or_else(|e| e.into_inner());
        if self.chunked && line.len() > self.limits.max_frame_bytes {
            let chunks = encode_chunked_frame(&line, reply.id, self.limits)
                .map_err(|e| invalid(e.to_string()))?;
            for chunk in chunks {
                sink.write_all(&chunk)?;
            }
        } else {
            sink.write_all(&line)?;
        }
        sink.flush()
    }
}

fn failed(id: u64, kind: ErrorKind, message: impl Into<String>) -> Reply {
    let mut r = Reply::quiet(id);
    r.outcome = ReplyOutcome::Failed(ReplyError {
        kind,
        message: message.into(),
        stack: None,
        failure: None,
        phase: None,
    });
    r
}

fn failed_error(id: u64, error: ReplyError) -> Reply {
    let mut r = Reply::quiet(id);
    r.outcome = ReplyOutcome::Failed(error);
    r
}

fn failed_test(id: u64, error: TestError) -> Reply {
    failed_error(id, error.reply_error())
}

/// The id a line that failed to decode answers, if it has one.
fn usable_id(line: &[u8], err: &ProtocolError) -> Option<u64> {
    if !matches!(err, ProtocolError::Malformed(_)) {
        return None;
    }
    tear_protocol::reply_id(line)
}

fn read_line_capped(
    input: &mut impl BufRead,
    buf: &mut Vec<u8>,
    max_bytes: usize,
) -> io::Result<bool> {
    buf.clear();
    let cap = max_bytes.saturating_add(2);
    loop {
        let available = input.fill_buf()?;
        if available.is_empty() {
            return Ok(!buf.is_empty());
        }
        if let Some(pos) = available.iter().position(|&b| b == b'\n') {
            let take = pos + 1;
            if buf.len() <= cap {
                let allowed = (cap + 1).saturating_sub(buf.len());
                buf.extend_from_slice(&available[..take.min(allowed)]);
            }
            input.consume(take);
            return Ok(true);
        }
        let n = available.len();
        if buf.len() <= cap {
            let allowed = (cap + 1).saturating_sub(buf.len());
            buf.extend_from_slice(&available[..n.min(allowed)]);
        }
        input.consume(n);
    }
}

/// Reads one complete frame, reassembling multi-chunk frames transparently.
fn read_frame(
    input: &mut impl BufRead,
    line: &mut Vec<u8>,
    reassembler: &mut FrameReassembler,
    limits: Limits,
) -> io::Result<Option<Vec<u8>>> {
    while read_line_capped(input, line, limits.max_frame_bytes)? {
        match reassembler.push_line(line) {
            Ok(Some(frame)) => return Ok(Some(frame)),
            Ok(None) => continue,
            Err(err) => return Err(invalid(err.to_string())),
        }
    }
    if reassembler.in_flight_count() > 0 {
        return Err(invalid("truncated chunked frame at EOF"));
    }
    Ok(None)
}

/// The tests one process serves.
struct Tests {
    tests: Vec<Box<dyn ErasedTest>>,
    infos: Vec<TestInfo>,
}

impl Tests {
    fn new(tests: Vec<Box<dyn ErasedTest>>) -> io::Result<Self> {
        if tests.is_empty() {
            return Err(invalid("serve_tests needs at least one test"));
        }
        let mut seen = BTreeSet::new();
        let mut infos = Vec::with_capacity(tests.len());
        for (i, test) in tests.iter().enumerate() {
            let info = test.info();
            if info.id.is_empty() {
                return Err(invalid(format!("test {i} has an empty id")));
            }
            if !seen.insert(info.id.clone()) {
                return Err(invalid(format!("test id {:?} is given twice", info.id)));
            }
            if info.max_steps == Some(0) {
                return Err(invalid(format!(
                    "test {:?}: max_steps must be at least 1",
                    info.id
                )));
            }
            if info.bug.as_deref() == Some("") {
                return Err(invalid(format!(
                    "test {:?}: bug must not be empty",
                    info.id
                )));
            }
            if info
                .services
                .as_ref()
                .is_some_and(|services| services.iter().any(String::is_empty))
            {
                return Err(invalid(format!(
                    "test {:?}: a service name must not be empty",
                    info.id
                )));
            }
            if info.hosts.is_empty() {
                return Err(invalid(format!(
                    "test {:?}: hosts must not be empty",
                    info.id
                )));
            }
            if info.hosts.iter().any(String::is_empty) {
                return Err(invalid(format!(
                    "test {:?}: a host name must not be empty",
                    info.id
                )));
            }
            let names: BTreeSet<&String> = info.hosts.iter().collect();
            if names.len() != info.hosts.len() {
                return Err(invalid(format!(
                    "test {:?}: a host name is given twice",
                    info.id
                )));
            }
            if info.concurrency.is_some_and(|n| n < 2) {
                return Err(invalid(format!(
                    "test {:?}: concurrency must be at least 2 when set",
                    info.id
                )));
            }
            if let Some(cover) = &info.cover {
                if let Err(e) = tear_protocol::check_cover(cover) {
                    return Err(invalid(format!("test {:?}: {e}", info.id)));
                }
            }
            infos.push(info);
        }
        Ok(Self { tests, infos })
    }

    fn describe(&self, id: u64) -> Reply {
        let result = match json::raw(&DescribeResult {
            tests: self.infos.clone(),
        }) {
            Ok(raw) => raw,
            Err(e) => return failed(id, ErrorKind::Defect, e),
        };
        let mut r = Reply::quiet(id);
        r.outcome = ReplyOutcome::Result(result);
        r
    }

    fn find(&self, id: &str) -> Option<usize> {
        self.infos.iter().position(|info| info.id == id)
    }
}

/// One trial's state and context, plus the acts of a round being collected.
struct Session {
    test: usize,
    node: String,
    now_ns: u64,
    step: usize,
    /// Whether choices began the current step and no act has taken it over yet.
    step_open: bool,
    /// How much of the scheduler's log replies have carried.
    reported: (usize, u64),
    trial: Box<dyn Any>,
    round: Vec<QueuedAct>,
    round_expected: usize,
    round_schedule: Option<Schedule>,
}

struct QueuedAct {
    id: u64,
    action: Box<RawValue>,
    now_ns: u64,
}

impl Session {
    /// Begins the step an action performs, returning the step and whether this request opened
    /// it: choices began it, or this does.
    fn begin_step(&mut self) -> (usize, bool) {
        let opened = !self.step_open;
        if opened {
            self.step += 1;
        }
        self.step_open = false;
        (self.step, opened)
    }

    /// Begins the step choices are read for, returning the step and whether they opened it.
    fn begin_choices(&mut self) -> (usize, bool) {
        let opened = !self.step_open;
        if opened {
            self.step += 1;
        }
        self.step_open = true;
        (self.step, opened)
    }

    fn info(
        &self,
        request_id: u64,
        step: usize,
        begin_step: bool,
        calls: Option<Vec<tear_protocol::OpenCall>>,
    ) -> RequestInfo {
        RequestInfo {
            request_id,
            now_ns: self.now_ns,
            step,
            begin_step,
            calls,
        }
    }
}

/// Starts a step's schedule when tear sent one; a step without a schedule runs the host's
/// default order through the scheduler it already has.
fn begin(
    test: &dyn ErasedTest,
    trial: &dyn Any,
    schedule: Option<Schedule>,
    reported: &mut (usize, u64),
) {
    let Some(scheduler) = test.scheduler(trial) else {
        return;
    };
    scheduler
        .lock()
        .unwrap_or_else(|e| e.into_inner())
        .begin(schedule);
    *reported = (0, 0);
}

/// The decisions made since the last reply that carried them.
fn take_decisions(
    test: &dyn ErasedTest,
    trial: &dyn Any,
    reported: &mut (usize, u64),
) -> ScheduleLog {
    let Some(scheduler) = test.scheduler(trial) else {
        return ScheduleLog::default();
    };
    let log = scheduler.lock().unwrap_or_else(|e| e.into_inner()).log();
    let part = ScheduleLog {
        decisions: log.decisions.get(reported.0..).unwrap_or_default().to_vec(),
        labels: log.labels,
        forced: log.forced.saturating_sub(reported.1),
    };
    *reported = (log.decisions.len(), log.forced);
    part
}

/// What the scheduler has done so far: a read-only hook that moves it did work.
fn progress(test: &dyn ErasedTest, trial: &dyn Any) -> (usize, u64) {
    let Some(scheduler) = test.scheduler(trial) else {
        return (0, 0);
    };
    scheduler
        .lock()
        .unwrap_or_else(|e| e.into_inner())
        .progress()
}

fn worked(test: &dyn ErasedTest, trial: &dyn Any, before: (usize, u64)) -> bool {
    let (decisions, forced) = progress(test, trial);
    decisions > before.0 || forced > before.1
}

/// Attaches what the request produced to its reply: the events and state of the trial, the
/// request's scheduling decisions, and the host's next timer.
#[allow(clippy::too_many_arguments)]
fn finish(
    test: &dyn ErasedTest,
    trial: &mut dyn Any,
    node: &str,
    now_ns: u64,
    mut reply: Reply,
    state: bool,
    events: bool,
    decisions: ScheduleLog,
) -> Reply {
    if events {
        reply.events = test
            .events(trial)
            .into_iter()
            .map(|event| tear_protocol::Event {
                node: node.to_owned(),
                name: event.name,
                t_ns: now_ns,
                data: if event.data.is_null() {
                    None
                } else {
                    json::raw_value(event.data).ok()
                },
            })
            .collect();
    }
    if state {
        match test.state(trial) {
            Ok(value) => {
                reply.state = value.and_then(|v| json::raw_value(v).ok());
            }
            Err(error) => {
                if reply.ok() {
                    reply.outcome = ReplyOutcome::Failed(error.reply_error());
                }
            }
        }
    }
    reply.decisions.runtime = decisions;
    let next = test.next_timer_ns(trial);
    reply.next_timer_ns = reply.next_timer_ns.or(next);
    reply.timers = vec![(node.to_owned(), reply.next_timer_ns)];
    reply
}

fn run_act(
    host: &Tests,
    session: &mut Session,
    id: u64,
    action: &RawValue,
    schedule: Option<Schedule>,
    now_ns: u64,
    out: &Out<impl Write>,
) -> io::Result<()> {
    session.now_ns = session.now_ns.max(now_ns);
    let (step, begin_step) = session.begin_step();
    let test = &*host.tests[session.test];
    session.reported = (0, 0);
    let info = session.info(id, step, begin_step, None);
    let result = test.act(&mut *session.trial, &info, action, schedule);
    let decisions = take_decisions(test, &*session.trial, &mut session.reported);
    let reply = match result {
        Ok(ActOutcome { result, commands }) => {
            let mut r = Reply::quiet(id);
            r.outcome =
                ReplyOutcome::Result(json::raw_value(result).expect("an act's result is JSON"));
            r.commands = commands;
            r
        }
        Err(err) => failed_test(id, err),
    };
    out.write(&finish(
        test,
        &mut *session.trial,
        &session.node,
        session.now_ns,
        reply,
        true,
        true,
        decisions,
    ))
}

fn run_quiet(host: &Tests, session: &mut Session, id: u64, schedule: Option<Schedule>) -> Reply {
    let test = &*host.tests[session.test];
    session.reported = (0, 0);
    let info = session.info(id, session.step, false, None);
    match test.turn(&mut *session.trial, &info, schedule) {
        Ok(()) => Reply::quiet(id),
        Err(err) => failed_test(id, err),
    }
}

/// Drops the acts of a round that never got all the acts its scheduler announced.
fn discard_round(session: &mut Session) {
    session.round.clear();
    session.round_expected = 0;
    session.round_schedule = None;
}

/// If a partial round is buffered, drops it and returns the protocol error for the non-act
/// request that arrived before the rest of the round.
fn incomplete_round(session: &mut Session, op: &str) -> Option<String> {
    if session.round.is_empty() {
        return None;
    }
    let expected = session.round_expected;
    let got = session.round.len();
    discard_round(session);
    Some(format!(
        "a round of {expected} acts got only {got} before {op}"
    ))
}

fn flush_round(host: &Tests, session: &mut Session, out: &Out<impl Write>) -> io::Result<()> {
    if session.round.is_empty() {
        return Ok(());
    }
    let acts = std::mem::take(&mut session.round);
    session.round_expected = 0;
    let schedule = session.round_schedule.take();
    let now_ns = acts.iter().map(|act| act.now_ns).max().unwrap_or_default();
    session.now_ns = session.now_ns.max(now_ns);
    let (step, begin_step) = session.begin_step();
    let test = &*host.tests[session.test];
    session.reported = (0, 0);
    let actions: Vec<Box<RawValue>> = acts.iter().map(|act| act.action.clone()).collect();
    let info = session.info(acts[0].id, step, begin_step, None);
    let result = test.round(&mut *session.trial, &info, &actions, schedule);
    let decisions = take_decisions(test, &*session.trial, &mut session.reported);
    match result {
        Ok(outcomes) if outcomes.len() == acts.len() => {
            for (i, (act, outcome)) in acts.iter().zip(outcomes).enumerate() {
                let mut r = Reply::quiet(act.id);
                r.outcome = ReplyOutcome::Result(
                    json::raw_value(outcome.result).expect("an act's result is JSON"),
                );
                if i == 0 {
                    r.commands = outcome.commands;
                }
                let decisions = if i == 0 {
                    decisions.clone()
                } else {
                    ScheduleLog::default()
                };
                out.write(&finish(
                    test,
                    &mut *session.trial,
                    &session.node,
                    session.now_ns,
                    r,
                    true,
                    i == 0,
                    decisions,
                ))?;
            }
        }
        Ok(outcomes) => {
            let message = format!(
                "the round returned {} replies for {} actions",
                outcomes.len(),
                acts.len()
            );
            for (i, act) in acts.iter().enumerate() {
                out.write(&finish(
                    test,
                    &mut *session.trial,
                    &session.node,
                    session.now_ns,
                    failed(act.id, ErrorKind::Defect, message.clone()),
                    true,
                    i == 0,
                    ScheduleLog::default(),
                ))?;
            }
        }
        Err(err) => {
            let error = err.reply_error();
            for (i, act) in acts.iter().enumerate() {
                let decisions = if i == 0 {
                    decisions.clone()
                } else {
                    ScheduleLog::default()
                };
                out.write(&finish(
                    test,
                    &mut *session.trial,
                    &session.node,
                    session.now_ns,
                    failed_error(act.id, error.clone()),
                    true,
                    i == 0,
                    decisions,
                ))?;
            }
        }
    }
    Ok(())
}

fn serve_on_inner(
    tests: Vec<Box<dyn ErasedTest>>,
    mut input: impl BufRead,
    output: impl Write + Send,
    chunked: bool,
) -> io::Result<()> {
    let host = Tests::new(tests)?;
    let limits = Limits::default();
    let out = Out {
        sink: Mutex::new(output),
        limits,
        chunked,
    };
    let mut reassembler = FrameReassembler::with_default_cap(limits);
    let mut line = Vec::new();
    let mut session: Option<Session> = None;

    loop {
        let Some(frame) = read_frame(&mut input, &mut line, &mut reassembler, limits)? else {
            if let Some(mut session) = session.take() {
                discard_round(&mut session);
            }
            return Ok(());
        };
        let (id, req) = match decode_reassembled_request(&frame, limits) {
            Ok(pair) => pair,
            Err(err) => {
                if let Some(id) = usable_id(&frame, &err) {
                    out.write(&failed(id, ErrorKind::Protocol, err.to_string()))?;
                }
                return Err(invalid(err.to_string()));
            }
        };

        match req {
            Request::Describe => {
                out.write(&host.describe(id))?;
                continue;
            }
            Request::Open {
                seed,
                now_ns,
                nodes,
                urls,
                data_dir,
                shared_dir,
                record_dir,
                test,
                bug,
                ..
            } => {
                if session.is_some() {
                    out.write(&failed(
                        id,
                        ErrorKind::Protocol,
                        "the trial is already open",
                    ))?;
                    continue;
                }
                let count = nodes.len();
                let Ok([node]) = <[String; 1]>::try_from(nodes) else {
                    out.write(&failed(
                        id,
                        ErrorKind::UnknownNode,
                        format!("a single-node host holds one node, but open names {count}"),
                    ))?;
                    continue;
                };
                let index = match test {
                    Some(test) => match host.find(&test) {
                        Some(index) => index,
                        None => {
                            let names: Vec<&str> =
                                host.infos.iter().map(|info| info.id.as_str()).collect();
                            out.write(&failed(
                                id,
                                ErrorKind::Protocol,
                                format!(
                                    "no test named '{test}' (this host serves: {})",
                                    names.join(", ")
                                ),
                            ))?;
                            continue;
                        }
                    },
                    None if host.infos.len() == 1 => 0,
                    None => {
                        let names: Vec<&str> =
                            host.infos.iter().map(|info| info.id.as_str()).collect();
                        out.write(&failed(
                            id,
                            ErrorKind::Protocol,
                            format!(
                                "the host serves {} tests: open must name one with 'test' ({})",
                                host.infos.len(),
                                names.join(", ")
                            ),
                        ))?;
                        continue;
                    }
                };
                let params = OpenParams {
                    seed,
                    now_ns,
                    services: urls,
                    bug,
                    data_dir,
                    shared_dir,
                    record_dir,
                };
                match host.tests[index].open(&params) {
                    Ok(trial) => {
                        let mut trial = trial;
                        let mut reply = Reply::quiet(id);
                        reply.next_timer_ns = host.tests[index].next_timer_ns(&*trial);
                        reply = finish(
                            &*host.tests[index],
                            &mut *trial,
                            &node,
                            now_ns,
                            reply,
                            true,
                            true,
                            ScheduleLog::default(),
                        );
                        if reply.ok() {
                            reply.labels = host.tests[index].check_labels(&*trial);
                        }
                        out.write(&reply)?;
                        session = Some(Session {
                            test: index,
                            node,
                            now_ns,
                            step: 0,
                            step_open: false,
                            reported: (0, 0),
                            trial,
                            round: Vec::new(),
                            round_expected: 0,
                            round_schedule: None,
                        });
                    }
                    Err(err) => out.write(&failed_test(id, err))?,
                }
                continue;
            }
            _ => {}
        }

        let Some(current) = session.as_ref() else {
            let msg = format!("a trial starts with 'open' (got {} id {id})", req.op());
            out.write(&failed(id, ErrorKind::NotOpen, msg))?;
            continue;
        };
        if let Some(node) = req.node() {
            if node != current.node {
                let msg = format!(
                    "no node '{node}' on this host (it holds '{}')",
                    current.node
                );
                out.write(&failed(id, ErrorKind::UnknownNode, msg))?;
                continue;
            }
        }

        match req {
            Request::Act {
                now_ns,
                action,
                schedules,
                ..
            } => {
                let session = session.as_mut().expect("checked");
                let calls = schedules
                    .runtime
                    .as_ref()
                    .and_then(Schedule::calls)
                    .unwrap_or(1);
                let info = &host.infos[session.test];
                if calls > 1 && info.concurrency.unwrap_or(0) < 2 {
                    out.write(&failed(
                        id,
                        ErrorKind::Protocol,
                        "host doesn't support concurrent rounds",
                    ))?;
                    continue;
                }
                let concurrency = info.concurrency.unwrap_or(0);
                if calls > 1 && calls > concurrency {
                    out.write(&failed(
                        id,
                        ErrorKind::Protocol,
                        format!(
                            "a round of {calls} acts exceeds test {:?}'s concurrency: {concurrency}",
                            info.id
                        ),
                    ))?;
                    continue;
                }
                let calls = calls as usize;
                session.now_ns = session.now_ns.max(now_ns);
                if calls > 1 || !session.round.is_empty() {
                    if session.round.is_empty() {
                        session.round_expected = calls.max(1);
                        session.round_schedule = schedules.runtime.clone();
                    }
                    session.round.push(QueuedAct { id, action, now_ns });
                    if session.round.len() >= session.round_expected {
                        flush_round(&host, session, &out)?;
                    }
                } else {
                    flush_round(&host, session, &out)?;
                    run_act(&host, session, id, &action, schedules.runtime, now_ns, &out)?;
                }
            }
            Request::Close => {
                let Some(mut trial) = session.take() else {
                    unreachable!("checked");
                };
                if let Some(message) = incomplete_round(&mut trial, "close") {
                    let test = &*host.tests[trial.test];
                    test.close(std::mem::replace(&mut trial.trial, Box::new(())));
                    out.write(&failed(id, ErrorKind::Protocol, message))?;
                    continue;
                }
                flush_round(&host, &mut trial, &out)?;
                let test = &*host.tests[trial.test];
                let decisions = take_decisions(test, &*trial.trial, &mut trial.reported);
                let reply = finish(
                    test,
                    &mut *trial.trial,
                    &trial.node,
                    trial.now_ns,
                    Reply::quiet(id),
                    true,
                    true,
                    decisions,
                );
                test.close(std::mem::replace(&mut trial.trial, Box::new(())));
                out.write(&reply)?;
            }
            other => {
                let session = session.as_mut().expect("checked");
                if let Some(message) = incomplete_round(session, other.op()) {
                    out.write(&failed(id, ErrorKind::Protocol, message))?;
                    continue;
                }
                flush_round(&host, session, &out)?;
                match other {
                    Request::Turn {
                        now_ns, schedules, ..
                    } => {
                        session.now_ns = session.now_ns.max(now_ns);
                        let test = &*host.tests[session.test];
                        let reply = run_quiet(&host, session, id, schedules.runtime);
                        let decisions =
                            take_decisions(test, &*session.trial, &mut session.reported);
                        out.write(&finish(
                            test,
                            &mut *session.trial,
                            &session.node,
                            session.now_ns,
                            reply,
                            true,
                            true,
                            decisions,
                        ))?;
                    }
                    Request::Settle { now_ns, .. } => {
                        session.now_ns = session.now_ns.max(now_ns);
                        let test = &*host.tests[session.test];
                        let info = session.info(id, session.step, false, None);
                        let reply = match test.settle(&mut *session.trial, &info) {
                            Ok(snapshot) => {
                                let mut r = Reply::quiet(id);
                                r.outcome = ReplyOutcome::Result(
                                    json::raw_value(snapshot).expect("a snapshot is JSON"),
                                );
                                r
                            }
                            Err(err) => failed_test(id, err),
                        };
                        let decisions =
                            take_decisions(test, &*session.trial, &mut session.reported);
                        out.write(&finish(
                            test,
                            &mut *session.trial,
                            &session.node,
                            session.now_ns,
                            reply,
                            true,
                            true,
                            decisions,
                        ))?;
                    }
                    Request::Choices { now_ns, calls } => {
                        session.now_ns = session.now_ns.max(now_ns);
                        let (step, begin_step) = session.begin_choices();
                        let test = &*host.tests[session.test];
                        begin(test, &*session.trial, None, &mut session.reported);
                        let before = progress(test, &*session.trial);
                        let info = session.info(id, step, begin_step, Some(calls));
                        let reply = match test.choices(&mut *session.trial, &info) {
                            Ok(choices) => {
                                if worked(test, &*session.trial, before) {
                                    failed(
                                        id,
                                        ErrorKind::SettleDidWork,
                                        "the app did work while its choices were read",
                                    )
                                } else {
                                    match json::raw(&tear_protocol::ChoicesResult { choices }) {
                                        Ok(raw) => {
                                            let mut r = Reply::quiet(id);
                                            r.outcome = ReplyOutcome::Result(raw);
                                            r
                                        }
                                        Err(e) => failed(id, ErrorKind::Defect, e),
                                    }
                                }
                            }
                            Err(err) => failed_test(id, err),
                        };
                        let decisions =
                            take_decisions(test, &*session.trial, &mut session.reported);
                        out.write(&finish(
                            test,
                            &mut *session.trial,
                            &session.node,
                            session.now_ns,
                            reply,
                            true,
                            true,
                            decisions,
                        ))?;
                    }
                    Request::Reply { now_ns, calls, .. } => {
                        session.now_ns = session.now_ns.max(now_ns);
                        let test = &*host.tests[session.test];
                        let info = session.info(id, session.step, false, Some(calls));
                        let reply = match test.reply(&mut *session.trial, &info) {
                            Ok(()) => Reply::quiet(id),
                            Err(err) => failed_test(id, err),
                        };
                        let decisions =
                            take_decisions(test, &*session.trial, &mut session.reported);
                        out.write(&finish(
                            test,
                            &mut *session.trial,
                            &session.node,
                            session.now_ns,
                            reply,
                            true,
                            true,
                            decisions,
                        ))?;
                    }
                    Request::Check { now_ns, calls } => {
                        session.now_ns = session.now_ns.max(now_ns);
                        let test = &*host.tests[session.test];
                        begin(test, &*session.trial, None, &mut session.reported);
                        let before = progress(test, &*session.trial);
                        let info = session.info(id, session.step, false, Some(calls));
                        let reply = match test.check(&mut *session.trial, &info) {
                            Ok(()) => {
                                if worked(test, &*session.trial, before) {
                                    failed(
                                        id,
                                        ErrorKind::SettleDidWork,
                                        "the app did work while it was checked",
                                    )
                                } else {
                                    Reply::quiet(id)
                                }
                            }
                            Err(err) => failed_test(id, err),
                        };
                        let decisions =
                            take_decisions(test, &*session.trial, &mut session.reported);
                        let mut reply = finish(
                            test,
                            &mut *session.trial,
                            &session.node,
                            session.now_ns,
                            reply,
                            true,
                            true,
                            decisions,
                        );
                        if reply.ok() {
                            reply.labels = test.check_labels(&*session.trial);
                        }
                        out.write(&reply)?;
                    }
                    Request::Evict { .. } => {
                        out.write(&failed(
                            id,
                            ErrorKind::Protocol,
                            "a single-node host's node isn't evicted",
                        ))?;
                    }
                    Request::Describe
                    | Request::Open { .. }
                    | Request::Act { .. }
                    | Request::Close => unreachable!("handled before"),
                }
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::tcp_dial_addr;

    /// A value with a path in it is a socket path, even when its file name ends in `:digits`
    /// (a port-shaped suffix must not turn a path into an address).
    #[test]
    fn a_socket_path_ending_in_digits_is_not_a_tcp_address() {
        for path in ["/tmp/tear:1", "./a:1", "../a:1", ".tear:1", "~/tear:1"] {
            assert_eq!(tcp_dial_addr(path).unwrap(), None, "{path}");
        }
    }

    /// Windows paths (backslash separators or drive-letter prefixes like `D:`) are socket paths
    /// on every platform and must never reach the `HOST:PORT` parser.
    #[test]
    fn windows_style_socket_paths_are_not_tcp_addresses() {
        for path in [
            r"D:\tmp\tear:1",
            r"C:\Users\me\a:1234",
            r"dir\tear:1",
            "D:tear:1",
            "D:1234",
            "D:99999",
            "d:1234",
        ] {
            assert_eq!(tcp_dial_addr(path).unwrap(), None, "{path}");
        }

        assert!(tcp_dial_addr("tcp://D:1234").is_err());
    }

    #[test]
    fn a_loopback_address_is_still_tcp() {
        let want_v4 = Some("127.0.0.1:9000".parse().unwrap());
        let want_v6 = Some("[::1]:9000".parse().unwrap());
        assert_eq!(tcp_dial_addr("127.0.0.1:9000").unwrap(), want_v4);
        assert_eq!(tcp_dial_addr("localhost:9000").unwrap(), want_v4);
        assert_eq!(tcp_dial_addr("tcp://localhost:9000").unwrap(), want_v4);
        assert_eq!(tcp_dial_addr("[::1]:9000").unwrap(), want_v6);
        let err = tcp_dial_addr("192.168.1.1:1").unwrap_err();
        assert!(err.to_string().contains("loopback"), "{err}");
    }
}
