//! Host schedules: a host that schedules its own tasks follows the engine's per-step strategy,
//! records its decisions in the step frame, replays them, and shrinks to the one deviation the
//! failure needs.

#[path = "support/single.rs"]
mod single;

use serde_json::{json, Value};
use single::{choice, mismatch, runtime_log, Did, FakeApp};
use tear_mbt_core::run::{HostCaps, HostError, Idle, Opened};
use tear_mbt_core::schedule::ScheduleStrategy;
use tear_mbt_core::tape::{decode_token, Tape};
use tear_mbt_core::test::{ChoiceWire, FailureWire, OpenCall, TestInfo};
use tear_mbt_core::{replay_guided, run_guided, GuidedConfig};
use tear_protocol::{Schedule, StepScheduler, StepSchedulerOptions, Task};

#[derive(Default)]
struct Poison {
    fail_on_poison: bool,
    poisoned: bool,
    strategy_steps: usize,
    replay_steps: usize,
    unplanned_steps: usize,
    closed: bool,
}

impl FakeApp for Poison {
    fn test(&self) -> TestInfo {
        TestInfo {
            id: "poison".to_owned(),
            description: None,
            max_steps: Some(5),
            bug: Some("poison".to_owned()),
            services: None,
            hosts: vec!["app".to_owned()],
            concurrency: None,
            allow_pending: None,
            processes: None,
        }
    }

    fn caps(&self) -> HostCaps {
        HostCaps { schedules: true }
    }

    fn open(&mut self, _test: &str, _seed: u64, bug: Option<&str>) -> Result<Opened, HostError> {
        self.fail_on_poison = bug == Some("poison");
        self.poisoned = false;
        self.strategy_steps = 0;
        self.replay_steps = 0;
        self.unplanned_steps = 0;
        self.closed = false;
        Ok(Opened {
            caps: self.caps(),
            ..Opened::default()
        })
    }

    fn choices(&mut self, _now_ns: u64, _calls: &[OpenCall]) -> Result<Vec<ChoiceWire>, HostError> {
        Ok(vec![choice(json!({ "kind": "work" }))])
    }

    fn act(&mut self, _action: &Value, schedule: Option<&Schedule>) -> Result<Did, HostError> {
        let mut sched = StepScheduler::new(StepSchedulerOptions::default());
        match schedule {
            Some(Schedule::Strategy { .. }) => self.strategy_steps += 1,
            Some(Schedule::Replay { .. }) => self.replay_steps += 1,
            None => self.unplanned_steps += 1,
        }
        sched.begin(schedule.cloned());
        let tasks = [
            Task::new("1").labeled("safe"),
            Task::new("2").labeled("poison"),
        ];
        let pick = sched.pick(&tasks);
        self.poisoned = pick == 1;
        Ok(Did {
            result: json!({ "ran": if pick == 1 { "poison" } else { "safe" } }),
            log: Some(sched.log()),
            ..Did::default()
        })
    }

    fn check(&mut self) -> Vec<FailureWire> {
        if self.fail_on_poison && self.poisoned {
            return vec![mismatch(
                "poison-ran",
                &json!({ "ran": "safe" }),
                &json!({ "ran": "poison" }),
            )];
        }
        Vec::new()
    }

    fn close(&mut self) {
        self.closed = true;
    }
}

fn config() -> GuidedConfig<'static> {
    GuidedConfig::new()
        .with_test("poison")
        .with_seed(4)
        .with_runs(40)
        .with_max_steps(5)
        .with_bug(Some("poison".to_owned()))
        .with_schedule(ScheduleStrategy::pct(2))
}

fn deviations(token: &str) -> usize {
    let Tape::Stateful(tape) = decode_token(token).expect("a token").tape else {
        panic!("a stateful token");
    };
    tape.steps
        .iter()
        .flat_map(|f| f.streams.iter())
        .map(|s| s.decisions.len())
        .sum()
}

#[test]
fn a_scheduled_failure_is_found_replayed_and_its_deviation_shrinks() {
    let mut host = single::Adapter::new(Poison::default());
    let report = run_guided(&mut host, &config());
    let failure = report
        .failure
        .expect("the poison task runs in some schedule");
    assert_eq!(failure.origin.operator, "assert:poison-ran:variant:poison");
    assert!(host.0.closed);
    assert!(
        failure.steps.iter().any(|s| !s.schedules.is_empty()),
        "the failing steps kept their schedule logs"
    );
    assert!(
        failure
            .steps
            .iter()
            .any(|s| s.schedules.values().any(|log| log.deviations() > 0)),
        "the failure step kept its deviation"
    );

    let found = report
        .occurrences
        .first()
        .expect("the failing run")
        .replay_token
        .clone();
    let shrunk = deviations(&failure.replay_token);
    let as_found = deviations(&found);
    assert!(as_found >= 1, "the strategy made a deviation");
    assert!(shrunk >= 1, "a deviation is needed");
    assert!(shrunk <= as_found, "{shrunk} > {as_found}");

    let mut replay = single::Adapter::new(Poison::default());
    let again = replay_guided(&mut replay, &failure.replay_token, &config()).expect("a token");
    assert_eq!(
        again.failure.map(|f| f.origin),
        Some(failure.origin.clone())
    );
    assert!(replay.0.replay_steps > 0, "the recorded decisions replay");
}

#[test]
fn the_poison_task_without_its_bug_does_not_fail() {
    let mut host = single::Adapter::new(Poison::default());
    let report = run_guided(&mut host, &config().with_bug(None));
    assert!(report.is_ok(), "{:?}", report.failure);
    assert!(host.0.strategy_steps > 0);
}

#[derive(Default)]
struct NoScheduler {
    schedules_seen: usize,
    closed: bool,
}

impl FakeApp for NoScheduler {
    fn test(&self) -> TestInfo {
        TestInfo {
            id: "nosched".to_owned(),
            description: None,
            max_steps: Some(3),
            bug: None,
            services: None,
            hosts: vec!["app".to_owned()],
            concurrency: None,
            allow_pending: None,
            processes: None,
        }
    }

    fn open(&mut self, _test: &str, _seed: u64, _bug: Option<&str>) -> Result<Opened, HostError> {
        self.closed = false;
        Ok(Opened::default())
    }

    fn choices(&mut self, _now_ns: u64, _calls: &[OpenCall]) -> Result<Vec<ChoiceWire>, HostError> {
        Ok(vec![choice(json!({ "kind": "work" }))])
    }

    fn act(&mut self, _action: &Value, schedule: Option<&Schedule>) -> Result<Did, HostError> {
        if schedule.is_some() {
            self.schedules_seen += 1;
        }
        Ok(Did::null())
    }

    fn close(&mut self) {
        self.closed = true;
    }
}

/// A host whose deferred work runs when the system settles: the act does one scheduling point,
/// the turn two more. The planted bug is a turn pick that took the second task.
#[derive(Default)]
struct SettlePoison {
    /// The scheduler the act left behind, which the turn continues when tear sends it no
    /// schedule (the default order, and how hosts ran before every reply took one).
    sched: Option<StepScheduler>,
    /// The bug is on.
    bug: bool,
    /// A turn pick took the second task.
    deviated: bool,
    /// Turns the host ran with a schedule tear sent, and replays it followed.
    planned_turns: usize,
    replayed_turns: usize,
    closed: bool,
}

const SETTLE_BUG: &str = "settle-poison";

impl SettlePoison {
    fn tasks() -> [Task; 2] {
        [
            Task::new("1").labeled("flush"),
            Task::new("2").labeled("compact"),
        ]
    }
}

impl FakeApp for SettlePoison {
    fn test(&self) -> TestInfo {
        TestInfo {
            id: "settle".to_owned(),
            description: None,
            max_steps: Some(3),
            bug: Some(SETTLE_BUG.to_owned()),
            services: None,
            hosts: vec!["app".to_owned()],
            concurrency: None,
            allow_pending: None,
            processes: None,
        }
    }

    fn caps(&self) -> HostCaps {
        HostCaps { schedules: true }
    }

    fn open(&mut self, _test: &str, _seed: u64, bug: Option<&str>) -> Result<Opened, HostError> {
        self.bug = bug == Some(SETTLE_BUG);
        self.sched = None;
        self.deviated = false;
        self.closed = false;
        Ok(Opened {
            caps: self.caps(),
            ..Opened::default()
        })
    }

    fn choices(&mut self, _now_ns: u64, _calls: &[OpenCall]) -> Result<Vec<ChoiceWire>, HostError> {
        Ok(vec![choice(json!({ "kind": "work" }))])
    }

    fn act(&mut self, _action: &Value, schedule: Option<&Schedule>) -> Result<Did, HostError> {
        let mut sched = StepScheduler::new(StepSchedulerOptions::default());
        sched.begin(schedule.cloned());
        let tasks = Self::tasks();
        sched.pick(&tasks);
        let log = sched.log();
        self.sched = Some(sched);
        Ok(Did {
            result: json!({ "ran": "act" }),
            log: Some(log),
            ..Did::default()
        })
    }

    fn turn(&mut self, schedule: Option<&Schedule>) -> Idle {
        let mut sched = match schedule {
            Some(schedule) => {
                if matches!(schedule, Schedule::Replay { .. }) {
                    self.replayed_turns += 1;
                } else {
                    self.planned_turns += 1;
                }
                let mut sched = StepScheduler::new(StepSchedulerOptions::default());
                sched.begin(Some(schedule.clone()));
                sched
            }
            None => self.sched.take().unwrap_or_default(),
        };
        let tasks = Self::tasks();
        let first = sched.pick(&tasks);
        let second = sched.pick(&tasks);
        if first == 1 || second == 1 {
            self.deviated = true;
        }
        let log = sched.log();
        self.sched = Some(sched);
        Idle {
            log: runtime_log(log),
            ..Idle::default()
        }
    }

    fn check(&mut self) -> Vec<FailureWire> {
        if self.bug && self.deviated {
            return vec![mismatch(
                "settle-order",
                &json!({ "ran": "flush" }),
                &json!({ "ran": "compact" }),
            )];
        }
        Vec::new()
    }

    fn close(&mut self) {
        self.closed = true;
    }
}

fn settle_config() -> GuidedConfig<'static> {
    GuidedConfig::new()
        .with_test("settle")
        .with_seed(4)
        .with_runs(40)
        .with_max_steps(3)
        .with_bug(Some(SETTLE_BUG.to_owned()))
        .with_schedule(ScheduleStrategy::pct(2))
}

#[test]
fn a_decision_the_host_makes_while_it_settles_replays_from_the_token() {
    let mut host = single::Adapter::new(SettlePoison::default());
    let report = run_guided(&mut host, &settle_config());
    let failure = report
        .failure
        .expect("the turn's deviation shows the planted bug");
    assert!(
        failure.origin.operator.starts_with("assert:settle-order"),
        "{}",
        failure.origin.operator
    );
    assert!(
        host.0.planned_turns > 0,
        "the turn got a schedule of its own"
    );

    let mut replay = single::Adapter::new(SettlePoison::default());
    let again =
        replay_guided(&mut replay, &failure.replay_token, &settle_config()).expect("a token");
    let replayed = again
        .failure
        .expect("the token replays the turn's decision");
    assert_eq!(replayed.origin, failure.origin);
    assert!(replay.0.replayed_turns > 0, "the turn's decisions replayed");
}

#[test]
fn a_decision_the_host_made_before_an_act_failed_replays_from_the_token() {
    let mut host = single::Adapter::new(ActPoison::default());
    let report = run_guided(&mut host, &act_config());
    let failure = report.failure.expect("the act's deviation fails it");
    assert!(
        failure
            .origin
            .operator
            .starts_with("assert:charge-before-cashback"),
        "{}",
        failure.origin.operator
    );

    let mut replay = single::Adapter::new(ActPoison::default());
    let again = replay_guided(&mut replay, &failure.replay_token, &act_config()).expect("a token");
    let replayed = again.failure.expect("the token replays the act's decision");
    assert_eq!(replayed.origin, failure.origin);
    assert!(
        replay.0.replayed_steps > 0,
        "the failed act's decisions replayed"
    );
}

/// A host whose act lands cashback before charge only when its scheduler made the deviation,
/// and then fails with the assertion it planted.
#[derive(Default)]
struct ActPoison {
    bug: bool,
    replayed_steps: usize,
    closed: bool,
}

const ACT_BUG: &str = "act-poison";

impl FakeApp for ActPoison {
    fn test(&self) -> TestInfo {
        TestInfo {
            id: "act".to_owned(),
            description: None,
            max_steps: Some(3),
            bug: Some(ACT_BUG.to_owned()),
            services: None,
            hosts: vec!["app".to_owned()],
            concurrency: None,
            allow_pending: None,
            processes: None,
        }
    }

    fn caps(&self) -> HostCaps {
        HostCaps { schedules: true }
    }

    fn open(&mut self, _test: &str, _seed: u64, bug: Option<&str>) -> Result<Opened, HostError> {
        self.bug = bug == Some(ACT_BUG);
        self.closed = false;
        Ok(Opened {
            caps: self.caps(),
            ..Opened::default()
        })
    }

    fn choices(&mut self, _now_ns: u64, _calls: &[OpenCall]) -> Result<Vec<ChoiceWire>, HostError> {
        Ok(vec![choice(json!({ "kind": "charge" }))])
    }

    fn act(&mut self, _action: &Value, schedule: Option<&Schedule>) -> Result<Did, HostError> {
        if matches!(schedule, Some(Schedule::Replay { .. })) {
            self.replayed_steps += 1;
        }
        let mut sched = StepScheduler::new(StepSchedulerOptions::default());
        sched.begin(schedule.cloned());
        let tasks = [
            Task::new("1").labeled("charge"),
            Task::new("2").labeled("cashback"),
        ];
        let pick = sched.pick(&tasks);
        if self.bug && pick == 1 {
            return Err(HostError::assertion(mismatch(
                "charge-before-cashback",
                &json!({ "ran": "charge" }),
                &json!({ "ran": "cashback" }),
            ))
            .with_log(runtime_log(sched.log())));
        }
        Ok(Did {
            result: json!({ "ran": if pick == 1 { "cashback" } else { "charge" } }),
            log: Some(sched.log()),
            ..Did::default()
        })
    }

    fn check(&mut self) -> Vec<FailureWire> {
        Vec::new()
    }

    fn close(&mut self) {
        self.closed = true;
    }
}

fn act_config() -> GuidedConfig<'static> {
    GuidedConfig::new()
        .with_test("act")
        .with_seed(7)
        .with_runs(40)
        .with_max_steps(2)
        .with_bug(Some(ACT_BUG.to_owned()))
        .with_schedule(ScheduleStrategy::random())
}

#[test]
fn a_host_without_a_scheduler_is_never_sent_one() {
    let mut host = single::Adapter::new(NoScheduler::default());
    let report = run_guided(
        &mut host,
        &GuidedConfig::new()
            .with_test("nosched")
            .with_runs(2)
            .with_schedule(ScheduleStrategy::random()),
    );
    assert!(report.is_ok(), "{:?}", report.failure);
    assert_eq!(host.0.schedules_seen, 0);
}

/// A host whose single-task steps report `forced: 1` with `decisions: []` (as sent over
/// `HostScheduleChannel`) and whose 7-task race fails when the last pair swaps at choice point 5.
#[derive(Default)]
struct ForcedBeforeRace {
    script: Vec<usize>,
    step: usize,
    bug: bool,
    ready: bool,
    swapped: bool,
    points_seen: Vec<Option<u32>>,
}

const FORCED_PCT_BUG: &str = "late-swap";

impl ForcedBeforeRace {
    fn run_tasks(sched: &mut StepScheduler, count: usize) -> Vec<usize> {
        let mut remaining: Vec<(usize, Task)> = (0..count)
            .map(|i| {
                (
                    i,
                    Task::new((i + 1).to_string()).labeled(format!("task-{i}")),
                )
            })
            .collect();
        let mut order = Vec::with_capacity(count);
        while !remaining.is_empty() {
            let tasks: Vec<Task> = remaining.iter().map(|(_, t)| t.clone()).collect();
            let (idx, _) = remaining.remove(sched.pick(&tasks));
            order.push(idx);
        }
        order
    }
}

impl FakeApp for ForcedBeforeRace {
    fn test(&self) -> TestInfo {
        TestInfo {
            bug: Some(FORCED_PCT_BUG.to_owned()),
            ..single::info("forced-before-race", 4)
        }
    }

    fn caps(&self) -> HostCaps {
        HostCaps { schedules: true }
    }

    fn open(&mut self, _test: &str, _seed: u64, bug: Option<&str>) -> Result<Opened, HostError> {
        self.bug = bug == Some(FORCED_PCT_BUG);
        self.step = 0;
        self.ready = false;
        self.swapped = false;
        Ok(Opened::default())
    }

    fn choices(&mut self, _now_ns: u64, _calls: &[OpenCall]) -> Result<Vec<ChoiceWire>, HostError> {
        if !self.script.is_empty() {
            return Ok(self.script.get(self.step).map_or_else(Vec::new, |&n| {
                vec![choice(json!({ "kind": "step", "tasks": n }))]
            }));
        }
        Ok(if !self.ready {
            vec![choice(json!({ "kind": "prepare", "tasks": 1 }))]
        } else {
            vec![
                choice(json!({ "kind": "single", "tasks": 1 })),
                choice(json!({ "kind": "race", "tasks": 7 })),
            ]
        })
    }

    fn act(&mut self, action: &Value, schedule: Option<&Schedule>) -> Result<Did, HostError> {
        if let Some(Schedule::Strategy { points, .. }) = schedule {
            self.points_seen.push(*points);
        }
        let mut sched = StepScheduler::new(StepSchedulerOptions::default());
        sched.begin(schedule.cloned());
        let tasks = action["tasks"].as_u64().expect("tasks") as usize;
        match action["kind"].as_str() {
            Some("prepare") => self.ready = true,
            Some("race") => self.ready = false,
            _ => {}
        }
        let order = Self::run_tasks(&mut sched, tasks);
        self.step += 1;
        self.swapped |= order == [0, 1, 2, 3, 4, 6, 5];
        let log = sched.log();
        let log =
            (!log.decisions.is_empty() || log.forced > 0 || !log.labels.is_empty()).then_some(log);
        Ok(Did {
            result: json!({ "order": order }),
            log,
            ..Did::default()
        })
    }

    fn check(&mut self) -> Vec<FailureWire> {
        if self.bug && self.swapped {
            return vec![mismatch("late-swap", &json!(false), &json!(true))];
        }
        Vec::new()
    }
}

fn forced_pct_config() -> GuidedConfig<'static> {
    GuidedConfig::new()
        .with_test("forced-before-race")
        .with_seed(11)
        .with_runs(60)
        .with_max_steps(4)
        .with_bug(Some(FORCED_PCT_BUG.to_owned()))
        .with_schedule(ScheduleStrategy::pct(2))
}

#[test]
fn pct_keeps_its_estimate_across_steps_with_only_forced_picks() {
    let mut host = single::Adapter::new(ForcedBeforeRace::default());
    let failure = run_guided(&mut host, &forced_pct_config())
        .failure
        .expect("pct reaches choice point 5 after a forced-only setup step");
    assert!(failure.origin.operator.starts_with("assert:late-swap"));
    assert_eq!(failure.steps.len(), 2);
    assert_eq!(deviations(&failure.replay_token), 1);

    let mut replay = single::Adapter::new(ForcedBeforeRace::default());
    let again =
        replay_guided(&mut replay, &failure.replay_token, &forced_pct_config()).expect("a token");
    assert_eq!(again.failure.map(|f| f.origin), Some(failure.origin));

    let mut clean = single::Adapter::new(ForcedBeforeRace::default());
    assert!(run_guided(&mut clean, &forced_pct_config().with_bug(None)).is_ok());
}

#[test]
fn pct_sends_the_choice_points_of_the_last_step_that_had_any() {
    let mut host = single::Adapter::new(ForcedBeforeRace {
        script: vec![1, 7, 1, 6, 1, 6],
        ..ForcedBeforeRace::default()
    });
    let report = run_guided(
        &mut host,
        &GuidedConfig::new()
            .with_test("forced-before-race")
            .with_seed(11)
            .with_runs(1)
            .with_max_steps(6)
            .with_schedule(ScheduleStrategy::pct(2)),
    );
    assert!(report.is_ok(), "{:?}", report.failure);
    assert_eq!(
        host.0.points_seen,
        vec![None, None, Some(6), Some(6), Some(5), Some(5)]
    );
}
