//! Database gates: a host reports the order its statements reached the database in; the engine
//! records that stream, replays it and shrinks away every deviation it does not need.
//!
//! The fake host is a database client with two streams: its runtime tasks and its statements.
//! Only the database order fails the test, so a replay must carry the database deviation and
//! nothing else.

use serde_json::json;
use std::collections::BTreeMap;
use tear_mbt_core::run::{
    Acted, Checked, ChoicesReply, HostAdapter, HostCaps, HostError, Idle, Need, Opened, Reply,
    RoundReply, StreamLogs,
};
use tear_mbt_core::schedule::{ScheduleLog, ScheduleStrategy};
use tear_mbt_core::tape::{
    decode_token, encode_token, StatefulTape, StepFrame, StepPhase, Tape, DB_STREAM, HOST_STREAM,
};
use tear_mbt_core::test::TestInfo;
use tear_mbt_core::{
    replay_guided, run_guided, shrink_token, ChoiceWire, FailureWire, GuidedConfig, ReplayDecision,
};
use tear_pbt_core::{ChoiceAtom, PlainTape};
use tear_protocol::{
    ErrorKind, Event, Schedule, ScheduleDecision, StepScheduler, StepSchedulerOptions, Task,
};

const BUG: &str = "db-order";

/// A host whose database picks the second statement when its database schedule says so.
#[derive(Default)]
struct DbHost {
    /// The planted bug is on.
    bug: bool,
    /// A database choice point ran the second statement.
    deviated: bool,
    replayed_db: usize,
    closed: bool,
}

impl DbHost {
    fn tasks() -> [Task; 2] {
        [
            Task::new("1").labeled("c1: UPDATE accounts"),
            Task::new("2").labeled("c2: UPDATE accounts"),
        ]
    }

    fn runtime_tasks() -> [Task; 2] {
        [
            Task::new("1").labeled("log"),
            Task::new("2").labeled("flush"),
        ]
    }

    fn pick(schedule: Option<&Schedule>, tasks: &[Task]) -> (usize, ScheduleLog) {
        let mut sched = StepScheduler::new(StepSchedulerOptions::default());
        sched.begin(schedule.cloned());
        let pick = sched.pick(tasks);
        (pick, sched.log())
    }
}

impl HostAdapter for DbHost {
    fn answer(&mut self, need: Need) -> Reply {
        match need {
            Need::Describe => Reply::Described(Ok(vec![TestInfo {
                id: "db".to_owned(),
                description: None,
                max_steps: Some(3),
                bug: Some(BUG.to_owned()),
                services: None,
                hosts: vec!["app".to_owned()],
                concurrency: None,
                allow_pending: None,
                processes: None,
                cover: None,
            }])),
            Need::Open { bug, .. } => {
                self.bug = bug.as_deref() == Some(BUG);
                self.deviated = false;
                self.replayed_db = 0;
                self.closed = false;
                Reply::Opened(Ok(Opened {
                    caps: HostCaps { schedules: true },
                    ..Opened::default()
                }))
            }
            Need::Choices { .. } => Reply::Choices(Ok(ChoicesReply {
                choices: vec![ChoiceWire::Exact {
                    weight: None,
                    action: serde_json::value::to_raw_value(&json!({ "kind": "query" })).unwrap(),
                }],
                ..ChoicesReply::default()
            })),
            Need::Act { schedules, .. } => {
                let (runtime_pick, runtime_log) =
                    Self::pick(schedules.runtime.as_ref(), &Self::runtime_tasks());
                if matches!(schedules.db, Some(Schedule::Replay { .. })) {
                    self.replayed_db += 1;
                }
                let (db_pick, db_log) = Self::pick(schedules.db.as_ref(), &Self::tasks());
                if db_pick == 1 {
                    self.deviated = true;
                }
                Reply::Acted(Ok(Acted {
                    result: json!({
                        "runtime": if runtime_pick == 1 { "flush" } else { "log" },
                        "statement": DbHost::tasks()[db_pick].label.clone(),
                    }),
                    commands: Vec::new(),
                    state: None,
                    events: Vec::new(),
                    log: Some(StreamLogs {
                        runtime: Some(runtime_log),
                        db: Some(db_log),
                    }),
                }))
            }
            Need::Round { .. } => Reply::Rounded(Ok(RoundReply {
                results: Vec::new(),
                commands: Vec::new(),
                state: None,
                events: Vec::new(),
                log: None,
            })),
            Need::ServiceReply { .. } => Reply::ServiceReplied(Ok(())),
            Need::Advance { .. } => Reply::Advanced(Ok(Idle::default())),
            Need::Turn { .. } => Reply::Turned(Ok(Idle::default())),
            Need::Settle => Reply::Settled(Ok(Idle {
                snapshot: Some(json!({})),
                ..Idle::default()
            })),
            Need::Reply { .. } => Reply::Replied(Ok(Idle::default())),
            Need::Check { .. } => {
                let failures = if self.bug && self.deviated {
                    vec![FailureWire {
                        name: Some("db-order".to_owned()),
                        message: "the second statement reached the database first".to_owned(),
                        expected: None,
                        observed: None,
                        pattern: None,
                        known_bug: false,
                        issue: None,
                    }]
                } else {
                    Vec::new()
                };
                Reply::Checked(Ok(Checked {
                    failures,
                    ..Checked::default()
                }))
            }
            Need::Close => {
                self.closed = true;
                Reply::Done(Ok(()))
            }
        }
    }
}

/// A host that orders one statement, then never reaches quiet: its settle reports the blocked
/// statement as a no-quiet host error, with an event.
#[derive(Default)]
struct StuckHost {
    acted: bool,
    replayed_db: usize,
    /// Fails the act itself, as a host does when the action waits on a blocked statement.
    fail_in_act: bool,
}

impl HostAdapter for StuckHost {
    fn answer(&mut self, need: Need) -> Reply {
        match need {
            Need::Describe => Reply::Described(Ok(vec![TestInfo {
                id: "stuck".to_owned(),
                description: None,
                max_steps: Some(2),
                bug: None,
                services: None,
                hosts: vec!["app".to_owned()],
                concurrency: None,
                allow_pending: None,
                processes: None,
                cover: None,
            }])),
            Need::Open { .. } => {
                self.acted = false;
                self.replayed_db = 0;
                Reply::Opened(Ok(Opened {
                    caps: HostCaps { schedules: true },
                    ..Opened::default()
                }))
            }
            Need::Choices { .. } => Reply::Choices(Ok(ChoicesReply {
                choices: vec![ChoiceWire::Exact {
                    weight: None,
                    action: serde_json::value::to_raw_value(&json!({ "kind": "query" })).unwrap(),
                }],
                ..ChoicesReply::default()
            })),
            Need::Act { schedules, .. } => {
                let pick = match &schedules.db {
                    Some(Schedule::Replay { replay, .. }) => {
                        self.replayed_db += 1;
                        replay.first().map_or(0, |d| d.pick)
                    }
                    _ => 1,
                };
                self.acted = true;
                let log = StreamLogs {
                    runtime: None,
                    db: Some(ScheduleLog {
                        decisions: vec![ScheduleDecision {
                            pick,
                            runnable: vec!["1".to_owned(), "2".to_owned()],
                        }],
                        labels: BTreeMap::from([
                            ("1".to_owned(), "c1: UPDATE accounts".to_owned()),
                            ("2".to_owned(), "c2: UPDATE accounts".to_owned()),
                        ]),
                        forced: 0,
                    }),
                };
                if self.fail_in_act {
                    return Reply::Acted(Err(HostError::other(
                        "the app didn't go quiet: c1: UPDATE accounts waits on a lock",
                    )
                    .with_kind(Some(ErrorKind::NoQuiet))
                    .with_log(Some(log))));
                }
                Reply::Acted(Ok(Acted {
                    result: json!({ "ok": true, "pick": pick }),
                    commands: Vec::new(),
                    state: None,
                    events: Vec::new(),
                    log: Some(log),
                }))
            }
            Need::Round { .. } => Reply::Rounded(Ok(RoundReply {
                results: Vec::new(),
                commands: Vec::new(),
                state: None,
                events: Vec::new(),
                log: None,
            })),
            Need::ServiceReply { .. } => Reply::ServiceReplied(Ok(())),
            Need::Advance { .. } => Reply::Advanced(Ok(Idle::default())),
            Need::Turn { .. } => Reply::Turned(Ok(Idle::default())),
            Need::Settle => {
                if self.acted {
                    Reply::Settled(Err(HostError::other(
                        "the app didn't go quiet: c1: UPDATE accounts waits on a lock",
                    )
                    .with_kind(Some(ErrorKind::NoQuiet))
                    .with_events(vec![Event {
                        node: "app".to_owned(),
                        name: "db.wait".to_owned(),
                        t_ns: 0,
                        data: None,
                    }])))
                } else {
                    Reply::Settled(Ok(Idle {
                        snapshot: Some(json!({})),
                        ..Idle::default()
                    }))
                }
            }
            Need::Reply { .. } => Reply::Replied(Ok(Idle::default())),
            Need::Check { .. } => Reply::Checked(Ok(Checked::default())),
            Need::Close => Reply::Done(Ok(())),
        }
    }
}

fn stuck_config() -> GuidedConfig<'static> {
    GuidedConfig::new()
        .with_test("stuck")
        .with_seed(1)
        .with_runs(1)
}

fn config() -> GuidedConfig<'static> {
    GuidedConfig::new()
        .with_test("db")
        .with_seed(6)
        .with_runs(40)
        .with_max_steps(3)
        .with_bug(Some(BUG.to_owned()))
        .with_schedule(ScheduleStrategy::random())
}

fn deviations(tape: &StatefulTape, stream: &str) -> usize {
    tape.steps.iter().map(|f| f.stream(stream).len()).sum()
}

fn dev(at: u32, pick: u32) -> ReplayDecision {
    ReplayDecision {
        at,
        pick,
        among: None,
        nth: None,
    }
}

fn frame(streams: &[(&str, Vec<ReplayDecision>)]) -> StepFrame {
    let mut frame = StepFrame::new(
        StepPhase::Fuzz,
        ChoiceAtom::new(0, 1, 0),
        PlainTape::default(),
        Vec::new(),
    );
    for (stream, decisions) in streams {
        frame.set_stream(stream, decisions.clone());
    }
    frame
}

fn encode(seed: u64, steps: Vec<StepFrame>) -> String {
    encode_token(
        seed,
        &Tape::Stateful(StatefulTape {
            header: Default::default(),
            steps,
        }),
    )
}

#[test]
fn a_database_deviation_is_found_replayed_and_shrunk_to_itself() {
    let mut host = DbHost::default();
    let report = run_guided(&mut host, &config());
    let failure = report
        .failure
        .expect("the database order fails in some schedule");
    assert_eq!(failure.origin.operator, "assert:db-order");
    assert!(host.closed, "the failing trial closes its host");
    assert!(
        failure
            .steps
            .iter()
            .any(|s| s.schedules.contains_key(DB_STREAM)),
        "the failing step keeps its database stream"
    );

    let mut replay = DbHost::default();
    let again = replay_guided(&mut replay, &failure.replay_token, &config()).expect("a token");
    assert_eq!(
        again.failure.map(|f| f.origin),
        Some(failure.origin.clone()),
        "the token replays the database order"
    );
    assert!(replay.replayed_db > 0, "the database decisions replayed");

    // Planted check: without the database stream the trial passes, so the failure is the
    // database order and not something else the token happened to carry.
    let Tape::Stateful(tape) = decode_token(&failure.replay_token).unwrap().tape else {
        panic!("a stateful token");
    };
    let mut without_db = tape.clone();
    for step in &mut without_db.steps {
        step.set_stream(DB_STREAM, Vec::new());
    }
    let stripped = encode_token(3, &Tape::Stateful(without_db));
    let mut passes = DbHost::default();
    let passed = replay_guided(&mut passes, &stripped, &config()).expect("a token");
    assert!(
        passed.is_ok(),
        "without its database stream the trial passes"
    );

    // The runtime stream is along for the ride: dropping its deviations keeps the failure.
    let mut without_runtime = tape.clone();
    for step in &mut without_runtime.steps {
        step.set_stream(HOST_STREAM, Vec::new());
    }
    let kept = encode_token(3, &Tape::Stateful(without_runtime));
    let mut still_fails = DbHost::default();
    let failed = replay_guided(&mut still_fails, &kept, &config()).expect("a token");
    assert!(
        failed.failure.is_some(),
        "the database stream alone replays the failure"
    );
}

#[test]
fn a_stuck_settle_fails_as_no_quiet_and_replays_its_step() {
    // Catches: flattening the host's no-quiet error to error:settle, and dropping the failing
    // step's frame: without it the token replays a shorter, passing trial.
    let mut host = StuckHost::default();
    let report = run_guided(&mut host, &stuck_config());
    let failure = report.failure.expect("the settle never reaches quiet");
    assert_eq!(failure.origin.operator, "no-quiet");
    assert_eq!(failure.origin.verdict, "noQuiet");
    assert_eq!(report.steps.len(), 1, "the stuck step is reported");
    assert_eq!(report.steps[0].index, 0);
    assert!(
        report.steps[0]
            .failures
            .iter()
            .any(|f| f.operator == "no-quiet"),
        "the step names its no-quiet failure"
    );
    assert!(
        report.steps[0].events.iter().any(|e| e.name == "db.wait"),
        "the settle error's events are kept"
    );
    assert_eq!(
        report.steps[0]
            .schedules
            .get(DB_STREAM)
            .map(|l| l.decisions.len()),
        Some(1),
        "the step keeps the decision made before it got stuck"
    );

    let Tape::Stateful(tape) = decode_token(&failure.replay_token).expect("a token").tape else {
        panic!("a stateful token");
    };
    assert_eq!(tape.steps.len(), 1, "the token carries the stuck step");
    assert_eq!(tape.steps[0].stream(DB_STREAM).len(), 1);

    let mut replay = StuckHost::default();
    let again =
        replay_guided(&mut replay, &failure.replay_token, &stuck_config()).expect("a token");
    assert_eq!(
        again.failure.map(|f| f.origin),
        Some(failure.origin.clone()),
        "replaying the token reproduces the stuck step"
    );
    assert_eq!(again.steps.len(), 1);
    assert!(replay.replayed_db > 0, "the database decisions replayed");
}

#[test]
fn a_stuck_act_fails_as_no_quiet_and_replays_its_step() {
    // Catches: losing a no-quiet act's kind (the step would be error:act) or its decisions.
    let mut host = StuckHost {
        fail_in_act: true,
        ..StuckHost::default()
    };
    let report = run_guided(&mut host, &stuck_config());
    let failure = report.failure.expect("the act never reaches quiet");
    assert_eq!(failure.origin.operator, "no-quiet");
    assert_eq!(report.steps.len(), 1, "the stuck step is reported");
    assert_eq!(
        report.steps[0]
            .schedules
            .get(DB_STREAM)
            .map(|l| l.decisions.len()),
        Some(1),
        "the act error's decision is kept"
    );

    let Tape::Stateful(tape) = decode_token(&failure.replay_token).expect("a token").tape else {
        panic!("a stateful token");
    };
    assert_eq!(tape.steps.len(), 1, "the token carries the stuck step");

    let mut replay = StuckHost {
        fail_in_act: true,
        ..StuckHost::default()
    };
    let again =
        replay_guided(&mut replay, &failure.replay_token, &stuck_config()).expect("a token");
    assert_eq!(
        again.failure.map(|f| f.origin),
        Some(failure.origin.clone())
    );
    assert!(replay.replayed_db > 0, "the database decisions replayed");
}

#[test]
fn shrinking_drops_runtime_and_spare_database_deviations() {
    // Two steps: the first already fails on its database order. The runtime deviations and the
    // database deviation after the first choice point are along for the ride.
    let token = encode(
        11,
        vec![
            frame(&[
                (HOST_STREAM, vec![dev(0, 1)]),
                (DB_STREAM, vec![dev(0, 1), dev(2, 1)]),
            ]),
            frame(&[(HOST_STREAM, vec![dev(0, 1)]), (DB_STREAM, vec![dev(0, 1)])]),
        ],
    );
    let mut host = DbHost::default();
    let shrunk = shrink_token(&mut host, &token, &config())
        .expect("a token")
        .expect("the database order fails");
    let Tape::Stateful(tape) = decode_token(&shrunk.replay_token).unwrap().tape else {
        panic!("a stateful token");
    };
    let streams: Vec<&str> = tape
        .steps
        .iter()
        .flat_map(|f| f.streams.iter().map(|s| s.stream.as_str()))
        .collect();
    assert_eq!(streams, [DB_STREAM], "only the database stream is needed");
    assert_eq!(deviations(&tape, DB_STREAM), 1, "one deviation is enough");
    assert_eq!(deviations(&tape, HOST_STREAM), 0);
    assert!(
        tape.steps.len() < 2,
        "the step after the failure is dropped"
    );

    let mut replay = DbHost::default();
    let again = replay_guided(&mut replay, &shrunk.replay_token, &config()).expect("a token");
    assert_eq!(again.failure.map(|f| f.origin), Some(shrunk.origin.clone()));
}
