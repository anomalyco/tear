//! `TestStepper`: a live single-host trial kept warm between steps, for the tree explorer.
//! It boots, lists the next choices, runs one chosen step or replays a frame, and closes.

#[path = "support/single.rs"]
mod single;

use serde_json::{json, Value};
use single::{choice, named, Did, FakeApp};
use tear_mbt_core::run::{HostCaps, HostError, Idle, Opened};
use tear_mbt_core::tape::{decode_token, StepFrame, StepPhase, Tape, HOST_STREAM};
use tear_mbt_core::test::{ChoiceWire, FailureWire, OpenCall, TestInfo};
use tear_mbt_core::HostAdapter;
use tear_mbt_core::{
    is_stale_token, replay_guided, BootOutcome, GuidedConfig, GuidedFailureKind, Masks,
    ReplayDecision, StepCommand, StepNext, StepOutcome, TestStepper, TraceStep,
};
use tear_pbt_core::{ChoiceAtom, PlainTape};
use tear_protocol::{StepScheduler, StepSchedulerOptions, Task};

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
            cover: None,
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

fn boot<T: FakeApp>(stepper: &mut TestStepper<'_>, host: &mut single::Adapter<T>) -> BootOutcome {
    loop {
        match stepper.next() {
            StepNext::Need(need) => stepper.report(host.answer(need)),
            StepNext::Booted(booted) => return booted,
            other => panic!("unexpected {other:?}"),
        }
    }
}

fn step<T: FakeApp>(stepper: &mut TestStepper<'_>, host: &mut single::Adapter<T>) -> StepOutcome {
    loop {
        match stepper.next() {
            StepNext::Need(need) => stepper.report(host.answer(need)),
            StepNext::Stepped(stepped) => return stepped,
            other => panic!("unexpected {other:?}"),
        }
    }
}

fn close<T: FakeApp>(stepper: &mut TestStepper<'_>, host: &mut single::Adapter<T>) {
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

#[derive(Default)]
struct ReplyBroke {
    done: bool,
}

impl FakeApp for ReplyBroke {
    fn test(&self) -> TestInfo {
        TestInfo {
            id: "reply-branch".to_owned(),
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

    fn choices(&mut self, _now_ns: u64, _calls: &[OpenCall]) -> Result<Vec<ChoiceWire>, HostError> {
        if self.done {
            return Ok(Vec::new());
        }
        Ok(vec![choice(json!({ "kind": "ok" }))])
    }

    fn act(
        &mut self,
        _action: &Value,
        _schedule: Option<&tear_protocol::Schedule>,
    ) -> Result<Did, HostError> {
        self.done = true;
        Ok(Did::ok(json!({ "ok": true })))
    }

    fn reply(&mut self) -> Result<Idle, HostError> {
        Err(HostError::assertion(named(
            "reply-broke",
            "the reply hook ran",
        )))
    }
}

#[test]
fn a_live_stepper_runs_the_reply_phase_and_reports_its_failure() {
    let cfg = GuidedConfig::new().with_test("reply-branch");
    let mut host = single::Adapter::new(ReplyBroke::default());
    let mut stepper = TestStepper::new(&cfg, 1);
    let _ = boot(&mut stepper, &mut host);
    stepper.send(StepCommand::Step {
        choice: 0,
        frame: None,
    });
    let stepped = step(&mut stepper, &mut host);
    let failure = stepped.failure.expect("the reply failure is reported");
    assert_eq!(
        failure.origin("reply-branch").operator,
        "assert:reply-broke"
    );
    let GuidedFailureKind::Assert {
        phase, step, name, ..
    } = &failure
    else {
        panic!("the reply failure is an assertion: {failure:?}");
    };
    assert_eq!(phase, "reply");
    assert_eq!(step, &Some(0));
    assert_eq!(name, "reply-broke");
    assert_eq!(stepped.step.index, 0);
}

#[derive(Default)]
struct ReplyThenCheck {
    done: bool,
    replied: bool,
    saw_replied_call: bool,
}

impl FakeApp for ReplyThenCheck {
    fn test(&self) -> TestInfo {
        TestInfo {
            id: "reply-then-check".to_owned(),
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

    fn choices(&mut self, _now_ns: u64, calls: &[OpenCall]) -> Result<Vec<ChoiceWire>, HostError> {
        if calls.iter().any(|c| c.id == "llm#1") {
            self.saw_replied_call = true;
        }
        if self.done {
            return Ok(Vec::new());
        }
        Ok(vec![choice(json!({ "kind": "ok" }))])
    }

    fn act(
        &mut self,
        _action: &Value,
        _schedule: Option<&tear_protocol::Schedule>,
    ) -> Result<Did, HostError> {
        self.done = true;
        Ok(Did::ok(json!({ "ok": true })))
    }

    fn reply(&mut self) -> Result<Idle, HostError> {
        self.replied = true;
        Ok(Idle {
            state: Some(json!({ "replied": true })),
            calls: vec![single::open_call("llm#1", "llm", "chat", "/v1/chat")],
            ..Idle::default()
        })
    }

    fn check(&mut self) -> Vec<FailureWire> {
        if self.replied || !self.done {
            Vec::new()
        } else {
            vec![named("saw-no-reply", "check ran before the reply phase")]
        }
    }
}

#[test]
fn a_live_stepper_checks_after_the_reply_phase() {
    let cfg = GuidedConfig::new().with_test("reply-then-check");
    let mut host = single::Adapter::new(ReplyThenCheck::default());
    let mut stepper = TestStepper::new(&cfg, 1);
    let _ = boot(&mut stepper, &mut host);
    stepper.send(StepCommand::Step {
        choice: 0,
        frame: None,
    });
    let stepped = step(&mut stepper, &mut host);
    assert!(stepped.failure.is_none(), "{:?}", stepped.failure);
    assert_eq!(stepped.step.state, Some(json!({ "replied": true })));
    assert!(host.0.saw_replied_call, "choices saw the replied open call");
    assert_eq!(stepped.step.index, 0);
}

#[derive(Default)]
struct ReplyKnownBug {
    done: bool,
    check_after_act: bool,
}

impl FakeApp for ReplyKnownBug {
    fn test(&self) -> TestInfo {
        TestInfo {
            id: "reply-known".to_owned(),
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

    fn choices(&mut self, _now_ns: u64, _calls: &[OpenCall]) -> Result<Vec<ChoiceWire>, HostError> {
        if self.done {
            return Ok(Vec::new());
        }
        Ok(vec![choice(json!({ "kind": "ok" }))])
    }

    fn act(
        &mut self,
        _action: &Value,
        _schedule: Option<&tear_protocol::Schedule>,
    ) -> Result<Did, HostError> {
        self.done = true;
        Ok(Did::ok(json!({ "ok": true })))
    }

    fn reply(&mut self) -> Result<Idle, HostError> {
        Err(HostError::assertion(single::known("reply-known")))
    }

    fn check(&mut self) -> Vec<FailureWire> {
        if self.done {
            self.check_after_act = true;
        }
        Vec::new()
    }
}

#[test]
fn a_live_stepper_masks_a_known_bug_from_the_reply_phase() {
    let cfg = GuidedConfig::new()
        .with_test("reply-known")
        .with_masks(Masks::Skip);
    let mut host = single::Adapter::new(ReplyKnownBug::default());
    let mut stepper = TestStepper::new(&cfg, 1);
    let _ = boot(&mut stepper, &mut host);
    stepper.send(StepCommand::Step {
        choice: 0,
        frame: None,
    });
    let stepped = step(&mut stepper, &mut host);
    assert!(stepped.failure.is_none(), "{:?}", stepped.failure);
    assert!(stepped.choices.is_empty());
    assert!(
        !host.0.check_after_act,
        "check is skipped for a masked reply failure"
    );
}

/// A poison-style host: a safe task and a poison task behind one choice point.
#[derive(Default)]
struct PoisonStepper {
    closed: bool,
}

impl FakeApp for PoisonStepper {
    fn test(&self) -> TestInfo {
        TestInfo {
            id: "poison-stepper".to_owned(),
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

    fn caps(&self) -> HostCaps {
        HostCaps { schedules: true }
    }

    fn choices(&mut self, _now_ns: u64, _calls: &[OpenCall]) -> Result<Vec<ChoiceWire>, HostError> {
        Ok(vec![choice(json!({ "kind": "work" }))])
    }

    fn act(
        &mut self,
        _action: &Value,
        schedule: Option<&tear_protocol::Schedule>,
    ) -> Result<Did, HostError> {
        let mut sched = StepScheduler::new(StepSchedulerOptions::default());
        sched.begin(schedule.cloned());
        let tasks = [
            Task::new("1").labeled("safe"),
            Task::new("2").labeled("poison"),
        ];
        let pick = sched.pick(&tasks);
        Ok(Did {
            result: json!({ "ran": tasks[pick].label.clone().unwrap() }),
            log: Some(sched.log()),
            ..Did::default()
        })
    }

    fn close(&mut self) {
        self.closed = true;
    }
}

/// Catches: a stepper replay passing cleanly when the recorded labelled deviation was at
/// occurrence 2 of its runnable set, an occurrence this host never reaches.
#[test]
fn a_stepper_replay_with_an_unmatched_labelled_deviation_is_stale() {
    let cfg = GuidedConfig::new().with_test("poison-stepper");
    let mut host = single::Adapter::new(PoisonStepper::default());
    let mut stepper = TestStepper::new(&cfg, 1);
    let _ = boot(&mut stepper, &mut host);
    let mut frame = StepFrame::new(
        StepPhase::Fuzz,
        ChoiceAtom::new(0, 1, 0),
        PlainTape::default(),
        Vec::new(),
    );
    frame.set_stream(
        HOST_STREAM,
        vec![ReplayDecision {
            at: 0,
            pick: 1,
            among: Some(vec!["safe".to_owned(), "poison".to_owned()]),
            nth: Some(2),
        }],
    );
    stepper.send(StepCommand::Step {
        choice: 0,
        frame: Some(frame),
    });
    let stepped = step(&mut stepper, &mut host);
    let failure = stepped
        .failure
        .as_ref()
        .expect("an unmatched recorded deviation must not pass cleanly");
    assert_eq!(failure.origin("poison-stepper").operator, "error:choices");
    let GuidedFailureKind::Error {
        step,
        phase,
        message,
        ..
    } = failure
    else {
        panic!("expected a stale-token error, got {failure:?}");
    };
    assert_eq!(step, &Some(0));
    assert_eq!(phase, "choices");
    assert!(is_stale_token(phase, message), "{message}");
    assert_eq!(stepped.step.index, 0);
    assert_eq!(stepped.step.failures.len(), 1, "{stepped:?}");
    assert_eq!(stepped.step.failures[0].operator, "error:choices");
    // The token the stepper returns must carry the recorded deviation, so replaying
    // it is stale again rather than passing on the applied decisions alone.
    let mut again = single::Adapter::new(PoisonStepper::default());
    let second = replay_guided(&mut again, &stepped.replay_token, &cfg).expect("a token");
    let failure = second
        .failure
        .as_ref()
        .expect("the stepper token is stale on replay");
    match &failure.kind {
        GuidedFailureKind::Error { phase, message, .. } => {
            assert!(is_stale_token(phase, message), "{message}");
        }
        other => panic!("expected a stale-token error, got {other:?}"),
    }
}
