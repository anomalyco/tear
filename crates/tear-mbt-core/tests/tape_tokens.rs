//! The stateful tpbt1_ token format: the golden vectors, decision streams in a step's frame,
//! and the rejection of non-canonical decisions.

use serde_json::{json, Value};
use tear_mbt_core::tape::{
    decode_token, encode_token, StatefulTape, StepFrame, StepPhase, Tape, DB_STREAM, HOST_STREAM,
};
use tear_mbt_core::ReplayDecision;
use tear_pbt_core::{ChoiceAtom, PlainTape};

#[test]
fn stateful_token_vectors_decode_and_reencode_byte_for_byte() {
    let raw = include_str!("fixtures/stateful-tokens.json");
    let file: Value = serde_json::from_str(raw).unwrap();
    let cases = file["cases"].as_array().unwrap();
    assert!(!cases.is_empty());
    for c in cases {
        let id = c["id"].as_str().unwrap();
        let token = c["token"].as_str().unwrap();
        if c["valid"].as_bool() == Some(true) {
            let dec = decode_token(token).unwrap_or_else(|e| panic!("{id}: {e}"));
            assert_eq!(dec.to_json(), c["decoded"], "{id}");
            assert_eq!(encode_token(dec.seed, &dec.tape), token, "{id}");
        } else {
            assert!(decode_token(token).is_err(), "{id} should be rejected");
        }
    }
}

fn fixture_with_steps() -> (String, StatefulTape) {
    let raw = include_str!("fixtures/stateful-tokens.json");
    let file: Value = serde_json::from_str(raw).unwrap();
    let case = file["cases"]
        .as_array()
        .unwrap()
        .iter()
        .find(|c| {
            c["decoded"]["tape"]["steps"]
                .as_array()
                .is_some_and(|s| s.len() >= 2)
        })
        .expect("a multi-step fixture");
    let token = case["token"].as_str().unwrap().to_owned();
    let Tape::Stateful(tape) = decode_token(&token).unwrap().tape else {
        panic!("stateful fixture");
    };
    (token, tape)
}

#[test]
fn a_hosts_decisions_are_a_stream_in_the_frame_and_its_token() {
    let (token, mut tape) = fixture_with_steps();
    let decision = ReplayDecision {
        at: 3,
        pick: 1,
        among: Some(vec!["charge".into(), "cashback".into()]),
        nth: Some(2),
    };
    tape.steps[1].set_stream(HOST_STREAM, vec![decision.clone()]);
    let with_schedule = encode_token(9, &Tape::Stateful(tape.clone()));
    let dec = decode_token(&with_schedule).unwrap();
    assert_eq!(dec.tape, Tape::Stateful(tape.clone()));
    assert_eq!(
        dec.to_json()["tape"]["steps"][1]["streams"],
        json!({"runtime:app": [{"at": 3, "pick": 1, "among": ["charge", "cashback"], "nth": 2}]})
    );
    assert!(dec.to_json()["tape"]["steps"][0].get("streams").is_none());
    assert_eq!(
        StatefulTape::from_json(&dec.to_json()["tape"]).unwrap(),
        tape,
        "JSON round trip"
    );

    // Index-only decisions (no label address) round-trip too.
    tape.steps[1].set_stream(
        HOST_STREAM,
        vec![ReplayDecision {
            at: 0,
            pick: 2,
            among: None,
            nth: None,
        }],
    );
    let index_only = encode_token(9, &Tape::Stateful(tape.clone()));
    assert_eq!(
        decode_token(&index_only).unwrap().tape,
        Tape::Stateful(tape.clone())
    );

    // Dropping the schedule gives back the old bytes.
    tape.steps[1].set_stream(HOST_STREAM, Vec::new());
    let seed = decode_token(&token).unwrap().seed;
    assert_eq!(encode_token(seed, &Tape::Stateful(tape.clone())), token);
}

#[test]
fn a_database_stream_survives_the_token() {
    let (_, mut tape) = fixture_with_steps();
    tape.steps[0].set_stream(
        HOST_STREAM,
        vec![ReplayDecision {
            at: 0,
            pick: 1,
            among: None,
            nth: None,
        }],
    );
    tape.steps[1].set_stream(
        DB_STREAM,
        vec![ReplayDecision {
            at: 1,
            pick: 1,
            among: Some(vec![
                "c1: UPDATE accounts".into(),
                "c2: UPDATE accounts".into(),
            ]),
            nth: Some(1),
        }],
    );
    let token = encode_token(3, &Tape::Stateful(tape.clone()));
    let decoded = decode_token(&token).unwrap();
    assert_eq!(decoded.tape, Tape::Stateful(tape.clone()));
    assert_eq!(
        decoded.to_json()["tape"]["steps"][1]["streams"]["db:app"],
        json!([{
            "at": 1,
            "pick": 1,
            "among": ["c1: UPDATE accounts", "c2: UPDATE accounts"],
            "nth": 1,
        }])
    );
    assert_eq!(
        decoded.to_json()["tape"]["steps"][1]["streams"],
        json!({
            "db:app": [{
                "at": 1,
                "pick": 1,
                "among": ["c1: UPDATE accounts", "c2: UPDATE accounts"],
                "nth": 1,
            }]
        }),
        "the runtime stream with no deviations is omitted"
    );
    assert_eq!(
        StatefulTape::from_json(&decoded.to_json()["tape"]).unwrap(),
        tape
    );
}

#[test]
fn non_canonical_decisions_are_rejected_when_encoding() {
    let (_, mut tape) = fixture_with_steps();
    for bad in [
        ReplayDecision {
            at: 1,
            pick: 0,
            among: None,
            nth: None,
        },
        ReplayDecision {
            at: 1,
            pick: 2,
            among: Some(vec!["a".into(), "b".into()]),
            nth: Some(1),
        },
        ReplayDecision {
            at: 1,
            pick: 1,
            among: Some(vec!["a".into(), "b".into()]),
            nth: None,
        },
    ] {
        tape.steps[1].set_stream(HOST_STREAM, vec![bad.clone()]);
        let encoded = std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| {
            encode_token(1, &Tape::Stateful(tape.clone()))
        }));
        assert!(encoded.is_err(), "{bad:?} was encoded");
    }
}

#[test]
fn a_frame_with_decision_streams_round_trips_through_json() {
    let mut frame = StepFrame::new(
        StepPhase::Fuzz,
        ChoiceAtom::new(1, 4, 0),
        PlainTape::default(),
        vec![ChoiceAtom::new(2, 3, 0)],
    );
    frame.set_stream(
        "switch",
        vec![ReplayDecision {
            at: 0,
            pick: 1,
            among: None,
            nth: None,
        }],
    );
    frame.set_stream(
        "runtime:app",
        vec![ReplayDecision {
            at: 2,
            pick: 1,
            among: Some(vec!["a".into(), "b".into()]),
            nth: Some(1),
        }],
    );
    let json = frame.to_json();
    assert_eq!(
        json["streams"],
        json!({
            "switch": [{"at": 0, "pick": 1}],
            "runtime:app": [{"at": 2, "pick": 1, "among": ["a", "b"], "nth": 1}],
        })
    );
    assert_eq!(StepFrame::from_json(&json).unwrap(), frame);
    assert_eq!(frame.stream("switch").len(), 1);
    frame.set_stream("switch", Vec::new());
    assert!(frame.stream("switch").is_empty());
    assert_eq!(frame.streams.len(), 1);
}
