//! A replay token records a choice by its position in `choices()`. When the list no longer
//! offers that position, replay says so instead of picking a different action.

#[path = "support/single.rs"]
mod single;

use serde_json::{json, Value};
use single::{choice, known, named, Did, FakeApp};
use tear_mbt_core::run::{HostError, Idle, Opened};
use tear_mbt_core::tape::{encode_token, StatefulHeader, StatefulTape, StepFrame, StepPhase, Tape};
use tear_mbt_core::test::{ChoiceWire, FailureWire, OpenCall, TestInfo};
use tear_mbt_core::{
    drive_system, replay_guided, replay_system, run_guided, shrink_token, ActionWeight,
    GuidedConfig, HostAdapter, HostReply, Masks, StepCommand, StepNext, SystemAdapter,
    SystemAnswer, SystemConfig, SystemNeed, SystemReply, SystemRunConfig, SystemStepCommand,
    SystemStepNext, SystemStepper, TestStepper,
};
use tear_pbt_core::{ChoiceAtom, PlainTape};
use tear_protocol::{DriverReply, DriverReplyOutcome};

/// Offers three choices, whatever its state.
struct Three;

impl FakeApp for Three {
    fn test(&self) -> TestInfo {
        single::info("three", 4)
    }

    fn open(&mut self, _test: &str, _seed: u64, _bug: Option<&str>) -> Result<Opened, HostError> {
        Ok(Opened::default())
    }

    fn choices(&mut self, _now_ns: u64, _calls: &[OpenCall]) -> Result<Vec<ChoiceWire>, HostError> {
        Ok(vec![
            choice(json!({ "kind": "a" })),
            choice(json!({ "kind": "b" })),
            choice(json!({ "kind": "c" })),
        ])
    }

    fn act(
        &mut self,
        _action: &Value,
        _schedule: Option<&tear_protocol::Schedule>,
    ) -> Result<Did, HostError> {
        Ok(Did::null())
    }
}

fn config() -> GuidedConfig<'static> {
    GuidedConfig::new().with_test("three")
}

#[test]
fn a_token_whose_choice_is_no_longer_offered_fails_with_a_hint() {
    // Recorded when the step offered eight choices, at index 5.
    let tape = StatefulTape {
        header: StatefulHeader::default(),
        steps: vec![StepFrame::new(
            StepPhase::Fuzz,
            ChoiceAtom::new(5, 8, 0),
            PlainTape::default(),
            Vec::new(),
        )],
    };
    let token = encode_token(1, &Tape::Stateful(tape));

    let mut host = single::Adapter::new(Three);
    let report = replay_guided(&mut host, &token, &config()).expect("a stateful token");
    let failure = report.failure.expect("the token cannot replay");
    assert_eq!(failure.origin.operator, "error:choices");
    assert_eq!(failure.step, Some(0));
    assert!(
        failure.kind.message().contains(
            "the token picks choice 6 at step 1, but choices() offered 3: the test's choices changed since this token was recorded"
        ),
        "{:?}",
        failure.kind.message()
    );
}

#[test]
fn a_token_whose_choice_is_still_offered_replays() {
    let tape = StatefulTape {
        header: StatefulHeader::default(),
        steps: vec![StepFrame::new(
            StepPhase::Fuzz,
            ChoiceAtom::new(2, 3, 0),
            PlainTape::default(),
            Vec::new(),
        )],
    };
    let token = encode_token(1, &Tape::Stateful(tape));

    let mut host = single::Adapter::new(Three);
    let report = replay_guided(&mut host, &token, &config()).expect("a stateful token");
    assert!(report.is_ok(), "{:?}", report.failure);
    assert_eq!(report.total_steps, 1);
}

/// What `choices()` does once its first `succeed` calls since open have offered a go choice.
#[derive(Clone, Copy)]
enum LateChoices {
    Throw,
    Assert,
    BadDrawable,
    KnownBug,
    Empty,
    Go,
    OversizedDrawThenThrow,
}

/// Offers a go choice for its first `succeed` choices calls since open, then does `late`.
struct ProbeApp {
    succeed: usize,
    late: LateChoices,
    choices_calls: usize,
}

impl FakeApp for ProbeApp {
    fn test(&self) -> TestInfo {
        single::info("probe", 4)
    }

    fn open(&mut self, _test: &str, _seed: u64, _bug: Option<&str>) -> Result<Opened, HostError> {
        self.choices_calls = 0;
        Ok(Opened::default())
    }

    fn choices(&mut self, _now_ns: u64, _calls: &[OpenCall]) -> Result<Vec<ChoiceWire>, HostError> {
        self.choices_calls += 1;
        if self.choices_calls <= self.succeed {
            return Ok(vec![choice(json!({ "kind": "go" }))]);
        }
        match self.late {
            LateChoices::Throw => Err(HostError::other("choices broke after the recorded steps")),
            LateChoices::Assert => Err(HostError::assertion(named(
                "ChoicesBoom",
                "choices assertion after the recorded steps",
            ))),
            LateChoices::BadDrawable => Ok(vec![ChoiceWire::Generated {
                weight: None,
                name: "bad".to_owned(),
                gen: single::raw(&json!({ "kind": "nope" })),
            }]),
            LateChoices::KnownBug => Err(HostError::assertion(known("latechoices"))),
            LateChoices::Empty => Ok(Vec::new()),
            LateChoices::Go => Ok(vec![choice(json!({ "kind": "go" }))]),
            LateChoices::OversizedDrawThenThrow => {
                if self.choices_calls == self.succeed + 1 {
                    Ok(vec![ChoiceWire::Generated {
                        weight: None,
                        name: "huge".to_owned(),
                        gen: single::raw(
                            &json!({ "kind": "string", "minLen": 5000, "maxLen": 5000 }),
                        ),
                    }])
                } else {
                    Err(HostError::other("choices broke after the exhausted draw"))
                }
            }
        }
    }

    fn act(
        &mut self,
        _action: &Value,
        _schedule: Option<&tear_protocol::Schedule>,
    ) -> Result<Did, HostError> {
        Ok(Did::null())
    }
}

fn probe_host(succeed: usize, late: LateChoices) -> single::Adapter<ProbeApp> {
    single::Adapter::new(ProbeApp {
        succeed,
        late,
        choices_calls: 0,
    })
}

fn probe_config() -> GuidedConfig<'static> {
    GuidedConfig::new()
        .with_test("probe")
        .with_seed(1)
        .with_runs(1)
        .with_max_steps(4)
        .without_shrinking()
}

fn probe_token(frames: usize) -> String {
    let tape = StatefulTape {
        header: StatefulHeader::default(),
        steps: (0..frames)
            .map(|_| {
                StepFrame::new(
                    StepPhase::Fuzz,
                    ChoiceAtom::new(0, 1, 0),
                    PlainTape::default(),
                    Vec::new(),
                )
            })
            .collect(),
    };
    encode_token(1, &Tape::Stateful(tape))
}

#[test]
fn a_choices_failure_after_the_last_frame_replays() {
    let mut host = probe_host(2, LateChoices::Throw);
    let report = run_guided(&mut host, &probe_config());
    let failure = report
        .failure
        .clone()
        .expect("explore fails in choices after two steps");
    assert_eq!(failure.origin.operator, "error:choices");
    assert_eq!(failure.step, Some(2));

    let mut replay = probe_host(2, LateChoices::Throw);
    let again = replay_guided(&mut replay, &failure.replay_token, &probe_config())
        .expect("a stateful token");
    let replayed = again
        .failure
        .expect("the token replays the choices failure instead of passing");
    assert_eq!(replayed.origin, failure.origin);
    assert_eq!(replayed.step, failure.step);
}

#[test]
fn a_choices_assertion_after_the_last_frame_replays_as_an_assertion() {
    let mut host = probe_host(2, LateChoices::Assert);
    let report = run_guided(&mut host, &probe_config());
    let failure = report
        .failure
        .clone()
        .expect("explore fails with a choices assertion after two steps");
    assert_eq!(failure.origin.operator, "assert:ChoicesBoom");
    assert_eq!(failure.step, Some(2));

    let mut replay = probe_host(2, LateChoices::Assert);
    let again = replay_guided(&mut replay, &failure.replay_token, &probe_config())
        .expect("a stateful token");
    let replayed = again
        .failure
        .expect("the token replays the choices assertion instead of passing");
    assert_eq!(replayed.origin.operator, "assert:ChoicesBoom");
    assert_eq!(replayed.step, Some(2));
}

#[test]
fn a_boot_choices_failure_replays_from_an_empty_token() {
    let mut host = probe_host(0, LateChoices::Throw);
    let report =
        replay_guided(&mut host, &probe_token(0), &probe_config()).expect("a stateful token");
    let failure = report
        .failure
        .expect("the empty token replays the boot choices failure");
    assert_eq!(failure.origin.operator, "error:choices");
    assert_eq!(failure.step, Some(0));
    assert_eq!(host.0.choices_calls, 1);
}

#[test]
fn an_invalid_choice_after_the_last_frame_replays_as_a_choices_failure() {
    let mut host = probe_host(1, LateChoices::BadDrawable);
    let report = run_guided(&mut host, &probe_config());
    let failure = report
        .failure
        .clone()
        .expect("explore fails on the invalid choice after one step");
    assert_eq!(failure.origin.operator, "error:choices");
    assert_eq!(failure.step, Some(1));

    let mut replay = probe_host(1, LateChoices::BadDrawable);
    let again = replay_guided(&mut replay, &failure.replay_token, &probe_config())
        .expect("a stateful token");
    let replayed = again
        .failure
        .expect("the token replays the invalid choice instead of passing");
    assert_eq!(replayed.origin.operator, "error:choices");
    assert_eq!(replayed.step, Some(1));
}

#[test]
fn a_known_bug_in_choices_after_the_last_frame_fails_under_run_masks() {
    let mut host = probe_host(2, LateChoices::KnownBug);
    let report = replay_guided(
        &mut host,
        &probe_token(2),
        &probe_config().with_masks(Masks::Run),
    )
    .expect("a stateful token");
    let failure = report
        .failure
        .expect("the known bug in choices fails under run masks");
    assert_eq!(failure.origin.operator, "known-bug:latechoices");
    assert_eq!(failure.step, Some(2));
    assert!(report.masked_bugs.is_empty(), "{:?}", report.masked_bugs);
}

#[test]
fn a_known_bug_in_choices_after_the_last_frame_counts_once_under_skip_masks() {
    let mut host = probe_host(2, LateChoices::KnownBug);
    let report =
        replay_guided(&mut host, &probe_token(2), &probe_config()).expect("a stateful token");
    assert!(report.is_ok(), "{:?}", report.failure);
    assert_eq!(report.masked_bugs.len(), 1, "{:?}", report.masked_bugs);
    assert_eq!(report.masked_bugs.get("latechoices").copied(), Some(1));
    assert_eq!(host.0.choices_calls, 3);
}

#[test]
fn empty_choices_after_the_last_frame_replays_as_passing() {
    let mut host = probe_host(1, LateChoices::Empty);
    let report = run_guided(&mut host, &probe_config());
    assert!(report.is_ok(), "{:?}", report.failure);
    let token = report
        .last_replay_token
        .clone()
        .expect("explore records a token");

    let mut replay = probe_host(1, LateChoices::Empty);
    let again = replay_guided(&mut replay, &token, &probe_config()).expect("a stateful token");
    assert!(again.is_ok(), "{:?}", again.failure);
    assert_eq!(again.total_steps, 1);
    assert_eq!(replay.0.choices_calls, 2);
}

#[test]
fn shrink_token_finds_a_failure_in_choices_after_the_last_frame() {
    let mut host = probe_host(2, LateChoices::Throw);
    let report = run_guided(&mut host, &probe_config());
    let failure = report
        .failure
        .clone()
        .expect("explore fails in choices after two steps");

    let mut shrink_host = probe_host(2, LateChoices::Throw);
    let shrunk = shrink_token(&mut shrink_host, &failure.replay_token, &probe_config())
        .expect("a stateful token")
        .expect("shrink finds the choices phase failure instead of passing");
    assert_eq!(shrunk.origin.operator, "error:choices");
    assert_eq!(shrunk.step, Some(2));
}

#[test]
fn a_replay_probes_choices_exactly_once_after_its_last_frame() {
    let mut host = probe_host(3, LateChoices::Go);
    let report =
        replay_guided(&mut host, &probe_token(3), &probe_config()).expect("a stateful token");
    assert!(report.is_ok(), "{:?}", report.failure);
    assert_eq!(report.total_steps, 3);
    assert_eq!(host.0.choices_calls, 4);
}

#[test]
fn a_replay_whose_only_frame_draw_is_exhausted_passes_without_probing_choices() {
    let mut host = probe_host(0, LateChoices::OversizedDrawThenThrow);
    let report =
        replay_guided(&mut host, &probe_token(1), &probe_config()).expect("a stateful token");
    assert!(report.is_ok(), "{:?}", report.failure);
    assert_eq!(report.total_steps, 0);
    assert_eq!(host.0.choices_calls, 1);
}

/// Offers a go choice, then throws once it has acted and choices carries an open call. Its
/// reply reports that call, so the boundary probe must see the calls the last reply carried.
struct BoundaryCallsApp {
    acted: bool,
    call_lens: Vec<usize>,
}

impl FakeApp for BoundaryCallsApp {
    fn test(&self) -> TestInfo {
        single::info("probe", 4)
    }

    fn open(&mut self, _test: &str, _seed: u64, _bug: Option<&str>) -> Result<Opened, HostError> {
        self.acted = false;
        self.call_lens.clear();
        Ok(Opened::default())
    }

    fn choices(&mut self, _now_ns: u64, calls: &[OpenCall]) -> Result<Vec<ChoiceWire>, HostError> {
        self.call_lens.push(calls.len());
        if self.acted && !calls.is_empty() {
            return Err(HostError::other(
                "choices broke with an open call at the boundary",
            ));
        }
        Ok(vec![choice(json!({ "kind": "go" }))])
    }

    fn act(
        &mut self,
        _action: &Value,
        _schedule: Option<&tear_protocol::Schedule>,
    ) -> Result<Did, HostError> {
        self.acted = true;
        Ok(Did::null())
    }

    fn reply(&mut self) -> Result<Idle, HostError> {
        Ok(Idle {
            calls: if self.acted {
                vec![single::open_call("call-1", "svc", "do", "/x")]
            } else {
                Vec::new()
            },
            ..Idle::default()
        })
    }
}

#[test]
fn a_guided_boundary_probe_sees_the_calls_the_last_reply_carried() {
    let mut host = single::Adapter::new(BoundaryCallsApp {
        acted: false,
        call_lens: Vec::new(),
    });
    let report =
        replay_guided(&mut host, &probe_token(1), &probe_config()).expect("a stateful token");
    let failure = report
        .failure
        .expect("the boundary choices call fails with the reply's open call in hand");
    assert_eq!(failure.origin.operator, "error:choices");
    assert_eq!(failure.step, Some(1));
    assert_eq!(host.0.call_lens, vec![0, 1]);
}

/// Offers a go choice for its first `succeed` choices calls since open, then throws. Its act
/// can assert and its check can report a known bug, so tests can pin each probe guard alone.
struct GuardApp {
    succeed: usize,
    act_asserts: bool,
    check_known_bug: bool,
    choices_calls: usize,
    acted: bool,
}

impl FakeApp for GuardApp {
    fn test(&self) -> TestInfo {
        single::info("probe", 4)
    }

    fn open(&mut self, _test: &str, _seed: u64, _bug: Option<&str>) -> Result<Opened, HostError> {
        self.choices_calls = 0;
        self.acted = false;
        Ok(Opened::default())
    }

    fn choices(&mut self, _now_ns: u64, _calls: &[OpenCall]) -> Result<Vec<ChoiceWire>, HostError> {
        self.choices_calls += 1;
        if self.choices_calls <= self.succeed {
            return Ok(vec![choice(json!({ "kind": "go" }))]);
        }
        Err(HostError::other("choices broke after the recorded steps"))
    }

    fn act(
        &mut self,
        _action: &Value,
        _schedule: Option<&tear_protocol::Schedule>,
    ) -> Result<Did, HostError> {
        self.acted = true;
        if self.act_asserts {
            return Err(HostError::assertion(named(
                "ActBoom",
                "the act assertion fires",
            )));
        }
        Ok(Did::null())
    }

    fn check(&mut self) -> Vec<FailureWire> {
        if self.check_known_bug && self.acted {
            vec![known("latecheck")]
        } else {
            Vec::new()
        }
    }
}

fn guard_host(
    succeed: usize,
    act_asserts: bool,
    check_known_bug: bool,
) -> single::Adapter<GuardApp> {
    single::Adapter::new(GuardApp {
        succeed,
        act_asserts,
        check_known_bug,
        choices_calls: 0,
        acted: false,
    })
}

#[test]
fn explore_never_probes_choices_after_max_steps_but_replay_does() {
    let mut host = guard_host(2, false, false);
    let report = run_guided(&mut host, &probe_config().with_max_steps(2));
    assert!(report.is_ok(), "{:?}", report.failure);
    assert_eq!(report.total_steps, 2);
    assert_eq!(host.0.choices_calls, 2);
    let token = report
        .last_replay_token
        .clone()
        .expect("explore records a token");

    let mut replay = guard_host(2, false, false);
    let again = replay_guided(&mut replay, &token, &probe_config()).expect("a stateful token");
    let failure = again
        .failure
        .expect("replay probes choices once past the last frame");
    assert_eq!(failure.origin.operator, "error:choices");
    assert_eq!(failure.step, Some(2));
    assert_eq!(replay.0.choices_calls, 3);
}

#[test]
fn a_failed_step_is_not_overwritten_by_a_boundary_choices_failure() {
    let mut host = guard_host(1, true, false);
    let report =
        replay_guided(&mut host, &probe_token(1), &probe_config()).expect("a stateful token");
    let failure = report.failure.expect("the act assertion fires");
    assert_eq!(failure.origin.operator, "assert:ActBoom");
    assert_eq!(failure.step, Some(0));
    assert_eq!(host.0.choices_calls, 1);
}

#[test]
fn a_masked_step_ending_does_not_probe_choices_again() {
    let mut host = guard_host(1, false, true);
    let report =
        replay_guided(&mut host, &probe_token(1), &probe_config()).expect("a stateful token");
    assert!(report.is_ok(), "{:?}", report.failure);
    assert_eq!(report.masked_bugs.get("latecheck").copied(), Some(1));
    assert_eq!(host.0.choices_calls, 1);
}

/// Offers ping and arm; arm sets a flag and choices throws once the flag is set.
struct ArmApp {
    armed: bool,
}

impl FakeApp for ArmApp {
    fn test(&self) -> TestInfo {
        single::info("probe", 4)
    }

    fn open(&mut self, _test: &str, _seed: u64, _bug: Option<&str>) -> Result<Opened, HostError> {
        self.armed = false;
        Ok(Opened::default())
    }

    fn choices(&mut self, _now_ns: u64, _calls: &[OpenCall]) -> Result<Vec<ChoiceWire>, HostError> {
        if self.armed {
            return Err(HostError::other("choices broke once armed"));
        }
        Ok(vec![
            choice(json!({ "kind": "ping" })),
            choice(json!({ "kind": "arm" })),
        ])
    }

    fn act(
        &mut self,
        action: &Value,
        _schedule: Option<&tear_protocol::Schedule>,
    ) -> Result<Did, HostError> {
        if action.get("kind").and_then(Value::as_str) == Some("arm") {
            self.armed = true;
        }
        Ok(Did::null())
    }
}

#[test]
fn shrink_accepts_a_candidate_that_only_fails_at_the_boundary_probe() {
    let frame = |pick: u64| {
        StepFrame::new(
            StepPhase::Fuzz,
            ChoiceAtom::new(pick, 2, 0),
            PlainTape::default(),
            Vec::new(),
        )
    };
    let tape = StatefulTape {
        header: StatefulHeader::default(),
        steps: vec![frame(0), frame(1), frame(0)],
    };
    let token = encode_token(1, &Tape::Stateful(tape));

    let mut host = single::Adapter::new(ArmApp { armed: false });
    let shrunk = shrink_token(&mut host, &token, &probe_config())
        .expect("a stateful token")
        .expect("shrink finds the boundary choices failure");
    assert_eq!(shrunk.origin.operator, "error:choices");
    assert_eq!(shrunk.steps.len(), 1);

    let mut replay = single::Adapter::new(ArmApp { armed: false });
    let again = replay_guided(&mut replay, &shrunk.replay_token, &probe_config())
        .expect("a stateful token");
    let failure = again.failure.expect("the shrunk token replays as failing");
    assert_eq!(failure.origin.operator, "error:choices");
    assert_eq!(failure.step, Some(1));
}

/// Offers one more choice after each act: the last one is always the real action, so every
/// step records the list's last position.
struct Growing {
    acts: usize,
}

impl FakeApp for Growing {
    fn test(&self) -> TestInfo {
        single::info("growing", 4)
    }

    fn open(&mut self, _test: &str, _seed: u64, _bug: Option<&str>) -> Result<Opened, HostError> {
        self.acts = 0;
        Ok(Opened::default())
    }

    fn choices(&mut self, _now_ns: u64, _calls: &[OpenCall]) -> Result<Vec<ChoiceWire>, HostError> {
        let mut out = Vec::new();
        for _ in 0..self.acts {
            out.push(choice(json!({ "kind": "skip" })));
        }
        out.push(choice(json!({ "kind": "go" })));
        Ok(out)
    }

    fn act(
        &mut self,
        _action: &Value,
        _schedule: Option<&tear_protocol::Schedule>,
    ) -> Result<Did, HostError> {
        self.acts += 1;
        if self.acts == 3 {
            return Err(HostError::assertion(named(
                "ThirdAct",
                "the third act fails",
            )));
        }
        Ok(Did::null())
    }
}

/// Deleting a step shortens `choices()` at the steps after it, so a shrink candidate's recorded
/// position is routinely past the list. That is not a stale token: the candidate clamps, as it did
/// before replay warned about stale choices, and the stale-choice hint is never a second bug.
#[test]
fn a_shrink_candidate_whose_choices_shrank_does_not_report_a_stale_choice() {
    let weights = [ActionWeight::new("skip", 0)];
    let mut host = single::Adapter::new(Growing { acts: 0 });
    let report = run_guided(
        &mut host,
        &GuidedConfig::new()
            .with_test("growing")
            .with_seed(1)
            .with_runs(1)
            .with_action_weights(&weights),
    );
    let failure = report.failure.expect("the third act fails");
    assert_eq!(failure.origin.operator, "assert:ThirdAct");
    assert!(
        report.secondary_failures.is_empty(),
        "{:?}",
        report
            .secondary_failures
            .iter()
            .map(|f| f.origin.operator.clone())
            .collect::<Vec<_>>()
    );
}

/// A frame recorded when the step offered eight choices, at index 5.
fn stale_frame() -> StepFrame {
    StepFrame::new(
        StepPhase::Fuzz,
        ChoiceAtom::new(5, 8, 0),
        PlainTape::default(),
        Vec::new(),
    )
}

fn quiet_driver() -> SystemReply {
    Ok(SystemAnswer::Driver(DriverReply {
        id: 0,
        outcome: DriverReplyOutcome::Plain,
        state: None,
        labels: Vec::new(),
    }))
}

/// A one-host system whose driver offers `choices` and whose host does nothing.
struct SystemChoices {
    choices: Vec<Value>,
}

impl SystemAdapter for SystemChoices {
    fn answer(&mut self, need: SystemNeed) -> SystemReply {
        match need {
            SystemNeed::Open { .. } | SystemNeed::Turn { .. } | SystemNeed::Close { .. } => {
                Ok(SystemAnswer::Host(HostReply::quiet()))
            }
            SystemNeed::Settle { .. } => {
                let mut reply = HostReply::quiet();
                reply.result = Some(json!({}));
                Ok(SystemAnswer::Host(reply))
            }
            SystemNeed::DriverOpen { .. }
            | SystemNeed::DriverReply { .. }
            | SystemNeed::DriverCheck { .. }
            | SystemNeed::DriverClose => quiet_driver(),
            SystemNeed::DriverChoices { .. } => {
                let choices: Vec<Value> = self
                    .choices
                    .iter()
                    .map(|action| json!({ "action": action }))
                    .collect();
                let result = single::raw(&json!({ "choices": choices }));
                Ok(SystemAnswer::Driver(DriverReply {
                    id: 0,
                    outcome: DriverReplyOutcome::Result(result),
                    state: None,
                    labels: Vec::new(),
                }))
            }
            other => panic!("unexpected need {other:?}"),
        }
    }
}

fn three_actions() -> Vec<Value> {
    vec![
        json!({ "app": { "kind": "a" } }),
        json!({ "app": { "kind": "b" } }),
        json!({ "app": { "kind": "c" } }),
    ]
}

fn system_config() -> SystemRunConfig<'static> {
    SystemRunConfig {
        runs: 1,
        seed: 1,
        max_steps: 4,
        test_id: "three".to_owned(),
        ..SystemRunConfig::default()
    }
}

fn one_host() -> SystemConfig {
    SystemConfig::new([("app", vec!["app"])], Vec::<String>::new())
}

#[test]
fn a_system_replay_whose_choice_is_no_longer_offered_fails_with_a_hint() {
    let sys = one_host();
    let rc = system_config();
    let tape = StatefulTape {
        header: StatefulHeader::default(),
        steps: vec![stale_frame()],
    };
    let token = encode_token(1, &Tape::Stateful(tape));
    let mut hosts = SystemChoices {
        choices: three_actions(),
    };
    let report = drive_system(
        replay_system(&sys, &rc, &token).expect("a stateful token"),
        &mut hosts,
    );
    let (origin, failure) = report.failure.expect("the token cannot replay");
    assert_eq!(origin.operator, "error:choices");
    assert!(
        failure.message().contains(
            "the token picks choice 6 at step 1, but choices() offered 3: the test's choices changed since this token was recorded"
        ),
        "{:?}",
        failure.message()
    );
}

#[test]
fn a_system_stale_replay_returns_a_token_that_replays_stale() {
    let sys = one_host();
    let rc = system_config();
    let tape = StatefulTape {
        header: StatefulHeader::default(),
        steps: vec![probe_frame(0, 3), stale_frame()],
    };
    let token = encode_token(1, &Tape::Stateful(tape));
    let mut hosts = SystemChoicesProbe::default();
    let report = drive_system(
        replay_system(&sys, &rc, &token).expect("a stateful token"),
        &mut hosts,
    );
    let (origin, failure) = report.failure.expect("the stale frame fails");
    assert_eq!(origin.operator, "error:choices");
    assert_eq!(failure.step(), Some(1), "{failure:?}");
    assert_eq!(report.steps.len(), 1, "{:?}", report.steps);

    let mut again_hosts = SystemChoicesProbe::default();
    let again = drive_system(
        replay_system(&sys, &rc, &report.token).expect("a stateful token"),
        &mut again_hosts,
    );
    let (origin, failure) = again
        .failure
        .expect("the returned token reproduces the stale failure");
    assert_eq!(origin.operator, "error:choices");
    assert_eq!(failure.step(), Some(1), "{failure:?}");
    assert!(
        failure
            .message()
            .contains("the test's choices changed since this token was recorded"),
        "{:?}",
        failure.message()
    );
}

#[test]
fn shrinking_a_stale_system_token_spends_no_trials_and_returns_a_still_stale_token() {
    let sys = one_host();
    let rc = system_config();
    let tape = StatefulTape {
        header: StatefulHeader::default(),
        steps: vec![probe_frame(0, 3), stale_frame()],
    };
    let token = encode_token(1, &Tape::Stateful(tape));
    let mut hosts = SystemChoicesProbe::default();
    let shrunk = drive_system(
        tear_mbt_core::shrink_system(&sys, &rc, &token).expect("a stateful token"),
        &mut hosts,
    )
    .expect("the stale failure is kept");
    assert_eq!(shrunk.origin.operator, "error:choices");
    assert_eq!(shrunk.shrink_trials, 0, "{shrunk:?}");
    assert_eq!(shrunk.kind.step(), Some(1), "{:?}", shrunk.kind);

    let mut again_hosts = SystemChoicesProbe::default();
    let again = drive_system(
        replay_system(&sys, &rc, &shrunk.replay_token).expect("a stateful token"),
        &mut again_hosts,
    );
    let (origin, failure) = again
        .failure
        .expect("the shrunk token is still stale on replay");
    assert_eq!(origin.operator, "error:choices");
    assert_eq!(failure.step(), Some(1), "{failure:?}");
    assert!(
        failure
            .message()
            .contains("the test's choices changed since this token was recorded"),
        "{:?}",
        failure.message()
    );
}

#[test]
fn a_system_replay_whose_choices_are_now_empty_fails_instead_of_passing() {
    let sys = one_host();
    let rc = system_config();
    let tape = StatefulTape {
        header: StatefulHeader::default(),
        steps: vec![stale_frame()],
    };
    let token = encode_token(1, &Tape::Stateful(tape));
    let mut hosts = SystemChoices {
        choices: Vec::new(),
    };
    let report = drive_system(
        replay_system(&sys, &rc, &token).expect("a stateful token"),
        &mut hosts,
    );
    let (origin, failure) = report.failure.expect("the token cannot replay");
    assert_eq!(origin.operator, "error:choices");
    assert!(
        failure.message().contains("choices() offered 0"),
        "{:?}",
        failure.message()
    );
}

#[test]
fn a_system_stepper_replay_whose_choice_is_no_longer_offered_fails_with_a_hint() {
    let sys = one_host();
    let rc = system_config();
    let mut hosts = SystemChoices {
        choices: three_actions(),
    };
    let mut stepper = SystemStepper::new(&sys, &rc, 1);
    let booted = loop {
        match stepper.next() {
            SystemStepNext::Need(need) => stepper.report(hosts.answer(need)),
            SystemStepNext::Booted(boot) => break boot,
            other => panic!("unexpected {other:?}"),
        }
    };
    assert!(booted.failure.is_none(), "{:?}", booted.failure);
    assert_eq!(booted.choices.len(), 3);
    stepper.send(SystemStepCommand::Step {
        choice: 0,
        frame: Some(stale_frame()),
    });
    let stepped = loop {
        match stepper.next() {
            SystemStepNext::Need(need) => stepper.report(hosts.answer(need)),
            SystemStepNext::Stepped(step) => break step,
            other => panic!("unexpected {other:?}"),
        }
    };
    let failure = stepped.failure.expect("the stale frame fails");
    assert_eq!(failure.origin("three").operator, "error:choices");
    assert!(
        failure.message().contains(
            "the token picks choice 6 at step 1, but choices() offered 3: the test's choices changed since this token was recorded"
        ),
        "{:?}",
        failure.message()
    );
    assert_eq!(stepped.step.failures.len(), 1);
    assert!(
        stepped.step.failures[0].contains("choices() offered 3"),
        "{:?}",
        stepped.step.failures
    );
    stepper.send(SystemStepCommand::Close);
    loop {
        match stepper.next() {
            SystemStepNext::Need(need) => stepper.report(hosts.answer(need)),
            SystemStepNext::Closed => break,
            other => panic!("unexpected {other:?}"),
        }
    }
    let mut again_hosts = SystemChoices {
        choices: three_actions(),
    };
    let again = drive_system(
        replay_system(&sys, &rc, &stepped.replay_token).expect("a stateful token"),
        &mut again_hosts,
    );
    let (origin, failure) = again
        .failure
        .expect("the stepper token reproduces the stale failure");
    assert_eq!(origin.operator, "error:choices");
    assert_eq!(failure.step(), Some(0), "{failure:?}");
}

#[test]
fn a_system_stepper_stale_token_keeps_prior_and_failing_frames() {
    let sys = one_host();
    let rc = system_config();
    let mut hosts = SystemChoicesProbe::default();
    let mut stepper = SystemStepper::new(&sys, &rc, 1);
    let booted = loop {
        match stepper.next() {
            SystemStepNext::Need(need) => stepper.report(hosts.answer(need)),
            SystemStepNext::Booted(boot) => break boot,
            other => panic!("unexpected {other:?}"),
        }
    };
    assert!(booted.failure.is_none(), "{:?}", booted.failure);
    stepper.send(SystemStepCommand::Step {
        choice: 0,
        frame: Some(probe_frame(0, 3)),
    });
    let first = loop {
        match stepper.next() {
            SystemStepNext::Need(need) => stepper.report(hosts.answer(need)),
            SystemStepNext::Stepped(step) => break step,
            other => panic!("unexpected {other:?}"),
        }
    };
    assert!(first.failure.is_none(), "{:?}", first.failure);
    stepper.send(SystemStepCommand::Step {
        choice: 0,
        frame: Some(stale_frame()),
    });
    let stepped = loop {
        match stepper.next() {
            SystemStepNext::Need(need) => stepper.report(hosts.answer(need)),
            SystemStepNext::Stepped(step) => break step,
            other => panic!("unexpected {other:?}"),
        }
    };
    let failure = stepped.failure.expect("the stale frame fails");
    assert_eq!(failure.origin("three").operator, "error:choices");
    assert_eq!(failure.step(), Some(1), "{failure:?}");
    stepper.send(SystemStepCommand::Close);
    loop {
        match stepper.next() {
            SystemStepNext::Need(need) => stepper.report(hosts.answer(need)),
            SystemStepNext::Closed => break,
            other => panic!("unexpected {other:?}"),
        }
    }
    let mut again_hosts = SystemChoicesProbe::default();
    let again = drive_system(
        replay_system(&sys, &rc, &stepped.replay_token).expect("a stateful token"),
        &mut again_hosts,
    );
    let (origin, failure) = again
        .failure
        .expect("the stepper token replays stale at the same step");
    assert_eq!(origin.operator, "error:choices");
    assert_eq!(failure.step(), Some(1), "{failure:?}");
}

#[test]
fn a_stepper_replay_whose_choice_is_no_longer_offered_fails_with_a_hint() {
    let cfg = config();
    let mut host = single::Adapter::new(Three);
    let mut stepper = TestStepper::new(&cfg, 1);
    let booted = loop {
        match stepper.next() {
            StepNext::Need(need) => stepper.report(host.answer(need)),
            StepNext::Booted(boot) => break boot,
            other => panic!("unexpected {other:?}"),
        }
    };
    assert!(booted.failure.is_none(), "{:?}", booted.failure);
    assert_eq!(booted.choices.len(), 3);
    stepper.send(StepCommand::Step {
        choice: 0,
        frame: Some(stale_frame()),
    });
    let stepped = loop {
        match stepper.next() {
            StepNext::Need(need) => stepper.report(host.answer(need)),
            StepNext::Stepped(step) => break step,
            other => panic!("unexpected {other:?}"),
        }
    };
    let failure = stepped.failure.expect("the stale frame fails");
    assert_eq!(failure.origin("three").operator, "error:choices");
    assert!(
        failure.message().contains(
            "the token picks choice 6 at step 1, but choices() offered 3: the test's choices changed since this token was recorded"
        ),
        "{:?}",
        failure.message()
    );
    stepper.send(StepCommand::Close);
    loop {
        match stepper.next() {
            StepNext::Need(need) => stepper.report(host.answer(need)),
            StepNext::Closed => break,
            other => panic!("unexpected {other:?}"),
        }
    }
}

// System choices probe tests: grouped together at the end of this file. A token ends after its
// last recorded step, so replay and shrink candidates must still ask choices there; a choices
// failure at that boundary is the failure the token records, not a pass.

/// A one-host system driver whose choices can fail at a chosen world step, offer an invalid
/// choice there, report a known bug there, or fail once the arm action has run. It can also
/// offer an oversized generated choice first, and settle with a snapshot counting node acts.
#[derive(Default)]
struct SystemChoicesProbe {
    throw_at_world_step: Option<u64>,
    disconnect_at_world_step: Option<u64>,
    invalid_at_world_step: Option<u64>,
    known_bug: bool,
    throw_when_armed: bool,
    act_fails: bool,
    throw_at_world_step_two_with_count_one: bool,
    oversized_first_choices: bool,
    counting_snapshots: bool,
    armed: bool,
    acts: usize,
    driver_choices_calls: usize,
    seen_snapshots: Vec<Value>,
}

impl SystemChoicesProbe {
    fn driver_result(result: &Value) -> SystemReply {
        Ok(SystemAnswer::Driver(DriverReply {
            id: 0,
            outcome: DriverReplyOutcome::Result(single::raw(result)),
            state: None,
            labels: Vec::new(),
        }))
    }
}

impl SystemAdapter for SystemChoicesProbe {
    fn answer(&mut self, need: SystemNeed) -> SystemReply {
        match need {
            SystemNeed::Open { .. } | SystemNeed::Turn { .. } | SystemNeed::Close { .. } => {
                Ok(SystemAnswer::Host(HostReply::quiet()))
            }
            SystemNeed::Act { .. } => {
                self.acts += 1;
                let mut reply = HostReply::quiet();
                reply.result = Some(json!({}));
                Ok(SystemAnswer::Host(reply))
            }
            SystemNeed::Settle { .. } => {
                let mut reply = HostReply::quiet();
                reply.result = Some(if self.counting_snapshots {
                    json!({ "count": self.acts })
                } else {
                    json!({})
                });
                Ok(SystemAnswer::Host(reply))
            }
            SystemNeed::DriverOpen { .. } => {
                self.armed = false;
                self.acts = 0;
                self.driver_choices_calls = 0;
                self.seen_snapshots.clear();
                quiet_driver()
            }
            SystemNeed::DriverReply { .. }
            | SystemNeed::DriverCheck { .. }
            | SystemNeed::DriverClose => quiet_driver(),
            SystemNeed::DriverChoices { world } => {
                self.driver_choices_calls += 1;
                let snapshot: Option<Value> = world
                    .snapshots
                    .get("app")
                    .and_then(|raw| serde_json::from_str(raw.get()).ok());
                if let Some(snapshot) = &snapshot {
                    self.seen_snapshots.push(snapshot.clone());
                }
                if self.disconnect_at_world_step == Some(world.step) {
                    return Err("the driver process exited during choices".to_owned());
                }
                if self.oversized_first_choices {
                    if self.driver_choices_calls == 1 {
                        return Self::driver_result(&json!({
                            "choices": [{
                                "name": "huge",
                                "gen": { "kind": "string", "minLen": 5000, "maxLen": 5000 }
                            }]
                        }));
                    }
                    return Ok(SystemAnswer::Driver(DriverReply {
                        id: 0,
                        outcome: DriverReplyOutcome::Failed(tear_protocol::ReplyError {
                            kind: tear_protocol::ErrorKind::Defect,
                            message: "choices broke after the oversized draw".to_owned(),
                            stack: None,
                            phase: None,
                            failure: None,
                        }),
                        state: None,
                        labels: Vec::new(),
                    }));
                }
                let throws = self.throw_at_world_step == Some(world.step)
                    || (self.throw_when_armed && self.armed)
                    || (self.throw_at_world_step_two_with_count_one
                        && world.step == 2
                        && snapshot == Some(json!({ "count": 1 })));
                if throws {
                    if self.known_bug {
                        return Ok(SystemAnswer::Driver(DriverReply {
                            id: 0,
                            outcome: DriverReplyOutcome::Failed(tear_protocol::ReplyError {
                                kind: tear_protocol::ErrorKind::Assert,
                                message: "known bug boundary-known".to_owned(),
                                stack: None,
                                phase: None,
                                failure: Some(tear_protocol::FailureWire {
                                    name: Some("boundary-known".to_owned()),
                                    message: "known bug boundary-known".to_owned(),
                                    expected: None,
                                    observed: None,
                                    pattern: None,
                                    known_bug: true,
                                    issue: None,
                                }),
                            }),
                            state: None,
                            labels: Vec::new(),
                        }));
                    }
                    return Ok(SystemAnswer::Driver(DriverReply {
                        id: 0,
                        outcome: DriverReplyOutcome::Failed(tear_protocol::ReplyError {
                            kind: tear_protocol::ErrorKind::Defect,
                            message: "choices broke at the boundary".to_owned(),
                            stack: None,
                            phase: None,
                            failure: None,
                        }),
                        state: None,
                        labels: Vec::new(),
                    }));
                }
                if self.invalid_at_world_step == Some(world.step) {
                    return Self::driver_result(
                        &json!({ "choices": [{ "name": "bad", "gen": { "nope": 1 } }] }),
                    );
                }
                let actions: Vec<Value> = if self.throw_when_armed {
                    vec![
                        json!({ "app": { "kind": "ping" } }),
                        json!({ "app": { "kind": "arm" } }),
                    ]
                } else {
                    vec![json!({ "app": { "kind": "ping" } })]
                };
                let choices: Vec<Value> = actions
                    .into_iter()
                    .map(|action| json!({ "action": action }))
                    .collect();
                Self::driver_result(&json!({ "choices": choices }))
            }
            SystemNeed::DriverAct { actions, .. } => {
                if self.act_fails {
                    return Ok(SystemAnswer::Driver(DriverReply {
                        id: 0,
                        outcome: DriverReplyOutcome::Failed(tear_protocol::ReplyError {
                            kind: tear_protocol::ErrorKind::Assert,
                            message: "act failure before step is set".to_owned(),
                            stack: None,
                            failure: Some(FailureWire {
                                name: Some("ActFails".to_owned()),
                                message: "act failure before step is set".to_owned(),
                                expected: None,
                                observed: None,
                                pattern: None,
                                known_bug: false,
                                issue: None,
                            }),
                            phase: None,
                        }),
                        state: None,
                        labels: Vec::new(),
                    }));
                }
                if actions
                    .iter()
                    .any(|action| action == &json!({ "app": { "kind": "arm" } }))
                {
                    self.armed = true;
                }
                let commands = if self.counting_snapshots {
                    vec![json!({
                        "send": {
                            "host": "app",
                            "action": { "kind": "ping" },
                            "id": "app#1"
                        }
                    })]
                } else {
                    Vec::new()
                };
                Self::driver_result(&json!({ "commands": commands }))
            }
            other => panic!("unexpected need {other:?}"),
        }
    }
}

fn probe_frame(choice: u64, among: u64) -> StepFrame {
    StepFrame::new(
        StepPhase::Fuzz,
        ChoiceAtom::new(choice, among, 0),
        PlainTape::default(),
        Vec::new(),
    )
}

fn probe_replay(
    sys: &SystemConfig,
    rc: &SystemRunConfig<'_>,
    token: &str,
    hosts: &mut SystemChoicesProbe,
) -> tear_mbt_core::SystemTrialReport {
    drive_system(
        replay_system(sys, rc, token).expect("a stateful token"),
        hosts,
    )
}

#[test]
fn system_choices_throw_after_last_step_explore_and_replay_fail_the_same_way() {
    let sys = one_host();
    let rc = system_config();
    let mut hosts = SystemChoicesProbe {
        throw_at_world_step: Some(2),
        ..SystemChoicesProbe::default()
    };
    let report = drive_system(tear_mbt_core::explore_system(&sys, &rc), &mut hosts);
    let explored = report
        .failure
        .expect("explore fails in choices after its one step");
    assert_eq!(explored.origin.operator, "error:choices");
    assert_eq!(explored.steps.len(), 1, "{:?}", explored.steps);

    let mut replay_hosts = SystemChoicesProbe {
        throw_at_world_step: Some(2),
        ..SystemChoicesProbe::default()
    };
    let replay = probe_replay(&sys, &rc, &explored.replay_token, &mut replay_hosts);
    let (origin, failure) = replay
        .failure
        .expect("replay of the token fails in choices, not a pass");
    assert_eq!(origin.operator, explored.origin.operator);
    assert_eq!(failure.step(), Some(1), "{failure:?}");
    assert!(
        failure.message().contains("choices broke at the boundary"),
        "{}",
        failure.message()
    );
}

#[test]
fn system_boot_choices_failure_replays_from_empty_token_at_step_zero() {
    let sys = one_host();
    let rc = system_config();
    let tape = StatefulTape {
        header: StatefulHeader::default(),
        steps: Vec::new(),
    };
    let token = encode_token(1, &Tape::Stateful(tape));
    let mut hosts = SystemChoicesProbe {
        throw_at_world_step: Some(1),
        ..SystemChoicesProbe::default()
    };
    let report = probe_replay(&sys, &rc, &token, &mut hosts);
    let (origin, failure) = report
        .failure
        .expect("an empty token still fails when boot choices throw");
    assert_eq!(origin.operator, "error:choices");
    assert_eq!(failure.step(), Some(0), "{failure:?}");
    assert!(
        failure.message().contains("choices broke at the boundary"),
        "{}",
        failure.message()
    );
    assert!(report.steps.is_empty(), "{:?}", report.steps);
}

#[test]
fn system_boundary_invalid_choice_replay_fails_in_choices() {
    let sys = one_host();
    let rc = system_config();
    let tape = StatefulTape {
        header: StatefulHeader::default(),
        steps: vec![probe_frame(0, 1)],
    };
    let token = encode_token(1, &Tape::Stateful(tape));
    let mut hosts = SystemChoicesProbe {
        invalid_at_world_step: Some(2),
        ..SystemChoicesProbe::default()
    };
    let report = probe_replay(&sys, &rc, &token, &mut hosts);
    let (origin, failure) = report
        .failure
        .expect("an invalid choice at the boundary fails, not a pass");
    assert_eq!(origin.operator, "error:choices");
    assert_eq!(failure.step(), Some(1), "{failure:?}");
    assert!(failure.message().contains("bad"), "{}", failure.message());
}

#[test]
fn system_masked_known_bug_choices_at_boundary_counts_once_on_replay() {
    let sys = one_host();
    let rc = system_config();
    let tape = StatefulTape {
        header: StatefulHeader::default(),
        steps: vec![probe_frame(0, 1)],
    };
    let token = encode_token(1, &Tape::Stateful(tape));
    let mut hosts = SystemChoicesProbe {
        throw_at_world_step: Some(2),
        known_bug: true,
        ..SystemChoicesProbe::default()
    };
    let report = probe_replay(&sys, &rc, &token, &mut hosts);
    assert!(report.failure.is_none(), "{:?}", report.failure);
    assert_eq!(report.steps.len(), 1, "{:?}", report.steps);
    let counted: Vec<(&str, usize)> = report
        .masked
        .iter()
        .map(|(name, count)| (name.as_ref(), *count))
        .collect();
    assert_eq!(counted, [("boundary-known", 1)]);
}

#[test]
fn system_shrink_candidate_keeps_a_boundary_choices_failure() {
    let sys = one_host();
    let rc = system_config();
    let tape = StatefulTape {
        header: StatefulHeader::default(),
        steps: vec![probe_frame(0, 2), probe_frame(1, 2), probe_frame(0, 2)],
    };
    let token = encode_token(1, &Tape::Stateful(tape));
    let mut hosts = SystemChoicesProbe {
        throw_when_armed: true,
        ..SystemChoicesProbe::default()
    };
    let shrunk = drive_system(
        tear_mbt_core::shrink_system(&sys, &rc, &token).expect("a stateful token"),
        &mut hosts,
    );
    let failure = shrunk.expect("the boundary choices failure shrinks, not vanishes");
    assert_eq!(failure.origin.operator, "error:choices");
    let tags: Vec<&str> = failure.steps.iter().map(|s| s.tag.as_str()).collect();
    assert_eq!(tags, ["app/arm"], "{:?}", failure.steps);
}

#[test]
fn a_system_stepper_fallback_step_keeps_its_failure_message() {
    let sys = one_host();
    let rc = system_config();
    let mut hosts = SystemChoicesProbe {
        act_fails: true,
        ..SystemChoicesProbe::default()
    };
    let mut stepper = SystemStepper::new(&sys, &rc, 1);
    let booted = loop {
        match stepper.next() {
            SystemStepNext::Need(need) => stepper.report(hosts.answer(need)),
            SystemStepNext::Booted(boot) => break boot,
            other => panic!("unexpected {other:?}"),
        }
    };
    assert!(booted.failure.is_none(), "{:?}", booted.failure);
    stepper.send(SystemStepCommand::Step {
        choice: 0,
        frame: None,
    });
    let stepped = loop {
        match stepper.next() {
            SystemStepNext::Need(need) => stepper.report(hosts.answer(need)),
            SystemStepNext::Stepped(step) => break step,
            other => panic!("unexpected {other:?}"),
        }
    };
    let failure = stepped.failure.expect("the driver act fails");
    assert!(
        failure.message().contains("act failure before step is set"),
        "{:?}",
        failure.message()
    );
    assert_eq!(
        stepped.step.failures,
        vec![failure.message()],
        "the fallback step keeps the failure message"
    );
    stepper.send(SystemStepCommand::Close);
    loop {
        match stepper.next() {
            SystemStepNext::Need(need) => stepper.report(hosts.answer(need)),
            SystemStepNext::Closed => break,
            other => panic!("unexpected {other:?}"),
        }
    }

    let mut replay_hosts = SystemChoicesProbe {
        act_fails: true,
        ..SystemChoicesProbe::default()
    };
    let replay = drive_system(
        replay_system(&sys, &rc, &stepped.replay_token).expect("a stateful token"),
        &mut replay_hosts,
    );
    assert!(
        replay.failure.is_some(),
        "the stepper token replays the act failure"
    );
    assert_eq!(
        replay.steps[0].failures, stepped.step.failures,
        "replay and stepper report the same failures"
    );
}

#[test]
fn a_system_replay_whose_only_frame_draw_is_exhausted_passes_without_probing_choices() {
    let sys = one_host();
    let rc = system_config();
    let tape = StatefulTape {
        header: StatefulHeader::default(),
        steps: vec![probe_frame(0, 1)],
    };
    let token = encode_token(1, &Tape::Stateful(tape));
    let mut hosts = SystemChoicesProbe {
        oversized_first_choices: true,
        ..SystemChoicesProbe::default()
    };
    let report = probe_replay(&sys, &rc, &token, &mut hosts);
    assert!(report.failure.is_none(), "{:?}", report.failure);
    assert!(report.steps.is_empty(), "{:?}", report.steps);
    assert_eq!(hosts.driver_choices_calls, 1);
}

#[test]
fn a_system_boundary_probe_sees_the_post_step_settled_snapshot() {
    let sys = one_host();
    let rc = system_config();
    let tape = StatefulTape {
        header: StatefulHeader::default(),
        steps: vec![probe_frame(0, 1)],
    };
    let token = encode_token(1, &Tape::Stateful(tape));
    let mut hosts = SystemChoicesProbe {
        counting_snapshots: true,
        throw_at_world_step_two_with_count_one: true,
        ..SystemChoicesProbe::default()
    };
    let report = probe_replay(&sys, &rc, &token, &mut hosts);
    let (origin, failure) = report
        .failure
        .expect("the boundary choices call fails on the post-step snapshot");
    assert_eq!(origin.operator, "error:choices");
    assert_eq!(failure.step(), Some(1), "{failure:?}");
    assert_eq!(
        hosts.seen_snapshots,
        vec![json!({ "count": 0 }), json!({ "count": 1 })]
    );
}

#[test]
fn system_driver_disconnect_at_the_boundary_probe_fails_at_the_recorded_step_count() {
    let sys = one_host();
    let rc = system_config();
    let mut hosts = SystemChoicesProbe {
        disconnect_at_world_step: Some(2),
        ..SystemChoicesProbe::default()
    };
    let report = drive_system(tear_mbt_core::explore_system(&sys, &rc), &mut hosts);
    let explored = report
        .failure
        .expect("explore fails when the driver disconnects after its one step");
    assert_eq!(explored.origin.operator, "error:choices");
    assert_eq!(explored.steps.len(), 1, "{:?}", explored.steps);
    assert_eq!(explored.kind.step(), Some(1), "{:?}", explored.kind);

    let mut replay_hosts = SystemChoicesProbe {
        disconnect_at_world_step: Some(2),
        ..SystemChoicesProbe::default()
    };
    let replay = probe_replay(&sys, &rc, &explored.replay_token, &mut replay_hosts);
    let (origin, failure) = replay
        .failure
        .expect("replay fails when the driver disconnects at the boundary, not a pass");
    assert_eq!(origin.operator, explored.origin.operator);
    assert_eq!(failure.step(), Some(1), "{failure:?}");
    assert_eq!(replay.steps.len(), 1, "{:?}", replay.steps);
    assert!(
        failure.message().contains("the driver link broke"),
        "{}",
        failure.message()
    );
}

#[test]
fn system_driver_disconnect_at_the_boot_choices_fails_at_step_zero() {
    let sys = one_host();
    let rc = system_config();
    let tape = StatefulTape {
        header: StatefulHeader::default(),
        steps: Vec::new(),
    };
    let token = encode_token(1, &Tape::Stateful(tape));
    let mut hosts = SystemChoicesProbe {
        disconnect_at_world_step: Some(1),
        ..SystemChoicesProbe::default()
    };
    let report = probe_replay(&sys, &rc, &token, &mut hosts);
    let (origin, failure) = report
        .failure
        .expect("an empty token still fails when the driver disconnects at boot choices");
    assert_eq!(origin.operator, "error:choices");
    assert_eq!(failure.step(), Some(0), "{failure:?}");
    assert!(
        failure.message().contains("the driver link broke"),
        "{}",
        failure.message()
    );
    assert!(report.steps.is_empty(), "{:?}", report.steps);
}
