//! Concurrency: a step draws up to n actions from one choices list, all in the same tick, and a
//! lost update is found, replayed and shrunk to the smallest round that still fails.

#[path = "support/single.rs"]
mod single;

use serde_json::{json, Value};
use single::{choice, mismatch, Did, FakeApp};
use tear_mbt_core::run::{HostError, Opened};
use tear_mbt_core::test::{ChoiceWire, OpenCall, TestInfo};
use tear_mbt_core::{replay_guided, run_guided, GuidedConfig, TraceStep};
use tear_protocol::FailureWire;

#[derive(Default)]
struct Concurrent {
    concurrency: Option<u32>,
    real: i64,
    expected: i64,
    rounds_run: Vec<usize>,
    closed: bool,
}

impl FakeApp for Concurrent {
    fn test(&self) -> TestInfo {
        TestInfo {
            id: "concurrent".to_owned(),
            description: None,
            max_steps: Some(6),
            bug: None,
            services: None,
            hosts: vec!["app".to_owned()],
            concurrency: self.concurrency,
            allow_pending: None,
            processes: None,
            cover: None,
        }
    }

    fn open(&mut self, _test: &str, _seed: u64, _bug: Option<&str>) -> Result<Opened, HostError> {
        self.real = 0;
        self.expected = 0;
        self.rounds_run.clear();
        self.closed = false;
        Ok(Opened::default())
    }

    fn choices(&mut self, _now_ns: u64, _calls: &[OpenCall]) -> Result<Vec<ChoiceWire>, HostError> {
        Ok(vec![choice(json!({ "kind": "inc" }))])
    }

    fn act(
        &mut self,
        _action: &Value,
        _schedule: Option<&tear_protocol::Schedule>,
    ) -> Result<Did, HostError> {
        self.real += 1;
        self.expected += 1;
        Ok(Did::ok(json!({ "count": self.real })))
    }

    fn round(&mut self, actions: &[Value]) -> single::Rounded {
        self.rounds_run.push(actions.len());
        self.expected += actions.len() as i64;
        // The lost update: only one of the round's acts lands.
        self.real += 1;
        single::Rounded {
            results: vec![Ok(json!({ "count": self.real })); actions.len()],
            ..single::Rounded::default()
        }
    }

    fn check(&mut self) -> Vec<FailureWire> {
        if self.real == self.expected {
            return Vec::new();
        }
        vec![mismatch(
            "round-agrees",
            &json!({ "count": self.expected }),
            &json!({ "count": self.real }),
        )]
    }

    fn close(&mut self) {
        self.closed = true;
    }
}

fn config() -> GuidedConfig<'static> {
    GuidedConfig::new()
        .with_test("concurrent")
        .with_seed(2)
        .with_runs(40)
        .with_max_steps(6)
        .with_concurrency(3)
}

#[test]
fn a_lost_update_in_a_round_is_found_and_shrunk_to_a_two_action_round() {
    let mut host = single::Adapter::new(Concurrent {
        concurrency: Some(3),
        ..Concurrent::default()
    });
    let report = run_guided(&mut host, &config());
    let failure = report.failure.expect("the lost update is found");
    assert!(host.0.closed);
    assert_eq!(
        failure.origin.operator, "assert:round-agrees@/count",
        "{:?}",
        failure.origin
    );
    assert_eq!(failure.steps.len(), 1);
    let TraceStep::Round { round } = &failure.steps[0].step else {
        panic!("shrinks to a round: {:?}", failure.steps[0].step);
    };
    assert_eq!(round.len(), 2, "{round:?}");

    let mut replay = single::Adapter::new(Concurrent {
        concurrency: Some(3),
        ..Concurrent::default()
    });
    let again = replay_guided(&mut replay, &failure.replay_token, &config()).expect("a token");
    let replayed = again.failure.expect("the token replays the round");
    assert_eq!(replayed.origin, failure.origin);
    assert_eq!(replayed.steps.len(), 1);
    assert!(replay.0.rounds_run.iter().any(|&n| n >= 2));
}

#[test]
fn the_tests_own_concurrency_sets_how_many_actions_a_step_draws() {
    let mut host = single::Adapter::new(Concurrent {
        concurrency: Some(3),
        ..Concurrent::default()
    });
    let report = run_guided(
        &mut host,
        &GuidedConfig::new()
            .with_test("concurrent")
            .with_seed(2)
            .with_runs(40)
            .with_max_steps(6),
    );
    let failure = report.failure.expect("the lost update is found");
    assert!(
        matches!(&failure.steps[0].step, TraceStep::Round { round } if round.len() >= 2),
        "the test's own concurrency drew a round: {:?}",
        failure.steps[0].step
    );
}

#[test]
fn with_concurrency_off_the_same_actions_pass() {
    let mut host = single::Adapter::new(Concurrent::default());
    let report = run_guided(
        &mut host,
        &GuidedConfig::new()
            .with_test("concurrent")
            .with_seed(2)
            .with_runs(20)
            .with_max_steps(6),
    );
    assert!(report.is_ok(), "{:?}", report.failure);
    assert!(host.0.rounds_run.is_empty());
}
