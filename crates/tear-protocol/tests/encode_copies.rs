//! Encoding writes a request or a reply straight from the caller's value: the number of
//! allocations doesn't grow with the fields it carries, and a frame that fits is sent as it is.

use serde_json::value::RawValue;
use std::alloc::{GlobalAlloc, Layout, System};
use std::borrow::Cow;
use std::cell::Cell;
use tear_protocol::{
    encode_reply, encode_request, frame_lines, Command, DoneEntry, ErrorKind, Event, Label, Limits,
    NodeInfo, OpenCall, Reply, ReplyError, ReplyOutcome, Request, StepSchedules, TurnBody,
};

/// Counts this thread's allocations, so tests running side by side don't see each other's.
struct Counting;

thread_local! {
    static ALLOCS: Cell<usize> = const { Cell::new(0) };
}

fn count() {
    let _ = ALLOCS.try_with(|n| n.set(n.get() + 1));
}

unsafe impl GlobalAlloc for Counting {
    unsafe fn alloc(&self, layout: Layout) -> *mut u8 {
        count();
        System.alloc(layout)
    }
    unsafe fn dealloc(&self, ptr: *mut u8, layout: Layout) {
        System.dealloc(ptr, layout);
    }
    unsafe fn realloc(&self, ptr: *mut u8, layout: Layout, size: usize) -> *mut u8 {
        count();
        System.realloc(ptr, layout, size)
    }
}

#[global_allocator]
static COUNTING: Counting = Counting;

fn allocations<T>(f: impl FnOnce() -> T) -> (T, usize) {
    let before = ALLOCS.with(Cell::get);
    let out = f();
    (out, ALLOCS.with(Cell::get) - before)
}

fn raw(s: &str) -> Box<RawValue> {
    RawValue::from_string(s.to_owned()).unwrap()
}

const N: usize = 256;

#[test]
fn an_open_request_is_encoded_without_copying_its_nodes_and_urls() {
    let open = Request::Open {
        seed: 1,
        now_ns: 2,
        nodes: (0..N).map(|i| format!("n{i}")).collect(),
        urls: (0..N)
            .map(|i| (format!("n{i}"), format!("http://n{i}.tear.test")))
            .collect(),
        data_dir: "/tmp/d".into(),
        shared_dir: Some("/tmp/s".into()),
        record_dir: None,
        test: Some("t".into()),
        bug: None,
        restart: false,
    };
    let (line, n) = allocations(|| encode_request(1, &open).unwrap());
    assert!(line.starts_with(br#"{"v":4,"id":1,"op":"open","seed":"1","nowNs":"2","nodes":["n0","#));
    assert!(n < N / 4, "{n} allocations for {N} nodes and urls");
}

#[test]
fn an_act_request_carries_its_action_byte_for_byte() {
    let action = format!(r#"{{"text":"{}"}}"#, "x".repeat(64 * 1024));
    let act = Request::Act {
        node: "app".into(),
        now_ns: 3,
        action: raw(&action),
        schedules: StepSchedules::default(),
    };
    let (line, _) = allocations(|| encode_request(1, &act).unwrap());
    let expected = format!(
        r#"{{"v":4,"id":1,"op":"act","node":"app","nowNs":"3","action":{action},"schedules":{{}}}}"#
    );
    assert_eq!(std::str::from_utf8(&line).unwrap().trim_end(), expected);
}

#[test]
fn a_reply_is_encoded_without_copying_its_messages_results_and_commands() {
    let mut reply = Reply::quiet(5);
    reply.outcome = ReplyOutcome::Result(raw(r#"{"ok":true}"#));
    reply.out = (0..N)
        .map(|i| raw(&format!(r#"{{"conn":"a/{i}","kind":"end"}}"#)))
        .collect();
    reply.done = (0..N)
        .map(|i| DoneEntry::Result {
            id: i as u64,
            result: raw("1"),
        })
        .chain((0..N).map(|i| DoneEntry::Error {
            id: (N + i) as u64,
            error: "gone".into(),
            stack: Some("at x".into()),
        }))
        .collect();
    reply.nodes = (0..N)
        .map(|i| NodeInfo {
            name: format!("n{i}"),
        })
        .collect();
    reply.commands = vec![Command::Env {
        action: raw(r#"{"kind":"advance"}"#),
    }];
    reply.state = Some(raw(r#"{"n":1}"#));
    let (line, n) = allocations(|| encode_reply(&reply).unwrap());
    assert!(line.starts_with(br#"{"v":4,"id":5,"ok":true,"result":{"ok":true},"idle":true,"out":[{"conn":"a/0","kind":"end"},"#));
    assert!(
        line.ends_with(b"\"commands\":[{\"env\":{\"kind\":\"advance\"}}],\"state\":{\"n\":1}}\n")
    );
    assert!(
        n < N / 4,
        "{n} allocations for {N} messages, results and nodes"
    );
}

/// A quiet reply with some of its fields filled in.
fn reply_with(fill: impl FnOnce(&mut Reply)) -> Reply {
    let mut reply = Reply::quiet(5);
    fill(&mut reply);
    reply
}

#[test]
fn a_reply_is_encoded_without_allocating_for_each_command_timer_event_or_label() {
    let commands = |command: fn(usize) -> Command| {
        reply_with(|reply| reply.commands = (0..N).map(command).collect())
    };
    for (what, reply) in [
        (
            "sends",
            commands(|i| Command::Send {
                host: "b".into(),
                action: raw(r#"{"kind":"ping"}"#),
                id: format!("b#{i}"),
            }),
        ),
        (
            "service replies",
            commands(|i| Command::ServiceReply {
                service: "llm".into(),
                call: format!("llm#{i}"),
                part: raw(r#"{"kind":"end"}"#),
            }),
        ),
        (
            "environment changes",
            commands(|i| Command::Env {
                action: raw(&format!(r#"{{"kind":"advance","by":{{"ms":{i}}}}}"#)),
            }),
        ),
        (
            "timers",
            reply_with(|reply| {
                reply.timers = (0..N).map(|i| (format!("n{i}"), Some(i as u64))).collect();
            }),
        ),
        (
            "events",
            reply_with(|reply| {
                reply.events = (0..N)
                    .map(|i| Event {
                        node: "a".into(),
                        name: "tick".into(),
                        t_ns: i as u64,
                        data: None,
                    })
                    .collect();
            }),
        ),
        (
            "labels",
            // The most one reply may carry.
            reply_with(|reply| {
                reply.labels = (0..64).map(|i| Label::event(format!("l{i}"))).collect();
            }),
        ),
    ] {
        let (_, n) = allocations(|| encode_reply(&reply).unwrap());
        assert!(n < N / 4, "{what}: {n} allocations");
    }
}

#[test]
fn a_request_is_encoded_without_allocating_for_each_open_call() {
    let choices = Request::Choices {
        now_ns: 1,
        calls: (0..N)
            .map(|i| OpenCall {
                id: format!("llm#{i}"),
                service: "llm".into(),
                method: "POST".into(),
                path: "/v1/chat".into(),
                headers: [].into(),
                body: raw("null"),
                started: true,
            })
            .collect(),
    };
    let (_, n) = allocations(|| encode_request(1, &choices).unwrap());
    assert!(n < N / 4, "{n} allocations for {N} calls");
}

#[test]
fn a_frame_that_fits_is_its_own_line_uncopied() {
    let limits = Limits::default();
    let frame = encode_request(1, &Request::Describe).unwrap();
    let lines = frame_lines(&frame, 1, limits).unwrap();
    assert_eq!(lines.len(), 1);
    assert!(matches!(&lines[0], Cow::Borrowed(line) if line.as_ptr() == frame.as_ptr()));

    // An owned frame is moved into its line.
    let at = frame.as_ptr();
    let lines = frame_lines(frame, 1, limits).unwrap();
    assert!(matches!(&lines[..], [Cow::Owned(line)] if line.as_ptr() == at));

    // A frame past the limit is chunked as before.
    let small = Limits {
        max_frame_bytes: 256,
        ..limits
    };
    let big = encode_request(
        2,
        &Request::Act {
            node: "app".into(),
            now_ns: 0,
            action: raw(&format!(r#""{}""#, "x".repeat(1000))),
            schedules: StepSchedules::default(),
        },
    )
    .unwrap();
    let lines = frame_lines(&big, 2, small).unwrap();
    assert!(lines.len() > 1);
    let chunked = tear_protocol::encode_chunked_frame(&big, 2, small).unwrap();
    assert_eq!(
        lines.iter().map(|l| l.to_vec()).collect::<Vec<_>>(),
        chunked
    );
}

#[test]
fn requests_and_replies_keep_their_bytes() {
    let line = |b: Vec<u8>| String::from_utf8(b).unwrap();
    let schedules = StepSchedules::default();
    for (req, expected) in [
        (
            Request::Open {
                seed: 7,
                now_ns: 8,
                nodes: vec!["a".into(), "b".into()],
                urls: [("svc".to_owned(), "http://svc.tear.test".to_owned())].into(),
                data_dir: "/d".into(),
                shared_dir: None,
                record_dir: None,
                test: None,
                bug: None,
                restart: true,
            },
            r#"{"v":4,"id":9,"op":"open","seed":"7","nowNs":"8","nodes":["a","b"],"urls":{"svc":"http://svc.tear.test"},"dataDir":"/d","bug":null,"restart":true}"#,
        ),
        (
            Request::Turn {
                node: "a".into(),
                now_ns: 1,
                body: TurnBody::Deliver(raw(r#"{"seq":1,"kind":"end"}"#)),
                schedules: schedules.clone(),
            },
            r#"{"v":4,"id":9,"op":"turn","node":"a","nowNs":"1","deliver":{"seq":1,"kind":"end"},"schedules":{}}"#,
        ),
        (
            Request::Settle {
                node: "a".into(),
                now_ns: 2,
            },
            r#"{"v":4,"id":9,"op":"settle","node":"a","nowNs":"2"}"#,
        ),
        (
            Request::Evict {
                node: "b".into(),
                now_ns: 3,
            },
            r#"{"v":4,"id":9,"op":"evict","node":"b","nowNs":"3"}"#,
        ),
        (
            Request::Reply {
                node: "a".into(),
                now_ns: 4,
                calls: Vec::new(),
            },
            r#"{"v":4,"id":9,"op":"reply","node":"a","nowNs":"4","calls":[]}"#,
        ),
    ] {
        assert_eq!(
            line(encode_request(9, &req).unwrap()),
            format!("{expected}\n")
        );
    }

    let mut pending = Reply::quiet(10);
    pending.outcome = ReplyOutcome::Pending;
    pending.next_timer_ns = Some(5);
    pending.timers = vec![
        ("a".into(), Some(5)),
        ("b".into(), None),
        ("c".into(), Some(0)),
        ("d".into(), Some(u64::MAX)),
    ];
    pending.events = vec![Event {
        node: "a".into(),
        name: "tick".into(),
        t_ns: 5,
        data: None,
    }];
    pending.done = vec![DoneEntry::Error {
        id: 2,
        error: "gone".into(),
        stack: Some("at x".into()),
    }];
    pending.commands = vec![
        Command::Send {
            host: "b".into(),
            action: raw(r#"{"kind":"ping"}"#),
            id: "b#1".into(),
        },
        Command::ServiceReply {
            service: "llm".into(),
            call: "llm#1".into(),
            part: raw(r#"{"kind":"end"}"#),
        },
    ];
    pending.now_ns = Some(6);
    pending.labels = vec![Label::event("ticked")];
    assert_eq!(
        line(encode_reply(&pending).unwrap()),
        concat!(
            r#"{"v":4,"id":10,"ok":true,"pending":true,"idle":true,"out":[],"nextTimerNs":"5","timers":{"a":"5","b":null,"c":"0","d":"18446744073709551615"},"#,
            r#""events":[{"node":"a","name":"tick","tNs":"5"}],"done":[{"id":2,"error":"gone","stack":"at x"}],"#,
            r#""decisions":{"platform":{"decisions":[],"forced":0},"runtime":{"decisions":[],"forced":0}},"nodes":[],"#,
            r#""commands":[{"send":{"host":"b","action":{"kind":"ping"},"id":"b#1"}},{"serviceReply":{"service":"llm","call":"llm#1","part":{"kind":"end"}}}],"#,
            r#""nowNs":"6","labels":[{"tag":"ticked"}]}"#,
            "\n"
        )
    );

    let mut failed = Reply::quiet(11);
    failed.outcome = ReplyOutcome::Failed(ReplyError {
        kind: ErrorKind::Defect,
        message: "boom".into(),
        stack: Some("at y".into()),
        failure: None,
        phase: Some("act".into()),
    });
    failed.state = Some(raw("null"));
    let failed = line(encode_reply(&failed).unwrap());
    assert!(
        failed.starts_with(r#"{"v":4,"id":11,"ok":false,"error":{"kind":"defect","message":"boom","stack":"at y","phase":"act"},"idle":true,"#),
        "{failed}"
    );
    assert!(
        failed.ends_with("\"nodes\":[],\"state\":null}\n"),
        "{failed}"
    );
}
