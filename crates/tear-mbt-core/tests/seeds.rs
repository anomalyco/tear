//! Seed derivation: a guided batch's runs use derived seeds, adjacent base seeds share no run,
//! and the same base seed makes the same runs.

#[path = "support/single.rs"]
mod single;

use std::collections::BTreeSet;

use serde_json::{json, Value};
use single::{choice, Did, FakeApp};
use tear_mbt_core::run::{HostError, Opened};
use tear_mbt_core::test::{ChoiceWire, OpenCall, TestInfo};
use tear_mbt_core::{run_guided, GuidedConfig};

#[derive(Default)]
struct Walk {
    seeds: Vec<u64>,
    actions: Vec<Value>,
}

impl FakeApp for Walk {
    fn test(&self) -> TestInfo {
        TestInfo {
            id: "walk".to_owned(),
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

    fn open(&mut self, _test: &str, seed: u64, _bug: Option<&str>) -> Result<Opened, HostError> {
        self.seeds.push(seed);
        Ok(Opened::default())
    }

    fn choices(&mut self, _now_ns: u64, _calls: &[OpenCall]) -> Result<Vec<ChoiceWire>, HostError> {
        Ok((0..16)
            .map(|i| choice(json!({ "kind": "go", "n": i })))
            .collect())
    }

    fn act(
        &mut self,
        action: &Value,
        _schedule: Option<&tear_protocol::Schedule>,
    ) -> Result<Did, HostError> {
        self.actions.push(action.clone());
        Ok(Did::null())
    }
}

fn run(base: u64, runs: usize) -> Walk {
    let mut host = single::Adapter::new(Walk::default());
    let report = run_guided(
        &mut host,
        &GuidedConfig::new()
            .with_test("walk")
            .with_seed(base)
            .with_runs(runs)
            .with_max_steps(4)
            .without_shrinking(),
    );
    assert!(report.is_ok(), "{:?}", report.failure);
    host.0
}

fn seeds(base: u64) -> BTreeSet<u64> {
    run(base, 32).seeds.into_iter().collect()
}

#[test]
fn adjacent_guided_base_seeds_share_no_runs() {
    for base in [0u64, 1, 42] {
        let a = seeds(base);
        let b = seeds(base + 1);
        assert_eq!(a.len(), 32);
        let shared = a.intersection(&b).count();
        assert_eq!(
            shared,
            0,
            "base seeds {base} and {} share {shared} of 32 runs",
            base + 1
        );
    }
}

#[test]
fn guided_run_seeds_follow_the_pbt_run_index_derivation() {
    let host = run(42, 4);
    let expected: Vec<u64> = (0..4)
        .map(|i| tear_pbt_core::derive_subseed(42, i, tear_pbt_core::TAG_RUN_INDEX))
        .collect();
    assert_eq!(host.seeds, expected);
}

#[test]
fn the_same_base_seed_makes_the_same_runs() {
    let a = run(7, 8);
    let b = run(7, 8);
    assert_eq!(a.seeds, b.seeds);
    assert_eq!(a.actions, b.actions);
    assert_eq!(a.actions.len(), 8 * 4);
}
