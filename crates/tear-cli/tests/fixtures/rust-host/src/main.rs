//! A small Rust test host for tear-cli's integration tests: a counter whose planted bug skips
//! a count. It speaks protocol v4 directly through `tear-protocol`'s codecs.

use serde_json::{json, Value};
use std::io::{BufRead, BufReader, Write};
use tear_protocol::{
    decode_reassembled_request, encode_chunked_frame, encode_hello, encode_reply, take_channel,
    CoverRequirement, ErrorKind, FailureWire, FrameReassembler, Hello, Label, Limits, Reply,
    ReplyError, ReplyOutcome, Request, TestInfo,
};

fn raw(value: Value) -> Box<serde_json::value::RawValue> {
    serde_json::value::to_raw_value(&value).unwrap()
}

struct Counter {
    id: String,
    bug: bool,
    n: u64,
    promised: u64,
    flag: bool,
    checks: u64,
    steps: u64,
}

fn info(id: &str, description: &str, max_steps: u32, bug: Option<&str>, host: &str) -> Value {
    info_cover(id, description, max_steps, bug, host, None)
}

fn info_cover(
    id: &str,
    description: &str,
    max_steps: u32,
    bug: Option<&str>,
    host: &str,
    cover: Option<Vec<CoverRequirement>>,
) -> Value {
    serde_json::to_value(TestInfo {
        id: id.to_owned(),
        description: Some(description.to_owned()),
        max_steps: Some(max_steps),
        bug: bug.map(str::to_owned),
        services: None,
        hosts: vec![host.to_owned()],
        concurrency: None,
        allow_pending: None,
        processes: None,
        cover,
    })
    .unwrap()
}

fn infos() -> Value {
    let mut tests = vec![info(
        "rust-counter",
        "a counter whose planted bug skips a count",
        6,
        Some("skip"),
        "counter",
    )];
    // Opt-in so the counter tests elsewhere in the suite don't run them.
    if std::env::var("RUST_HOST_ENV_TESTS").as_deref() == Ok("1") {
        tests.push(info(
            "rust-env-unset",
            "the host sees tear's canonical environment and the parent's other variables",
            1,
            None,
            "env",
        ));
        tests.push(info(
            "rust-env-passthrough",
            "TEAR_PASSTHROUGH_ENV passes the parent's listed variables",
            1,
            None,
            "env",
        ));
    }
    if std::env::var("RUST_LABEL_TESTS").as_deref() == Ok("1") {
        tests.push(info(
            "rust-labels",
            "a counter that collects labels at boot and after steps",
            4,
            None,
            "counter",
        ));
        tests.push(info(
            "rust-label-toggle",
            "a counter whose labels are opt-in with RUST_LABEL_COLLECT=1",
            4,
            None,
            "counter",
        ));
        tests.push(info_cover(
            "rust-label-cover",
            "a counter whose cover requirement is met",
            4,
            None,
            "counter",
            Some(vec![CoverRequirement {
                label: "all".to_owned(),
                min_percent: 0.0,
            }]),
        ));
        tests.push(info_cover(
            "rust-label-cover-fail",
            "a counter whose cover requirement is never hit",
            4,
            None,
            "counter",
            Some(vec![CoverRequirement {
                label: "never".to_owned(),
                min_percent: 99.0,
            }]),
        ));
        tests.push(info_cover(
            "rust-label-cover-cap",
            "a counter whose never-hit cover requirement fails its declared run count",
            4,
            None,
            "counter",
            Some(vec![CoverRequirement {
                label: "never".to_owned(),
                min_percent: 5.0,
            }]),
        ));
        tests.push(info_cover(
            "rust-label-cover-slow",
            "a counter whose first trial outlasts a small --time budget and fails cover",
            4,
            None,
            "counter",
            Some(vec![CoverRequirement {
                label: "never".to_owned(),
                min_percent: 10.0,
            }]),
        ));
    }
    json!({ "tests": tests })
}

fn choices(counter: &Counter) -> Reply {
    let mut reply = Reply::quiet(0);
    let mut choices = Vec::new();
    if counter.id.starts_with("rust-label") {
        if counter.promised < 3 {
            choices.push(json!({ "action": { "kind": "inc" } }));
            choices.push(json!({ "action": { "kind": "flip" } }));
        }
    } else if counter.promised < 3 {
        choices.push(json!({ "action": { "kind": "inc" } }));
    }
    reply.outcome = ReplyOutcome::Result(raw(json!({ "choices": choices })));
    reply
}

/// The variables the env tests read, and what each test expects: tear's canonical value unless
/// TEAR_PASSTHROUGH_ENV asked for the parent's.
fn expected_env(id: &str) -> Vec<(&'static str, &'static str)> {
    let tz = if id == "rust-env-passthrough" {
        "Pacific/Auckland"
    } else {
        "UTC"
    };
    vec![
        ("TZ", tz),
        ("TEAR_PROBE", "hello"),
        ("BUN_OPTIONS", "--preload=/tmp/tear-tracer.js"),
    ]
}

fn failure(expected: Value, observed: Value) -> Reply {
    named_failure("count-agrees", expected, observed)
}

fn named_failure(name: &str, expected: Value, observed: Value) -> Reply {
    let message = format!("{expected} != {observed}");
    let mut reply = Reply::quiet(0);
    reply.outcome = ReplyOutcome::Failed(ReplyError {
        kind: ErrorKind::Assert,
        message: message.clone(),
        stack: None,
        failure: Some(FailureWire {
            name: Some(name.to_owned()),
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
        id: "rust-counter".to_owned(),
        bug: false,
        n: 0,
        promised: 0,
        flag: false,
        checks: 0,
        steps: 0,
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
                reply.outcome = ReplyOutcome::Result(raw(infos()));
                reply
            }
            Request::Open { test, bug, .. } => {
                counter = Counter {
                    id: test.unwrap_or_else(|| "rust-counter".to_owned()),
                    bug: bug.as_deref() == Some("skip"),
                    n: 0,
                    promised: 0,
                    flag: false,
                    checks: 0,
                    steps: 0,
                };
                if counter.id == "rust-label-cover-slow" {
                    std::thread::sleep(std::time::Duration::from_millis(1150));
                }
                let mut reply = Reply::quiet(request_id);
                let collect = counter.id != "rust-label-toggle"
                    || std::env::var("RUST_LABEL_COLLECT").as_deref() == Ok("1");
                if counter.id.starts_with("rust-label") && collect {
                    reply.labels = vec![Label::event("boot-open")];
                }
                reply
            }
            Request::Choices { .. } => choices(&counter),
            Request::Act { action, .. } => {
                let action: Value = serde_json::from_str(action.get()).unwrap();
                match action["kind"].as_str() {
                    Some("inc") => {
                        counter.promised += 1;
                        counter.n += if counter.bug && counter.n == 2 { 2 } else { 1 };
                        counter.steps += 1;
                    }
                    Some("flip") => {
                        counter.flag = !counter.flag;
                        counter.steps += 1;
                    }
                    _ => {}
                }
                let mut reply = Reply::quiet(request_id);
                reply.outcome = ReplyOutcome::Result(raw(json!(counter.n)));
                reply.state = Some(raw(json!({ "promised": counter.promised })));
                reply
            }
            Request::Check { .. } => {
                let mut reply = if counter.id.starts_with("rust-env") {
                    let expected = expected_env(&counter.id);
                    let observed: Vec<(&str, String)> = expected
                        .iter()
                        .map(|(name, _)| (*name, std::env::var(name).unwrap_or_default()))
                        .collect();
                    if let Some((name, want)) =
                        expected.iter().find(|(name, want)| {
                            std::env::var(name).unwrap_or_default() != **want
                        })
                    {
                        named_failure(
                            "host-env",
                            json!({ *name: want }),
                            json!(observed
                                .iter()
                                .map(|(n, v)| (n.to_string(), json!(v)))
                                .collect::<serde_json::Map<_, _>>()),
                        )
                    } else {
                        Reply::quiet(request_id)
                    }
                } else if counter.n != counter.promised {
                    failure(json!(counter.promised), json!(counter.n))
                } else {
                    Reply::quiet(request_id)
                };
                if counter.id.starts_with("rust-label") {
                    counter.checks += 1;
                    let collect = counter.id != "rust-label-toggle"
                        || std::env::var("RUST_LABEL_COLLECT").as_deref() == Ok("1");
                    if collect {
                        let mut labels = vec![Label::event("all")];
                        if counter.id == "rust-label-toggle" {
                            labels.push(Label::event("toggle"));
                        }
                        if counter.flag {
                            labels.push(Label::event("flagged"));
                        }
                        if counter.n >= 2 {
                            labels.push(Label::event("two-plus"));
                        }
                        if counter.checks == 1 {
                            labels.push(Label::event("boot-check"));
                            labels.push(Label::in_category("phase", "boot-phase"));
                        } else {
                            labels.push(Label::event("after-step"));
                            labels.push(Label::in_category("phase", "step-phase"));
                        }
                        reply.labels = labels;
                    }
                }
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
