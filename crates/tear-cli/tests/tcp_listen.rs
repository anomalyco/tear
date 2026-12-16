//! `tear test --listen` over loopback TCP: a standalone listener with no positional target
//! prints the address it bound, runs the one test the dialing host serves, catches, shrinks and
//! replays its planted bug, and refuses a non-loopback address.

mod support;

use serde_json::{json, Value};
use std::ffi::OsString;
use std::io::{BufRead, BufReader, Read, Write};
use std::net::{SocketAddr, TcpStream};
use std::path::Path;
use std::process::{ChildStderr, Command, Stdio};
use std::sync::{Mutex, MutexGuard};
use std::time::{Duration, Instant};
use support::{repo_root, tear_bin};
use tear_protocol::{
    decode_reassembled_request, encode_chunked_frame, encode_hello, encode_reply, ErrorKind,
    FailureWire, FrameReassembler, Hello, Limits, Reply, ReplyError, ReplyOutcome, Request,
    TestInfo,
};

fn raw(value: Value) -> Box<serde_json::value::RawValue> {
    serde_json::value::to_raw_value(&value).unwrap()
}

/// Serializes tests that set TEAR_SOCKET_TOKEN in the parent process, restoring it on drop so a
/// panic can't leak the token to another test.
static SOCKET_TOKEN_ENV: Mutex<()> = Mutex::new(());

struct SocketTokenEnv {
    _lock: MutexGuard<'static, ()>,
    previous: Option<OsString>,
}

impl SocketTokenEnv {
    fn set(value: &str) -> Self {
        let lock = SOCKET_TOKEN_ENV.lock().unwrap_or_else(|e| e.into_inner());
        let previous = std::env::var_os("TEAR_SOCKET_TOKEN");
        std::env::set_var("TEAR_SOCKET_TOKEN", value);
        Self {
            _lock: lock,
            previous,
        }
    }
}

impl Drop for SocketTokenEnv {
    fn drop(&mut self) {
        match &self.previous {
            Some(value) => std::env::set_var("TEAR_SOCKET_TOKEN", value),
            None => std::env::remove_var("TEAR_SOCKET_TOKEN"),
        }
    }
}

fn operator(rep: &Value) -> &str {
    rep["failure"]["origin"]["operator"].as_str().unwrap_or("")
}

fn info() -> Value {
    serde_json::to_value(TestInfo {
        id: "rust-counter".to_owned(),
        description: Some("a counter whose planted bug skips a count".to_owned()),
        max_steps: Some(6),
        bug: Some("skip".to_owned()),
        services: None,
        hosts: vec!["counter".to_owned()],
        concurrency: None,
        allow_pending: None,
        processes: None,
    })
    .unwrap()
}

/// The counter the host serves: three counts, the planted bug doubling the third.
struct Counter {
    bug: bool,
    n: u64,
    promised: u64,
}

fn choices(counter: &Counter) -> Reply {
    let mut reply = Reply::quiet(0);
    let mut offered = Vec::new();
    if counter.promised < 3 {
        offered.push(json!({ "action": { "kind": "inc" } }));
    }
    reply.outcome = ReplyOutcome::Result(raw(json!({ "choices": offered })));
    reply
}

fn failure(expected: Value, observed: Value) -> Reply {
    let message = format!("{expected} != {observed}");
    let mut reply = Reply::quiet(0);
    reply.outcome = ReplyOutcome::Failed(ReplyError {
        kind: ErrorKind::Assert,
        message: message.clone(),
        stack: None,
        failure: Some(FailureWire {
            name: Some("count-agrees".to_owned()),
            message,
            expected: Some(raw(expected)),
            observed: Some(raw(observed)),
            pattern: None,
            known_bug: false,
            issue: None,
        }),
        phase: None,
    });
    reply
}

/// Dials tear's TCP listener at `addr`, says hello with the run's `token`, and serves the
/// counter until tear hangs up: the Rust host of these tests, in the test process, so no fixture
/// binary is needed.
fn serve_counter(addr: SocketAddr, token: &str) {
    let mut out = TcpStream::connect(addr).unwrap_or_else(|e| panic!("dial tear at {addr}: {e}"));
    let _ = out.set_nodelay(true);
    out.write_all(&encode_hello(&Hello::host("main").with_token(token)))
        .unwrap();
    let input = BufReader::new(out.try_clone().unwrap());
    let limits = Limits::default();
    let mut reassembler = FrameReassembler::with_default_cap(limits);
    let mut counter = Counter {
        bug: false,
        n: 0,
        promised: 0,
    };
    for line in input.lines() {
        let Ok(line) = line else { break };
        if line.trim().is_empty() {
            continue;
        }
        let Some(frame) = reassembler.push_line(line.as_bytes()).expect("a frame") else {
            continue;
        };
        let (request_id, request) = decode_reassembled_request(&frame, limits).expect("a request");
        let mut reply = match request {
            Request::Describe => {
                let mut reply = Reply::quiet(request_id);
                reply.outcome = ReplyOutcome::Result(raw(json!({ "tests": [info()] })));
                reply
            }
            Request::Open { bug, .. } => {
                counter = Counter {
                    bug: bug.as_deref() == Some("skip"),
                    n: 0,
                    promised: 0,
                };
                Reply::quiet(request_id)
            }
            Request::Choices { .. } => choices(&counter),
            Request::Act { action, .. } => {
                let action: Value = serde_json::from_str(action.get()).unwrap();
                if action["kind"] == "inc" {
                    counter.promised += 1;
                    counter.n += if counter.bug && counter.n == 2 { 2 } else { 1 };
                }
                let mut reply = Reply::quiet(request_id);
                reply.outcome = ReplyOutcome::Result(raw(json!(counter.n)));
                reply.state = Some(raw(json!({ "promised": counter.promised })));
                reply
            }
            Request::Check { .. } => {
                let mut reply = if counter.n != counter.promised {
                    failure(json!(counter.promised), json!(counter.n))
                } else {
                    Reply::quiet(request_id)
                };
                reply.state = Some(raw(json!({ "promised": counter.promised })));
                reply
            }
            Request::Settle { .. } => {
                let mut reply = Reply::quiet(request_id);
                reply.outcome = ReplyOutcome::Result(raw(json!({ "n": counter.n })));
                reply
            }
            Request::Close => Reply::quiet(request_id),
            Request::Reply { .. } | Request::Turn { .. } | Request::Evict { .. } => {
                Reply::quiet(request_id)
            }
        };
        reply.id = request_id;
        let line = encode_reply(&reply).expect("a reply");
        for chunk in encode_chunked_frame(&line, request_id, limits).expect("a chunked reply") {
            out.write_all(&chunk).unwrap();
        }
        out.flush().unwrap();
    }
}

/// The address and token tear printed as
/// `tear: listening on <ADDR> (TEAR_SOCKET_TOKEN=<TOKEN>)` on stderr.
fn read_banner(stderr: &mut BufReader<ChildStderr>) -> (SocketAddr, String) {
    let deadline = Instant::now() + Duration::from_secs(120);
    let mut seen = String::new();
    loop {
        let mut line = String::new();
        let read = stderr.read_line(&mut line).expect("read tear's stderr");
        if read == 0 {
            panic!("tear exited before it said where it listens; stderr: {seen}");
        }
        seen.push_str(&line);
        if let Some(rest) = line.trim_end().strip_prefix("tear: listening on ") {
            let (addr, token) = rest
                .split_once(" (TEAR_SOCKET_TOKEN=")
                .unwrap_or_else(|| panic!("tear printed no token: {rest:?}"));
            let token = token
                .strip_suffix(')')
                .unwrap_or_else(|| panic!("unterminated token: {rest:?}"));
            let addr = addr
                .parse()
                .unwrap_or_else(|e| panic!("{e}: tear printed {addr:?}"));
            assert_eq!(token.len(), 32, "a token is 16 bytes of hex: {token:?}");
            return (addr, token.to_owned());
        }
        assert!(
            Instant::now() < deadline,
            "tear never said where it listens; stderr: {seen}"
        );
    }
}

/// Runs `tear --json <args>` from `cwd` with `--listen 127.0.0.1:0`-style args, dials the printed
/// address with the counter host, and returns that address, the exit code, stdout and the rest
/// of stderr.
fn run_dialed(cwd: &Path, args: &[&str]) -> (SocketAddr, i32, String, String) {
    let mut child = Command::new(tear_bin())
        .arg("--json")
        .args(args)
        .current_dir(cwd)
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .spawn()
        .expect("start tear");
    let mut stderr = BufReader::new(child.stderr.take().expect("tear's stderr"));
    let (addr, token) = read_banner(&mut stderr);
    let host = std::thread::spawn(move || serve_counter(addr, &token));
    let mut stdout = child.stdout.take().expect("tear's stdout");
    let drained = std::thread::spawn(move || {
        let mut buf = Vec::new();
        stdout.read_to_end(&mut buf).expect("read tear's stdout");
        buf
    });
    let mut rest = String::new();
    stderr
        .read_to_string(&mut rest)
        .expect("read tear's stderr");
    let status = child.wait().expect("wait for tear");
    let stdout = String::from_utf8(drained.join().expect("join stdout")).expect("UTF-8 stdout");
    host.join().expect("the counter host");
    (addr, status.code().unwrap_or(-1), stdout, rest)
}

fn report(stdout: &str, stderr: &str) -> Value {
    serde_json::from_str(stdout).unwrap_or_else(|e| panic!("{e}: stdout={stdout} stderr={stderr}"))
}

/// No positional target: tear binds, prints the port it picked on stderr, and runs the one test
/// the dialing host serves. stdout stays one JSON object.
#[test]
fn a_standalone_tcp_listener_prints_its_port_and_runs_the_test_the_host_serves() {
    let root = repo_root();
    let (_, code, stdout, stderr) =
        run_dialed(&root, &["test", "--listen", "127.0.0.1:0", "--runs", "3"]);
    assert_eq!(code, 0, "stdout: {stdout}\nstderr: {stderr}");
    let rep = report(&stdout, &stderr);
    assert_eq!(rep["operation"], "test", "{rep}");
    assert_eq!(rep["testId"], "rust-counter", "{rep}");
    assert_eq!(rep["status"], "pass", "{rep}");
    assert_eq!(rep["passed"], 3, "{rep}");
}

/// The run names the address the listener bound, not `--listen`'s value: a `127.0.0.1:0` run
/// must report, replay and record against the port it picked, not port 0.
#[test]
fn a_standalone_tcp_listener_names_the_bound_address_not_the_zero_port() {
    let root = repo_root();
    let (addr, code, stdout, stderr) =
        run_dialed(&root, &["test", "--listen", "127.0.0.1:0", "--runs", "2"]);
    assert_eq!(code, 0, "stdout: {stdout}\nstderr: {stderr}");
    assert_ne!(addr.port(), 0, "the listener picked a real port: {addr}");
    let rep = report(&stdout, &stderr);
    assert_eq!(
        rep["target"],
        format!("--listen {addr}"),
        "the report names the bound address: {rep}"
    );
}

/// The same listener catches the host's planted bug, shrinks it, and replays the shrunk token
/// against a fresh listener: the bug is real, not a one-off.
#[test]
fn a_standalone_tcp_listener_catches_shrinks_and_replays_a_planted_bug() {
    let root = repo_root();
    let (_, code, stdout, stderr) = run_dialed(
        &root,
        &[
            "test",
            "--listen",
            "127.0.0.1:0",
            "--test",
            "rust-counter",
            "--plant-bug",
            "--runs",
            "20",
        ],
    );
    assert_eq!(code, 1, "stdout: {stdout}\nstderr: {stderr}");
    let rep = report(&stdout, &stderr);
    assert_eq!(rep["status"], "fail", "{rep}");
    assert_eq!(rep["testId"], "rust-counter", "{rep}");
    assert_eq!(operator(&rep), "assert:count-agrees", "{rep}");
    assert!(
        rep["passed"].as_u64().unwrap() < 20,
        "the bug should fail every trial: {rep}"
    );
    let shrunk = rep["failure"]["steps"]
        .as_array()
        .expect("the shrunk steps")
        .len();
    assert!(
        shrunk >= 1,
        "the bug shrinks to a token worth replaying: {rep}"
    );
    assert!(
        rep["failure"]["unshrunkSteps"].as_u64().unwrap() >= shrunk as u64,
        "shrinking never grows a failure: {rep}"
    );
    let token = rep["failure"]["replayToken"]
        .as_str()
        .expect("a replay token")
        .to_owned();

    let (_, code, stdout, stderr) = run_dialed(
        &root,
        &[
            "test",
            "--listen",
            "127.0.0.1:0",
            "--test",
            "rust-counter",
            "--plant-bug",
            "--replay",
            &token,
        ],
    );
    assert_eq!(code, 1, "stdout: {stdout}\nstderr: {stderr}");
    let replay = report(&stdout, &stderr);
    assert_eq!(replay["operation"], "replay", "{replay}");
    assert_eq!(replay["reproducedFailure"], true, "{replay}");
    assert_eq!(operator(&replay), "assert:count-agrees", "{replay}");
}

/// A plain client on this machine can dial first. Without the run's token it is refused and sent
/// nothing; the host that has the token tear printed still runs the test.
#[test]
fn a_forged_client_without_the_token_is_refused_and_the_real_host_runs() {
    let root = repo_root();
    let mut child = Command::new(tear_bin())
        .arg("--json")
        .args(["test", "--listen", "127.0.0.1:0", "--runs", "2"])
        .current_dir(&root)
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .spawn()
        .expect("start tear");
    let mut stderr = BufReader::new(child.stderr.take().expect("tear's stderr"));
    let (addr, token) = read_banner(&mut stderr);

    // The probe that used to own the run: connect first and answer describe. tear must read none
    // of it, and a refused client is sent nothing.
    let mut forged = TcpStream::connect(addr).expect("the forged client dials first");
    forged
        .write_all(&encode_hello(&Hello::host("main")))
        .unwrap();
    forged.flush().unwrap();
    forged
        .set_read_timeout(Some(Duration::from_secs(5)))
        .unwrap();
    let mut line = Vec::new();
    let got = BufReader::new(forged)
        .read_until(b'\n', &mut line)
        .expect("read from the refused client");
    assert_eq!(
        got,
        0,
        "a refused client is sent {:?}",
        String::from_utf8_lossy(&line)
    );

    let host = std::thread::spawn(move || serve_counter(addr, &token));
    let mut stdout = child.stdout.take().expect("tear's stdout");
    let drained = std::thread::spawn(move || {
        let mut buf = Vec::new();
        stdout.read_to_end(&mut buf).expect("read tear's stdout");
        buf
    });
    let mut rest = String::new();
    stderr
        .read_to_string(&mut rest)
        .expect("read tear's stderr");
    let status = child.wait().expect("wait for tear");
    let stdout = String::from_utf8(drained.join().expect("join stdout")).expect("UTF-8 stdout");
    host.join().expect("the counter host");

    assert_eq!(status.code(), Some(0), "stdout: {stdout}\nstderr: {rest}");
    assert!(rest.contains("refused a connection"), "{rest}");
    assert!(rest.contains("without the run's token"), "{rest}");
    let rep = report(&stdout, &rest);
    assert_eq!(rep["status"], "pass", "{rep}");
    assert_eq!(rep["passed"], 2, "{rep}");
}

/// A dial-in listener that anything on the network could reach is refused at parse time: exit 3,
/// nothing on stdout, and no listener.
#[test]
fn a_non_loopback_listen_address_is_refused() {
    let root = repo_root();
    let out = Command::new(tear_bin())
        .arg("--json")
        .args(["test", "--listen", "0.0.0.0:9999"])
        .current_dir(&root)
        .output()
        .expect("run tear");
    assert_eq!(
        out.status.code(),
        Some(3),
        "stdout: {}\nstderr: {}",
        String::from_utf8_lossy(&out.stdout),
        String::from_utf8_lossy(&out.stderr)
    );
    assert!(
        out.stdout.is_empty(),
        "a usage error keeps stdout clean: {}",
        String::from_utf8_lossy(&out.stdout)
    );
    let err = String::from_utf8_lossy(&out.stderr);
    assert!(err.contains("loopback"), "{err}");
    assert!(err.contains("0.0.0.0:9999"), "{err}");
}

/// The targetless form takes its test from the dialing host, but it is still one single-test
/// run: flags it can't honour are refused before anything binds, not silently ignored. A listener
/// that had bound would have printed its banner and then waited for a host.
#[test]
fn a_targetless_listen_refuses_flags_it_cannot_honour() {
    let root = repo_root();
    let record = std::env::temp_dir().join("tear-tcp-listen-record");
    let record = record.to_string_lossy().into_owned();
    for (args, named) in [
        (
            vec!["test", "--listen", "127.0.0.1:0", "--twice"],
            "--twice",
        ),
        (
            vec![
                "test",
                "--listen",
                "127.0.0.1:0",
                "--record",
                &record,
                "--shrink",
                "tpbt1_abc",
            ],
            "--record",
        ),
    ] {
        let out = Command::new(tear_bin())
            .arg("--json")
            .args(&args)
            .current_dir(&root)
            .output()
            .expect("run tear");
        let stderr = String::from_utf8_lossy(&out.stderr);
        assert_eq!(out.status.code(), Some(3), "{args:?}: {stderr}");
        assert!(
            out.stdout.is_empty(),
            "a usage error keeps stdout clean: {}",
            String::from_utf8_lossy(&out.stdout)
        );
        assert!(stderr.contains(named), "{args:?}: {stderr}");
        assert!(
            !stderr.contains("tear: listening on"),
            "{args:?} was refused before it bound: {stderr}"
        );
    }
}

// ---------------------------------------------------------------------------
// The shipped Rust host helper (tear_host::dial) dials tear test --listen
// ---------------------------------------------------------------------------

struct HelperCounterHost;

impl tear_host::Host for HelperCounterHost {
    type App = u64;
    type Action = u64;
    type Reply = u64;
    type Snap = u64;

    fn open(&self, _ctx: &tear_host::HostCtx) -> Result<u64, tear_host::Failure> {
        Ok(0)
    }

    fn act(
        &self,
        app: &mut u64,
        action: u64,
        _ctx: &tear_host::HostCtx,
    ) -> Result<u64, tear_host::Failure> {
        *app += action;
        Ok(*app)
    }

    fn observe(&self, app: &u64, _ctx: &tear_host::HostCtx) -> Option<u64> {
        Some(*app)
    }
}

struct HelperCounterTest;

impl tear_host::Test for HelperCounterTest {
    type State = u64;
    type Action = u64;

    fn info(&self) -> tear_host::TestInfo {
        tear_host::TestInfo {
            id: "helper-counter".to_owned(),
            description: Some("a counter served by tear_host::dial".to_owned()),
            max_steps: Some(5),
            bug: None,
            services: None,
            hosts: vec!["counter".to_owned()],
            concurrency: None,
            allow_pending: None,
            processes: None,
        }
    }

    fn hosts(&self) -> tear_host::Hosts {
        tear_host::Hosts::new().host("counter", HelperCounterHost)
    }

    fn state(&self) -> u64 {
        0
    }

    fn choices(&self, w: &tear_host::World<'_, u64>) -> Vec<tear_host::Choice<u64>> {
        if *w.state < 3 {
            vec![tear_host::Choice::exact(1)]
        } else {
            Vec::new()
        }
    }

    fn act(
        &self,
        w: &mut tear_host::World<'_, u64>,
        action: u64,
    ) -> Result<(), tear_host::Failure> {
        *w.state += action;
        w.send("counter", action);
        Ok(())
    }

    fn reply(
        &self,
        w: &mut tear_host::World<'_, u64>,
        _sent: &tear_host::Sent,
        reply: Value,
    ) -> Result<(), tear_host::Failure> {
        let reply: u64 = serde_json::from_value(reply)
            .map_err(|e| tear_host::Failure::assert("reply", format!("not a count: {e}")))?;
        tear_host::expect_eq!("reply", reply, w.state);
        Ok(())
    }

    fn check(&self, w: &tear_host::World<'_, u64>) -> Result<(), tear_host::Failure> {
        tear_host::expect_eq!("count", *w.app::<u64>("counter"), w.state);
        Ok(())
    }
}

/// The CLI's standalone --listen listener is verified against the shipped Rust host helper,
/// not only a bespoke protocol host: tear_host::dial says hello with the printed token and
/// serves the test the listener runs.
#[test]
fn the_shipped_rust_host_helper_dials_the_standalone_listener() {
    let root = repo_root();
    let mut child = Command::new(tear_bin())
        .arg("--json")
        .args(["test", "--listen", "127.0.0.1:0", "--runs", "2"])
        .current_dir(&root)
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .spawn()
        .expect("start tear");
    let mut stderr = BufReader::new(child.stderr.take().expect("tear's stderr"));
    let (addr, token) = read_banner(&mut stderr);

    let token_env = SocketTokenEnv::set(&token);
    let host = std::thread::spawn(move || {
        tear_host::dial(vec![Box::new(HelperCounterTest)], addr.to_string(), "main")
    });
    let mut stdout = child.stdout.take().expect("tear's stdout");
    let drained = std::thread::spawn(move || {
        let mut buf = Vec::new();
        stdout.read_to_end(&mut buf).expect("read tear's stdout");
        buf
    });
    let mut rest = String::new();
    stderr
        .read_to_string(&mut rest)
        .expect("read tear's stderr");
    let status = child.wait().expect("wait for tear");
    let stdout = String::from_utf8(drained.join().expect("join stdout")).expect("UTF-8 stdout");
    let dialed = host.join().expect("the helper host");
    drop(token_env);
    dialed.unwrap_or_else(|e| panic!("tear_host::dial failed: {e}\nstderr: {rest}"));

    assert_eq!(status.code(), Some(0), "stdout: {stdout}\nstderr: {rest}");
    let rep = report(&stdout, &rest);
    assert_eq!(rep["operation"], "test", "{rep}");
    assert_eq!(rep["testId"], "helper-counter", "{rep}");
    assert_eq!(rep["status"], "pass", "{rep}");
    assert_eq!(rep["passed"], 2, "{rep}");
}
