//! `keep_going` runs every trial of a batch and keeps the first trial of each distinct failure
//! identity, instead of stopping at the first failure.

#[path = "support/single.rs"]
mod single;

use serde_json::{json, Value};
use single::{choice, mismatch, Did, FakeApp};
use tear_mbt_core::run::{HostError, Opened};
use tear_mbt_core::test::{ChoiceWire, OpenCall, TestInfo};
use tear_mbt_core::{replay_guided, run_guided, GuidedConfig};

#[derive(Default)]
struct TwoBugs {
    broken: bool,
    closed: bool,
}

impl FakeApp for TwoBugs {
    fn test(&self) -> TestInfo {
        TestInfo {
            id: "two-bugs".to_owned(),
            description: None,
            max_steps: Some(3),
            bug: Some("two".to_owned()),
            services: None,
            hosts: vec!["app".to_owned()],
            concurrency: None,
            allow_pending: None,
            processes: None,
            cover: None,
        }
    }

    fn open(&mut self, _test: &str, _seed: u64, bug: Option<&str>) -> Result<Opened, HostError> {
        self.broken = bug == Some("two");
        self.closed = false;
        Ok(Opened::default())
    }

    fn choices(&mut self, _now_ns: u64, _calls: &[OpenCall]) -> Result<Vec<ChoiceWire>, HostError> {
        Ok(vec![
            choice(json!({ "kind": "even" })),
            choice(json!({ "kind": "odd" })),
        ])
    }

    fn act(
        &mut self,
        action: &Value,
        _schedule: Option<&tear_protocol::Schedule>,
    ) -> Result<Did, HostError> {
        if self.broken {
            let kind = action["kind"].as_str().unwrap_or("?");
            Err(HostError::assertion(mismatch(
                kind,
                &json!({ "n": 0 }),
                &json!({ "n": 1 }),
            )))
        } else {
            Ok(Did::null())
        }
    }

    fn close(&mut self) {
        self.closed = true;
    }
}

fn config() -> GuidedConfig<'static> {
    GuidedConfig::new()
        .with_test("two-bugs")
        .with_seed(9)
        .with_runs(20)
        .with_max_steps(3)
        .with_bug(Some("two".to_owned()))
        .with_keep_going()
        .without_shrinking()
}

#[test]
fn every_trial_runs_and_both_identities_are_kept() {
    let mut host = single::Adapter::new(TwoBugs::default());
    let report = run_guided(&mut host, &config());
    assert_eq!(report.runs_executed, 20);
    assert_eq!(report.failed_runs, 20);
    assert_eq!(report.occurrences.len(), 20);
    assert!(host.0.closed);

    let mut operators: Vec<&str> = report
        .failures
        .iter()
        .map(|f| f.origin.operator.as_str())
        .collect();
    operators.sort_unstable();
    assert_eq!(
        operators,
        ["assert:even@/n", "assert:odd@/n"],
        "{operators:?}"
    );
    assert_eq!(
        report.failure.as_ref().unwrap().origin,
        report.failures[0].origin
    );
    assert_eq!(report.identity_counts().len(), 2);
    assert!(report.identity_counts().iter().all(|c| c.count > 0));

    for failure in &report.failures {
        let seen = report
            .occurrences
            .iter()
            .find(|o| o.origin == failure.origin)
            .expect("an occurrence");
        assert!(!seen.replay_token.is_empty());
        assert_eq!(seen.step, failure.step);
        let mut replay = single::Adapter::new(TwoBugs::default());
        let again = replay_guided(&mut replay, &failure.replay_token, &config()).expect("a token");
        assert_eq!(
            again.failure.map(|f| f.origin),
            Some(failure.origin.clone())
        );
    }
}

#[test]
fn the_fixed_variant_passes_every_trial() {
    let mut host = single::Adapter::new(TwoBugs::default());
    let report = run_guided(&mut host, &config().with_bug(None));
    assert!(report.is_ok(), "{:?}", report.failure);
    assert_eq!(report.runs_executed, 20);
    assert_eq!(report.failed_runs, 0);
    assert!(report.failures.is_empty());
}
