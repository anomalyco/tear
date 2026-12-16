//! Protocol v4's changed frames: the host's act reply commands, the describe test info's hosts,
//! concurrency and allowPending, and the driver's act and reply ops, byte for byte.

use serde_json::value::RawValue;
use std::collections::BTreeMap;
use tear_protocol::{
    decode_act_result, decode_choices_result, decode_describe_result, decode_driver_reply,
    decode_driver_request, decode_reply, decode_request, encode_driver_reply,
    encode_driver_request, encode_reply, encode_request, ActResult, Command, Delivery, DriverReply,
    DriverReplyOutcome, DriverRequest, ErrorKind, Event, FailureWire, HeaderValue, Limits,
    OpenCall, Reply, ReplyError, ReplyOutcome, Request, Schedule, ScheduleDecision, ScheduleKind,
    ScheduleLog, Sent, StepSchedules, StreamDecisions, TestInfo, World,
};

fn raw(s: &str) -> Box<RawValue> {
    RawValue::from_string(s.to_owned()).unwrap()
}

fn line(b: &[u8]) -> &str {
    std::str::from_utf8(b).unwrap()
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
        body: raw(r#"{"text":"hi"}"#),
        started: true,
    }
}

fn world() -> World {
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

const WORLD_JSON: &str = concat!(
    r#"{"step":2,"snapshots":{"client":{"busy":true},"server":null},"#,
    r#""calls":[{"id":"llm#1","service":"llm","method":"POST","path":"/v1/chat","headers":{"content-type":"application/json","x-tags":["a","b"]},"body":{"text":"hi"},"started":true}],"#,
    r#""events":[{"node":"client","name":"sent","tNs":"7","data":{"n":1}}],"#,
    r#""deliveries":[{"from":"server","to":"client","label":"server>client:chunk GET /event","conn":"client/0","kind":"chunk","tNs":"8","payload":{"kind":"chunk","body":{"text":"data: {\"type\":\"session.idle\"}\n\n"}}}],"#,
    r#""nowNs":"9"}"#
);

const SENT_JSON: &str = concat!(
    r#"{"id":"client#1","step":2,"host":"client","#,
    r#""action":{"client":{"kind":"type","text":"hi"}}}"#
);

fn sent() -> Sent {
    Sent {
        id: "client#1".into(),
        step: 2,
        host: "client".into(),
        action: raw(r#"{"client":{"kind":"type","text":"hi"}}"#),
    }
}

#[test]
fn driver_requests_round_trip_byte_for_byte() {
    let cases = [
        (DriverRequest::Describe, r#"{"v":4,"id":1,"op":"describe"}"#),
        (
            DriverRequest::Open {
                seed: u64::MAX,
                bug: Some("abort_drops_commit".into()),
            },
            r#"{"v":4,"id":1,"op":"open","seed":"18446744073709551615","bug":"abort_drops_commit"}"#,
        ),
        (
            DriverRequest::Open { seed: 0, bug: None },
            r#"{"v":4,"id":1,"op":"open","seed":"0","bug":null}"#,
        ),
        (
            DriverRequest::Choices { world: world() },
            &format!(r#"{{"v":4,"id":1,"op":"choices","world":{WORLD_JSON}}}"#),
        ),
        (
            DriverRequest::Act {
                world: world(),
                actions: vec![raw(r#"{"client":{"kind":"type","text":"hi"}}"#)],
            },
            &format!(
                r#"{{"v":4,"id":1,"op":"act","world":{WORLD_JSON},"actions":[{{"client":{{"kind":"type","text":"hi"}}}}]}}"#
            ),
        ),
        (
            DriverRequest::Act {
                world: world(),
                actions: vec![
                    raw(r#"{"client":{"kind":"type","text":"hi"}}"#),
                    raw(r#"{"env":{"kind":"advance","by":{"ms":10}}}"#),
                ],
            },
            &format!(
                r#"{{"v":4,"id":1,"op":"act","world":{WORLD_JSON},"actions":[{{"client":{{"kind":"type","text":"hi"}}}},{{"env":{{"kind":"advance","by":{{"ms":10}}}}}}]}}"#
            ),
        ),
        (
            DriverRequest::Reply {
                world: world(),
                sent: sent(),
                reply: raw(r#"{"ok":true}"#),
            },
            &format!(
                r#"{{"v":4,"id":1,"op":"reply","world":{WORLD_JSON},"sent":{SENT_JSON},"reply":{{"ok":true}}}}"#
            ),
        ),
        (
            DriverRequest::Reply {
                world: world(),
                sent: sent(),
                reply: raw("null"),
            },
            &format!(
                r#"{{"v":4,"id":1,"op":"reply","world":{WORLD_JSON},"sent":{SENT_JSON},"reply":null}}"#
            ),
        ),
        (
            DriverRequest::Check { world: world() },
            &format!(r#"{{"v":4,"id":1,"op":"check","world":{WORLD_JSON}}}"#),
        ),
        (DriverRequest::Close, r#"{"v":4,"id":1,"op":"close"}"#),
    ];
    for (request, expected) in cases {
        let bytes = encode_driver_request(1, &request).unwrap();
        assert_eq!(line(&bytes).trim_end(), expected, "{}", request.op());
        let (id, back) = decode_driver_request(&bytes, Limits::default()).unwrap();
        assert_eq!(id, 1);
        assert_eq!(encode_driver_request(1, &back).unwrap(), bytes);
    }
}

#[test]
fn driver_requests_the_ts_driver_would_refuse_are_refused() {
    for bad in [
        r#"{"v":3,"id":1,"op":"close"}"#,
        r#"{"v":4,"id":1,"op":"wat"}"#,
        r#"{"v":4,"id":1,"op":"describe","seed":"1"}"#,
        r#"{"v":4,"id":1,"op":"open","seed":1,"bug":null}"#,
        r#"{"v":4,"id":1,"op":"open","seed":"1"}"#,
        r#"{"v":4,"id":1,"op":"open","seed":"1","bug":""}"#,
        r#"{"v":4,"id":1,"op":"open","seed":"1","bug":null,"world":null}"#,
        r#"{"v":4,"id":1,"op":"choices"}"#,
        r#"{"v":4,"id":1,"op":"choices","world":null}"#,
        r#"{"v":4,"id":1,"op":"choices","world":{"step":0,"snapshots":{},"calls":[],"events":[],"nowNs":1}}"#,
        r#"{"v":4,"id":1,"op":"choices","world":{"step":0,"snapshots":{"":null},"calls":[],"events":[],"nowNs":"1"}}"#,
        r#"{"v":4,"id":1,"op":"choices","world":{"step":0,"snapshots":{},"calls":[{"id":"llm#1","service":"llm","method":"POST","path":"","headers":{},"body":null,"started":false}],"events":[],"nowNs":"1"}}"#,
        r#"{"v":4,"id":1,"op":"choices","world":{"step":0,"snapshots":{},"calls":[],"events":[],"nowNs":"01"}}"#,
        r#"{"v":4,"id":1,"op":"choices","world":{"step":0,"snapshots":{},"calls":[],"events":[],"deliveries":[],"nowNs":"1"},"seed":"1"}"#,
        r#"{"v":4,"id":1,"op":"choices","world":{"step":0,"snapshots":{},"calls":[],"events":[],"deliveries":[{"from":"","to":"client","label":"l","conn":"c","kind":"chunk","tNs":"1","payload":{"kind":"chunk","body":{"text":"x"}}}],"nowNs":"1"}}"#,
        r#"{"v":4,"id":1,"op":"choices","world":{"step":0,"snapshots":{},"calls":[],"events":[],"deliveries":[{"from":"a","to":"b","label":"l","conn":"c","kind":"teleport","tNs":"1","payload":{"kind":"teleport"}}],"nowNs":"1"}}"#,
        r#"{"v":4,"id":1,"op":"choices","world":{"step":0,"snapshots":{},"calls":[],"events":[],"deliveries":[{"from":"a","to":"b","label":"l","conn":"c","kind":"chunk","tNs":"1","payload":{"kind":"end"}}],"nowNs":"1"}}"#,
        r#"{"v":4,"id":1,"op":"choices","world":{"step":0,"snapshots":{},"calls":[],"events":[],"deliveries":[{"from":"a","to":"b","label":"l","conn":"c","kind":"end","tNs":"1","payload":null}],"nowNs":"1"}}"#,
        r#"{"v":4,"id":1,"op":"choices","world":{"step":0,"snapshots":{},"calls":[],"events":[],"deliveries":[{"from":"a","to":"b","label":"l","conn":"c","kind":"end","tNs":1,"payload":{"kind":"end"}}],"nowNs":"1"}}"#,
        r#"{"v":4,"id":1,"op":"choices","world":{"step":0,"snapshots":{},"calls":[],"events":[],"deliveries":[{"from":"a","to":"b","label":"l","conn":"c","kind":"end","tNs":"1","payload":{"kind":"end"},"extra":1}],"nowNs":"1"}}"#,
        r#"{"v":4,"id":1,"op":"choices","world":{"step":0,"snapshots":{},"calls":[],"events":[],"deliveries":[{"from":"a","to":"b","label":"l","conn":"c","kind":"end","tNs":"1"}],"nowNs":"1"}}"#,
        // The old `after` op is gone.
        r#"{"v":4,"id":1,"op":"after","world":{"step":0,"snapshots":{},"calls":[],"events":[],"deliveries":[],"nowNs":"1"},"action":null,"route":"client","outcome":"replied","reply":null,"completed":[]}"#,
        r#"{"v":4,"id":1,"op":"act","world":{"step":0,"snapshots":{},"calls":[],"events":[],"deliveries":[],"nowNs":"1"},"action":null}"#,
        r#"{"v":4,"id":1,"op":"act","world":{"step":0,"snapshots":{},"calls":[],"events":[],"deliveries":[],"nowNs":"1"}}"#,
        r#"{"v":4,"id":1,"op":"act","world":{"step":0,"snapshots":{},"calls":[],"events":[],"deliveries":[],"nowNs":"1"},"actions":[]}"#,
        r#"{"v":4,"id":1,"op":"act","world":{"step":0,"snapshots":{},"calls":[],"events":[],"deliveries":[],"nowNs":"1"},"actions":null}"#,
        r#"{"v":4,"id":1,"op":"act","actions":[null]}"#,
        r#"{"v":4,"id":1,"op":"act","world":null,"actions":[null]}"#,
        r#"{"v":4,"id":1,"op":"reply","world":{"step":0,"snapshots":{},"calls":[],"events":[],"deliveries":[],"nowNs":"1"},"reply":null}"#,
        r#"{"v":4,"id":1,"op":"reply","world":{"step":0,"snapshots":{},"calls":[],"events":[],"deliveries":[],"nowNs":"1"},"sent":null,"reply":null}"#,
        r#"{"v":4,"id":1,"op":"reply","world":{"step":0,"snapshots":{},"calls":[],"events":[],"deliveries":[],"nowNs":"1"},"sent":{"id":"","step":0,"host":"client","action":null},"reply":null}"#,
        r#"{"v":4,"id":1,"op":"reply","world":{"step":0,"snapshots":{},"calls":[],"events":[],"deliveries":[],"nowNs":"1"},"sent":{"id":"client#1","step":0,"host":"","action":null},"reply":null}"#,
        r#"{"v":4,"id":1,"op":"reply","world":{"step":0,"snapshots":{},"calls":[],"events":[],"deliveries":[],"nowNs":"1"},"sent":{"id":"client#1","step":0,"host":"client"},"reply":null}"#,
        r#"{"v":4,"id":1,"op":"reply","world":{"step":0,"snapshots":{},"calls":[],"events":[],"deliveries":[],"nowNs":"1"},"sent":{"id":"client#1","step":0,"host":"client","action":null,"extra":1},"reply":null}"#,
        r#"{"v":4,"id":1,"op":"reply","world":{"step":0,"snapshots":{},"calls":[],"events":[],"deliveries":[],"nowNs":"1"},"sent":{"id":"client#1","step":-1,"host":"client","action":null},"reply":null}"#,
        r#"{"v":4,"id":1,"op":"reply","world":{"step":0,"snapshots":{},"calls":[],"events":[],"deliveries":[],"nowNs":"1"},"sent":{"id":"client#1","step":0,"host":"client","action":null}}"#,
        r#"{"v":4,"id":1,"op":"reply","world":{"step":0,"snapshots":{},"calls":[],"events":[],"deliveries":[],"nowNs":"1"},"sent":{"id":"client#1","step":0,"host":"client","action":null},"reply":null,"completed":[]}"#,
        r#"{"v":4,"id":1,"op":"check","world":{"step":0,"snapshots":{},"calls":[],"events":[],"deliveries":[],"nowNs":"1"},"action":null}"#,
        r#"{"v":4,"id":1,"op":"close","world":null}"#,
    ] {
        assert!(
            decode_driver_request(bad.as_bytes(), Limits::default()).is_err(),
            "{bad}"
        );
    }

    // The encoder refuses what the decoder would.
    let bad_world = World {
        step: 0,
        snapshots: [("".to_owned(), raw("null"))].into(),
        calls: Vec::new(),
        events: Vec::new(),
        deliveries: Vec::new(),
        now_ns: 0,
    };
    assert!(encode_driver_request(
        1,
        &DriverRequest::Choices {
            world: bad_world.clone()
        }
    )
    .is_err());
    assert!(encode_driver_request(
        1,
        &DriverRequest::Act {
            world: bad_world,
            actions: Vec::new(),
        }
    )
    .is_err());
    assert!(encode_driver_request(
        1,
        &DriverRequest::Act {
            world: world(),
            actions: Vec::new(),
        }
    )
    .is_err());
    assert!(encode_driver_request(
        1,
        &DriverRequest::Reply {
            world: world(),
            sent: Sent {
                id: "".into(),
                step: 0,
                host: "client".into(),
                action: raw("null"),
            },
            reply: raw("null"),
        }
    )
    .is_err());
    let bad_delivery = World {
        step: 0,
        snapshots: BTreeMap::new(),
        calls: Vec::new(),
        events: Vec::new(),
        deliveries: vec![Delivery {
            from: "client".into(),
            to: "server".into(),
            label: "client>server:end GET /".into(),
            conn: "client/0".into(),
            kind: "end".into(),
            t_ns: 0,
            payload: raw(r#"{"kind":"chunk","body":{"text":"x"}}"#),
        }],
        now_ns: 0,
    };
    assert!(encode_driver_request(
        1,
        &DriverRequest::Choices {
            world: bad_delivery
        }
    )
    .is_err());
    assert!(encode_driver_request(
        1,
        &DriverRequest::Open {
            seed: 0,
            bug: Some(String::new()),
        },
    )
    .is_err());
}

#[test]
fn driver_act_results_round_trip_commands() {
    let wire = concat!(
        r#"{"commands":[{"send":{"host":"edge","action":{"kind":"ping"},"id":"edge#1"}},"#,
        r#"{"serviceReply":{"service":"llm","call":"llm#1","part":{"kind":"end"}}},"#,
        r#"{"env":{"kind":"advance","by":{"ms":10}}}]}"#
    );
    let result = decode_act_result(&raw(wire)).unwrap();
    assert_eq!(
        result,
        ActResult {
            commands: vec![
                Command::Send {
                    host: "edge".into(),
                    action: raw(r#"{"kind":"ping"}"#),
                    id: "edge#1".into(),
                },
                Command::ServiceReply {
                    service: "llm".into(),
                    call: "llm#1".into(),
                    part: raw(r#"{"kind":"end"}"#),
                },
                Command::Env {
                    action: raw(r#"{"kind":"advance","by":{"ms":10}}"#),
                },
            ],
        }
    );
    assert_eq!(line(&serde_json::to_vec(&result).unwrap()), wire);

    for bad in [
        r#"{"commands":null}"#,
        r#"{}"#,
        r#"{"commands":[],"x":1}"#,
        r#"{"commands":[{"send":{"host":"","action":null,"id":"x"}}]}"#,
        r#"{"commands":[{"send":{"host":"h","action":null,"id":""}}]}"#,
        r#"{"commands":[{"send":{"host":"h","action":null,"id":"x","extra":1}}]}"#,
        r#"{"commands":[{"serviceReply":{"service":"","call":"c","part":null}}]}"#,
        r#"{"commands":[{"serviceReply":{"service":"s","call":"","part":null}}]}"#,
        r#"{"commands":[{"env":null}]}"#,
        r#"{"commands":[{"env":{"kind":""}}]}"#,
        r#"{"commands":[{}]}"#,
        r#"{"commands":[{"send":{"host":"h","action":null,"id":"x"},"env":{"kind":"advance"}}]}"#,
        r#"{"commands":[{"send":{"host":"h","action":null,"id":"x"}},{"send":{"host":"h","action":null,"id":"x"}}]}"#,
    ] {
        assert!(decode_act_result(&raw(bad)).is_err(), "{bad}");
    }

    // A null command list is not an empty one.
    let empty = decode_act_result(&raw(r#"{"commands":[]}"#)).unwrap();
    assert!(empty.commands.is_empty());
    assert_eq!(
        line(&serde_json::to_vec(&empty).unwrap()),
        r#"{"commands":[]}"#
    );
}

#[test]
fn driver_replies_round_trip_byte_for_byte() {
    let assert_error = ReplyError {
        kind: ErrorKind::Assert,
        message: "committed-agrees: 1 != 2".into(),
        stack: Some("at check (test.ts:9:3)".into()),
        failure: Some(FailureWire {
            name: Some("committed-agrees".into()),
            message: "1 != 2".into(),
            expected: Some(raw("2")),
            observed: Some(raw("1")),
            pattern: Some(raw(r#"{"committed":2}"#)),
            known_bug: true,
            issue: Some("TICKET-1".into()),
        }),
        phase: None,
    };
    let cases = [
        (DriverReply::quiet(1), r#"{"v":4,"id":1,"ok":true}"#),
        (
            DriverReply {
                id: 2,
                outcome: DriverReplyOutcome::Result(raw(
                    r#"{"tests":[{"id":"a","hosts":["app"],"concurrency":2,"allowPending":true}]}"#,
                )),
                state: Some(raw(r#"{"committed":0}"#)),
                labels: Vec::new(),
            },
            r#"{"v":4,"id":2,"ok":true,"result":{"tests":[{"id":"a","hosts":["app"],"concurrency":2,"allowPending":true}]},"state":{"committed":0}}"#,
        ),
        (
            DriverReply {
                id: 3,
                outcome: DriverReplyOutcome::Result(raw(
                    r#"{"commands":[{"serviceReply":{"service":"llm","call":"llm#1","part":{"kind":"end"}}},{"env":{"kind":"advance","by":{"ms":10}}}]}"#,
                )),
                state: Some(raw(r#"{"committed":1}"#)),
                labels: Vec::new(),
            },
            r#"{"v":4,"id":3,"ok":true,"result":{"commands":[{"serviceReply":{"service":"llm","call":"llm#1","part":{"kind":"end"}}},{"env":{"kind":"advance","by":{"ms":10}}}]},"state":{"committed":1}}"#,
        ),
        (
            DriverReply {
                id: 4,
                outcome: DriverReplyOutcome::Failed(assert_error.clone()),
                state: Some(raw(r#"{"committed":1}"#)),
                labels: Vec::new(),
            },
            r#"{"v":4,"id":4,"ok":false,"error":{"kind":"assert","message":"committed-agrees: 1 != 2","stack":"at check (test.ts:9:3)","failure":{"name":"committed-agrees","message":"1 != 2","expected":2,"observed":1,"pattern":{"committed":2},"knownBug":true,"issue":"TICKET-1"}},"state":{"committed":1}}"#,
        ),
        (
            DriverReply {
                id: 5,
                outcome: DriverReplyOutcome::Plain,
                state: Some(raw("null")),
                labels: Vec::new(),
            },
            r#"{"v":4,"id":5,"ok":true,"state":null}"#,
        ),
        (
            DriverReply {
                id: 6,
                outcome: DriverReplyOutcome::Failed(ReplyError {
                    kind: ErrorKind::Defect,
                    message: "state.n is a bigint".into(),
                    stack: None,
                    phase: Some("state".into()),
                    failure: None,
                }),
                state: None,
                labels: Vec::new(),
            },
            r#"{"v":4,"id":6,"ok":false,"error":{"kind":"defect","message":"state.n is a bigint","phase":"state"}}"#,
        ),
    ];
    for (reply, expected) in cases {
        let bytes = encode_driver_reply(&reply).unwrap();
        assert_eq!(line(&bytes).trim_end(), expected);
        let back = decode_driver_reply(&bytes, Limits::default()).unwrap();
        assert_eq!(back.id, reply.id);
        assert_eq!(
            back.state.as_deref().map(RawValue::get),
            reply.state.as_deref().map(RawValue::get)
        );
        assert_eq!(encode_driver_reply(&back).unwrap(), bytes);
    }
}

#[test]
fn driver_replies_are_decoded_strictly() {
    let good = r#"{"v":4,"id":1,"ok":true}"#;
    assert!(decode_driver_reply(good.as_bytes(), Limits::default()).is_ok());
    for bad in [
        r#"{"v":3,"id":1,"ok":true}"#,
        r#"{"v":4,"id":1,"ok":true,"pending":true}"#,
        r#"{"v":4,"id":1,"ok":true,"commands":[]}"#,
        r#"{"v":4,"id":1,"ok":true,"error":{"kind":"defect","message":"x"}}"#,
        r#"{"v":4,"id":1,"ok":true,"error":null}"#,
        r#"{"v":4,"id":1,"ok":false}"#,
        r#"{"v":4,"id":1,"ok":false,"result":1,"error":{"kind":"defect","message":"x"}}"#,
        r#"{"v":4,"id":1,"ok":false,"error":{"kind":"assert","message":"x"}}"#,
        r#"{"v":4,"id":1,"ok":false,"error":{"kind":"defect","message":"x","failure":{"message":"y"}}}"#,
        r#"{"v":4,"id":1,"ok":false,"error":{"kind":"assert","message":"x","failure":{"message":"y","knownBug":false}}}"#,
        r#"{"v":4,"id":1,"ok":false,"error":{"kind":"assert","message":"x","failure":{"message":"y","issue":""}}}"#,
        r#"{"v":4,"id":1,"ok":true,"state":{"a":-0.0}}"#,
    ] {
        assert!(
            decode_driver_reply(bad.as_bytes(), Limits::default()).is_err(),
            "{bad}"
        );
    }
    // An act reply's result is decoded on its own: its commands are checked there.
    let bad_commands = r#"{"commands":[{"send":{"host":"","action":null,"id":"x"}}]}"#;
    assert!(decode_act_result(&raw(bad_commands)).is_err());
}

#[test]
fn describe_and_act_reply_changes_round_trip() {
    let tests = raw(
        r#"{"tests":[{"id":"a","maxSteps":3,"services":[],"hosts":["client"],"concurrency":2,"allowPending":false}]}"#,
    );
    let result = decode_describe_result(&tests).unwrap();
    assert_eq!(
        result.tests,
        vec![TestInfo {
            id: "a".into(),
            description: None,
            max_steps: Some(3),
            bug: None,
            services: Some(Vec::new()),
            hosts: vec!["client".into()],
            concurrency: Some(2),
            allow_pending: Some(false),
            processes: None,
            cover: None,
        }]
    );
    assert_eq!(
        line(&serde_json::to_vec(&result).unwrap()),
        r#"{"tests":[{"id":"a","maxSteps":3,"services":[],"hosts":["client"],"concurrency":2,"allowPending":false}]}"#
    );

    // A host process that runs an owned server counts the test it serves as that many processes.
    let weighted = raw(r#"{"tests":[{"id":"mysql","hosts":["app"],"processes":2}]}"#);
    let result = decode_describe_result(&weighted).unwrap();
    assert_eq!(result.tests[0].process_count(), 2);
    assert_eq!(result.tests[0].processes, Some(2));
    assert_eq!(
        line(&serde_json::to_vec(&result).unwrap()),
        r#"{"tests":[{"id":"mysql","hosts":["app"],"processes":2}]}"#
    );
    assert_eq!(
        decode_describe_result(&raw(r#"{"tests":[{"id":"plain","hosts":["app"]}]}"#))
            .unwrap()
            .tests[0]
            .process_count(),
        1,
        "'processes' absent is one process"
    );
    assert!(
        decode_describe_result(&raw(
            r#"{"tests":[{"id":"none","hosts":["app"],"processes":0}]}"#
        ))
        .is_err(),
        "'processes' 0 names no process at all"
    );

    // A passed check with state.
    let passed = concat!(
        r#"{"v":4,"id":1,"ok":true,"idle":true,"out":[],"nextTimerNs":null,"timers":{},"events":[],"done":[],"decisions":{"platform":{"decisions":[],"forced":0},"runtime":{"decisions":[],"forced":0}},"nodes":[],"state":{"committed":0}}"#,
        "
"
    );
    let reply = decode_reply(passed.as_bytes(), Limits::default()).unwrap();
    assert!(matches!(reply.outcome, ReplyOutcome::Plain));
    assert_eq!(
        reply.state.as_deref().map(RawValue::get),
        Some(r#"{"committed":0}"#)
    );
    assert_eq!(line(&encode_reply(&reply).unwrap()), passed);

    // A failed check is an assert error, with the failure and the state on the reply.
    let checked = concat!(
        r#"{"v":4,"id":2,"ok":false,"error":{"kind":"assert","message":"busy-agrees: true != false","failure":{"name":"busy-agrees","message":"true != false","expected":false,"observed":true}},"idle":true,"out":[],"nextTimerNs":null,"timers":{},"events":[],"done":[],"decisions":{"platform":{"decisions":[],"forced":0},"runtime":{"decisions":[],"forced":0}},"nodes":[],"state":{"committed":0}}"#,
        "
"
    );
    let reply = decode_reply(checked.as_bytes(), Limits::default()).unwrap();
    let failure = reply
        .failure()
        .expect("the failed check names its assertion");
    assert_eq!(failure.name.as_deref(), Some("busy-agrees"));
    assert_eq!(
        reply.state.as_deref().map(RawValue::get),
        Some(r#"{"committed":0}"#)
    );
    assert_eq!(line(&encode_reply(&reply).unwrap()), checked);

    // A describe reply's tests and a choices reply's choices.
    let described = Reply {
        id: 3,
        outcome: ReplyOutcome::Result(tests),
        out: Vec::new(),
        next_timer_ns: None,
        timers: Vec::new(),
        events: Vec::new(),
        done: Vec::new(),
        decisions: Default::default(),
        nodes: Vec::new(),
        commands: Vec::new(),
        now_ns: None,
        state: None,
        labels: Vec::new(),
    };
    let tests = decode_describe_result(described.result().unwrap()).unwrap();
    assert_eq!(tests.tests[0].hosts, ["client"]);

    let chosen = Reply {
        id: 4,
        outcome: ReplyOutcome::Result(raw(
            r#"{"choices":[{"name":"note","gen":{"kind":"string"}}]}"#,
        )),
        out: Vec::new(),
        next_timer_ns: None,
        timers: Vec::new(),
        events: Vec::new(),
        done: Vec::new(),
        decisions: Default::default(),
        nodes: Vec::new(),
        commands: Vec::new(),
        now_ns: None,
        state: None,
        labels: Vec::new(),
    };
    assert_eq!(
        decode_choices_result(chosen.result().unwrap())
            .unwrap()
            .choices
            .len(),
        1
    );

    // An act reply carries its commands after the nodes, before the state.
    let acted = Reply {
        id: 5,
        outcome: ReplyOutcome::Plain,
        out: Vec::new(),
        next_timer_ns: None,
        timers: Vec::new(),
        events: Vec::new(),
        done: Vec::new(),
        decisions: Default::default(),
        nodes: Vec::new(),
        commands: vec![
            Command::ServiceReply {
                service: "llm".into(),
                call: "llm#1".into(),
                part: raw(r#"{"kind":"end"}"#),
            },
            Command::Env {
                action: raw(r#"{"kind":"advance","by":{"ms":10}}"#),
            },
        ],
        now_ns: None,
        state: Some(raw(r#"{"n":1}"#)),
        labels: Vec::new(),
    };
    let wire = concat!(
        r#"{"v":4,"id":5,"ok":true,"idle":true,"out":[],"nextTimerNs":null,"timers":{},"events":[],"done":[],"decisions":{"platform":{"decisions":[],"forced":0},"runtime":{"decisions":[],"forced":0}},"nodes":[],"commands":[{"serviceReply":{"service":"llm","call":"llm#1","part":{"kind":"end"}}},{"env":{"kind":"advance","by":{"ms":10}}}],"state":{"n":1}}"#,
        "
"
    );
    assert_eq!(line(&encode_reply(&acted).unwrap()), wire);
    let back = decode_reply(wire.as_bytes(), Limits::default()).unwrap();
    assert_eq!(back.commands, acted.commands);
    assert_eq!(line(&encode_reply(&back).unwrap()), wire);
}

#[test]
fn reassembled_driver_frames_skip_the_single_frame_limit() {
    let limits = Limits {
        max_frame_bytes: 8,
        max_depth: 64,
    };
    let request = encode_driver_request(1, &DriverRequest::Describe).unwrap();
    assert!(decode_driver_request(&request, limits).is_err());
    let (id, back) = tear_protocol::decode_reassembled_driver_request(&request, limits).unwrap();
    assert_eq!(id, 1);
    assert!(matches!(back, DriverRequest::Describe));

    let reply = encode_driver_reply(&DriverReply::quiet(2)).unwrap();
    assert!(decode_driver_reply(&reply, limits).is_err());
    let back = tear_protocol::decode_reassembled_driver_reply(&reply, limits).unwrap();
    assert_eq!(back.id, 2);
    assert!(back.ok());
}

#[test]
fn db_schedules_and_decisions_pin_the_wire_bytes() {
    let act = Request::Act {
        node: "app".into(),
        now_ns: 5,
        action: raw("null"),
        schedules: StepSchedules {
            platform: None,
            runtime: None,
            db: Some(Schedule::Strategy {
                strategy: ScheduleKind::Pct,
                seed: 9,
                depth: None,
                points: Some(8),
                calls: None,
            }),
        },
    };
    let request = "{\"v\":4,\"id\":3,\"op\":\"act\",\"node\":\"app\",\"nowNs\":\"5\",\"action\":null,\"schedules\":{\"db\":{\"strategy\":\"pct\",\"seed\":\"9\",\"points\":8}}}\n";
    assert_eq!(line(&encode_request(3, &act).unwrap()), request);
    let (id, back) = decode_request(request.as_bytes(), Limits::default()).unwrap();
    assert_eq!(id, 3);
    assert_eq!(line(&encode_request(3, &back).unwrap()), request);

    let decisions = StreamDecisions {
        platform: ScheduleLog::default(),
        runtime: ScheduleLog::default(),
        db: ScheduleLog {
            decisions: vec![ScheduleDecision {
                pick: 1,
                runnable: vec!["1000001".into(), "2000001".into()],
            }],
            labels: [
                ("1000001".to_owned(), "c1: UPDATE accounts".to_owned()),
                ("2000001".to_owned(), "c2: UPDATE accounts".to_owned()),
            ]
            .into(),
            forced: 0,
        },
    };
    let mut reply = Reply::quiet(3);
    reply.decisions = decisions.clone();
    let wire = concat!(
        r#"{"v":4,"id":3,"ok":true,"idle":true,"out":[],"nextTimerNs":null,"timers":{},"events":[],"done":[],"#,
        r#""decisions":{"platform":{"decisions":[],"forced":0},"runtime":{"decisions":[],"forced":0},"#,
        r#""db":{"decisions":[{"pick":1,"runnable":["1000001","2000001"]}],"#,
        r#""labels":{"1000001":"c1: UPDATE accounts","2000001":"c2: UPDATE accounts"},"forced":0}},"nodes":[]}"#,
        "\n"
    );
    assert_eq!(line(&encode_reply(&reply).unwrap()), wire);
    let back = decode_reply(wire.as_bytes(), Limits::default()).unwrap();
    assert_eq!(back.decisions, decisions);
    assert_eq!(line(&encode_reply(&back).unwrap()), wire);
}
