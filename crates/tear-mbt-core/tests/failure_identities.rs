//! The identity a failure gets: an assertion's name and first difference, or the phase of an
//! error, or the name of a known bug.

#[path = "support/single.rs"]
mod single;

use serde_json::{json, Value};
use single::{choice, known, mismatch, named, pattern_mismatch, Did, FakeApp};
use tear_mbt_core::run::{HostError, Opened};
use tear_mbt_core::test::{ChoiceWire, FailureWire, OpenCall, TestInfo};
use tear_mbt_core::{run_guided, GuidedConfig, Masks};

#[derive(Clone, Copy, PartialEq)]
enum Phase {
    Open,
    Choices,
    Act,
    Check,
    Settle,
    Close,
}

/// Fails in one phase, with one failure.
struct FailAt {
    phase: Phase,
    failure: Option<FailureWire>,
    message: Option<String>,
    /// A hook phase the error names instead of the op's.
    override_phase: Option<String>,
}

impl FailAt {
    fn assertion(phase: Phase, failure: FailureWire) -> Self {
        Self {
            phase,
            failure: Some(failure),
            message: None,
            override_phase: None,
        }
    }

    fn broken(phase: Phase, message: &str) -> Self {
        Self {
            phase,
            failure: None,
            message: Some(message.to_owned()),
            override_phase: None,
        }
    }

    fn error(&self) -> HostError {
        let err = match &self.failure {
            Some(failure) => HostError::assertion(failure.clone()),
            None => HostError::other(self.message.clone().unwrap_or_default()),
        };
        err.with_phase(self.override_phase.clone())
    }
}

impl FakeApp for FailAt {
    fn test(&self) -> TestInfo {
        TestInfo {
            id: "identities".to_owned(),
            description: None,
            max_steps: Some(4),
            bug: None,
            services: None,
            hosts: vec!["app".to_owned()],
            concurrency: None,
            allow_pending: None,
            processes: None,
            cover: None,
        }
    }

    fn open(&mut self, _test: &str, _seed: u64, _bug: Option<&str>) -> Result<Opened, HostError> {
        if self.phase == Phase::Open {
            Err(self.error())
        } else {
            Ok(Opened::default())
        }
    }

    fn choices(&mut self, _now_ns: u64, _calls: &[OpenCall]) -> Result<Vec<ChoiceWire>, HostError> {
        if self.phase == Phase::Choices {
            Err(self.error())
        } else {
            Ok(vec![choice(json!({ "kind": "fail" }))])
        }
    }

    fn act(
        &mut self,
        _action: &Value,
        _schedule: Option<&tear_protocol::Schedule>,
    ) -> Result<Did, HostError> {
        if self.phase == Phase::Act {
            Err(self.error())
        } else {
            Ok(Did::null())
        }
    }

    fn check(&mut self) -> Vec<FailureWire> {
        if self.phase == Phase::Check {
            self.failure.clone().into_iter().collect()
        } else {
            Vec::new()
        }
    }

    fn settle_error(&self) -> Option<HostError> {
        (self.phase == Phase::Settle).then(|| {
            let mut error = self.error();
            if error.message.is_empty() {
                error.message = "settle broke".to_owned();
            }
            error
        })
    }

    fn close_error(&self) -> Option<String> {
        (self.phase == Phase::Close).then(|| {
            self.message
                .clone()
                .unwrap_or_else(|| "close broke".to_owned())
        })
    }
}

fn config() -> GuidedConfig<'static> {
    GuidedConfig::new()
        .with_test("identities")
        .without_shrinking()
}

fn origin(app: FailAt) -> String {
    let mut host = single::Adapter::new(app);
    let report = run_guided(&mut host, &config());
    report
        .failure
        .unwrap_or_else(|| panic!("the failure is found"))
        .origin
        .operator
}

#[test]
fn an_unnamed_assertion_takes_the_action_tag() {
    assert_eq!(
        origin(FailAt::assertion(Phase::Act, named("", "boom"))),
        "assert:fail"
    );
    assert_eq!(
        origin(FailAt::assertion(Phase::Check, named("", "boom"))),
        "assert:check"
    );
}

#[test]
fn a_diff_names_its_first_differing_path() {
    assert_eq!(
        origin(FailAt::assertion(
            Phase::Check,
            mismatch(
                "state",
                &json!({ "total": 1, "count": 1 }),
                &json!({ "total": 2, "count": 1 }),
            ),
        )),
        "assert:state@/total"
    );
}

#[test]
fn a_pattern_names_only_the_patterns_fields() {
    assert_eq!(
        origin(FailAt::assertion(
            Phase::Check,
            pattern_mismatch(
                "busy",
                &json!({ "busy": false }),
                &json!({ "busy": true, "other": 1 }),
            ),
        )),
        "assert:busy@/busy"
    );
}

#[test]
fn a_variant_change_names_the_observed_variant_and_a_root_diff_has_no_path() {
    assert_eq!(
        origin(FailAt::assertion(
            Phase::Act,
            mismatch(
                "reply",
                &json!({ "kind": "Ok", "n": 1 }),
                &json!({ "kind": "Err", "n": 1 }),
            ),
        )),
        "assert:reply:variant:Err"
    );
    assert_eq!(
        origin(FailAt::assertion(
            Phase::Check,
            mismatch("flag", &json!(true), &json!(false)),
        )),
        "assert:flag"
    );
}

#[test]
fn an_error_names_its_phase() {
    assert_eq!(origin(FailAt::broken(Phase::Open, "no app")), "error:open");
    assert_eq!(
        origin(FailAt::broken(Phase::Choices, "choices crashed")),
        "error:choices"
    );
    assert_eq!(
        origin(FailAt::broken(Phase::Act, "act crashed")),
        "error:act"
    );
    assert_eq!(
        origin(FailAt::broken(Phase::Settle, "settle crashed")),
        "error:settle"
    );
    assert_eq!(
        origin(FailAt::broken(Phase::Close, "close crashed")),
        "error:close"
    );
}

#[test]
fn an_error_can_name_the_hook_that_failed() {
    let state = FailAt {
        override_phase: Some("state".to_owned()),
        ..FailAt::broken(Phase::Act, "state.n is a bigint")
    };
    assert_eq!(origin(state), "error:state");
    let check = FailAt {
        override_phase: Some("check".to_owned()),
        ..FailAt::broken(Phase::Open, "check is read-only")
    };
    assert_eq!(origin(check), "error:check");
    // A settle runs the host's observe: an observe hook keeps its own phase.
    let observe = FailAt {
        override_phase: Some("observe".to_owned()),
        ..FailAt::broken(Phase::Settle, "observe crashed")
    };
    assert_eq!(origin(observe), "error:observe");
}

#[test]
fn a_known_bug_run_under_masks_fails_with_its_name() {
    let mut host = single::Adapter::new(FailAt::assertion(Phase::Check, known("late")));
    let report = run_guided(&mut host, &config().with_masks(Masks::Run));
    let failure = report.failure.expect("a known bug under run fails");
    assert_eq!(failure.origin.operator, "known-bug:late");
    assert_eq!(failure.kind.message(), "known bug late at the start");
    assert!(!failure.replay_token.is_empty());
}
