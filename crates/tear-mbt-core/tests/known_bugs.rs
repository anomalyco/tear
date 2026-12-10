//! `knownBug`: under the default skip and under stop a known bug ends the trial cleanly and
//! is counted; under run it fails with its own identity and shrinks.

#[path = "support/single.rs"]
mod single;

use serde_json::{json, Value};
use single::{choice, known, known_with_issue, Did, FakeApp};
use tear_mbt_core::guided::GuidedFailureKind;
use tear_mbt_core::run::{HostError, Opened};
use tear_mbt_core::test::{ChoiceWire, OpenCall, TestInfo};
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
