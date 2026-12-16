use serde_json::{json, Value};
use tear_protocol::{
    check_cover, check_driver_reply_labels, check_labels, check_reply_labels,
    decode_describe_result, decode_driver_reply, decode_reply, encode_driver_reply, encode_reply,
    CoverRequirement, DriverReply, DriverReplyOutcome, ErrorKind, Label, Limits, Reply, ReplyError,
    ReplyOutcome, TestInfo,
};

fn raw(bytes: &[u8]) -> Value {
    serde_json::from_slice(bytes).expect("encoded JSON")
}

fn wire_with_labels(labels: Value) -> Vec<u8> {
    let mut value = raw(&encode_reply(&Reply::quiet(1)).unwrap());
    value["labels"] = labels;
    let mut line = serde_json::to_vec(&value).unwrap();
    line.push(b'\n');
    line
}

#[test]
fn check_and_open_replies_round_trip_labels() {
    let mut reply = Reply::quiet(2);
    reply.labels = vec![
        Label::event("rewrite-interrupted"),
        Label::in_category("phase", "phase-b"),
    ];
    let bytes = encode_reply(&reply).unwrap();
    let text = String::from_utf8(bytes.clone()).unwrap();
    assert!(text.contains(
        r#""labels":[{"tag":"rewrite-interrupted"},{"tag":"phase-b","category":"phase"}]"#
    ));
    let back = decode_reply(&bytes, Limits::default()).unwrap();
    assert_eq!(back.labels, reply.labels);
    check_reply_labels("check", &reply).unwrap();
    check_reply_labels("open", &reply).unwrap();
    assert!(check_reply_labels("act", &reply).is_err());
}

#[test]
fn reply_without_labels_decodes_empty_and_omits_the_field() {
    let bytes = encode_reply(&Reply::quiet(1)).unwrap();
    let text = String::from_utf8(bytes.clone()).unwrap();
    assert!(!text.contains("labels"));
    assert!(decode_reply(&bytes, Limits::default())
        .unwrap()
        .labels
        .is_empty());
    let mut value: Value = serde_json::from_str(&text).unwrap();
    value.as_object_mut().unwrap().remove("labels");
    let mut line = serde_json::to_vec(&value).unwrap();
    line.push(b'\n');
    assert!(decode_reply(&line, Limits::default())
        .unwrap()
        .labels
        .is_empty());
}

#[test]
fn invalid_labels_are_rejected_by_the_decoder() {
    let bad = [
        json!([{"tag": ""}]),
        json!([{"tag": "x".repeat(1025)}]),
        json!([{"tag": "x", "category": ""}]),
        json!([{"tag": "x", "category": "c".repeat(257)}]),
        json!([{"tag": "x", "category": "events"}]),
        json!([{"tag": "x", "category": null}]),
        json!([{"tag": "x", "extra": 1}]),
        json!([{"category": "phase"}]),
        json!([{"tag": "x"}, {"tag": "x"}]),
        Value::Array((0..65).map(|i| json!({ "tag": format!("l{i}") })).collect()),
        json!({"tag": "x"}),
    ];
    for labels in bad {
        let line = wire_with_labels(labels.clone());
        assert!(
            decode_reply(&line, Limits::default()).is_err(),
            "expected rejection: {labels}"
        );
    }
    // 64 unique labels are accepted, including a second category with the same tag.
    let labels = Value::Array(
        (0..63)
            .map(|i| json!({ "tag": format!("l{i}") }))
            .chain(std::iter::once(json!({ "tag": "l0", "category": "phase" })))
            .collect(),
    );
    assert_eq!(
        decode_reply(&wire_with_labels(labels), Limits::default())
            .unwrap()
            .labels
            .len(),
        64
    );
}

#[test]
fn failed_replies_cannot_carry_labels() {
    let mut reply = Reply::quiet(1);
    reply.outcome = ReplyOutcome::Failed(ReplyError {
        kind: ErrorKind::Assert,
        message: "nope".to_owned(),
        stack: None,
        phase: None,
        failure: None,
    });
    reply.labels = vec![Label::event("x")];
    assert!(encode_reply(&reply).is_err());
    let line = r#"{"v":4,"id":1,"ok":false,"error":{"kind":"assert","message":"nope"},"idle":true,"out":[],"nextTimerNs":null,"timers":{},"events":[],"done":[],"decisions":{"platform":{"decisions":[],"forced":0},"runtime":{"decisions":[],"forced":0}},"nodes":[],"labels":[{"tag":"x"}]}"#;
    assert!(decode_reply(line.as_bytes(), Limits::default()).is_err());
}

#[test]
fn driver_reply_labels_round_trip_and_validate_op() {
    let mut reply = DriverReply::quiet(3);
    reply.labels = vec![Label::event("a"), Label::in_category("phase", "b")];
    let bytes = encode_driver_reply(&reply).unwrap();
    let back = decode_driver_reply(&bytes, Limits::default()).unwrap();
    assert_eq!(back.labels, reply.labels);
    check_driver_reply_labels("check", &reply).unwrap();
    assert!(check_driver_reply_labels("open", &reply).is_err());
    assert!(check_driver_reply_labels("act", &reply).is_err());

    let absent = encode_driver_reply(&DriverReply::quiet(3)).unwrap();
    assert!(!String::from_utf8_lossy(&absent).contains("labels"));
    assert!(decode_driver_reply(&absent, Limits::default())
        .unwrap()
        .labels
        .is_empty());

    let bad = br#"{"v":4,"id":1,"ok":true,"labels":[{"tag":"x","category":"events"}]}"#;
    assert!(decode_driver_reply(bad, Limits::default()).is_err());
    let mut failed = DriverReply::quiet(1);
    failed.outcome = DriverReplyOutcome::Failed(ReplyError {
        kind: ErrorKind::Defect,
        message: "boom".to_owned(),
        stack: None,
        phase: None,
        failure: None,
    });
    failed.labels = vec![Label::event("x")];
    assert!(encode_driver_reply(&failed).is_err());
    let failed_wire = br#"{"v":4,"id":1,"ok":false,"error":{"kind":"defect","message":"boom"},"labels":[{"tag":"x"}]}"#;
    assert!(decode_driver_reply(failed_wire, Limits::default()).is_err());
}

#[test]
fn test_info_cover_round_trips_and_is_validated() {
    let raw = json!({"tests":[{"id":"t","hosts":["app"],"cover":[{"label":"b","minPercent":0},{"label":"a","minPercent":12.5}]}]});
    let bytes = serde_json::to_vec(&raw).unwrap();
    let raw_value = serde_json::value::to_raw_value(&raw).unwrap();
    let _ = bytes;
    let decoded = decode_describe_result(&raw_value).unwrap();
    assert_eq!(
        decoded.tests[0].cover,
        Some(vec![
            CoverRequirement {
                label: "b".to_owned(),
                min_percent: 0.0
            },
            CoverRequirement {
                label: "a".to_owned(),
                min_percent: 12.5
            },
        ])
    );
    let encoded = serde_json::to_value(&decoded.tests[0]).unwrap();
    assert_eq!(
        encoded["cover"],
        json!([{"label":"b","minPercent":0.0},{"label":"a","minPercent":12.5}])
    );
    let no_cover = TestInfo {
        id: "t".to_owned(),
        hosts: vec!["app".to_owned()],
        ..TestInfo::default()
    };
    let encoded = serde_json::to_value(&no_cover).unwrap();
    assert!(encoded.get("cover").is_none());
    let mut empty = no_cover.clone();
    empty.cover = Some(Vec::new());
    assert!(serde_json::to_value(&empty).unwrap().get("cover").is_none());

    for bad in [
        json!([{"label":"","minPercent":1}]),
        json!([{"label":"x".repeat(1025),"minPercent":1}]),
        json!([{"label":"a","minPercent":-1}]),
        json!([{"label":"a","minPercent":101}]),
        json!([{"label":"a","minPercent":1},{"label":"a","minPercent":2}]),
        json!([{"label":"a","minPercent":"5"}]),
        json!([{"label":"a"}]),
        json!([{"label":"a","minPercent":1,"x":1}]),
    ] {
        let raw = json!({"tests":[{"id":"t","hosts":["app"],"cover":bad}]});
        let raw_value = serde_json::value::to_raw_value(&raw).unwrap();
        assert!(decode_describe_result(&raw_value).is_err(), "{raw}");
    }
    assert!(check_cover(&[CoverRequirement {
        label: "a".to_owned(),
        min_percent: 50.0,
    }])
    .is_ok());
    assert!(check_labels(&[Label::event("a")]).is_ok());
}

#[test]
fn rust_decodes_host_encoded_check_and_open_replies_with_labels() {
    // Lines produced by the TypeScript, Swift and Kotlin host encoders (pinned in each host's
    // own wire conformance tests): labels sit at the end of the reply, after state, matching
    // Rust's ReplyWire order.
    let ts_check = r#"{"v":4,"id":7,"ok":true,"result":{"ok":true},"idle":true,"out":[],"nextTimerNs":null,"timers":{},"events":[],"done":[],"decisions":{"platform":{"decisions":[],"forced":0},"runtime":{"decisions":[],"forced":0}},"nodes":[],"labels":[{"tag":"rewrite-interrupted"},{"tag":"phase-b","category":"phase"}]}"#;
    let swift_check = r#"{"v":4,"id":10,"ok":true,"idle":true,"out":[],"nextTimerNs":null,"timers":{"app":null},"events":[],"done":[],"decisions":{"platform":{"decisions":[],"forced":0},"runtime":{"decisions":[],"forced":0}},"nodes":[],"state":{"ok":true},"labels":[{"tag":"rewrite-interrupted"},{"tag":"phase-b","category":"phase"}]}"#;
    let kotlin_check = r#"{"v":4,"id":7,"ok":true,"idle":true,"out":[],"nextTimerNs":null,"timers":{},"events":[],"done":[],"decisions":{"platform":{"decisions":[],"forced":0},"runtime":{"decisions":[],"forced":0}},"nodes":[],"commands":[{"send":{"host":"edge","action":{"kind":"ping"},"id":"edge#1"}}],"nowNs":"9","labels":[{"tag":"rewrite-interrupted"},{"tag":"phase-b","category":"phase"}]}"#;
    let ts_driver_check = r#"{"v":4,"id":8,"ok":true,"result":{"ok":true},"labels":[{"tag":"rewrite-interrupted"},{"tag":"phase-b","category":"phase"}]}"#;

    for (name, line) in [
        ("ts check", ts_check),
        ("swift check", swift_check),
        ("kotlin check", kotlin_check),
    ] {
        let decoded = decode_reply(format!("{line}\n").as_bytes(), Limits::default())
            .unwrap_or_else(|e| panic!("{name}: {e}"));
        assert_eq!(
            decoded.labels,
            vec![
                Label::event("rewrite-interrupted"),
                Label::in_category("phase", "phase-b"),
            ],
            "{name}"
        );
        let again = encode_reply(&decoded).unwrap();
        assert_eq!(
            String::from_utf8_lossy(&again).trim_end(),
            line,
            "{name} re-encoded differently"
        );
        // The same reply shape is allowed on open (the boot check's labels).
        check_reply_labels("open", &decoded).unwrap();
        check_reply_labels("check", &decoded).unwrap();
    }

    let decoded =
        decode_driver_reply(format!("{ts_driver_check}\n").as_bytes(), Limits::default()).unwrap();
    assert_eq!(
        decoded.labels,
        vec![
            Label::event("rewrite-interrupted"),
            Label::in_category("phase", "phase-b"),
        ]
    );
    assert_eq!(
        String::from_utf8_lossy(&encode_driver_reply(&decoded).unwrap()).trim_end(),
        ts_driver_check
    );
    check_driver_reply_labels("check", &decoded).unwrap();
    assert!(check_driver_reply_labels("open", &decoded).is_err());
}
