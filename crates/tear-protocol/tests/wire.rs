//! The host protocol (`v: 4`) is the same on both sides, byte for byte: every request tear
//! encodes decodes in `@tear/host/system` and encodes back to the same line, and every reply the
//! TypeScript host encodes decodes here and encodes back to the same line (and back through
//! TypeScript again).

use serde_json::value::RawValue;
use std::path::{Path, PathBuf};
use std::process::Command;
use tear_protocol::{
    decode_driver_request, decode_reply, decode_request, encode_driver_request, encode_reply,
    encode_request, Delivery, DriverRequest, Event, HeaderValue, OpenCall, ReplyOutcome, Request,
    Sent, StepSchedules, TurnBody, World,
};
use tear_protocol::{Limits, ReplayDecision, Schedule, ScheduleKind};

fn bun() -> String {
    std::env::var("TEAR_BUN")
        .ok()
        .filter(|s| !s.is_empty())
        .unwrap_or_else(|| "bun".to_owned())
}

fn script() -> PathBuf {
    Path::new(env!("CARGO_MANIFEST_DIR")).join("tests/wire.ts")
}

fn run_ts(args: &[&Path], mode: &str) {
    let out = Command::new(bun())
        .arg(script())
        .arg(mode)
        .args(args)
        .output()
        .expect("bun runs");
    assert!(
        out.status.success(),
        "bun {mode} failed: {}",
        String::from_utf8_lossy(&out.stderr)
    );
}

fn raw(s: &str) -> Box<RawValue> {
    RawValue::from_string(s.to_owned()).unwrap()
}

fn open_call(id: &str) -> OpenCall {
    OpenCall {
        id: id.to_owned(),
        service: "llm".into(),
        method: "POST".into(),
        path: "/v1/chat".into(),
        headers: [
            (
                "content-type".to_owned(),
                HeaderValue::One("application/json".into()),
            ),
            (
                "x-tags".to_owned(),
                HeaderValue::Many(vec!["a".into(), "b".into()]),
            ),
        ]
        .into(),
        body: raw(r#"{"text":"hi ☃"}"#),
        started: true,
    }
}

/// Every message kind as the switch delivers it (with its `seq`), in the TypeScript key order.
const DELIVERED: &[&str] = &[
    r#"{"seq":"41","conn":"tui/1","from":"tui","to":"server","kind":"request","method":"POST","url":"http://server.tear.test/session/s1/message","headers":{"content-type":"application/json"},"body":{"text":"{\"text\":\"hi\"}"}}"#,
    r#"{"seq":"1","conn":"tui/0","from":"tui","to":"server","kind":"request","method":"GET","url":"http://server.tear.test/event","headers":{},"body":null}"#,
    r#"{"seq":"2","conn":"tui/0","from":"server","to":"tui","kind":"response","status":200,"headers":{},"stream":true}"#,
    r#"{"seq":"3","conn":"tui/1","from":"server","to":"tui","kind":"response","status":200,"headers":{},"body":{"bytes":"AAEC/w=="}}"#,
    r#"{"seq":"4","conn":"tui/0","from":"server","to":"tui","kind":"chunk","body":{"text":"data: {\"type\":\"session.busy\"}\n\n"}}"#,
    r#"{"seq":"5","conn":"tui/0","from":"server","to":"tui","kind":"end"}"#,
    r#"{"seq":"15","conn":"tui/5","from":"server","to":"tui","kind":"response","status":200,"headers":{"content-type":"text/plain","set-cookie":["a=1; Path=/","b=2; HttpOnly"]},"body":{"text":"ok"}}"#,
    r#"{"seq":"6","conn":"server/2","from":"llm","to":"server","kind":"reset","reason":"cut"}"#,
    r#"{"seq":"21","conn":"tui/8","from":"server","to":"tui","kind":"reset","reason":"server isn't serving (no Bun.serve)","refused":true}"#,
    r#"{"seq":"7","conn":"tui/3","from":"tui","to":"server","kind":"ws-open","url":"ws://server.tear.test/ws","protocols":[]}"#,
    r#"{"seq":"8","conn":"tui/3","from":"server","to":"tui","kind":"ws-accept","protocol":"chat"}"#,
    r#"{"seq":"9","conn":"tui/3","from":"server","to":"tui","kind":"ws-message","body":{"text":"pong ☃"}}"#,
    r#"{"seq":"17","conn":"tui/3","from":"tui","to":"server","kind":"ws-ping","body":{"text":"nonce"}}"#,
    r#"{"seq":"18","conn":"tui/3","from":"server","to":"tui","kind":"ws-pong","body":{"text":"nonce"}}"#,
    r#"{"seq":"19","conn":"tui/3","from":"server","to":"tui","kind":"ws-pong"}"#,
    r#"{"seq":"10","conn":"tui/3","from":"server","to":"tui","kind":"ws-close","code":1000,"reason":"bye"}"#,
    r#"{"seq":"11","conn":"worker/1","from":"worker","to":"do:Inventory/a","kind":"call","target":"Inventory","method":"hold","args":[{"seat":"A1"}]}"#,
    r#"{"seq":"12","conn":"worker/1","from":"do:Inventory/a","to":"worker","kind":"call-return","result":{"held":true}}"#,
    r#"{"seq":"13","conn":"worker/1","from":"do:Inventory/a","to":"worker","kind":"call-return","error":"sold out"}"#,
    r#"{"seq":"14","conn":"worker/4","from":"worker","to":"do:Inventory/a","kind":"enqueue","queue":"jobs","body":{"text":"x"}}"#,
    r#"{"seq":"15","conn":"worker/5","from":"worker","to":"do:Inventory/a","kind":"request","method":"GET","url":"http://do.internal/cf","headers":{},"body":null,"cf":true}"#,
    r#"{"seq":"16","conn":"worker/6","from":"worker","to":"do:Inventory/a","kind":"ws-open","url":"ws://do.internal/ws","protocols":[],"cf":true}"#,
    r#"{"seq":"20","conn":"worker/7","from":"worker","to":"do:Inventory/a","kind":"ws-open","url":"ws://do.internal/ws","protocols":[],"headers":{"authorization":"Bearer t"}}"#,
];

fn requests() -> Vec<Request> {
    let strategy = |kind, seed| Schedule::Strategy {
        strategy: kind,
        seed,
        depth: Some(3),
        points: Some(8),
        calls: None,
    };
    let mut out = vec![
        Request::Open {
            seed: u64::MAX,
            now_ns: 1_767_225_600_000_000_000,
            nodes: vec!["tui".into(), "do:Inventory/a".into()],
            urls: [
                ("llm".to_owned(), "http://llm.tear.test".to_owned()),
                ("server".to_owned(), "http://server.tear.test".to_owned()),
            ]
            .into(),
            data_dir: "/tmp/tear-sys/tui".into(),
            shared_dir: Some("/tmp/tear-sys/shared".into()),
            record_dir: Some("/tmp/rec/tui".into()),
            test: None,
            bug: Some("response-clobbers-sse".into()),
            restart: false,
        },
        Request::Describe,
        Request::Open {
            seed: 0,
            now_ns: 1_767_225_600_250_000_000,
            nodes: vec!["server".into()],
            urls: Default::default(),
            data_dir: String::new(),
            shared_dir: None,
            record_dir: None,
            test: None,
            bug: None,
            restart: true,
        },
        Request::Act {
            node: "tui".into(),
            now_ns: 1_767_225_600_000_000_000,
            action: raw(r#"{"kind":"type","text":"hi ☃","n":[1,2.5,null,true]}"#),
            schedules: StepSchedules {
                platform: Some(strategy(ScheduleKind::Random, 1)),
                runtime: Some(strategy(ScheduleKind::Pct, 18_446_744_073_709_551_615)),
                db: None,
            },
        },
        Request::Act {
            node: "tui".into(),
            now_ns: 0,
            action: raw("null"),
            schedules: StepSchedules::default(),
        },
        Request::Turn {
            node: "server".into(),
            now_ns: 1_767_225_610_000_000_000,
            body: TurnBody::Timers,
            schedules: StepSchedules {
                platform: None,
                runtime: Some(Schedule::Replay {
                    replay: vec![
                        ReplayDecision {
                            at: 0,
                            pick: 1,
                            among: Some(vec!["log".into(), "metrics".into()]),
                            nth: Some(2),
                        },
                        ReplayDecision {
                            at: 4_294_967_295,
                            pick: 2,
                            among: None,
                            nth: None,
                        },
                    ],
                    calls: Some(2),
                }),
                db: None,
            },
        },
        Request::Open {
            seed: 7,
            now_ns: 1_767_225_600_000_000_000,
            nodes: vec!["app".into()],
            urls: [("llm".to_owned(), "http://127.0.0.1:41234".to_owned())].into(),
            data_dir: String::new(),
            shared_dir: None,
            record_dir: None,
            test: Some("rare-path-ts".into()),
            bug: None,
            restart: false,
        },
        Request::Choices {
            now_ns: 1_767_225_600_000_000_000,
            calls: vec![open_call("llm#1"), open_call("llm#2")],
        },
        Request::Check {
            now_ns: 1_767_225_600_000_000_000,
            calls: vec![open_call("llm#1")],
        },
        Request::Check {
            now_ns: 1_767_225_600_000_000_000,
            calls: Vec::new(),
        },
        Request::Reply {
            node: "app".into(),
            now_ns: 1_767_225_600_000_000_000,
            calls: vec![open_call("llm#1")],
        },
        Request::Settle {
            node: "do:Inventory/a".into(),
            now_ns: 7,
        },
        Request::Evict {
            node: "do:Inventory/a".into(),
            now_ns: 8,
        },
        Request::Close,
    ];
    for m in DELIVERED {
        let to = serde_json::from_str::<serde_json::Value>(m).unwrap()["to"]
            .as_str()
            .unwrap()
            .to_owned();
        out.push(Request::Turn {
            node: to,
            now_ns: 1_767_225_600_000_000_000,
            body: TurnBody::Deliver(raw(m)),
            schedules: StepSchedules {
                platform: Some(Schedule::default_order()),
                runtime: None,
                db: None,
            },
        });
    }
    out
}

#[test]
fn requests_round_trip_through_the_typescript_codec_byte_for_byte() {
    let dir = tempfile::tempdir().unwrap();
    let (input, output) = (dir.path().join("req.in"), dir.path().join("req.out"));
    let mut lines = Vec::new();
    for (i, r) in requests().iter().enumerate() {
        let line = encode_request(i as u64 + 1, r).unwrap();
        // Our own decoder takes it back too.
        let (id, back) = decode_request(&line, Limits::default()).unwrap();
        assert_eq!(encode_request(id, &back).unwrap(), line);
        lines.extend(line);
    }
    std::fs::write(&input, &lines).unwrap();
    run_ts(&[&input, &output], "requests");
    let back = std::fs::read(&output).unwrap();
    assert_eq!(
        String::from_utf8_lossy(&back),
        String::from_utf8_lossy(&lines),
        "TypeScript re-encoded the requests differently"
    );
}

fn driver_world() -> World {
    World {
        step: 2,
        snapshots: [
            ("client".to_owned(), raw(r#"{"busy":true}"#)),
            ("server".to_owned(), raw("null")),
        ]
        .into(),
        calls: vec![open_call("llm#1")],
        events: vec![Event {
            node: "client".into(),
            name: "sent".into(),
            t_ns: 7,
            data: Some(raw(r#"{"n":1}"#)),
        }],
        deliveries: vec![Delivery {
            from: "server".into(),
            to: "client".into(),
            label: "server>client:chunk GET /event".into(),
            conn: "client/0".into(),
            kind: "chunk".into(),
            t_ns: 8,
            payload: raw(
                r#"{"kind":"chunk","body":{"text":"data: {\"type\":\"session.idle\"}\n\n"}}"#,
            ),
        }],
        now_ns: 9,
    }
}

fn driver_requests() -> Vec<DriverRequest> {
    vec![
        DriverRequest::Describe,
        DriverRequest::Open {
            seed: u64::MAX,
            bug: Some("response-clobbers-sse".into()),
        },
        DriverRequest::Open { seed: 0, bug: None },
        DriverRequest::Choices {
            world: driver_world(),
        },
        DriverRequest::Act {
            world: driver_world(),
            actions: vec![raw(r#"{"client":{"kind":"type","text":"hi ☃"}}"#)],
        },
        DriverRequest::Act {
            world: driver_world(),
            actions: vec![
                raw(r#"{"client":{"kind":"type","text":"hi ☃"}}"#),
                raw(r#"{"env":{"kind":"advance","by":{"ms":10}}}"#),
            ],
        },
        DriverRequest::Reply {
            world: driver_world(),
            sent: Sent {
                id: "client#1".into(),
                step: 2,
                host: "client".into(),
                action: raw(r#"{"client":{"kind":"type","text":"hi ☃"}}"#),
            },
            reply: raw(r#"{"ok":true}"#),
        },
        DriverRequest::Reply {
            world: driver_world(),
            sent: Sent {
                id: "client#2".into(),
                step: 2,
                host: "client".into(),
                action: raw(r#"{"client":{"kind":"submit"}}"#),
            },
            reply: raw("null"),
        },
        DriverRequest::Check {
            world: driver_world(),
        },
        DriverRequest::Close,
    ]
}

#[test]
fn driver_requests_round_trip_through_the_typescript_codec_byte_for_byte() {
    let dir = tempfile::tempdir().unwrap();
    let (input, output) = (dir.path().join("drv.in"), dir.path().join("drv.out"));
    let mut lines = Vec::new();
    for (i, r) in driver_requests().iter().enumerate() {
        let line = encode_driver_request(i as u64 + 1, r).unwrap();
        let (id, back) = decode_driver_request(&line, Limits::default()).unwrap();
        assert_eq!(encode_driver_request(id, &back).unwrap(), line);
        lines.extend(line);
    }
    std::fs::write(&input, &lines).unwrap();
    run_ts(&[&input, &output], "driver-requests");
    let back = std::fs::read(&output).unwrap();
    assert_eq!(
        String::from_utf8_lossy(&back),
        String::from_utf8_lossy(&lines),
        "TypeScript re-encoded the driver requests differently"
    );
}

#[test]
fn replies_round_trip_through_both_codecs_byte_for_byte() {
    let dir = tempfile::tempdir().unwrap();
    let made = dir.path().join("replies");
    run_ts(&[&made], "make-replies");
    let ts = std::fs::read_to_string(&made).unwrap();
    let mut ours = String::new();
    let mut outcomes = Vec::new();
    for line in ts.lines() {
        let reply = decode_reply(line.as_bytes(), Limits::default())
            .unwrap_or_else(|e| panic!("{e}: {line}"));
        outcomes.push(match &reply.outcome {
            ReplyOutcome::Plain => "plain",
            ReplyOutcome::Result(_) => "result",
            ReplyOutcome::Pending => "pending",
            ReplyOutcome::Failed(_) => "failed",
        });
        let again = String::from_utf8(encode_reply(&reply).unwrap()).unwrap();
        assert_eq!(
            again.trim_end(),
            line,
            "Rust re-encoded a reply differently"
        );
        ours.push_str(&again);
    }
    assert_eq!(
        outcomes,
        [
            "plain", "result", "pending", "failed", "failed", "failed", "result", "result",
            "result", "plain"
        ]
    );
    let (input, output) = (dir.path().join("rep.in"), dir.path().join("rep.out"));
    std::fs::write(&input, &ours).unwrap();
    run_ts(&[&input, &output], "replies");
    assert_eq!(std::fs::read_to_string(&output).unwrap(), ts);
}

fn open(shared_dir: Option<&str>) -> Request {
    Request::Open {
        seed: 3,
        now_ns: 9,
        nodes: vec!["client".into()],
        urls: Default::default(),
        data_dir: "/t/client".into(),
        shared_dir: shared_dir.map(str::to_owned),
        record_dir: None,
        test: None,
        bug: None,
        restart: true,
    }
}

fn shared_dir_of(r: &Request) -> Option<&str> {
    match r {
        Request::Open { shared_dir, .. } => shared_dir.as_deref(),
        _ => panic!("not an open"),
    }
}

/// A system trial's `open` names the directory its hosts share, after `dataDir`; a single-node
/// host's has none, and the field is left out. Only `open` takes it.
#[test]
fn open_carries_a_shared_dir_only_when_there_is_one() {
    let with = encode_request(1, &open(Some("/t/shared"))).unwrap();
    assert_eq!(
        String::from_utf8_lossy(&with),
        "{\"v\":4,\"id\":1,\"op\":\"open\",\"seed\":\"3\",\"nowNs\":\"9\",\"nodes\":[\"client\"],\"urls\":{},\"dataDir\":\"/t/client\",\"sharedDir\":\"/t/shared\",\"bug\":null,\"restart\":true}\n"
    );
    let (_, back) = decode_request(&with, Limits::default()).unwrap();
    assert_eq!(shared_dir_of(&back), Some("/t/shared"));
    assert_eq!(encode_request(1, &back).unwrap(), with);

    let without = encode_request(2, &open(None)).unwrap();
    assert!(!String::from_utf8_lossy(&without).contains("sharedDir"));
    let (_, back) = decode_request(&without, Limits::default()).unwrap();
    assert_eq!(shared_dir_of(&back), None);
    assert_eq!(encode_request(2, &back).unwrap(), without);

    // `null` is no directory: refused on `open`, and on any other op as a field it doesn't take.
    let null_open = br#"{"v":4,"id":1,"op":"open","seed":"3","nowNs":"9","nodes":["client"],"urls":{},"dataDir":"/t/client","sharedDir":null,"bug":null,"restart":true}"#;
    let err = decode_request(null_open, Limits::default()).unwrap_err();
    assert!(err.to_string().contains("invalid type: null"), "{err}");
    let null_act = br#"{"v":4,"id":3,"op":"act","node":"client","nowNs":"0","action":null,"schedules":{},"sharedDir":null}"#;
    let err = decode_request(null_act, Limits::default()).unwrap_err();
    assert!(err.to_string().contains("invalid type: null"), "{err}");

    let act = br#"{"v":4,"id":3,"op":"act","node":"client","nowNs":"0","action":null,"schedules":{},"sharedDir":"/t/shared"}"#;
    let err = decode_request(act, Limits::default()).unwrap_err();
    assert!(
        err.to_string().contains("unknown field 'sharedDir'"),
        "{err}"
    );
}

fn record_dir_of(r: &Request) -> Option<&str> {
    match r {
        Request::Open { record_dir, .. } => record_dir.as_deref(),
        _ => panic!("not an open"),
    }
}

/// `tear test --record` names a host's recording directory on `open`, after `sharedDir`; without
/// a recording the field is left out. `null` is no directory, and only `open` takes it.
#[test]
fn open_carries_a_record_dir_only_when_recording() {
    let mut req = open(Some("/t/shared"));
    if let Request::Open { record_dir, .. } = &mut req {
        *record_dir = Some("/rec/client".into());
    }
    let with = encode_request(1, &req).unwrap();
    assert_eq!(
        String::from_utf8_lossy(&with),
        "{\"v\":4,\"id\":1,\"op\":\"open\",\"seed\":\"3\",\"nowNs\":\"9\",\"nodes\":[\"client\"],\"urls\":{},\"dataDir\":\"/t/client\",\"sharedDir\":\"/t/shared\",\"recordDir\":\"/rec/client\",\"bug\":null,\"restart\":true}\n"
    );
    let (_, back) = decode_request(&with, Limits::default()).unwrap();
    assert_eq!(record_dir_of(&back), Some("/rec/client"));
    assert_eq!(encode_request(1, &back).unwrap(), with);

    let without = encode_request(2, &open(Some("/t/shared"))).unwrap();
    assert!(!String::from_utf8_lossy(&without).contains("recordDir"));
    let (_, back) = decode_request(&without, Limits::default()).unwrap();
    assert_eq!(record_dir_of(&back), None);

    let null_open = br#"{"v":4,"id":1,"op":"open","seed":"3","nowNs":"9","nodes":["client"],"urls":{},"dataDir":"/t/client","recordDir":null,"bug":null,"restart":true}"#;
    let err = decode_request(null_open, Limits::default()).unwrap_err();
    assert!(err.to_string().contains("invalid type: null"), "{err}");
    for op in [
        r#"{"v":4,"id":3,"op":"act","node":"client","nowNs":"0","action":null,"schedules":{},"recordDir":"/rec/client"}"#,
        r#"{"v":4,"id":4,"op":"settle","node":"client","nowNs":"0","recordDir":"/rec/client"}"#,
        r#"{"v":4,"id":5,"op":"close","recordDir":"/rec/client"}"#,
    ] {
        let err = decode_request(op.as_bytes(), Limits::default()).unwrap_err();
        assert!(
            err.to_string().contains("unknown field 'recordDir'"),
            "{op}: {err}"
        );
    }
}

fn test_of(r: &Request) -> Option<&str> {
    match r {
        Request::Open { test, .. } => test.as_deref(),
        _ => panic!("not an open"),
    }
}

/// A single-node host opens one of its tests: `open` names it after `recordDir`. System hosts
/// leave it out; `null` and the empty string are refused, and only `open` takes it.
#[test]
fn open_names_the_test_only_for_a_single_node_host() {
    let mut req = open(None);
    if let Request::Open { test, .. } = &mut req {
        *test = Some("rare-path-ts".into());
    }
    let with = encode_request(1, &req).unwrap();
    assert_eq!(
        String::from_utf8_lossy(&with),
        "{\"v\":4,\"id\":1,\"op\":\"open\",\"seed\":\"3\",\"nowNs\":\"9\",\"nodes\":[\"client\"],\"urls\":{},\"dataDir\":\"/t/client\",\"test\":\"rare-path-ts\",\"bug\":null,\"restart\":true}\n"
    );
    let (_, back) = decode_request(&with, Limits::default()).unwrap();
    assert_eq!(test_of(&back), Some("rare-path-ts"));
    assert_eq!(encode_request(1, &back).unwrap(), with);

    let without = encode_request(2, &open(None)).unwrap();
    assert!(!String::from_utf8_lossy(&without).contains("\"test\""));
    let (_, back) = decode_request(&without, Limits::default()).unwrap();
    assert_eq!(test_of(&back), None);

    for bad in [
        r#"{"v":4,"id":1,"op":"open","seed":"3","nowNs":"9","nodes":["client"],"urls":{},"dataDir":"/t/client","test":null,"bug":null,"restart":true}"#,
        r#"{"v":4,"id":1,"op":"open","seed":"3","nowNs":"9","nodes":["client"],"urls":{},"dataDir":"/t/client","test":"","bug":null,"restart":true}"#,
        r#"{"v":4,"id":3,"op":"act","node":"client","nowNs":"0","action":null,"schedules":{},"test":"x"}"#,
    ] {
        assert!(
            decode_request(bad.as_bytes(), Limits::default()).is_err(),
            "{bad}"
        );
    }
}
