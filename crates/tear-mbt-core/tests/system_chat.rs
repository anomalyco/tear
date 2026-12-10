//! A chat system (TUI, server, fake LLM) with planted cross-node races: found by the driver,
//! replayed ten times from one token, shrunk to the one switch decision it needs, and passing
//! when fixed.

#[path = "support/chat.rs"]
mod chat;

use chat::{Chat, ABORT_BEFORE_PROMPT, RESPONSE_CLOBBERS_SSE};
use tear_mbt_core::schedule::ScheduleSpec;
use tear_mbt_core::system::{
    drive_system, explore_system, replay_system, StepCommand, StepNext, SystemAdapter,
    SystemFailure, SystemFailureKind, SystemRunConfig, SystemStepper,
};

fn config(bug: Option<&str>, runs: usize, seed: u64) -> SystemRunConfig<'static> {
    SystemRunConfig {
        runs,
        seed,
        max_steps: 8,
        schedule: ScheduleSpec::parse("pct").unwrap(),
        bug: bug.map(str::to_owned),
        test_id: "chat".to_owned(),
        ..SystemRunConfig::default()
    }
}

fn explore(bug: Option<&str>, runs: usize, seed: u64, holds: bool) -> tear_mbt_core::SystemReport {
    let rc = config(bug, runs, seed);
    drive_system(
        explore_system(&chat::system(), &rc),
        &mut Chat::new(bug, holds),
    )
}

fn replays_ten_times(bug: Option<&str>, seed: u64, holds: bool, f: &SystemFailure) {
    let sys = chat::system();
    let rc = config(bug, 1, seed);
    for i in 0..10 {
        let run = replay_system(&sys, &rc, &f.replay_token).expect("token");
        let rep = drive_system(run, &mut Chat::new(bug, holds));
        let (origin, _) = rep.failure.unwrap_or_else(|| panic!("replay {i} passed"));
        assert_eq!(origin, f.origin, "replay {i}");
        assert_eq!(
            rep.token, f.replay_token,
            "replay {i} made a different tape"
        );
    }
}

fn describe(f: &SystemFailure) -> String {
    let steps: Vec<String> = f.steps.iter().map(|s| s.tag.clone()).collect();
    format!(
        "origin {:?}, steps {:?}, deviations {:?} (unshrunk {} steps, {} shrink trials)",
        f.origin.operator,
        steps,
        f.deviations(),
        f.unshrunk_steps,
        f.shrink_trials
    )
}

#[test]
fn response_clobbers_sse_is_found_replayed_and_shrunk_to_one_delivery_decision() {
    let report = explore(Some(RESPONSE_CLOBBERS_SSE), 200, 1, false);
    let f = report
        .failure
        .expect("the planted race is found within 200 runs");
    eprintln!(
        "found in run {} of {}: {}",
        f.run_index + 1,
        report.runs_executed,
        describe(&f)
    );
    assert!(
        matches!(&f.kind, SystemFailureKind::Assert { name, .. } if name == "busy-agrees"),
        "{:?}",
        f.kind
    );
    assert_eq!(f.origin.operator, "assert:busy-agrees@/busy");
    assert!(f.steps.len() <= 5, "{}", describe(&f));
    assert_eq!(f.steps.last().unwrap().tag, "env/release");
    let devs = f.deviations();
    assert_eq!(devs.get("switch"), Some(&1), "{}", describe(&f));
    assert_eq!(
        devs.values().sum::<usize>(),
        1,
        "only the delivery decision is left: {}",
        describe(&f)
    );
    assert!(
        f.steps.last().unwrap().state.is_some(),
        "the driver's state is recorded"
    );
    assert!(
        f.steps.last().unwrap().snapshot.is_some(),
        "the failing step keeps its snapshot"
    );
    replays_ten_times(Some(RESPONSE_CLOBBERS_SSE), 1, false, &f);

    let fixed = explore(None, 100, 1, false);
    assert!(
        fixed.failure.is_none(),
        "{}",
        describe(fixed.failure.as_ref().unwrap())
    );
    assert_eq!(fixed.runs_executed, 100);
}

#[test]
fn abort_before_prompt_is_found_with_hold_and_release_and_shrunk() {
    let report = explore(Some(ABORT_BEFORE_PROMPT), 500, 7, true);
    let f = report
        .failure
        .expect("the planted race is found within 500 runs");
    eprintln!(
        "found in run {} of {}: {}",
        f.run_index + 1,
        report.runs_executed,
        describe(&f)
    );
    let tags: Vec<&str> = f.steps.iter().map(|s| s.tag.as_str()).collect();
    assert_eq!(
        tags,
        ["env/hold", "tui/type", "tui/esc", "env/release"],
        "{}",
        describe(&f)
    );
    let devs = f.deviations();
    assert_eq!(devs.get("switch"), Some(&1), "{}", describe(&f));
    assert_eq!(devs.values().sum::<usize>(), 1, "{}", describe(&f));
    replays_ten_times(Some(ABORT_BEFORE_PROMPT), 7, true, &f);

    let fixed = explore(None, 100, 7, true);
    assert!(
        fixed.failure.is_none(),
        "{}",
        describe(fixed.failure.as_ref().unwrap())
    );
}

#[test]
fn the_driver_sees_the_deliveries_of_boot_and_every_step() {
    let sys = chat::system();
    let rc = config(None, 1, 1);
    let mut stepper = SystemStepper::new(&sys, &rc, 1);
    let mut chat = Chat::new(None, false);
    loop {
        match stepper.next() {
            StepNext::Need(need) => stepper.report(chat.answer(need)),
            StepNext::Booted(boot) => {
                assert!(boot.failure.is_none(), "{:?}", boot.failure);
                break;
            }
            other => panic!("unexpected {other:?}"),
        }
    }
    let boot = chat
        .worlds
        .iter()
        .find(|w| w.step == 0)
        .expect("the boot check's world");
    assert!(
        boot.deliveries
            .iter()
            .any(|d| d.label == "tui>server:request GET /event"),
        "the boot check sees the TUI's SSE request: {:?}",
        boot.deliveries
    );
    chat.worlds.clear();
    stepper.send(StepCommand::Step {
        choice: 0,
        frame: None,
    });
    loop {
        match stepper.next() {
            StepNext::Need(need) => stepper.report(chat.answer(need)),
            StepNext::Stepped(step) => {
                assert!(step.failure.is_none(), "{:?}", step.failure);
                break;
            }
            other => panic!("unexpected {other:?}"),
        }
    }
    let world = chat
        .worlds
        .iter()
        .rev()
        .find(|w| w.step == 1)
        .expect("the step's world");
    assert!(
        world
            .deliveries
            .iter()
            .any(|d| d.label == "tui>server:request POST /session/*/message"),
        "the step sees its request delivery: {:?}",
        world.deliveries
    );
    for d in &world.deliveries {
        let payload: serde_json::Value = serde_json::from_str(d.payload.get()).expect("payload");
        assert_eq!(payload["kind"], d.kind);
        assert!(d.t_ns >= 1_767_225_600_000_000_000);
    }
}

#[test]
fn a_passing_step_keeps_the_events_it_emitted() {
    let sys = chat::system();
    let rc = config(None, 1, 1);
    let mut stepper = SystemStepper::new(&sys, &rc, 1);
    let mut chat = Chat::new(None, false);
    let booted = loop {
        match stepper.next() {
            StepNext::Need(need) => stepper.report(chat.answer(need)),
            StepNext::Booted(boot) => break boot,
            other => panic!("unexpected {other:?}"),
        }
    };
    assert!(booted.failure.is_none(), "{:?}", booted.failure);
    stepper.send(StepCommand::Step {
        choice: 0,
        frame: None,
    });
    let stepped = loop {
        match stepper.next() {
            StepNext::Need(need) => stepper.report(chat.answer(need)),
            StepNext::Stepped(step) => break step,
            other => panic!("unexpected {other:?}"),
        }
    };
    assert!(stepped.failure.is_none(), "{:?}", stepped.failure);
    assert_eq!(stepped.step.tag, "tui/type");
    assert!(
        stepped
            .step
            .events
            .iter()
            .any(|event| event.name == "submitted"),
        "the passing step keeps the tui's event: {:?}",
        stepped.step.events
    );
}
