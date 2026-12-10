//! Planted-bug & regression tests for T28 (frame chunking > 1 MiB) and T76 (protocol value fidelity).

use serde_json::json;
use serde_json::value::RawValue;
use tear_protocol::{
    decode_reassembled_reply, decode_reassembled_request, decode_reply, decode_request,
    encode_chunked_frame, encode_reply, encode_request, validate_json_value, validate_raw_json,
    FrameReassembler, Limits, ProtocolError, Reply, ReplyOutcome, Request, StepSchedules,
};

#[test]
fn t28_large_payload_over_1_mib_chunks_and_reassembles_cleanly() {
    let limits = Limits::default(); // 1 MiB max_frame_bytes
                                    // 3 MiB payload — previously broke the host link with FrameTooLarge.
    let big = "x".repeat(3 * 1024 * 1024);
    let action_json = serde_json::to_string(&json!({ "blob": big })).unwrap();
    let req = Request::Act {
        node: "server".into(),
        now_ns: 1_767_225_600_000_000_000,
        action: RawValue::from_string(action_json.clone()).unwrap(),
        schedules: StepSchedules::default(),
    };
    let raw_frame = encode_request(7, &req).unwrap();
    assert!(
        raw_frame.len() > limits.max_frame_bytes,
        "test payload must exceed 1 MiB"
    );
    // Unchunked decode fails with FrameTooLarge.
    assert!(matches!(
        decode_request(&raw_frame, limits),
        Err(ProtocolError::FrameTooLarge { .. })
    ));

    // Chunked encode produces multiple frames, each strictly <= 1 MiB.
    let chunks = encode_chunked_frame(&raw_frame, 7, limits).unwrap();
    assert!(
        chunks.len() >= 4,
        "expected at least 4 chunks, got {}",
        chunks.len()
    );
    let first = String::from_utf8_lossy(&chunks[0]);
    assert!(
        first.starts_with(r#"{"v":4,"chunk":"#),
        "a chunk names protocol v4: {first}"
    );
    for (i, c) in chunks.iter().enumerate() {
        assert!(
            c.len() <= limits.max_frame_bytes,
            "chunk {i} exceeded limit: {} > {}",
            c.len(),
            limits.max_frame_bytes
        );
        assert!(
            c.ends_with(
                b"
"
            ),
            "chunk {i} must be newline-terminated"
        );
    }

    // Reassembler reconstructs exact original frame.
    let mut reasm = FrameReassembler::with_default_cap(limits);
    let mut out = None;
    for c in &chunks {
        assert!(out.is_none());
        out = reasm.push_line(c).unwrap();
    }
    let full = out.expect("final chunk must yield full frame");
    assert_eq!(full, raw_frame);
    assert_eq!(reasm.in_flight_count(), 0);

    let (id, decoded) = decode_reassembled_request(&full, limits).unwrap();
    assert_eq!(id, 7);
    match decoded {
        Request::Act { action, .. } => assert_eq!(action.get(), action_json),
        other => panic!("unexpected request: {other:?}"),
    }

    // Same for >1 MiB Reply.
    let mut rep = Reply::quiet(9);
    rep.outcome = ReplyOutcome::Result(RawValue::from_string(action_json.clone()).unwrap());
    let rep_frame = encode_reply(&rep).unwrap();
    let rep_chunks = encode_chunked_frame(&rep_frame, 9, limits).unwrap();
    let mut rep_out = None;
    for c in &rep_chunks {
        rep_out = reasm.push_line(c).unwrap();
    }
    let full_rep = rep_out.expect("reply reassembled");
    let decoded_rep = decode_reassembled_reply(&full_rep, limits).unwrap();
    assert_eq!(decoded_rep.id, 9);
    match decoded_rep.outcome {
        ReplyOutcome::Result(r) => assert_eq!(r.get(), action_json),
        other => panic!("unexpected outcome: {other:?}"),
    }
}

#[test]
fn t28_small_frames_pass_through_unchanged_and_corrupt_chunks_fail_loudly() {
    let limits = Limits::default();
    let small = encode_request(1, &Request::Close).unwrap();
    let chunks = encode_chunked_frame(&small, 1, limits).unwrap();
    assert_eq!(chunks.len(), 1);
    assert_eq!(chunks[0], small);

    let mut reasm = FrameReassembler::with_default_cap(limits);
    assert_eq!(reasm.push_line(&small).unwrap(), Some(small));

    // Duplicate chunk seq is rejected.
    let small_limits = Limits {
        max_frame_bytes: 256,
        max_depth: 64,
    };
    let mut big = br#"{"v":4,"id":1,"op":"close","pad":""#.to_vec();
    big.extend(std::iter::repeat_n(b'a', 400));
    big.extend_from_slice(br#""}"#);
    big.push(b'\n');
    let c = encode_chunked_frame(&big, 42, small_limits).unwrap();
    let mut r = FrameReassembler::new(small_limits, 1024);
    assert_eq!(r.push_line(&c[0]).unwrap(), None);
    let dup_err = r.push_line(&c[0]).unwrap_err();
    assert!(
        matches!(dup_err, ProtocolError::Malformed(ref m) if m.contains("duplicate")),
        "expected duplicate seq error, got {dup_err:?}"
    );

    // Reassembled size cap is enforced.
    let mut tiny_cap = FrameReassembler::new(small_limits, 100);
    let mut saw_too_large = false;
    for line in &c {
        if let Err(ProtocolError::FrameTooLarge { .. }) = tiny_cap.push_line(line) {
            saw_too_large = true;
            break;
        }
    }
    assert!(saw_too_large, "max_reassembled_bytes cap must be enforced");
}

#[test]
fn t76_protocol_value_validation_rejects_neg_zero_proto_and_non_decimal_u64() {
    // Rejects -0.0 in JSON values with path.
    let neg_zero = RawValue::from_string(r#"{"nested":{"x":-0.0}}"#.to_owned()).unwrap();
    let err = validate_raw_json(&neg_zero).unwrap_err();
    assert!(
        err.to_string().contains("$.nested.x") && err.to_string().contains("-0"),
        "expected path and -0 error, got {err}"
    );

    // Rejects __proto__ key with path.
    let proto = json!({ "headers": { "__proto__": "polluted" } });
    let err = validate_json_value(&proto).unwrap_err();
    assert!(
        err.to_string().contains("__proto__"),
        "expected __proto__ error, got {err}"
    );

    // Valid values pass.
    validate_json_value(&json!({ "ok": true, "n": 42, "f": 1.5, "arr": [null, "hi"] })).unwrap();

    // Strict u64 decimal string enforcement: JSON number for nowNs/seed is rejected.
    let bad_u64 = br#"{"v":4,"id":1,"op":"settle","node":"app","nowNs":123}"#;
    assert!(matches!(
        decode_request(bad_u64, Limits::default()),
        Err(ProtocolError::Malformed(_))
    ));

    // Strict u64 decimal string in reply nextTimerNs: JSON number is rejected.
    let bad_reply = br#"{"v":4,"id":1,"ok":true,"idle":true,"out":[],"nextTimerNs":123,"timers":{},"events":[],"done":[],"decisions":{"platform":{"decisions":[],"forced":0},"runtime":{"decisions":[],"forced":0}},"nodes":[]}"#;
    assert!(matches!(
        decode_reply(bad_reply, Limits::default()),
        Err(ProtocolError::Malformed(_))
    ));

    // Duplicate object keys in Act.action and Reply.result are rejected via wired validate_raw_json.
    let dup_act = br#"{"v":4,"id":1,"op":"act","node":"app","nowNs":"1","action":{"a":1,"a":2},"schedules":{}}"#;
    let err = decode_request(dup_act, Limits::default()).unwrap_err();
    assert!(
        err.to_string().contains("duplicate JSON object key"),
        "expected duplicate key error, got {err}"
    );

    let proto_reply = br#"{"v":4,"id":1,"ok":true,"result":{"__proto__":"x"},"idle":true,"out":[],"nextTimerNs":null,"timers":{},"events":[],"done":[],"decisions":{"platform":{"decisions":[],"forced":0},"runtime":{"decisions":[],"forced":0}},"nodes":[]}"#;
    let err = decode_reply(proto_reply, Limits::default()).unwrap_err();
    assert!(
        err.to_string().contains("__proto__"),
        "expected __proto__ error from decode_reply, got {err}"
    );

    // Non-canonical schedule seed ("007" or raw JSON number) is rejected.
    let bad_seed_num = br#"{"v":4,"id":1,"op":"act","node":"app","nowNs":"1","action":{},"schedules":{"runtime":{"strategy":"random","seed":7}}}"#;
    assert!(matches!(
        decode_request(bad_seed_num, Limits::default()),
        Err(ProtocolError::Malformed(_))
    ));
    let bad_seed_zero = br#"{"v":4,"id":1,"op":"act","node":"app","nowNs":"1","action":{},"schedules":{"runtime":{"strategy":"random","seed":"007"}}}"#;
    assert!(matches!(
        decode_request(bad_seed_zero, Limits::default()),
        Err(ProtocolError::Malformed(_))
    ));
}

#[test]
fn t28_reassembler_rejects_oom_dos_empty_chunks_and_multi_stream_amplification() {
    let limits = Limits::default();
    let mut reasm = FrameReassembler::new(limits, 256);

    // Malicious total = u32::MAX must fail immediately without allocating.
    let dos = br#"{"v":4,"chunk":{"id":"1","seq":0,"total":4294967295,"data":"YWJj"}}"#;
    let err = reasm.push_line(dos).unwrap_err();
    assert!(
        matches!(err, ProtocolError::Malformed(ref m) if m.contains("exceeds limit")),
        "expected total limit error, got {err:?}"
    );
    assert_eq!(reasm.in_flight_count(), 0);

    // Empty payload in a multi-chunk frame is rejected.
    let empty_chunk = br#"{"v":4,"chunk":{"id":"2","seq":0,"total":2,"data":""}}"#;
    let err = reasm.push_line(empty_chunk).unwrap_err();
    assert!(
        matches!(err, ProtocolError::Malformed(ref m) if m.contains("empty payload")),
        "expected empty payload error, got {err:?}"
    );

    // Multi-stream total byte cap is enforced across concurrent in-flight streams.
    // 180 raw bytes in stream 10 + 180 raw bytes in stream 11 > 256 byte cap.
    let payload_180 = "AAAA".repeat(60); // 60 * 3 = 180 bytes
    let s1 = format!(r#"{{"v":4,"chunk":{{"id":"10","seq":0,"total":2,"data":"{payload_180}"}}}}"#);
    let s2 = format!(r#"{{"v":4,"chunk":{{"id":"11","seq":0,"total":2,"data":"{payload_180}"}}}}"#);
    assert_eq!(reasm.push_line(s1.as_bytes()).unwrap(), None);
    assert!(matches!(
        reasm.push_line(s2.as_bytes()),
        Err(ProtocolError::FrameTooLarge { .. })
    ));
}
