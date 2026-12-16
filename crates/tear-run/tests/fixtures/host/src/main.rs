//! A tiny Rust test host for tear-run's integration tests: a counter with a planted bug, an
//! assertion with a nested diff, requests at a stand-in service, and a call the app abandons.
//!
//! It speaks protocol v4 by hand over stdin/stdout (through `tear-protocol`'s codecs): an act's
//! reply carries its result and any service reply the test recorded, in call order.

use serde_json::{json, Value};
use std::io::{BufRead, BufReader, Write};
use std::net::TcpStream;
use tear_protocol::{
    decode_reassembled_request, encode_chunked_frame, encode_hello, encode_reply, take_channel,
    Command, ErrorKind, FailureWire, FrameReassembler, Hello, Limits, OpenCall, Reply, ReplyError,
    ReplyOutcome, Request, TestInfo,
};

struct Host {
    id: String,
    bug: Option<String>,
    promised: u64,
    n: u64,
    response: Option<String>,
    stream: Option<TcpStream>,
    sent: bool,
    url: Option<String>,
}

impl Host {
    fn new(id: &str) -> Self {
        Self {
            id: id.to_owned(),
            bug: None,
            promised: 0,
            n: 0,
            response: None,
            stream: None,
            sent: false,
            url: None,
        }
    }

    fn raw(value: Value) -> Box<serde_json::value::RawValue> {
        serde_json::value::to_raw_value(&value).unwrap()
    }

    fn info_for(id: &str) -> Value {
        let info = match id {
            "counter" => TestInfo {
                id: "counter".to_owned(),
                description: Some("a counter whose planted bug skips a count".to_owned()),
                max_steps: Some(16),
                bug: Some("skip".to_owned()),
                services: None,
                hosts: vec!["app".to_owned()],
                concurrency: None,
                allow_pending: None,
                processes: None,
                cover: None,
            },
            "identity" => TestInfo {
                id: "identity".to_owned(),
                description: Some("a nested assert that names the field it differs on".to_owned()),
                max_steps: Some(2),
                bug: None,
                services: None,
                hosts: vec!["app".to_owned()],
                concurrency: None,
                allow_pending: None,
                processes: None,
                cover: None,
            },
            "service" => TestInfo {
                id: "service".to_owned(),
                description: Some("answers the app's open call by id".to_owned()),
                max_steps: Some(6),
                bug: None,
                services: Some(vec!["llm".to_owned()]),
                hosts: vec!["app".to_owned()],
                concurrency: None,
                allow_pending: None,
                processes: None,
                cover: None,
            },
            "peer-closed" => TestInfo {
                id: "peer-closed".to_owned(),
                description: Some("a request whose app hung up is not an open call".to_owned()),
                max_steps: Some(3),
                bug: None,
                services: Some(vec!["llm".to_owned()]),
                hosts: vec!["app".to_owned()],
                concurrency: None,
                allow_pending: None,
                processes: None,
                cover: None,
            },
            "rounds" => TestInfo {
                id: "rounds".to_owned(),
                description: Some("a test that accepts concurrent rounds of two acts".to_owned()),
                max_steps: Some(6),
                bug: None,
                services: None,
                hosts: vec!["app".to_owned()],
                concurrency: Some(2),
                allow_pending: None,
                processes: None,
                cover: None,
            },
            "big" => TestInfo {
                id: "big".to_owned(),
                description: Some("a frame over the chunking limit, both ways".to_owned()),
                max_steps: Some(1),
                bug: None,
                services: None,
                hosts: vec!["app".to_owned()],
                concurrency: None,
                allow_pending: None,
                processes: None,
                cover: None,
            },
            "record" => TestInfo {
                id: "record".to_owned(),
                description: Some("writes the recordDir its open got".to_owned()),
                max_steps: Some(1),
                bug: None,
                services: None,
                hosts: vec!["app".to_owned()],
                concurrency: None,
                allow_pending: None,
                processes: None,
                cover: None,
            },
            other => panic!("no test {other:?}"),
        };
        serde_json::to_value(info).unwrap()
    }

    const TESTS: &'static [&'static str] = &[
        "counter",
        "identity",
        "service",
        "peer-closed",
        "rounds",
        "big",
        "record",
    ];

    fn choices(&self, calls: &[OpenCall]) -> Reply {
        let mut reply = Reply::quiet(0);
        let choices: Vec<Value> = match self.id.as_str() {
            "counter" => {
                if self.promised >= 4 {
                    Vec::new()
                } else {
                    vec![
                        json!({ "action": { "kind": "inc" } }),
                        json!({ "weight": 6, "action": { "kind": "noop" } }),
                    ]
                }
            }
            "identity" => vec![json!({ "action": { "kind": "inc" } })],
            "service" => {
                if self.response.is_some() {
                    Vec::new()
                } else if let Some(call) = calls.first() {
                    vec![json!({
                        "action": {
                            "llm": {
                                "call": call.id,
                                "part": { "kind": "respond", "bytes": &b"HTTP/1.1 200 OK\r\nContent-Length: 2\r\nConnection: close\r\n\r\nok"[..] },
                            }
                        }
                    })]
                } else {
                    vec![json!({ "action": { "kind": "request" } })]
                }
            }
            "peer-closed" => vec![json!({ "action": { "kind": "request" } })],
            "rounds" => {
                if self.promised >= 6 {
                    Vec::new()
                } else {
                    vec![json!({ "action": { "kind": "inc" } })]
                }
            }
            "big" => {
                if self.n == 0 {
                    vec![json!({ "action": { "kind": "echo", "blob": "Z".repeat(1_400_000) } })]
                } else {
                    Vec::new()
                }
            }
            _ => Vec::new(),
        };
        reply.outcome = ReplyOutcome::Result(Self::raw(json!({ "choices": choices })));
        reply
    }

    fn act(&mut self, action: &Value) -> Reply {
        let mut reply = Reply::quiet(0);
        match self.id.as_str() {
            "counter" => {
                if action["kind"] == "inc" {
                    self.promised += 1;
                    if self.bug.as_deref() == Some("skip") && self.n == 2 {
                        self.n += 2;
                    } else {
                        self.n += 1;
                    }
                }
                reply.outcome = ReplyOutcome::Result(Self::raw(json!(self.n)));
            }
            "identity" => {
                self.n += 1;
                reply.outcome = ReplyOutcome::Result(Self::raw(json!(self.n)));
            }
            "service" => {
                if action["kind"] == "request" {
                    let url = self.url.clone().expect("an open URL");
                    let addr = url.trim_start_matches("http://").to_owned();
                    let mut stream = TcpStream::connect(addr).expect("connect the stand-in");
                    let body = "{\"prompt\":\"hi\"}";
                    let request = format!(
                        "POST /v1/chat HTTP/1.1\r\nHost: llm.tear.test\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{}",
                        body.len(),
                        body
                    );
                    stream.write_all(request.as_bytes()).unwrap();
                    stream.flush().unwrap();
                    // Give the stand-in's reader a moment to record the call before tear lists it.
                    std::thread::sleep(std::time::Duration::from_millis(20));
                    self.stream = Some(stream);
                } else if let Some(llm) = action.get("llm") {
                    reply.commands.push(Command::ServiceReply {
                        service: "llm".to_owned(),
                        call: llm["call"].as_str().unwrap_or_default().to_owned(),
                        part: Self::raw(llm["part"].clone()),
                    });
                }
                reply.outcome = ReplyOutcome::Result(Self::raw(Value::Null));
            }
            "peer-closed" => {
                let url = self.url.clone().expect("an open URL");
                let addr = url.trim_start_matches("http://").to_owned();
                let mut stream = TcpStream::connect(addr).expect("connect the stand-in");
                stream
                    .write_all(b"POST /v1/chat HTTP/1.1\r\nHost: llm.tear.test\r\nContent-Length: 2\r\nConnection: close\r\n\r\n{}")
                    .unwrap();
                drop(stream);
                self.sent = true;
                reply.outcome = ReplyOutcome::Result(Self::raw(Value::Null));
            }
            "rounds" => {
                self.n += 1;
                self.promised += 1;
                reply.outcome = ReplyOutcome::Result(Self::raw(json!(self.n)));
            }
            "big" => {
                let blob = action["blob"].as_str().expect("a blob").to_owned();
                self.n = blob.len() as u64;
                reply.outcome = ReplyOutcome::Result(Self::raw(json!(blob)));
            }
            _ => reply.outcome = ReplyOutcome::Result(Self::raw(Value::Null)),
        }
        reply
    }

    fn failure(name: &str, message: String, expected: Option<Value>, observed: Option<Value>) -> Reply {
        let failure = FailureWire {
            name: Some(name.to_owned()),
            message: message.clone(),
            expected: expected.map(Self::raw),
            observed: observed.map(Self::raw),
            pattern: None,
            known_bug: false,
            issue: None,
        };
        let mut reply = Reply::quiet(0);
        reply.outcome = ReplyOutcome::Failed(ReplyError {
            kind: ErrorKind::Assert,
            message,
            stack: None,
            failure: Some(failure),
                    phase: None,
        });
        reply
    }

    fn check(&self, calls: &[OpenCall]) -> Reply {
        match self.id.as_str() {
            "counter" | "rounds" => {
                if self.n != self.promised {
                    return Self::failure(
                        "count-agrees",
                        format!("{} != {}", self.promised, self.n),
                        Some(json!(self.promised)),
                        Some(json!(self.n)),
                    );
                }
            }
            "identity" => {
                let expected = json!({ "count": self.promised });
                let observed = json!({ "count": self.n });
                if expected != observed {
                    return Self::failure(
                        "count",
                        format!("{expected} != {observed}"),
                        Some(expected),
                        Some(observed),
                    );
                }
            }
            "service" => {
                if let Some(response) = &self.response {
                    if response != "ok" {
                        return Self::failure(
                            "response",
                            format!("the app read {response:?}, not ok"),
                            None,
                            None,
                        );
                    }
                }
            }
            "peer-closed" => {
                if self.sent && !calls.is_empty() {
                    return Self::failure(
                        "peer-closed",
                        format!("{} abandoned call(s) are still listed", calls.len()),
                        None,
                        None,
                    );
                }
            }
            "big" => {
                if self.n != 0 && self.n != 1_400_000 {
                    return Self::failure(
                        "blob-size",
                        "the blob came back short".to_owned(),
                        None,
                        None,
                    );
                }
            }
            _ => {}
        }
        Reply::quiet(0)
    }

    fn quiet(&mut self) {
        let Some(mut stream) = self.stream.take() else {
            return;
        };
        let _ = stream.set_read_timeout(Some(std::time::Duration::from_millis(100)));
        let mut buf = Vec::new();
        let mut chunk = [0u8; 4096];
        loop {
            match std::io::Read::read(&mut stream, &mut chunk) {
                Ok(0) => break,
                Ok(n) => buf.extend_from_slice(&chunk[..n]),
                Err(_) => break,
            }
        }
        let text = String::from_utf8_lossy(&buf).into_owned();
        if let Some((_, body)) = text.split_once("\r\n\r\n") {
            if !body.is_empty() {
                self.response = Some(body.to_owned());
                return;
            }
        }
        self.stream = Some(stream);
    }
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
            let mut stream = TcpStream::connect(path).expect("dial tear");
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
    let mut args = std::env::args().skip(1);
    let id = args.next().unwrap_or_else(|| "counter".to_owned());
    let mut host = Host::new(&id);
    let (input, mut stdout) = channel();
    let limits = Limits::default();
    let mut reassembler = FrameReassembler::with_default_cap(limits);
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
                let tests: Vec<Value> = Host::TESTS.iter().map(|id| Host::info_for(id)).collect();
                reply.outcome = ReplyOutcome::Result(Host::raw(json!({ "tests": tests })));
                reply
            }
            Request::Open {
                test,
                bug,
                record_dir,
                urls,
                ..
            } => {
                host = Host::new(test.as_deref().unwrap_or(&id));
                host.bug = bug;
                host.url = urls.get("llm").cloned();
                if let Some(dir) = record_dir {
                    std::fs::write(std::path::Path::new(&dir).join("opened.txt"), &dir).unwrap();
                }
                Reply::quiet(request_id)
            }
            Request::Choices { calls, .. } => host.choices(&calls),
            Request::Act { action, .. } => {
                let action: Value = serde_json::from_str(action.get()).unwrap();
                host.act(&action)
            }
            Request::Check { calls, .. } => host.check(&calls),
            Request::Settle { .. } => {
                host.quiet();
                let mut reply = Reply::quiet(request_id);
                reply.outcome = ReplyOutcome::Result(Host::raw(json!(host.n)));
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
