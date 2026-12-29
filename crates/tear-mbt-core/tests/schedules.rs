//! Host schedules: a host that schedules its own tasks follows the engine's per-step strategy,
//! records its decisions in the step frame, replays them, and shrinks to the one deviation the
//! failure needs.

#[path = "support/single.rs"]
mod single;

use serde_json::{json, Value};
use single::{choice, mismatch, runtime_log, Did, FakeApp};
use tear_mbt_core::run::{HostCaps, HostError, Idle, Opened};
use tear_mbt_core::schedule::{decisions_from_log, ScheduleLog, ScheduleStrategy};
use tear_mbt_core::system::shrink_streams;
use tear_mbt_core::tape::{decode_token, StatefulTape, StepFrame, StepPhase, Tape, HOST_STREAM};
use tear_mbt_core::test::{ChoiceWire, FailureWire, OpenCall, TestInfo};
use tear_mbt_core::{
    encode_token, is_stale_token, replay_guided, run_guided, shrink_token, GuidedConfig,
    GuidedFailureKind, ReplayDecision,
};
use tear_pbt_core::{ChoiceAtom, PlainTape};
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
            cover: None,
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
            cover: None,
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
            cover: None,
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
            cover: None,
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

fn labelled_deviation(at: u32, pick: u32, among: &[&str], nth: u32) -> ReplayDecision {
    ReplayDecision {
        at,
        pick,
        among: Some(among.iter().map(|s| (*s).to_owned()).collect()),
        nth: Some(nth),
    }
}

fn token_with_deviation(decision: ReplayDecision) -> String {
    token_with_deviations(vec![decision])
}

fn token_with_deviations(decisions: Vec<ReplayDecision>) -> String {
    let mut frame = StepFrame::new(
        StepPhase::Fuzz,
        ChoiceAtom::new(0, 1, 0),
        PlainTape::default(),
        Vec::new(),
    );
    frame.set_stream(HOST_STREAM, decisions);
    encode_token(
        1,
        &Tape::Stateful(StatefulTape {
            header: Default::default(),
            steps: vec![frame],
        }),
    )
}

fn assert_stale(report: &tear_mbt_core::GuidedReport) {
    let failure = report
        .failure
        .as_ref()
        .expect("an unmatched recorded deviation must not pass cleanly");
    assert_eq!(failure.origin.operator, "error:choices", "{failure:?}");
    assert_eq!(failure.step, Some(0));
    match &failure.kind {
        GuidedFailureKind::Error { phase, message, .. } => {
            assert!(is_stale_token(phase, message), "{message}");
        }
        other => panic!("expected a stale-token error, got {other:?}"),
    }
}

/// Catches: replay reporting a pass when the recorded deviation's occurrence never happens
/// on this host, because its scheduler quietly ran the default order instead.
#[test]
fn a_recorded_deviation_at_an_occurrence_the_host_never_reaches_is_stale() {
    let token = token_with_deviation(labelled_deviation(0, 1, &["safe", "poison"], 2));
    let mut host = single::Adapter::new(Poison::default());
    let report = replay_guided(&mut host, &token, &config()).expect("a token");
    assert_stale(&report);
    let returned = report
        .failure
        .as_ref()
        .expect("the stale failure")
        .replay_token
        .clone();
    let mut again = single::Adapter::new(Poison::default());
    let second = replay_guided(&mut again, &returned, &config()).expect("a token");
    assert_stale(&second);
}

/// Catches: a replay whose second recorded occurrence is unreachable returning a token
/// holding only the first deviation, which then passes on replay.
#[test]
fn a_replay_with_an_unreachable_second_occurrence_returns_a_token_that_is_still_stale() {
    let token = token_with_deviations(vec![
        labelled_deviation(0, 1, &["safe", "poison"], 1),
        labelled_deviation(1, 1, &["safe", "poison"], 2),
    ]);
    let mut host = single::Adapter::new(Poison::default());
    let report = replay_guided(&mut host, &token, &config().with_bug(None)).expect("a token");
    assert_stale(&report);
    let returned = report
        .failure
        .as_ref()
        .expect("the stale failure")
        .replay_token
        .clone();
    let mut again = single::Adapter::new(Poison::default());
    let second = replay_guided(&mut again, &returned, &config().with_bug(None)).expect("a token");
    assert_stale(&second);
}

/// Catches: shrink spending trials on a stale initial replay and returning a token
/// that passes, because the unmatched deviation was dropped from the effective tape.
#[test]
fn shrinking_a_stale_token_spends_no_trials_and_returns_a_still_stale_token() {
    let token = token_with_deviations(vec![
        labelled_deviation(0, 1, &["safe", "poison"], 1),
        labelled_deviation(1, 1, &["safe", "poison"], 2),
    ]);
    let mut host = single::Adapter::new(Poison::default());
    let shrunk = shrink_token(&mut host, &token, &config().with_bug(None))
        .expect("a token")
        .expect("the stale failure is kept");
    assert_eq!(shrunk.shrink_trials, 0, "{shrunk:?}");
    match &shrunk.kind {
        GuidedFailureKind::Error { phase, message, .. } => {
            assert!(is_stale_token(phase, message), "{message}");
        }
        other => panic!("expected a stale-token error, got {other:?}"),
    }
    let mut again = single::Adapter::new(Poison::default());
    let second =
        replay_guided(&mut again, &shrunk.replay_token, &config().with_bug(None)).expect("a token");
    assert_stale(&second);
}

/// Catches: a recorded deviation that resolves to pick 0 when this host's default
/// order is swapped being reported stale, because the applied log drops pick 0.
#[test]
fn a_recorded_deviation_resolving_to_pick_zero_in_a_swapped_order_is_not_stale() {
    let token = token_with_deviation(labelled_deviation(0, 1, &["poison", "safe"], 1));
    let mut host = single::Adapter::new(Poison::default());
    let report = replay_guided(&mut host, &token, &config()).expect("a token");
    assert!(
        report.is_ok(),
        "the swapped order runs safe at pick 0: {:?}",
        report.failure
    );
    assert!(!host.0.poisoned, "safe ran");
}

/// The matching control for the occurrence test above: the same host and token shape at the
/// occurrence it does reach still reproduces the planted failure.
#[test]
fn a_matching_recorded_deviation_still_reproduces_its_failure() {
    let token = token_with_deviation(labelled_deviation(0, 1, &["safe", "poison"], 1));
    let mut host = single::Adapter::new(Poison::default());
    let report = replay_guided(&mut host, &token, &config()).expect("a token");
    let failure = report.failure.expect("the poison task runs");
    assert_eq!(failure.origin.operator, "assert:poison-ran:variant:poison");
    assert!(!matches!(
        &failure.kind,
        GuidedFailureKind::Error { phase, message, .. } if is_stale_token(phase, message)
    ));
}

/// Catches: a renamed task label silently dropping the recorded deviation on replay.
#[test]
fn a_recorded_deviation_whose_label_was_renamed_is_stale() {
    let token = token_with_deviation(labelled_deviation(0, 1, &["safe", "rebate"], 1));
    let mut host = single::Adapter::new(Poison::default());
    let report = replay_guided(&mut host, &token, &config()).expect("a token");
    assert_stale(&report);
}

/// A host that presents an audit pair before the race pair its token recorded first.
/// The audit and race tasks carry distinct ids, so neither pair overwrites the
/// other's labels in the log.
#[derive(Default)]
struct AuditFirst {
    closed: bool,
    ran: String,
}

impl FakeApp for AuditFirst {
    fn test(&self) -> TestInfo {
        TestInfo {
            id: "audit".to_owned(),
            description: None,
            max_steps: Some(3),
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

    fn act(&mut self, _action: &Value, schedule: Option<&Schedule>) -> Result<Did, HostError> {
        let mut sched = StepScheduler::new(StepSchedulerOptions::default());
        sched.begin(schedule.cloned());
        let audit = [
            Task::new("a1").labeled("audit-a"),
            Task::new("a2").labeled("audit-b"),
        ];
        sched.pick(&audit);
        let race = [
            Task::new("1").labeled("charge"),
            Task::new("2").labeled("cashback"),
        ];
        let pick = sched.pick(&race);
        self.ran = race[pick].label.clone().unwrap_or_default();
        Ok(Did {
            result: json!({ "ran": self.ran.clone() }),
            log: Some(sched.log()),
            ..Did::default()
        })
    }

    fn close(&mut self) {
        self.closed = true;
    }
}

/// Catches: a labelled deviation the host applied at a later choice point, after an
/// audit pair with distinct ids, being reported stale because its choice point index
/// shifted. Host label lookup ignores that index, so the match must ignore it too.
#[test]
fn a_recorded_deviation_applied_at_a_later_choice_point_is_not_stale() {
    let token = token_with_deviation(labelled_deviation(0, 1, &["charge", "cashback"], 1));
    let mut host = single::Adapter::new(AuditFirst::default());
    let report = replay_guided(
        &mut host,
        &token,
        &GuidedConfig::new()
            .with_test("audit")
            .with_seed(1)
            .with_runs(1)
            .with_bug(None),
    )
    .expect("a token");
    assert!(
        report.is_ok(),
        "the scheduler picks cashback by label: {:?}",
        report.failure
    );
    assert_eq!(host.0.ran, "cashback");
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

fn begin(schedule: Option<&Schedule>) -> StepScheduler {
    let mut sched = StepScheduler::new(StepSchedulerOptions::default());
    sched.begin(schedule.cloned());
    sched
}

/// Evicts the cache and fills it again. Returns whether it ends up warm: not when the fill runs
/// first.
fn refresh(schedule: Option<&Schedule>) -> (ScheduleLog, bool) {
    let mut sched = begin(schedule);
    let first = sched.pick(&[
        Task::new("1").labeled("evict"),
        Task::new("2").labeled("fill"),
    ]);
    (sched.log(), first == 0)
}

/// The operations a save that starts cold has on top.
const COLD_LOADS: usize = 8;

/// Saves a draft of `pages` pages while a prefetch warms the cache and a sync comes in. Returns
/// whether the sync was lost: it is when it lands between the save's last two operations, which
/// read the draft's version and write the next one. In the default order one deviation does that,
/// at choice point `pages + 2`. A cold start adds [`COLD_LOADS`] operations, so that point
/// moves.
fn save(schedule: Option<&Schedule>, mut warm: bool, pages: usize) -> (ScheduleLog, bool) {
    let mut sched = begin(schedule);
    let mut tasks = vec![
        Task::new("1").labeled("prefetch"),
        Task::new("2").labeled("save"),
        Task::new("3").labeled("sync"),
    ];
    let mut left = pages + 2;
    let mut started = false;
    let mut lost = false;
    while !tasks.is_empty() {
        let i = sched.pick(&tasks);
        match tasks[i].id.as_str() {
            "1" => warm = true,
            "2" => {
                if !started && !warm {
                    left += COLD_LOADS;
                }
                started = true;
                left -= 1;
                if left > 0 {
                    continue;
                }
            }
            _ => lost = left == 1,
        }
        tasks.remove(i);
    }
    (sched.log(), lost)
}

/// The save starts first and so cold, then the sync lands in the window that moved.
fn lost_sync(pages: usize) -> Vec<ReplayDecision> {
    [0, pages + 1 + COLD_LOADS]
        .map(|at| ReplayDecision {
            at: at as u32,
            pick: 1,
            among: None,
            nth: None,
        })
        .to_vec()
}

fn frame(decisions: Vec<ReplayDecision>) -> StepFrame {
    let mut f = StepFrame::new(
        StepPhase::Fuzz,
        ChoiceAtom::new(0, 1, 0),
        PlainTape::default(),
        Vec::new(),
    );
    f.set_stream(HOST_STREAM, decisions);
    f
}

fn deviates_at(f: &StepFrame) -> Vec<u32> {
    f.stream(HOST_STREAM).iter().map(|d| d.at).collect()
}

/// More pages than the first pass of single deviations covers.
const LONG_DRAFT: usize = 150;

/// A host that saves a long draft from a cold cache.
#[derive(Default)]
struct LongSave {
    lost: bool,
}

impl FakeApp for LongSave {
    fn test(&self) -> TestInfo {
        single::info("save", 1)
    }

    fn caps(&self) -> HostCaps {
        HostCaps { schedules: true }
    }

    fn open(&mut self, _test: &str, _seed: u64, _bug: Option<&str>) -> Result<Opened, HostError> {
        self.lost = false;
        Ok(Opened {
            caps: self.caps(),
            ..Opened::default()
        })
    }

    fn choices(&mut self, _now_ns: u64, _calls: &[OpenCall]) -> Result<Vec<ChoiceWire>, HostError> {
        Ok(vec![choice(json!({ "kind": "save" }))])
    }

    fn act(&mut self, _action: &Value, schedule: Option<&Schedule>) -> Result<Did, HostError> {
        let (log, lost) = save(schedule, false, LONG_DRAFT);
        self.lost = lost;
        Ok(Did {
            log: Some(log),
            ..Did::default()
        })
    }

    fn check(&mut self) -> Vec<FailureWire> {
        let lost = self
            .lost
            .then(|| single::named("sync-kept", "a sync was lost"));
        lost.into_iter().collect()
    }
}

#[test]
fn a_race_late_in_a_long_step_shrinks_to_one_deviation() {
    let config = GuidedConfig::new().with_test("save").with_max_steps(1);
    let token = encode_token(
        1,
        &Tape::Stateful(StatefulTape {
            steps: vec![frame(lost_sync(LONG_DRAFT))],
            ..StatefulTape::default()
        }),
    );
    let mut host = single::Adapter::new(LongSave::default());
    let failure = shrink_token(&mut host, &token, &config)
        .expect("a token")
        .expect("the sync is lost");
    let Tape::Stateful(tape) = decode_token(&failure.replay_token).expect("a token").tape else {
        panic!("a stateful token");
    };
    assert_eq!(deviates_at(&tape.steps[0]), [LONG_DRAFT as u32 + 2]);
    assert!(
        failure.shrink_trials <= 200,
        "{} shrink trials",
        failure.shrink_trials
    );

    let mut replay = single::Adapter::new(LongSave::default());
    let again = replay_guided(&mut replay, &failure.replay_token, &config).expect("a token");
    assert_eq!(again.failure.map(|f| f.origin), Some(failure.origin));
}

#[test]
fn a_systems_steps_are_cleared_again_after_a_detour_in_a_later_one() {
    for pages in [4, LONG_DRAFT] {
        // As recorded, the save also needs the refresh to leave the cache cold.
        let refresh_cold = lost_sync(pages)[..1].to_vec();
        let tape = StatefulTape {
            steps: vec![frame(refresh_cold), frame(lost_sync(pages))],
            ..StatefulTape::default()
        };
        let (best, (), _) = tear_pbt_core::shrink::ready(shrink_streams(
            tape,
            (),
            1000,
            async |cand: &StatefulTape| {
                let replay = |i: usize| Schedule::Replay {
                    replay: cand.steps[i].stream(HOST_STREAM).to_vec(),
                    calls: None,
                };
                let (refreshed, warm) = refresh(Some(&replay(0)));
                let (saved, lost) = save(Some(&replay(1)), warm, pages);
                let mut ran = cand.clone();
                ran.steps[0].set_stream(HOST_STREAM, decisions_from_log(&refreshed));
                ran.steps[1].set_stream(HOST_STREAM, decisions_from_log(&saved));
                lost.then_some((ran, ()))
            },
        ));
        let at: Vec<Vec<u32>> = best.steps.iter().map(deviates_at).collect();
        assert_eq!(at, [vec![], vec![pages as u32 + 2]]);
    }
}

#[test]
fn tail_probes_on_an_earlier_stream_level_do_not_starve_a_later_stream_level() {
    let dec = |at: u32| ReplayDecision {
        at,
        pick: 1,
        among: None,
        nth: None,
    };
    let mut step = frame(vec![]);
    step.streams.clear();
    step.set_stream("switch", vec![dec(40), dec(400)]);
    step.set_stream("node:app", vec![dec(2), dec(5)]);
    let tape = StatefulTape {
        steps: vec![step],
        ..StatefulTape::default()
    };
    let (best, (), trials) = tear_pbt_core::shrink::ready(shrink_streams(
        tape,
        (),
        250,
        async |cand: &StatefulTape| {
            let sw = cand.steps[0].stream("switch");
            let rt = cand.steps[0].stream("node:app");
            let sw_ok = sw.iter().any(|d| d.at == 40) && sw.iter().any(|d| d.at == 400);
            let rt_ok = rt.iter().any(|d| d.at == 5);
            (sw_ok && rt_ok).then_some((cand.clone(), ()))
        },
    ));
    let sw_at: Vec<u32> = best.steps[0]
        .stream("switch")
        .iter()
        .map(|d| d.at)
        .collect();
    let rt_at: Vec<u32> = best.steps[0]
        .stream("node:app")
        .iter()
        .map(|d| d.at)
        .collect();
    assert_eq!(sw_at, [40, 400]);
    assert_eq!(rt_at, [5]);
    assert!(trials <= 250);
}

#[test]
fn shrink_streams_does_not_probe_past_cap_after_phase1_drops_late_deviations() {
    let dec = |at: u32| ReplayDecision {
        at,
        pick: 1,
        among: None,
        nth: None,
    };
    let run_case = |start: Vec<ReplayDecision>| {
        let mut step = frame(vec![]);
        step.streams.clear();
        step.set_stream("node:app", start);
        let tape = StatefulTape {
            steps: vec![step],
            ..StatefulTape::default()
        };
        let mut probed_past_cap = false;
        let (best, (), trials) = tear_pbt_core::shrink::ready(shrink_streams(
            tape,
            (),
            1000,
            async |cand: &StatefulTape| {
                let rt = cand.steps[0].stream("node:app");
                if rt.len() == 1 && rt[0].at > 128 {
                    probed_past_cap = true;
                }
                let ok = rt.iter().any(|d| d.at == 2) && rt.iter().any(|d| d.at == 5);
                ok.then_some((cand.clone(), ()))
            },
        ));
        let at: Vec<u32> = best.steps[0]
            .stream("node:app")
            .iter()
            .map(|d| d.at)
            .collect();
        (at, trials, probed_past_cap)
    };

    let (at, trials, probed) = run_case(vec![dec(2), dec(5), dec(500)]);
    assert_eq!(at, [2, 5]);
    assert!(!probed, "Phase 4 probed past 128 after Phase 1 dropped 500");
    assert_eq!(trials, 15);

    let mut many = vec![dec(2), dec(5)];
    for k in 0..200u32 {
        many.push(dec(300 + k * 20));
    }
    let (at_many, trials_many, probed_many) = run_case(many);
    assert_eq!(at_many, [2, 5]);
    assert!(!probed_many);
    assert!(trials_many <= 25, "spent {trials_many} trials");
}

#[test]
fn shrink_streams_ignores_stale_carried_horizon_across_truncations() {
    let dec = |at: u32| ReplayDecision {
        at,
        pick: 1,
        among: None,
        nth: None,
    };
    let mut s0 = frame(vec![]);
    s0.streams.clear();
    s0.set_stream("node:app", vec![dec(2), dec(5), dec(500)]);
    let mut s1 = frame(vec![]);
    s1.streams.clear();
    s1.set_stream("node:app", vec![dec(1)]);
    let mut s2 = frame(vec![]);
    s2.streams.clear();
    let mut s3 = frame(vec![]);
    s3.streams.clear();
    let tape = StatefulTape {
        steps: vec![s0, s1, s2, s3],
        ..StatefulTape::default()
    };
    let mut probed_past_cap = false;
    let (best, (), trials) = tear_pbt_core::shrink::ready(shrink_streams(
        tape,
        (),
        1000,
        async |cand: &StatefulTape| {
            let a = cand.steps[0].stream("node:app");
            let b = cand.steps[1].stream("node:app");
            if a.len() == 1 && a[0].at > 128 {
                probed_past_cap = true;
            }
            // Pass 1 reaches Phase 3 with a=[2, 5, 500], then shifting b from [1] to [0] truncates
            // the tape to 3 steps. Pass 2 drops 500 in Phase 1 and truncates to 2 steps before
            // Phase 3. Pass 3 must ignore the stale 500 horizon.
            let ok = (b == [dec(1)] && a == [dec(2), dec(5), dec(500)])
                || (b == [dec(0)] && (a == [dec(2), dec(5), dec(500)] || a == [dec(2), dec(5)]));
            if !ok {
                return None;
            }
            let mut eff = cand.clone();
            if b == [dec(0)] && a == [dec(2), dec(5)] && eff.steps.len() > 2 {
                eff.steps.truncate(2);
            } else if b == [dec(0)] && eff.steps.len() > 3 {
                eff.steps.truncate(3);
            }
            Some((eff, ()))
        },
    ));
    let a: Vec<u32> = best.steps[0]
        .stream("node:app")
        .iter()
        .map(|d| d.at)
        .collect();
    let b: Vec<u32> = best.steps[1]
        .stream("node:app")
        .iter()
        .map(|d| d.at)
        .collect();
    assert_eq!(best.steps.len(), 2);
    assert_eq!(a, [2, 5]);
    assert_eq!(b, [0]);
    assert!(!probed_past_cap);
    assert!(trials < 1000, "spent {trials} trials");
}

#[test]
fn shrink_streams_post_detour_reclear_truncation_does_not_probe_dropped_horizon() {
    let dec = |at: u32| ReplayDecision {
        at,
        pick: 1,
        among: None,
        nth: None,
    };
    let mut s0 = frame(vec![]);
    s0.streams.clear();
    s0.set_stream("node:app", vec![dec(0), dec(3)]);
    let mut s1 = frame(vec![]);
    s1.streams.clear();
    s1.set_stream("node:app", vec![dec(2), dec(40), dec(500)]);
    let mut s2 = frame(vec![]);
    s2.streams.clear();
    let tape = StatefulTape {
        steps: vec![s0, s1, s2],
        ..StatefulTape::default()
    };
    let mut probed_past_cap = false;
    let (best, (), trials) = tear_pbt_core::shrink::ready(shrink_streams(
        tape,
        (),
        1000,
        async |cand: &StatefulTape| {
            let a = cand.steps[0].stream("node:app");
            let b = cand.steps[1].stream("node:app");
            if b.len() == 1 && b[0].at > 128 {
                probed_past_cap = true;
            }
            // Phase 2 finds detour a=[1]; Phase 3 runs while b=[2, 40, 500]. In post-detour
            // re-clear, dropping 500 from b also truncates the tape from 3 steps to 2, triggering
            // LayoutChanged before the end of Stage::AfterPhase2Detour.
            let ok = (a == [dec(0), dec(3)] && b == [dec(2), dec(40), dec(500)])
                || (a == [dec(1)] && (b == [dec(2), dec(40), dec(500)] || b == [dec(2), dec(40)]));
            if !ok {
                return None;
            }
            let mut eff = cand.clone();
            if a == [dec(1)] && b == [dec(2), dec(40)] && eff.steps.len() > 2 {
                eff.steps.truncate(2);
            }
            Some((eff, ()))
        },
    ));
    let a: Vec<u32> = best.steps[0]
        .stream("node:app")
        .iter()
        .map(|d| d.at)
        .collect();
    let b: Vec<u32> = best.steps[1]
        .stream("node:app")
        .iter()
        .map(|d| d.at)
        .collect();
    assert_eq!(best.steps.len(), 2);
    assert_eq!(a, [1]);
    assert_eq!(b, [2, 40]);
    assert!(!probed_past_cap);
    assert!(trials < 1000, "spent {trials} trials");
}

#[test]
fn shrink_streams_drops_stale_horizon_when_sibling_shift_lowers_max_at_same_length() {
    let dec = |at: u32| ReplayDecision {
        at,
        pick: 1,
        among: None,
        nth: None,
    };
    let mut s0 = frame(vec![]);
    s0.streams.clear();
    s0.set_stream("node:a", vec![dec(2), dec(500)]);
    s0.set_stream("node:b", vec![dec(1)]);
    let mut s1 = frame(vec![]);
    s1.streams.clear();
    let tape = StatefulTape {
        steps: vec![s0, s1],
        ..StatefulTape::default()
    };
    let mut probed_past_cap = false;
    let (best, (), trials) = tear_pbt_core::shrink::ready(shrink_streams(
        tape,
        (),
        1000,
        async |cand: &StatefulTape| {
            let a = cand.steps[0].stream("node:a");
            let b = cand.steps[0].stream("node:b");
            if b == [dec(0)] && a.len() == 1 && a[0].at > 128 {
                probed_past_cap = true;
            }
            // Before node:b shifts [1] -> [0], node:a needs [2, 500], so Phase 3 records 500.
            // Once node:b shifts to [0], the effective tape moves node:a from [2, 500] to [2, 10]
            // (same length 2, lower max) and truncates from 2 steps to 1. Phase 4 must ignore 500.
            let ok = (b == [dec(1)] && a == [dec(2), dec(500)])
                || (b == [dec(0)] && (a == [dec(2), dec(500)] || a == [dec(2), dec(10)]));
            if !ok {
                return None;
            }
            let mut eff = cand.clone();
            if b == [dec(0)] {
                eff.steps[0].set_stream("node:a", vec![dec(2), dec(10)]);
                if eff.steps.len() > 1 {
                    eff.steps.truncate(1);
                }
            }
            Some((eff, ()))
        },
    ));
    let a: Vec<u32> = best.steps[0]
        .stream("node:a")
        .iter()
        .map(|d| d.at)
        .collect();
    let b: Vec<u32> = best.steps[0]
        .stream("node:b")
        .iter()
        .map(|d| d.at)
        .collect();
    assert_eq!(best.steps.len(), 1);
    assert_eq!(a, [2, 10]);
    assert_eq!(b, [0]);
    assert!(
        !probed_past_cap,
        "Phase 4 must not probe past 128 once node:a dropped from [2, 500] to [2, 10]"
    );
    assert!(trials < 250, "spent {trials} trials");
}

#[test]
fn shrink_streams_drops_stale_horizon_when_earlier_step_lowers_later_step_before_polish() {
    let dec = |at: u32, pick: u32| ReplayDecision {
        at,
        pick,
        among: None,
        nth: None,
    };

    // Case 1: earlier stream shifts [1] -> [0], lowering later stream [2, 500] -> [2, 10],
    // then the later stream polishes itself ([2, 10] -> [1, 10] -> [0, 10] / [2, 9]).
    let mut s0 = frame(vec![]);
    s0.streams.clear();
    s0.set_stream("node:a", vec![dec(1, 1)]);
    s0.set_stream("node:b", vec![dec(2, 1), dec(500, 1)]);
    let tape = StatefulTape {
        steps: vec![s0],
        ..StatefulTape::default()
    };
    let mut probed_past_cap = false;
    let (best, (), trials) = tear_pbt_core::shrink::ready(shrink_streams(
        tape,
        (),
        1000,
        async |cand: &StatefulTape| {
            let a = cand.steps[0].stream("node:a");
            let b = cand.steps[0].stream("node:b");
            if a == [dec(0, 1)] && b.len() == 1 && b[0].at > 128 {
                probed_past_cap = true;
            }
            let ok = (a == [dec(1, 1)] && b == [dec(2, 1), dec(500, 1)])
                || (a == [dec(0, 1)]
                    && (b == [dec(2, 1), dec(500, 1)]
                        || b == [dec(2, 1), dec(10, 1)]
                        || b == [dec(1, 1), dec(10, 1)]
                        || b == [dec(1, 1), dec(9, 1)]));
            if !ok {
                return None;
            }
            let mut eff = cand.clone();
            if a == [dec(0, 1)] && b == [dec(2, 1), dec(500, 1)] {
                eff.steps[0].set_stream("node:b", vec![dec(2, 1), dec(10, 1)]);
            }
            Some((eff, ()))
        },
    ));
    let b_ats: Vec<u32> = best.steps[0]
        .stream("node:b")
        .iter()
        .map(|d| d.at)
        .collect();
    assert_eq!(b_ats, [1, 9]);
    assert!(
        !probed_past_cap,
        "Phase 4 must not probe past 128 after node:a shift lowered node:b"
    );
    assert!(trials < 200, "spent {trials} trials");

    // Case 2: earlier stream lowers pick 2 -> 1, lowering later stream [2, 500] -> [2, 10],
    // then the later stream polishes itself.
    let mut s0 = frame(vec![]);
    s0.streams.clear();
    s0.set_stream("node:a", vec![dec(0, 2)]);
    s0.set_stream("node:b", vec![dec(2, 1), dec(500, 1)]);
    let tape = StatefulTape {
        steps: vec![s0],
        ..StatefulTape::default()
    };
    let mut probed_past_cap = false;
    let (best, (), trials) = tear_pbt_core::shrink::ready(shrink_streams(
        tape,
        (),
        1000,
        async |cand: &StatefulTape| {
            let a = cand.steps[0].stream("node:a");
            let b = cand.steps[0].stream("node:b");
            if a == [dec(0, 1)] && b.len() == 1 && b[0].at > 128 {
                probed_past_cap = true;
            }
            let ok = (a == [dec(0, 2)] && b == [dec(2, 1), dec(500, 1)])
                || (a == [dec(0, 1)]
                    && (b == [dec(2, 1), dec(500, 1)]
                        || b == [dec(2, 1), dec(10, 1)]
                        || b == [dec(1, 1), dec(10, 1)]
                        || b == [dec(1, 1), dec(9, 1)]));
            if !ok {
                return None;
            }
            let mut eff = cand.clone();
            if a == [dec(0, 1)] && b == [dec(2, 1), dec(500, 1)] {
                eff.steps[0].set_stream("node:b", vec![dec(2, 1), dec(10, 1)]);
            }
            Some((eff, ()))
        },
    ));
    let b_ats: Vec<u32> = best.steps[0]
        .stream("node:b")
        .iter()
        .map(|d| d.at)
        .collect();
    assert_eq!(b_ats, [1, 9]);
    assert!(
        !probed_past_cap,
        "Phase 4 must not probe past 128 after node:a pick drop lowered node:b"
    );
    assert!(trials < 200, "spent {trials} trials");

    // Case 3: one stream with two steps; step 0 shifts [1] -> [0], lowering step 1 [2, 500] ->
    // [2, 10], then step 1 polishes itself.
    let mut s0 = frame(vec![]);
    s0.streams.clear();
    s0.set_stream("node:a", vec![dec(1, 1)]);
    let mut s1 = frame(vec![]);
    s1.streams.clear();
    s1.set_stream("node:a", vec![dec(2, 1), dec(500, 1)]);
    let tape = StatefulTape {
        steps: vec![s0, s1],
        ..StatefulTape::default()
    };
    let mut probed_past_cap = false;
    let (best, (), trials) = tear_pbt_core::shrink::ready(shrink_streams(
        tape,
        (),
        1000,
        async |cand: &StatefulTape| {
            let first = cand.steps[0].stream("node:a");
            let second = cand.steps[1].stream("node:a");
            if first == [dec(0, 1)] && second.len() == 1 && second[0].at > 128 {
                probed_past_cap = true;
            }
            let ok = (first == [dec(1, 1)] && second == [dec(2, 1), dec(500, 1)])
                || (first == [dec(0, 1)]
                    && (second == [dec(2, 1), dec(500, 1)]
                        || second == [dec(2, 1), dec(10, 1)]
                        || second == [dec(1, 1), dec(10, 1)]
                        || second == [dec(1, 1), dec(9, 1)]));
            if !ok {
                return None;
            }
            let mut eff = cand.clone();
            if first == [dec(0, 1)] && second == [dec(2, 1), dec(500, 1)] {
                eff.steps[1].set_stream("node:a", vec![dec(2, 1), dec(10, 1)]);
            }
            Some((eff, ()))
        },
    ));
    let s1_ats: Vec<u32> = best.steps[1]
        .stream("node:a")
        .iter()
        .map(|d| d.at)
        .collect();
    assert_eq!(s1_ats, [1, 9]);
    assert!(
        !probed_past_cap,
        "Phase 4 must not probe past 128 after step 0 shift lowered step 1"
    );
    assert!(trials < 200, "spent {trials} trials");
}
