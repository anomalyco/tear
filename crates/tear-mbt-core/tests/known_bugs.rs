//! `knownBug`: under the default skip and under stop a known bug ends the trial cleanly and
//! is counted; under run it fails with its own identity and shrinks.

#[path = "support/single.rs"]
mod single;

use serde_json::{json, Value};
use single::{choice, known, known_with_issue, named, Did, FakeApp};
use tear_mbt_core::guided::GuidedFailureKind;
use tear_mbt_core::run::{HostError, Idle, Opened};
use tear_mbt_core::test::{ChoiceWire, FailureWire, OpenCall, TestInfo};
use tear_mbt_core::{run_guided, GuidedConfig, Masks};

#[derive(Default)]
struct Late {
    closed: bool,
    issue: Option<&'static str>,
}

impl FakeApp for Late {
    fn test(&self) -> TestInfo {
        TestInfo {
            id: "late".to_owned(),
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
        self.closed = false;
        Ok(Opened::default())
    }

    fn choices(&mut self, _now_ns: u64, _calls: &[OpenCall]) -> Result<Vec<ChoiceWire>, HostError> {
        Ok(vec![choice(json!({ "kind": "flush" }))])
    }

    fn act(
        &mut self,
        _action: &Value,
        _schedule: Option<&tear_protocol::Schedule>,
    ) -> Result<Did, HostError> {
        Err(HostError::assertion(match self.issue {
            Some(issue) => known_with_issue("late", issue),
            None => known("late"),
        }))
    }

    fn close(&mut self) {
        self.closed = true;
    }
}

/// A known bug thrown from one named phase after the step's act, and nowhere at boot.
#[derive(Default)]
struct LateInPhase {
    phase: &'static str,
    acted: bool,
    mixed_check: bool,
}

impl FakeApp for LateInPhase {
    fn test(&self) -> TestInfo {
        TestInfo {
            id: "late".to_owned(),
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
        self.acted = false;
        Ok(Opened::default())
    }

    fn choices(&mut self, _now_ns: u64, _calls: &[OpenCall]) -> Result<Vec<ChoiceWire>, HostError> {
        Ok(vec![choice(json!({ "kind": "flush" }))])
    }

    fn act(
        &mut self,
        _action: &Value,
        _schedule: Option<&tear_protocol::Schedule>,
    ) -> Result<Did, HostError> {
        self.acted = true;
        Ok(Did::null())
    }

    fn turn_error(&self) -> Option<HostError> {
        (self.phase == "turn" && self.acted).then(|| HostError::assertion(known("late-turn")))
    }

    fn settle_error(&self) -> Option<HostError> {
        (self.phase == "settle" && self.acted).then(|| HostError::assertion(known("late-settle")))
    }

    fn reply(&mut self) -> Result<Idle, HostError> {
        if self.phase == "reply" && self.acted {
            return Err(HostError::assertion(known("late-reply")));
        }
        Ok(Idle::default())
    }

    fn check(&mut self) -> Vec<FailureWire> {
        if self.phase == "check" && self.acted {
            let mut failures = vec![known("late-check")];
            if self.mixed_check {
                failures.push(named("ordinary-check", "the ordinary check failed"));
            }
            failures
        } else {
            Vec::new()
        }
    }
}

fn config() -> GuidedConfig<'static> {
    GuidedConfig::new()
        .with_test("late")
        .with_seed(1)
        .with_runs(5)
        .with_max_steps(4)
}

#[test]
fn skip_ends_each_trial_cleanly_and_counts_the_bug() {
    let mut host = single::Adapter::new(Late::default());
    let report = run_guided(&mut host, &config());
    assert!(report.is_ok(), "{:?}", report.failure);
    assert_eq!(report.runs_executed, 5);
    assert_eq!(report.masked_bugs.get("late").copied(), Some(5));
    assert!(host.0.closed);
}

#[test]
fn stop_ends_the_batch_after_the_first_masked_trial() {
    let mut host = single::Adapter::new(Late::default());
    let report = run_guided(&mut host, &config().with_masks(Masks::Stop));
    assert!(report.is_ok(), "{:?}", report.failure);
    assert_eq!(report.runs_executed, 1);
    assert_eq!(report.masked_bugs.get("late").copied(), Some(1));
}

#[test]
fn a_masked_bugs_issue_rides_with_its_count_and_its_failure() {
    let mut host = single::Adapter::new(Late {
        issue: Some("TICKET-1"),
        ..Late::default()
    });
    let report = run_guided(&mut host, &config());
    assert_eq!(
        report.masked_issues.get("late").map(String::as_str),
        Some("TICKET-1")
    );

    // Under run nothing was skipped, so nothing is masked; the failure carries the issue.
    let mut host = single::Adapter::new(Late {
        issue: Some("TICKET-1"),
        ..Late::default()
    });
    let report = run_guided(&mut host, &config().with_masks(Masks::Run));
    assert!(report.masked_bugs.is_empty(), "{:?}", report.masked_bugs);
    assert!(report.masked_issues.is_empty());
    let failure = report.failure.expect("a known bug under run fails");
    match failure.kind {
        GuidedFailureKind::KnownBug {
            issue: Some(issue), ..
        } => assert_eq!(issue, "TICKET-1"),
        other => panic!("unexpected kind: {other:?}"),
    }
}

#[test]
fn skip_records_the_act_step_that_hit_a_known_bug_and_the_token_replays_it() {
    let mut host = single::Adapter::new(Late::default());
    let report = run_guided(&mut host, &config());
    assert!(report.is_ok(), "{:?}", report.failure);
    assert_eq!(report.masked_bugs.get("late").copied(), Some(5));
    assert_eq!(report.total_steps, 5, "each masked act step is recorded");
    assert_eq!(report.steps.len(), 1, "{:?}", report.steps);
    assert_eq!(
        serde_json::to_value(&report.steps[0].step).unwrap(),
        json!({ "kind": "flush" })
    );
    let token = report
        .last_replay_token
        .clone()
        .expect("the masked trial keeps a token");

    let mut replay_host = single::Adapter::new(Late::default());
    let replayed =
        tear_mbt_core::replay_guided(&mut replay_host, &token, &config()).expect("a token");
    assert!(replayed.is_ok(), "{:?}", replayed.failure);
    assert_eq!(replayed.masked_bugs.get("late").copied(), Some(1));
    assert_eq!(
        replayed.total_steps, 1,
        "the culprit step replays under skip"
    );
    assert_eq!(replayed.steps.len(), 1, "{:?}", replayed.steps);
    assert_eq!(
        serde_json::to_value(&replayed.steps[0].step).unwrap(),
        json!({ "kind": "flush" })
    );

    let mut run_host = single::Adapter::new(Late::default());
    let run_replay =
        tear_mbt_core::replay_guided(&mut run_host, &token, &config().with_masks(Masks::Run))
            .expect("a token");
    let failure = run_replay.failure.expect("the token fails under run");
    assert_eq!(failure.origin.operator, "known-bug:late");
    assert_eq!(failure.steps.len(), 1, "{:?}", failure.steps);
    assert_eq!(failure.steps[0].failures.len(), 1);
    assert_eq!(failure.steps[0].failures[0].operator, "known-bug:late");
}

#[test]
fn stop_records_the_act_step_that_hit_a_known_bug() {
    let mut host = single::Adapter::new(Late::default());
    let report = run_guided(&mut host, &config().with_masks(Masks::Stop));
    assert!(report.is_ok(), "{:?}", report.failure);
    assert_eq!(report.runs_executed, 1);
    assert_eq!(report.masked_bugs.get("late").copied(), Some(1));
    assert_eq!(report.total_steps, 1, "the masked act step is recorded");
    assert_eq!(report.steps.len(), 1, "{:?}", report.steps);
}

#[test]
fn skip_records_turn_settle_and_reply_steps_that_hit_a_known_bug() {
    for (phase, name) in [
        ("turn", "late-turn"),
        ("settle", "late-settle"),
        ("reply", "late-reply"),
    ] {
        let mut host = single::Adapter::new(LateInPhase {
            phase,
            ..LateInPhase::default()
        });
        let report = run_guided(&mut host, &config());
        assert!(report.is_ok(), "{phase}: {:?}", report.failure);
        assert_eq!(report.masked_bugs.get(name).copied(), Some(5), "{phase}");
        assert_eq!(
            report.total_steps, 5,
            "{phase}: the masked step is recorded"
        );
        assert_eq!(report.steps.len(), 1, "{phase}: {:?}", report.steps);
        assert_eq!(
            serde_json::to_value(&report.steps[0].step).unwrap(),
            json!({ "kind": "flush" }),
            "{phase}"
        );
        let token = report
            .last_replay_token
            .clone()
            .expect("the masked trial keeps a token");
        let mut replay_host = single::Adapter::new(LateInPhase {
            phase,
            ..LateInPhase::default()
        });
        let replayed =
            tear_mbt_core::replay_guided(&mut replay_host, &token, &config()).expect("a token");
        assert_eq!(
            replayed.masked_bugs.get(name).copied(),
            Some(1),
            "{phase} replay"
        );
        assert_eq!(replayed.total_steps, 1, "{phase} replay");
        assert_eq!(
            replayed.steps.len(),
            1,
            "{phase} replay: {:?}",
            replayed.steps
        );
    }
}

#[test]
fn run_labels_a_check_known_bug_step_like_its_origin() {
    let mut host = single::Adapter::new(LateInPhase {
        phase: "check",
        ..LateInPhase::default()
    });
    let report = run_guided(
        &mut host,
        &config().with_masks(Masks::Run).without_shrinking(),
    );
    let failure = report.failure.expect("a known bug under run fails");
    assert_eq!(failure.origin.operator, "known-bug:late-check");
    assert_eq!(failure.steps.len(), 1, "{:?}", failure.steps);
    assert_eq!(failure.steps[0].failures.len(), 1, "{:?}", failure.steps[0]);
    assert_eq!(failure.steps[0].failures[0].name, "known-bug:late-check");
    assert_eq!(
        failure.steps[0].failures[0].operator, failure.origin.operator,
        "the step operator matches the origin"
    );
}

#[test]
fn run_records_mixed_check_failures_in_order_keeping_the_known_bug_origin() {
    let mut host = single::Adapter::new(LateInPhase {
        phase: "check",
        mixed_check: true,
        ..LateInPhase::default()
    });
    let report = run_guided(
        &mut host,
        &config().with_masks(Masks::Run).without_shrinking(),
    );
    let failure = report.failure.expect("a known bug under run fails");
    assert_eq!(failure.origin.operator, "known-bug:late-check");
    assert_eq!(failure.steps.len(), 1, "{:?}", failure.steps);
    let operators: Vec<&str> = failure.steps[0]
        .failures
        .iter()
        .map(|f| f.operator.as_str())
        .collect();
    assert_eq!(
        operators,
        ["known-bug:late-check", "assert:ordinary-check"],
        "{:?}",
        failure.steps[0].failures
    );
    assert_eq!(failure.steps[0].failures[1].name, "ordinary-check");
}

#[test]
fn run_fails_with_the_known_bug_identity_and_shrinks() {
    let mut host = single::Adapter::new(Late::default());
    let report = run_guided(&mut host, &config().with_masks(Masks::Run));
    let failure = report.failure.expect("a known bug under run fails");
    assert_eq!(failure.origin.operator, "known-bug:late");
    assert_eq!(failure.steps.len(), 1, "{:?}", failure.steps);
    assert!(!failure.replay_token.is_empty());

    let mut replay = single::Adapter::new(Late::default());
    let again = tear_mbt_core::replay_guided(
        &mut replay,
        &failure.replay_token,
        &config().with_masks(Masks::Run),
    )
    .expect("a token");
    assert_eq!(
        again.failure.map(|f| f.origin.operator),
        Some("known-bug:late".to_owned())
    );
}
