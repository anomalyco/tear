//! Action weights change which choices exploration draws, and nothing about replay.

#[path = "support/single.rs"]
mod single;

use serde_json::{json, Value};
use single::{choice, mismatch, Did, FakeApp};
use tear_mbt_core::run::{HostError, Opened};
use tear_mbt_core::test::{ChoiceWire, OpenCall, TestInfo};
use tear_mbt_core::{run_guided, ActionWeight, GuidedConfig, TraceStep};

#[derive(Default)]
struct Rare {
    closed: bool,
}

impl FakeApp for Rare {
    fn test(&self) -> TestInfo {
        TestInfo {
            id: "rare".to_owned(),
            description: None,
            max_steps: Some(10),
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
        Ok(vec![
            choice(json!({ "kind": "step" })),
            choice(json!({ "kind": "rare" })),
        ])
    }

    fn act(
        &mut self,
        action: &Value,
        _schedule: Option<&tear_protocol::Schedule>,
    ) -> Result<Did, HostError> {
        if action["kind"] == "rare" {
            return Err(HostError::assertion(mismatch(
                "rare-ran",
                &json!({ "hit": false }),
                &json!({ "hit": true }),
            )));
        }
        Ok(Did::null())
    }

    fn close(&mut self) {
        self.closed = true;
    }
}

fn base() -> GuidedConfig<'static> {
    GuidedConfig::new()
        .with_test("rare")
        .with_runs(1)
        .with_max_steps(10)
        .without_shrinking()
}

#[test]
fn weight_zero_excludes_a_choice_unless_nothing_else_is_offered() {
    let weights = [ActionWeight::new("rare", 0)];
    let mut host = single::Adapter::new(Rare::default());
    let report = run_guided(&mut host, &base().with_action_weights(&weights));
    assert!(report.is_ok(), "{:?}", report.failure);
    assert_eq!(report.steps.len(), 10);
    for step in &report.steps {
        let TraceStep::Action(action) = &step.step else {
            panic!("a single action");
        };
        assert_eq!(action["kind"], "step", "{action}");
    }
}

#[test]
fn a_weighted_rare_action_is_drawn_and_replays_without_the_weights() {
    let weights = [ActionWeight::new("rare", 50)];
    let cfg = base().with_action_weights(&weights);
    let mut host = single::Adapter::new(Rare::default());
    let report = run_guided(&mut host, &cfg);
    let failure = report.failure.expect("the weighted rare action is drawn");
    assert_eq!(failure.origin.operator, "assert:rare-ran@/hit");
    assert_eq!(failure.steps.len(), 1);

    let mut replay = single::Adapter::new(Rare::default());
    let again =
        tear_mbt_core::replay_guided(&mut replay, &failure.replay_token, &base()).expect("a token");
    assert_eq!(
        again.failure.map(|f| f.origin),
        Some(failure.origin.clone())
    );
}

#[test]
fn weights_do_not_change_the_step_count_of_a_trial() {
    let weights = [ActionWeight::new("rare", 0)];
    let mut host = single::Adapter::new(Rare::default());
    let report = run_guided(
        &mut host,
        &base().with_action_weights(&weights).with_runs(3),
    );
    assert_eq!(report.runs_executed, 3);
    assert_eq!(report.total_steps, 30);
}

#[derive(Default)]
struct OnlyRare {
    closed: bool,
}

impl FakeApp for OnlyRare {
    fn test(&self) -> TestInfo {
        TestInfo {
            id: "only-rare".to_owned(),
            description: None,
            max_steps: Some(3),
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
        Ok(vec![choice(json!({ "kind": "rare" }))])
    }

    fn act(
        &mut self,
        _action: &Value,
        _schedule: Option<&tear_protocol::Schedule>,
    ) -> Result<Did, HostError> {
        Ok(Did::null())
    }

    fn close(&mut self) {
        self.closed = true;
    }
}

#[test]
fn a_weight_zero_choice_is_still_drawn_when_it_is_the_only_offer() {
    let weights = [ActionWeight::new("rare", 0)];
    let mut host = single::Adapter::new(OnlyRare::default());
    let report = run_guided(
        &mut host,
        &GuidedConfig::new()
            .with_test("only-rare")
            .with_runs(1)
            .with_max_steps(3)
            .without_shrinking()
            .with_action_weights(&weights),
    );
    assert!(report.is_ok(), "{:?}", report.failure);
    assert_eq!(report.steps.len(), 3);
    assert!(report.steps.iter().all(|s| matches!(
        &s.step,
        TraceStep::Action(action) if action["kind"] == "rare"
    )));
}
