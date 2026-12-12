//! Replay identity and shape checks (§7.5): a user-supplied token must belong to the property.

use std::cell::RefCell;
use std::rc::Rc;

use tear_pbt::prelude::*;
use tear_pbt::runner::EnvOverrides;
use tear_pbt::{encode_token, gen, property, sample, ChoiceAtom, NoEnv, PlainTape, RunEnv, StdEnv};

struct ReplayEnv {
    overrides: EnvOverrides,
    warnings: Rc<RefCell<Vec<String>>>,
}

impl ReplayEnv {
    fn new(token: &str) -> (Self, Rc<RefCell<Vec<String>>>) {
        let warnings = Rc::new(RefCell::new(Vec::new()));
        (
            Self {
                overrides: EnvOverrides {
                    profile_name: None,
                    replay_token: Some(token.to_owned()),
                    seed: None,
                    failure_dir: Some("none".to_owned()),
                    show_stats: false,
                    max_value_chars: None,
                    max_runs: None,
                    phase3_budget_per_run_ms: None,
                },
                warnings: Rc::clone(&warnings),
            },
            warnings,
        )
    }
}

impl RunEnv for ReplayEnv {
    fn overrides(&mut self) -> Result<EnvOverrides, String> {
        Ok(self.overrides.clone())
    }

    fn warn(&mut self, text: &str) {
        self.warnings.borrow_mut().push(text.to_owned());
    }
}

fn failing_token() -> String {
    property(gen::i64_range(0..=100), |_cx, x| {
        prop_assert!(x < 50, "x={x}");
    })
    .id("first-replay-identity")
    .file("tests/first.test.rs")
    .seed(1)
    .runs(30)
    .failure_dir("none")
    .run()
    .expect_err("the planted bug must fail")
    .token
    .expect("a failing run has a token")
}

#[test]
fn a_foreign_token_is_refused_and_names_its_owner() {
    let token = failing_token();
    let (mut env, _) = ReplayEnv::new(&token);
    let err = property(gen::i64_range(0..=100), |_cx, _x| {})
        .id("second-replay-identity")
        .file("tests/second.test.rs")
        .run_in(&mut env)
        .expect_err("the token belongs to another property");
    assert_eq!(err.outcome_label, "ReplayMismatch");
    assert!(
        err.message
            .contains("this token belongs to 'first-replay-identity' in tests/first.test.rs"),
        "{}",
        err.message
    );
    assert!(
        err.message.contains("replay one property at a time"),
        "{}",
        err.message
    );
}

#[test]
fn a_token_is_refused_when_its_choices_do_not_match_the_property() {
    let one = sample(&gen::bool(), 7, 1).expect("a bool sample");
    let tape = tear_pbt::decode_token(&one[0].token).unwrap().tape;
    assert_eq!(tape.atoms.len(), 1);

    // A different width: the property draws a bool (width 2), the token a 7-wide choice.
    let (mut env, _) = ReplayEnv::new(&encode_token(
        3,
        &PlainTape::new(vec![ChoiceAtom::new(1, 7, 0)], Vec::new()),
    ));
    let err = property(gen::bool(), |_cx, _v| {})
        .id("shape-width")
        .run_in(&mut env)
        .expect_err("the width differs");
    assert_eq!(err.outcome_label, "ReplayMismatch");
    assert!(
        err.message
            .contains("this token doesn't match this property: choice 0"),
        "{}",
        err.message
    );

    // Leftover atoms: two bool choices, one drawn.
    let mut two_atoms = tape.atoms.clone();
    two_atoms.push(tape.atoms[0]);
    let (mut env, _) = ReplayEnv::new(&encode_token(3, &PlainTape::new(two_atoms, Vec::new())));
    let err = property(gen::bool(), |_cx, _v| {})
        .id("shape-leftover")
        .run_in(&mut env)
        .expect_err("one choice is left unread");
    assert!(
        err.message.contains("drew 1 of the token's 2"),
        "{}",
        err.message
    );

    // Running out: one bool choice for a property drawing two.
    let (mut env, _) = ReplayEnv::new(&encode_token(3, &tape));
    let err = property((gen::bool(), gen::bool()), |_cx, (_a, _b)| {})
        .id("shape-ran-out")
        .run_in(&mut env)
        .expect_err("the property draws more than the tape holds");
    assert!(
        err.message.contains("token's tape ends after 1 choice"),
        "{}",
        err.message
    );
}

#[test]
fn a_tpbt1_token_still_replays_with_a_warning() {
    let one = sample(&gen::bool(), 7, 1).expect("a bool sample");
    let tape = tear_pbt::decode_token(&one[0].token).unwrap().tape;
    let mut body = Vec::new();
    tear_pbt::token::write_plain_tape(&mut body, &tape);
    let v1 = tear_pbt::token::encode_frame(0, 3, &body);
    let (mut env, warnings) = ReplayEnv::new(&v1);
    property(gen::bool(), |_cx, _v| {})
        .id("v1-replay")
        .run_in(&mut env)
        .expect("a v1 token still replays");
    let warnings = warnings.borrow();
    assert_eq!(warnings.len(), 1, "{warnings:?}");
    assert!(
        warnings[0].contains("no property identity"),
        "{}",
        warnings[0]
    );
}

#[test]
fn a_process_replays_one_property_at_a_time() {
    let mut env = StdEnv::new();
    env.claim_replay("tpbt2_multi_property", "first")
        .expect("the first claim wins");
    env.claim_replay("tpbt2_multi_property", "first")
        .expect("the same property may replay again");
    let err = env
        .claim_replay("tpbt2_multi_property", "second")
        .expect_err("a second property must not replay the same token");
    assert!(
        err.contains("replay one property at a time; use -t/--filter"),
        "{err}"
    );
}

/// A tear property test: for every name, a token from one property is refused by another.
#[test]
fn a_token_only_ever_replays_on_its_own_property() {
    property(gen::u8_range(0..=255), move |cx, n| {
        let first_id = format!("identity-first-{n}");
        let token = property(gen::bool(), |_cx, _v| {
            prop_assert!(false, "the first property always fails");
        })
        .id(&first_id)
        .seed(1)
        .runs(1)
        .run_in(&mut NoEnv)
        .expect_err("the planted failure must fail")
        .token
        .expect("a failing run has a token");

        let second_id = format!("identity-second-{n}");
        let (mut env, _) = ReplayEnv::new(&token);
        let err = property(gen::bool(), |_cx, _v| {})
            .id(&second_id)
            .run_in(&mut env)
            .expect_err("a token must not replay on another property");
        cx.collect(err.outcome_label.as_str());
        prop_assert_eq!(err.outcome_label.as_str(), "ReplayMismatch");
        prop_assert!(
            err.message
                .contains(&format!("this token belongs to '{first_id}'")),
            "{}",
            err.message
        );
    })
    .id("token-replays-only-on-its-own-property")
    .runs(20)
    .failure_dir("none")
    .check();
}
