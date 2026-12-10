//! `TestStepper`: a live single-host trial kept warm between steps, for the tree explorer.
//! It boots, lists the next choices, runs one chosen step or replays a frame, and closes.

#[path = "support/single.rs"]
mod single;

use serde_json::{json, Value};
use single::{choice, named, Did, FakeApp};
use tear_mbt_core::run::{HostError, Opened};
use tear_mbt_core::tape::{decode_token, StepFrame, StepPhase, Tape};
use tear_mbt_core::test::{ChoiceWire, OpenCall, TestInfo};
use tear_mbt_core::HostAdapter;
use tear_mbt_core::{
    BootOutcome, GuidedConfig, StepCommand, StepNext, StepOutcome, TestStepper, TraceStep,
};
use tear_pbt_core::{ChoiceAtom, PlainTape};

#[derive(Default)]
struct Branch {
    done: bool,
    closed: bool,
}

impl FakeApp for Branch {
    fn test(&self) -> TestInfo {
        TestInfo {
            id: "branch".to_owned(),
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
        self.done = false;
        self.closed = false;
        Ok(Opened::default())
    }

    fn choices(&mut self, _now_ns: u64, _calls: &[OpenCall]) -> Result<Vec<ChoiceWire>, HostError> {
        if self.done {
            return Ok(Vec::new());
        }
        Ok(vec![
            choice(json!({ "kind": "ok" })),
            choice(json!({ "kind": "fail" })),
        ])
    }

    fn act(
        &mut self,
        action: &Value,
        _schedule: Option<&tear_protocol::Schedule>,
    ) -> Result<Did, HostError> {
        match action["kind"].as_str() {
            Some("ok") => {
                self.done = true;
                Ok(Did::ok(json!({ "ok": true })))
            }
            Some("fail") => Err(HostError::assertion(named(
                "branch-broke",
                "the failing branch ran",
            ))),
            other => unreachable!("unknown action {other:?}"),
        }
    }

    fn close(&mut self) {
        self.closed = true;
    }
}

fn boot(stepper: &mut TestStepper<'_>, host: &mut single::Adapter<Branch>) -> BootOutcome {
    loop {
        match stepper.next() {
            StepNext::Need(need) => stepper.report(host.answer(need)),
            StepNext::Booted(booted) => return booted,
            other => panic!("unexpected {other:?}"),
        }
    }
}

fn step(stepper: &mut TestStepper<'_>, host: &mut single::Adapter<Branch>) -> StepOutcome {
    loop {
        match stepper.next() {
            StepNext::Need(need) => stepper.report(host.answer(need)),
            StepNext::Stepped(stepped) => return stepped,
            other => panic!("unexpected {other:?}"),
        }
    }
}

fn close(stepper: &mut TestStepper<'_>, host: &mut single::Adapter<Branch>) {
    stepper.send(StepCommand::Close);
    loop {
        match stepper.next() {
            StepNext::Need(need) => stepper.report(host.answer(need)),
            StepNext::Closed => return,
            other => panic!("unexpected {other:?}"),
        }
    }
}

#[test]
fn a_live_stepper_runs_the_failing_branch_and_hands_back_its_token() {
    let cfg = GuidedConfig::new().with_test("branch");
    let mut host = single::Adapter::new(Branch::default());
    let mut stepper = TestStepper::new(&cfg, 1);
    let booted = boot(&mut stepper, &mut host);
    assert!(booted.failure.is_none());
    assert_eq!(booted.choices.len(), 2);

    stepper.send(StepCommand::Step {
        choice: 1,
        frame: None,
    });
    let stepped = step(&mut stepper, &mut host);
    let failure = stepped.failure.expect("the failing branch fails");
    assert_eq!(failure.origin("branch").operator, "assert:branch-broke");
    assert_eq!(stepped.step.index, 0);
    assert!(stepped.choices.is_empty());
    assert!(!stepped.replay_token.is_empty());
    let Tape::Stateful(tape) = decode_token(&stepped.replay_token).expect("a token").tape else {
        panic!("a stateful token");
    };
    assert_eq!(tape.steps.len(), 1);

    close(&mut stepper, &mut host);
    assert!(host.0.closed);
}

#[test]
fn a_live_stepper_takes_the_passing_branch_and_offers_no_more_choices() {
    let cfg = GuidedConfig::new().with_test("branch");
    let mut host = single::Adapter::new(Branch::default());
    let mut stepper = TestStepper::new(&cfg, 1);
    let booted = boot(&mut stepper, &mut host);
    assert_eq!(booted.choices.len(), 2);

    stepper.send(StepCommand::Step {
        choice: 0,
        frame: None,
    });
    let stepped = step(&mut stepper, &mut host);
    assert!(stepped.failure.is_none(), "{:?}", stepped.failure);
    assert!(stepped.choices.is_empty());
    assert_eq!(stepped.step.index, 0);

    close(&mut stepper, &mut host);
    assert!(host.0.closed);
}

#[test]
fn a_stepper_replays_a_recorded_frame() {
    let cfg = GuidedConfig::new().with_test("branch");
    let mut host = single::Adapter::new(Branch::default());
    let mut stepper = TestStepper::new(&cfg, 1);
    let _ = boot(&mut stepper, &mut host);
    stepper.send(StepCommand::Step {
        choice: 1,
        frame: None,
    });
    let first = step(&mut stepper, &mut host);
    assert!(first.failure.is_some());

    let mut replay = single::Adapter::new(Branch::default());
    let mut again = TestStepper::new(&cfg, 1);
    let _ = boot(&mut again, &mut replay);
    again.send(StepCommand::Step {
        choice: 0,
        frame: Some(first.frame.clone()),
    });
    let replayed = step(&mut again, &mut replay);
    assert_eq!(
        replayed.failure.map(|f| f.origin("branch").operator),
        Some("assert:branch-broke".to_owned())
    );
    assert_eq!(replayed.step.index, 0);
}

#[test]
fn a_live_stepper_replays_a_concurrent_round() {
    let cfg = GuidedConfig::new().with_test("branch").with_concurrency(2);
    let mut host = single::Adapter::new(Branch::default());
    let mut stepper = TestStepper::new(&cfg, 1);
    let _ = boot(&mut stepper, &mut host);
    let frame = StepFrame::new(
        StepPhase::Fuzz,
        ChoiceAtom::new(0, 2, 0),
        PlainTape::default(),
        vec![ChoiceAtom::new(1, 2, 0), ChoiceAtom::new(1, 2, 0)],
    );
    stepper.send(StepCommand::Step {
        choice: 0,
        frame: Some(frame),
    });
    let stepped = step(&mut stepper, &mut host);
    let TraceStep::Round { round } = &stepped.step.step else {
        panic!("the recorded frame is a round: {:?}", stepped.step.step);
    };
    assert_eq!(round.len(), 2);
    let failure = stepped.failure.expect("the round's failing peer fails it");
    assert_eq!(failure.origin("branch").operator, "assert:branch-broke");
}
