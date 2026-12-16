//! Dial-in hosts over loopback TCP: the shipped `dial` helper and `serve_tests` with
//! `TEAR_SOCKET` say hello in protocol v4 and serve a full describe/open/act/check/close round
//! trip against a real listener on 127.0.0.1:0.

use serde_json::{json, Value};
use std::collections::BTreeMap;
use std::ffi::OsString;
use std::io::{BufRead, BufReader, Write};
use std::net::{Shutdown, TcpListener, TcpStream};
use std::sync::Mutex;
use tear_host::{
    expect_eq, serve_tests, Choice, Failure, Host, HostCtx, Hosts, Sent, Test, TestInfo, World,
};
use tear_protocol::{
    encode_request, FrameReassembler, Limits, ReplyOutcome, Request, StepSchedules,
};

const T0: u64 = 1_767_225_600_000_000_000;

/// Environment variables are process-wide; the tests here that set them run one at a time.
static ENV_LOCK: Mutex<()> = Mutex::new(());

struct EnvGuard {
    saved: Vec<(&'static str, Option<OsString>)>,
}

impl EnvGuard {
    fn new(keys: &[&'static str]) -> Self {
        let saved = keys
            .iter()
            .map(|&key| (key, std::env::var_os(key)))
            .collect();
        Self { saved }
    }
}

impl Drop for EnvGuard {
    fn drop(&mut self) {
        for &(key, ref old) in &self.saved {
            match old {
                Some(value) => std::env::set_var(key, value),
                None => std::env::remove_var(key),
            }
        }
    }
}

struct CounterHost;

impl Host for CounterHost {
    type App = u64;
    type Action = u64;
    type Reply = u64;
    type Snap = u64;

    fn open(&self, _ctx: &HostCtx) -> Result<u64, Failure> {
        Ok(0)
    }

    fn act(&self, app: &mut u64, action: u64, _ctx: &HostCtx) -> Result<u64, Failure> {
        *app += action;
        Ok(*app)
    }

    fn observe(&self, app: &u64, _ctx: &HostCtx) -> Option<u64> {
        Some(*app)
    }
}

struct Counter;

impl Test for Counter {
    type State = u64;
    type Action = u64;

    fn info(&self) -> TestInfo {
        TestInfo {
            id: "counter".to_owned(),
            description: Some("adds".to_owned()),
            max_steps: Some(4),
            bug: None,
            services: None,
            hosts: vec!["counter".to_owned()],
            concurrency: None,
            allow_pending: None,
            processes: None,
        }
    }

    fn hosts(&self) -> Hosts {
        Hosts::new().host("counter", CounterHost)
    }

    fn state(&self) -> u64 {
        0
    }

    fn choices(&self, _w: &World<'_, u64>) -> Vec<Choice<u64>> {
        vec![Choice::exact(1)]
    }

    fn act(&self, w: &mut World<'_, u64>, action: u64) -> Result<(), Failure> {
        *w.state += action;
        w.send("counter", action);
        Ok(())
    }

    fn reply(&self, w: &mut World<'_, u64>, _sent: &Sent, reply: Value) -> Result<(), Failure> {
        let reply: u64 = serde_json::from_value(reply).map_err(|e| {
            Failure::assert("reply", format!("the counter's reply isn't a count: {e}"))
        })?;
        expect_eq!("reply", reply, w.state);
        Ok(())
    }

    fn check(&self, w: &World<'_, u64>) -> Result<(), Failure> {
        expect_eq!("count", *w.app::<u64>("counter"), w.state);
        Ok(())
    }
}

fn open_req(id_test: &str) -> Request {
    Request::Open {
        seed: 1,
        now_ns: T0,
        nodes: vec!["counter".into()],
        urls: BTreeMap::new(),
        data_dir: String::new(),
        shared_dir: None,
        record_dir: None,
        test: Some(id_test.to_owned()),
        bug: None,
        restart: false,
    }
}

/// describe, open, act (+4), check, close — every op a dialed host answers.
fn script() -> Vec<u8> {
    let requests = [
        (1, Request::Describe),
        (2, open_req("counter")),
        (
            3,
            Request::Act {
                node: "counter".into(),
                now_ns: T0,
                action: serde_json::value::to_raw_value(&json!(4)).unwrap(),
                schedules: StepSchedules::default(),
            },
        ),
        (
            4,
            Request::Check {
                now_ns: T0,
                calls: Vec::new(),
            },
        ),
        (5, Request::Close),
    ];
    let mut buf = Vec::new();
    for (id, request) in requests {
        buf.extend(encode_request(id, &request).unwrap());
    }
    buf
}

fn read_hello(reader: &mut BufReader<TcpStream>) -> Value {
    let mut line = String::new();
    reader.read_line(&mut line).unwrap();
    serde_json::from_str(&line).unwrap()
}

fn decode_replies(out: &[u8]) -> Vec<tear_protocol::Reply> {
    let limits = Limits::default();
    let mut reassembler = FrameReassembler::with_default_cap(limits);
    let mut replies = Vec::new();
    for line in out.split(|&b| b == b'\n').filter(|line| !line.is_empty()) {
        if let Some(frame) = reassembler.push_line(line).unwrap() {
            replies.push(tear_protocol::decode_reassembled_reply(&frame, limits).unwrap());
        }
    }
    replies
}

fn assert_full_round_trip(replies: &[tear_protocol::Reply]) {
    assert_eq!(replies.len(), 5, "one reply per request");
    assert_eq!(replies[0].id, 1);
    match &replies[0].outcome {
        ReplyOutcome::Result(raw) => {
            let described: Value = serde_json::from_str(raw.get()).unwrap();
            assert_eq!(described["tests"][0]["id"], "counter");
            assert_eq!(described["tests"][0]["hosts"], json!(["counter"]));
        }
        other => panic!("describe failed: {other:?}"),
    }
    assert!(
        matches!(replies[1].outcome, ReplyOutcome::Plain),
        "open failed: {:?}",
        replies[1].outcome
    );
    assert!(
        matches!(replies[3].outcome, ReplyOutcome::Plain),
        "check failed: {:?}",
        replies[3].outcome
    );
    assert!(
        matches!(replies[4].outcome, ReplyOutcome::Plain),
        "close failed: {:?}",
        replies[4].outcome
    );
    match &replies[2].outcome {
        ReplyOutcome::Result(raw) => {
            let count: u64 = serde_json::from_str(raw.get()).unwrap();
            assert_eq!(count, 4);
        }
        other => panic!("act failed: {other:?}"),
    }
}

#[test]
fn dial_helper_says_hello_and_serves_over_loopback_tcp() {
    let _lock = ENV_LOCK.lock().unwrap_or_else(|e| e.into_inner());
    let _env = EnvGuard::new(&["TEAR_SOCKET_TOKEN"]);
    std::env::set_var("TEAR_SOCKET_TOKEN", "0a1b2c3d");
    let listener = TcpListener::bind("127.0.0.1:0").unwrap();
    let addr = listener.local_addr().unwrap();

    let host = std::thread::spawn(move || {
        tear_host::dial(vec![Box::new(Counter)], format!("tcp://{addr}"), "api")
    });
    let (mut stream, _) = listener.accept().unwrap();
    let mut reader = BufReader::new(stream.try_clone().unwrap());
    assert_eq!(
        read_hello(&mut reader),
        json!({ "v": 4, "hello": "host", "name": "api", "token": "0a1b2c3d" })
    );
    assert!(
        std::env::var_os("TEAR_SOCKET_TOKEN").is_none(),
        "dial removes the token from the environment before serving"
    );

    stream.write_all(&script()).unwrap();
    stream.shutdown(Shutdown::Write).unwrap();
    let mut out = Vec::new();
    for line in reader.lines() {
        let line = line.unwrap();
        out.extend_from_slice(line.as_bytes());
        out.push(b'\n');
    }
    let replies = decode_replies(&out);
    assert_full_round_trip(&replies);
    host.join().unwrap().unwrap();
}

#[test]
fn serve_tests_dials_tear_socket_over_loopback_tcp() {
    let _lock = ENV_LOCK.lock().unwrap_or_else(|e| e.into_inner());
    let _env = EnvGuard::new(&["TEAR_SOCKET", "TEAR_HOST", "TEAR_SOCKET_TOKEN"]);
    let listener = TcpListener::bind("127.0.0.1:0").unwrap();
    let addr = listener.local_addr().unwrap();
    std::env::set_var("TEAR_SOCKET", addr.to_string());
    std::env::set_var("TEAR_HOST", "api");
    std::env::set_var("TEAR_SOCKET_TOKEN", "deadbeef");

    let host = std::thread::spawn(|| serve_tests(vec![Box::new(Counter)]));
    let (mut stream, _) = listener.accept().unwrap();
    let mut reader = BufReader::new(stream.try_clone().unwrap());
    assert_eq!(
        read_hello(&mut reader),
        json!({ "v": 4, "hello": "host", "name": "api", "token": "deadbeef" })
    );

    stream.write_all(&script()).unwrap();
    stream.shutdown(Shutdown::Write).unwrap();
    let mut out = Vec::new();
    for line in reader.lines() {
        let line = line.unwrap();
        out.extend_from_slice(line.as_bytes());
        out.push(b'\n');
    }
    let replies = decode_replies(&out);
    assert_full_round_trip(&replies);
    host.join().unwrap().unwrap();
}
