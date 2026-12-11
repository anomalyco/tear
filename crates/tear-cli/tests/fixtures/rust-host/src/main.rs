//! A small Rust test host for tear-cli's integration tests: a counter whose planted bug skips
//! a count. It speaks protocol v4 directly through `tear-protocol`'s codecs.

use serde_json::{json, Value};
use std::io::{BufRead, BufReader, Write};
use tear_protocol::{
    decode_reassembled_request, encode_chunked_frame, encode_hello, encode_reply, take_channel,
    ErrorKind, FailureWire, FrameReassembler, Hello, Limits, Reply, ReplyError, ReplyOutcome,
    Request, TestInfo,
};

fn raw(value: Value) -> Box<serde_json::value::RawValue> {
    serde_json::value::to_raw_value(&value).unwrap()
}

struct Counter {
    bug: bool,
    n: u64,
    promised: u64,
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

fn choices(counter: &Counter) -> Reply {
    let mut reply = Reply::quiet(0);
    let mut choices = Vec::new();
    if counter.promised < 3 {
        choices.push(json!({ "action": { "kind": "inc" } }));
    }
    reply.outcome = ReplyOutcome::Result(raw(json!({ "choices": choices })));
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

fn hello() -> Hello {
    let name = std::env::var("TEAR_HOST").unwrap_or_else(|_| "main".to_owned());
    let hello = Hello::host(name);
    match std::env::var("TEAR_SOCKET_TOKEN") {
        Ok(token) if !token.is_empty() => hello.with_token(token),
        _ => hello,
    }
}

fn channel() -> (Box<dyn BufRead>, Box<dyn Write>) {
    if let Ok(path) = std::env::var("TEAR_SOCKET") {
        #[cfg(unix)]
        {
            let mut stream = std::os::unix::net::UnixStream::connect(path).expect("dial tear");
            stream.write_all(&encode_hello(&hello())).unwrap();
            let read = stream.try_clone().unwrap();
            return (Box::new(BufReader::new(read)), Box::new(stream));
        }
        #[cfg(not(unix))]
        {
            let mut stream = std::net::TcpStream::connect(path).expect("dial tear");
            stream.write_all(&encode_hello(&hello())).unwrap();
            let read = stream.try_clone().unwrap();
            return (Box::new(BufReader::new(read)), Box::new(stream));
        }
    }
    #[cfg(unix)]
    {
        use std::os::unix::io::FromRawFd;
        let (read, write) = take_channel().unwrap_or((0, 1));
        // SAFETY: tear gave this process these descriptors; this host owns them from here.
        let input = unsafe { std::fs::File::from_raw_fd(read) };
        let output = unsafe { std::fs::File::from_raw_fd(write) };
        return (Box::new(BufReader::new(input)), Box::new(output));
    }
    #[cfg(not(unix))]
    {
        (Box::new(BufReader::new(std::io::stdin())), Box::new(std::io::stdout()))
    }
}

fn main() {
    let (input, mut stdout) = channel();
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
        let (request_id, request) =
            decode_reassembled_request(&frame, limits).expect("a request");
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
            stdout.write_all(&chunk).unwrap();
        }
        stdout.flush().unwrap();
    }
}
