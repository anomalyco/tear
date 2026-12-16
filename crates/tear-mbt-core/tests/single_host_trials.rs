//! Single-host guided trials against an in-memory host: a planted bug found, shrunk and
//! replayed, and the fixed variant passing the same test.

#[path = "support/single.rs"]
mod single;

use serde_json::{json, Value};
use single::{mismatch, weighted, Did, FakeApp};
use tear_mbt_core::run::{HostError, Opened};
use tear_mbt_core::test::{ChoiceWire, FailureWire, TestInfo};
use tear_mbt_core::{replay_guided, run_guided, shrink_token, GuidedConfig, TraceStep};

/// A store that counts commits; its planted bug drops a commit on abort.
#[derive(Default)]
struct Counter {
    bug: bool,
    committed: i64,
    expected: i64,
    closed: bool,
}

impl FakeApp for Counter {
    fn test(&self) -> TestInfo {
        TestInfo {
            id: "counter".to_owned(),
            description: Some("a store with an abort bug".to_owned()),
            max_steps: Some(12),
            bug: Some("drop".to_owned()),
            services: None,
            hosts: vec!["app".to_owned()],
            concurrency: None,
            allow_pending: None,
            processes: None,
            cover: None,
        }
    }

    fn open(&mut self, _test: &str, _seed: u64, bug: Option<&str>) -> Result<Opened, HostError> {
        self.bug = bug == Some("drop");
        self.committed = 0;
        self.expected = 0;
        self.closed = false;
        Ok(Opened {
            state: self.state(),
            ..Opened::default()
        })
    }

    fn state(&self) -> Option<Value> {
        Some(json!({ "committed": self.committed }))
    }

    fn choices(
        &mut self,
        _now_ns: u64,
        _calls: &[tear_mbt_core::test::OpenCall],
    ) -> Result<Vec<ChoiceWire>, HostError> {
        let mut out = vec![
            weighted(100, json!({ "kind": "noop" })),
            weighted(10, json!({ "kind": "commit" })),
        ];
        if self.committed > 0 {
            out.push(weighted(10, json!({ "kind": "abort" })));
        }
        Ok(out)
    }

    fn act(
        &mut self,
        action: &Value,
        _schedule: Option<&tear_protocol::Schedule>,
    ) -> Result<Did, HostError> {
        match action["kind"].as_str() {
            Some("commit") => {
                self.committed += 1;
                self.expected += 1;
            }
            Some("abort") if self.bug => self.committed = 0,
            Some("abort") | Some("noop") => {}
            other => unreachable!("unknown action {other:?}"),
        }
        Ok(Did::ok(json!({ "committed": self.committed })))
    }

    fn check(&mut self) -> Vec<FailureWire> {
        if self.committed == self.expected {
            return Vec::new();
        }
        vec![mismatch(
            "committed-agrees",
            &json!({ "committed": self.expected }),
            &json!({ "committed": self.committed }),
        )]
    }

    fn close(&mut self) {
        self.closed = true;
    }
}

fn config() -> GuidedConfig<'static> {
    GuidedConfig::new()
        .with_test("counter")
        .with_seed(3)
        .with_runs(30)
        .with_max_steps(16)
        .with_bug(Some("drop".to_owned()))
}

#[test]
fn a_planted_bug_is_found_shrunk_and_replayed() {
    let mut host = single::Adapter::new(Counter::default());
    let report = run_guided(&mut host, &config());
    let failure = report.failure.clone().expect("the planted bug is found");
    assert!(host.0.closed, "the trial closes its host");
    assert_eq!(
        failure.origin.operator, "assert:committed-agrees@/committed",
        "{:?}",
        failure.origin
    );
    assert!(
        failure.steps.len() < failure.unshrunk_steps,
        "shrunk {} steps to {}",
        failure.unshrunk_steps,
        failure.steps.len()
    );
    assert_eq!(
        failure.steps.len(),
        2,
        "{:?}",
        failure
            .steps
            .iter()
            .map(|s| s.step.clone())
            .collect::<Vec<_>>()
    );
    assert!(
        matches!(&failure.steps[0].step, TraceStep::Action(a) if a["kind"] == "commit"),
        "{:?}",
        failure.steps[0].step
    );
    assert!(
        matches!(&failure.steps[1].step, TraceStep::Action(a) if a["kind"] == "abort"),
        "{:?}",
        failure.steps[1].step
    );
    assert!(!failure.replay_token.is_empty());
    assert!(failure.shrink_trials > 0);
    assert!(report
        .identity_counts()
        .iter()
        .any(|c| c.origin == failure.origin));

    let mut replay = single::Adapter::new(Counter::default());
    let again = replay_guided(&mut replay, &failure.replay_token, &config()).expect("a token");
    let replayed = again.failure.expect("the token replays the failure");
    assert_eq!(replayed.origin, failure.origin);
    assert_eq!(replayed.steps.len(), failure.steps.len());

    // Shrinking the run as found reproduces the same minimal case.
    let as_found = report
        .occurrences
        .first()
        .expect("the failing run")
        .replay_token
        .clone();
    let mut shrink = single::Adapter::new(Counter::default());
    let shrunk = shrink_token(&mut shrink, &as_found, &config())
        .expect("a stateful token")
        .expect("the run still fails");
    assert_eq!(shrunk.origin, failure.origin);
    assert_eq!(shrunk.steps.len(), 2);
    assert!(shrunk.shrink_trials > 0);
}

#[test]
fn the_fixed_host_passes_the_same_test() {
    let mut host = single::Adapter::new(Counter::default());
    let report = run_guided(&mut host, &config().with_bug(None));
    assert!(report.is_ok(), "{:?}", report.failure);
    assert_eq!(report.failed_runs, 0);
    assert!(host.0.closed, "the trial closes its host");
}
