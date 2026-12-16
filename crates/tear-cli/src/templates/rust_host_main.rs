use serde_json::{json, Value};
use std::io::{BufRead, BufReader, Write};
use tear_protocol::{
    decode_reassembled_request, encode_chunked_frame, encode_reply, take_channel, FrameReassembler,
    Limits, Reply, ReplyOutcome, Request, TestInfo,
};

fn raw(value: Value) -> Box<serde_json::value::RawValue> {
    serde_json::value::to_raw_value(&value).unwrap()
}

fn channel() -> (Box<dyn BufRead>, Box<dyn Write>) {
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
    let mut total = 0i64;
    for line in input.lines() {
        let Ok(line) = line else { break };
        if line.trim().is_empty() {
            continue;
        }
        let Some(frame) = reassembler.push_line(line.as_bytes()).expect("a frame") else {
            continue;
        };
        let (id, request) = decode_reassembled_request(&frame, limits).expect("a request");
        let mut reply = Reply::quiet(id);
        match request {
            Request::Describe => {
                let info = TestInfo {
                    id: "counter".to_owned(),
                    description: Some("a counter, served by this host process".to_owned()),
                    max_steps: Some(12),
                    bug: None,
                    services: None,
                    hosts: vec!["counter".to_owned()],
                    concurrency: None,
                    allow_pending: None,
                    processes: None,
                    cover: None,
                };
                reply.outcome = ReplyOutcome::Result(raw(json!({ "tests": [info] })));
            }
            Request::Open { .. } => total = 0,
            Request::Choices { .. } => {
                reply.outcome = ReplyOutcome::Result(raw(json!({
                    "choices": [
                        { "weight": 3, "action": { "Add": { "n": 1 } } },
                        { "action": { "Add": { "n": 2 } } }
                    ]
                })));
            }
            Request::Act { action, .. } => {
                let action: Value = serde_json::from_str(action.get()).unwrap();
                total += action["Add"]["n"].as_i64().unwrap_or(0);
                reply.outcome = ReplyOutcome::Result(raw(json!({ "total": total })));
            }
            Request::Settle { .. } => {
                reply.outcome = ReplyOutcome::Result(raw(json!({ "total": total })));
            }
            Request::Check { .. } | Request::Close => {}
            Request::Reply { .. } | Request::Turn { .. } | Request::Evict { .. } => {}
        }
        let line = encode_reply(&reply).expect("a reply");
        for chunk in encode_chunked_frame(&line, id, limits).expect("a chunked reply") {
            stdout.write_all(&chunk).unwrap();
        }
        stdout.flush().unwrap();
    }
}
