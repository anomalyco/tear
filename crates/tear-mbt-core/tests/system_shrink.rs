//! The system shrinker's fast passes: coarse step deletion with delta debugging, and stream
//! shrinking that drops every deviation in one trial when the failure is no race.

use serde_json::{json, Value};
use tear_mbt_core::schedule::ScheduleSpec;
use tear_mbt_core::system::{
    drive_system, shrink_streams, shrink_system, HostReply, Links, SystemAdapter, SystemAnswer,
    SystemConfig, SystemNeed, SystemReply, SystemRunConfig,
};
use tear_mbt_core::tape::{encode_token, StatefulTape, StepFrame, StepPhase};
use tear_mbt_core::{ReplayDecision, SystemFailure};
use tear_pbt_core::shrink::{ready, ShrinkConfig};
use tear_pbt_core::{ChoiceAtom, PlainTape};
use tear_protocol::{DriverReply, DriverReplyOutcome, FailureWire};

fn raw(value: &Value) -> Box<serde_json::value::RawValue> {
    serde_json::value::to_raw_value(value).expect("a JSON value")
}

fn quiet_driver() -> SystemReply {
    Ok(SystemAnswer::Driver(DriverReply {
        id: 0,
        outcome: DriverReplyOutcome::Plain,
        state: None,
        labels: Vec::new(),
    }))
}

fn quiet_host() -> SystemReply {
    Ok(SystemAnswer::Host(HostReply::quiet()))
}

fn actions() -> Vec<Value> {
    vec![
        json!({ "a": { "kind": "arm" } }),
        json!({ "b": { "kind": "fire" } }),
        json!({ "a": { "kind": "ping" } }),
        json!({ "b": { "kind": "ping" } }),
        json!({ "a": { "kind": "pong" } }),
    ]
}

/// `a/arm` then `b/fire` breaks b; every other action changes nothing.
#[derive(Default)]
struct Armed {
    armed: bool,
    broken: bool,
    trials: usize,
    sends: u32,
    closed: bool,
}

impl SystemAdapter for Armed {
    fn answer(&mut self, need: SystemNeed) -> SystemReply {
        match need {
            SystemNeed::Open { host, .. } => {
                if host == "a" {
                    self.trials += 1;
                    self.armed = false;
                    self.broken = false;
                    self.closed = false;
                }
                quiet_host()
            }
            SystemNeed::Act { node, action, .. } => {
                let mut r = HostReply::quiet();
                match (node.as_str(), action["kind"].as_str()) {
                    ("a", Some("arm")) => self.armed = true,
                    ("b", Some("fire")) if self.armed => self.broken = true,
                    _ => {}
                }
                r.result = Some(json!({}));
                Ok(SystemAnswer::Host(r))
            }
            SystemNeed::Turn { .. } => quiet_host(),
            SystemNeed::Settle { node, .. } => {
                let mut r = HostReply::quiet();
                r.result = Some(if node == "b" {
                    json!({ "broken": self.broken })
                } else {
                    json!({})
                });
                Ok(SystemAnswer::Host(r))
            }
            SystemNeed::Close { .. } => {
                self.closed = true;
                quiet_host()
            }
            SystemNeed::DriverOpen { .. } => quiet_driver(),
            SystemNeed::DriverChoices { .. } => {
                let choices: Vec<Value> = actions()
                    .into_iter()
                    .map(|a| json!({ "action": a }))
                    .collect();
                Ok(SystemAnswer::Driver(DriverReply {
                    id: 0,
                    outcome: DriverReplyOutcome::Result(raw(&json!({ "choices": choices }))),
                    state: None,
                    labels: Vec::new(),
                }))
            }
            SystemNeed::DriverAct { actions, .. } => {
                let mut commands = Vec::new();
                for action in actions {
                    let Some(route) = action.as_object().and_then(|o| o.keys().next()) else {
                        continue;
                    };
                    self.sends += 1;
                    commands.push(json!({
                        "send": {
                            "host": route,
                            "action": action[route],
                            "id": format!("{route}#{}", self.sends),
                        }
                    }));
                }
                Ok(SystemAnswer::Driver(DriverReply {
                    id: 0,
                    outcome: DriverReplyOutcome::Result(raw(&json!({ "commands": commands }))),
                    state: None,
                    labels: Vec::new(),
                }))
            }
            SystemNeed::DriverReply { .. } => quiet_driver(),
            SystemNeed::DriverCheck { world } => {
                let broken = world
                    .snapshots
                    .get("b")
                    .and_then(|raw| serde_json::from_str::<Value>(raw.get()).ok())
                    .is_some_and(|v| v["broken"] == json!(true));
                if broken {
                    let failure = FailureWire {
                        name: Some("broken-agrees".to_owned()),
                        message: "true != false".to_owned(),
                        expected: Some(raw(&json!({ "broken": false }))),
                        observed: Some(raw(&json!({ "broken": true }))),
                        pattern: None,
                        known_bug: false,
                        issue: None,
                    };
                    Ok(SystemAnswer::Driver(DriverReply {
                        id: 0,
                        outcome: DriverReplyOutcome::Failed(tear_protocol::ReplyError {
                            kind: tear_protocol::ErrorKind::Assert,
                            message: "broken-agrees: true != false".to_owned(),
                            stack: None,
                            failure: Some(failure),
                            phase: None,
                        }),
                        state: None,
                        labels: Vec::new(),
                    }))
                } else {
                    quiet_driver()
                }
            }
            SystemNeed::DriverClose => quiet_driver(),
            other => panic!("unexpected need {other:?}"),
        }
    }
}

fn system() -> SystemConfig {
    SystemConfig::new([("a", vec!["a"]), ("b", vec!["b"])], Vec::<String>::new())
        .links(Links::default().allow("a", ["b"]))
}

fn config() -> SystemRunConfig<'static> {
    SystemRunConfig {
        runs: 1,
        seed: 1,
        max_steps: 3,
        schedule: ScheduleSpec::default(),
        shrink: ShrinkConfig {
            max_trials: 100,
            max_stalls: 40,
        },
        test_id: "armed".to_owned(),
        ..SystemRunConfig::default()
    }
}

fn frame(index: usize) -> StepFrame {
    StepFrame::new(
        StepPhase::Fuzz,
        ChoiceAtom::new(index as u64, 5, 0),
        PlainTape::default(),
        Vec::new(),
    )
}

fn noisy_token() -> String {
    let steps = (0..40)
        .map(|i| {
            let choice = match i {
                5 => 0,
                39 => 1,
                _ => 2 + (i * 7 + i / 3) % 3,
            };
            frame(choice)
        })
        .collect();
    encode_token(
        1,
        &tear_mbt_core::tape::Tape::Stateful(StatefulTape {
            header: Default::default(),
            steps,
        }),
    )
}

#[test]
fn a_forty_step_failure_needing_two_steps_shrinks_in_few_trials() {
    let token = noisy_token();
    let mut hosts = Armed::default();
    let shrunk: Option<SystemFailure> = drive_system(
        shrink_system(&system(), &config(), &token).expect("a token"),
        &mut hosts,
    );
    let f = shrunk.expect("arm then fire breaks b");
    assert_eq!(f.unshrunk_steps, 40);
    let tags: Vec<&str> = f.steps.iter().map(|s| s.tag.as_str()).collect();
    assert_eq!(tags, ["a/arm", "b/fire"]);
    assert_eq!(f.origin.operator, "assert:broken-agrees@/broken");
    assert!(
        f.shrink_trials <= 20,
        "{} shrink trials to two steps",
        f.shrink_trials
    );
    assert!(hosts.closed, "the trial closes its hosts");
    assert!(
        hosts.trials <= 1 + f.shrink_trials,
        "{} trials for {} shrink trials",
        hosts.trials,
        f.shrink_trials
    );
}

fn d(at: u32, pick: u32) -> ReplayDecision {
    ReplayDecision {
        at,
        pick,
        among: None,
        nth: None,
    }
}

fn with_stream(mut f: StepFrame, name: &str, list: Vec<ReplayDecision>) -> StepFrame {
    f.set_stream(name, list);
    f
}

fn twelve_deviations() -> StatefulTape {
    StatefulTape {
        header: Default::default(),
        steps: vec![
            with_stream(frame(0), "switch", vec![d(0, 0), d(2, 2)]),
            with_stream(frame(1), "switch", vec![d(0, 1), d(1, 1), d(4, 1)]),
            with_stream(frame(2), "runtime:server", vec![d(0, 1)]),
            with_stream(frame(3), "platform:tui", vec![d(0, 1), d(3, 1)]),
        ],
    }
}

fn deviations(t: &StatefulTape) -> usize {
    t.steps
        .iter()
        .flat_map(|f| &f.streams)
        .map(|s| s.decisions.len())
        .sum()
}

#[test]
fn a_failure_that_is_no_race_drops_every_deviation_in_one_trial() {
    let tape = twelve_deviations();
    assert_eq!(deviations(&tape), 8);
    let (best, (), trials) = ready(shrink_streams(
        tape,
        (),
        100,
        async |cand: &StatefulTape| Some((cand.clone(), ())),
    ));
    assert_eq!(deviations(&best), 0, "{:?}", best);
    assert_eq!(trials, 1, "the all-streams candidate is enough");
}

#[test]
fn the_one_deviation_a_failure_needs_survives_the_shrink() {
    let needed = d(2, 2);
    let (best, (), trials) = ready(shrink_streams(
        twelve_deviations(),
        (),
        100,
        async |cand: &StatefulTape| {
            let has = cand
                .steps
                .first()
                .is_some_and(|f| f.stream("switch").contains(&needed));
            has.then(|| (cand.clone(), ()))
        },
    ));
    assert_eq!(deviations(&best), 1, "{:?}", best);
    assert_eq!(best.steps[0].stream("switch"), [needed]);
    assert!(trials > 1);
}

#[test]
fn a_truncating_candidate_stops_the_pass_without_phantom_trials() {
    let tape = StatefulTape {
        header: Default::default(),
        steps: (0..4)
            .map(|i| with_stream(frame(i), "switch", vec![d(i as u32, 1)]))
            .collect(),
    };
    let engine_runs = std::cell::Cell::new(0usize);
    let (best, (), trials) = ready(shrink_streams(
        tape,
        (),
        100,
        async |cand: &StatefulTape| {
            let n = engine_runs.get() + 1;
            engine_runs.set(n);
            match n {
                1 | 2 => None,
                3 => {
                    let mut effective = cand.clone();
                    effective.steps.pop();
                    Some((effective, ()))
                }
                _ => None,
            }
        },
    ));
    assert_eq!(
        trials,
        engine_runs.get(),
        "{trials} trials for {} engine runs",
        engine_runs.get()
    );
    assert_eq!(best.steps.len(), 3, "the truncating candidate was kept");
}
