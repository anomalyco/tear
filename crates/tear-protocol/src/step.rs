//! Host-side task scheduling for Rust hosts that run the app's tasks themselves (an executor,
//! actors, green threads): report the runnable tasks at each scheduling point and
//! [`StepScheduler::pick`] decides which one runs, following the step's [`Schedule`] from tear,
//! and records a [`ScheduleLog`]. Return the scheduler from `tear_host::Test::scheduler`
//! and `tear_host::serve_tests` does the protocol side.
//!
//! The rule every strategy and every replay shares: numeric-only ids first in numeric order
//! (equal values broken by raw length, so "0" sorts before "00"), then other ids lexicographically;
//! demoted tasks last in the order they were demoted. A strict total order, so the order never
//! depends on the order tasks were reported in. Pick 0 runs the first; a pick `i > 0` runs the
//! `i`-th and demotes the one that would have run, so one deviation is a priority change point
//! that lasts for the rest of the step, as in PCT. This is the same rule as `StepScheduler` in
//! `@tear/host/effect` and `TearHost`, with the same seeded draws.

use crate::schedule::{ReplayDecision, Schedule, ScheduleDecision, ScheduleKind, ScheduleLog};
use std::cmp::Ordering;
use std::collections::{BTreeMap, BTreeSet};

/// A runnable task as the host's runtime reports it: an opaque id, and an optional label that
/// stays the same across code changes (saved schedules address tasks by it).
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Task {
    pub id: String,
    pub label: Option<String>,
}

impl Task {
    pub fn new(id: impl Into<String>) -> Self {
        Self {
            id: id.into(),
            label: None,
        }
    }

    #[must_use]
    pub fn labeled(mut self, label: impl Into<String>) -> Self {
        self.label = Some(label.into());
        self
    }

    fn name(&self) -> &str {
        self.label.as_deref().unwrap_or(&self.id)
    }
}

/// Defaults for strategies that don't say.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct StepSchedulerOptions {
    /// PCT: choice points to expect when the schedule has no `points` (default 8).
    pub pct_expected_points: u32,
    /// PCT depth when the schedule has no `depth` (default 2: one change point).
    pub pct_depth: u32,
}

impl Default for StepSchedulerOptions {
    fn default() -> Self {
        Self {
            pct_expected_points: 8,
            pct_depth: 2,
        }
    }
}

/// SplitMix64, bit for bit the generator `@tear/host` uses.
#[derive(Clone, Debug)]
struct SplitMix64(u64);

impl SplitMix64 {
    fn next_u64(&mut self) -> u64 {
        self.0 = self.0.wrapping_add(0x9E37_79B9_7F4A_7C15);
        let mut z = self.0;
        z = (z ^ (z >> 30)).wrapping_mul(0xBF58_476D_1CE4_E5B9);
        z = (z ^ (z >> 27)).wrapping_mul(0x94D0_49BB_1331_11EB);
        z ^ (z >> 31)
    }

    fn below(&mut self, width: u64) -> u64 {
        if width <= 1 {
            return 0;
        }
        let threshold = width.wrapping_neg() % width;
        loop {
            let x = self.next_u64();
            if x >= threshold {
                return x % width;
            }
        }
    }

    fn chance(&mut self, p: f64) -> bool {
        const SCALE: u64 = 1 << 53;
        (self.below(SCALE) as f64) < p * SCALE as f64
    }
}

/// Decides which runnable task runs at each scheduling point of one step and records the
/// decisions. See the module docs for the ordering rule.
///
/// - no schedule, or a replay without a matching decision: pick 0;
/// - `random`: pick 0 with probability 1/2, otherwise one of the others uniformly;
/// - `pct`: pick 0, except at `depth - 1` change points drawn among the first `points` choice
///   points, where one of the others runs;
/// - replay: a decision with `among` applies at the `nth` choice point whose runnable tasks have
///   those names and runs `among[pick]`; one without `among` applies at choice point `at`.
#[derive(Clone, Debug)]
pub struct StepScheduler {
    opts: StepSchedulerOptions,
    schedule: Option<Schedule>,
    rng: Option<SplitMix64>,
    change_points: BTreeSet<u64>,
    used: Vec<bool>,
    occurrences: BTreeMap<Vec<String>, u32>,
    demoted: Vec<String>,
    decisions: Vec<ScheduleDecision>,
    labels: BTreeMap<String, String>,
    forced: u64,
}

impl Default for StepScheduler {
    fn default() -> Self {
        Self::new(StepSchedulerOptions::default())
    }
}

impl StepScheduler {
    pub fn new(opts: StepSchedulerOptions) -> Self {
        Self {
            opts,
            schedule: None,
            rng: None,
            change_points: BTreeSet::new(),
            used: Vec::new(),
            occurrences: BTreeMap::new(),
            demoted: Vec::new(),
            decisions: Vec::new(),
            labels: BTreeMap::new(),
            forced: 0,
        }
    }

    /// Starts a step with tear's schedule (`None`: the default order).
    pub fn begin(&mut self, schedule: Option<Schedule>) {
        *self = Self::new(self.opts);
        if let Some(Schedule::Strategy {
            strategy,
            seed,
            depth,
            points,
            ..
        }) = &schedule
        {
            let mut rng = SplitMix64(*seed);
            if *strategy == ScheduleKind::Pct {
                let depth = depth.unwrap_or(self.opts.pct_depth).max(1);
                let k = points.unwrap_or(self.opts.pct_expected_points).max(1);
                for _ in 1..depth {
                    self.change_points.insert(rng.below(u64::from(k)));
                }
            }
            self.rng = Some(rng);
        }
        if let Some(Schedule::Replay { replay, .. }) = &schedule {
            self.used = vec![false; replay.len()];
        }
        self.schedule = schedule;
    }

    /// The round size the step's schedule announced: wait for that many calls before running.
    pub fn expected_calls(&self) -> usize {
        self.schedule
            .as_ref()
            .and_then(Schedule::calls)
            .map_or(1, |n| n.max(1) as usize)
    }

    /// The runnable tasks in the default order.
    pub fn order<'t>(&self, runnable: &'t [Task]) -> Vec<&'t Task> {
        let rank = |t: &Task| self.demoted.iter().position(|d| *d == t.id);
        let mut out: Vec<&Task> = runnable.iter().collect();
        out.sort_by(|a, b| match (rank(a), rank(b)) {
            (None, None) => compare_ids(&a.id, &b.id),
            (None, Some(_)) => Ordering::Less,
            (Some(_), None) => Ordering::Greater,
            (Some(x), Some(y)) => x.cmp(&y),
        });
        out
    }

    /// Picks the task to run among `runnable` (which must not be empty) and records the decision.
    /// Returns its index in `runnable`. A single runnable task is only counted.
    pub fn pick(&mut self, runnable: &[Task]) -> usize {
        assert!(!runnable.is_empty(), "pick needs a runnable task");
        if runnable.len() == 1 {
            self.forced += 1;
            return 0;
        }
        let ordered = self.order(runnable);
        let n = ordered.len();
        let names: Vec<String> = ordered.iter().map(|t| t.name().to_owned()).collect();
        let mut key = names.clone();
        key.sort();
        let nth = {
            let c = self.occurrences.entry(key.clone()).or_insert(0);
            *c += 1;
            *c
        };
        let point = self.decisions.len();
        let mut idx = 0usize;
        match &self.schedule {
            Some(Schedule::Replay { replay, .. }) => {
                if let Some(i) = find_by_label(replay, &self.used, &key, nth) {
                    self.used[i] = true;
                    idx = resolve_label(&replay[i], &names);
                } else if let Some(i) = replay
                    .iter()
                    .enumerate()
                    .position(|(i, d)| !self.used[i] && d.among.is_none() && d.at as usize == point)
                {
                    self.used[i] = true;
                    idx = (replay[i].pick as usize).min(n - 1);
                }
            }
            Some(Schedule::Strategy { strategy, .. }) => {
                let rng = self.rng.as_mut().expect("strategy has an rng");
                match strategy {
                    ScheduleKind::Random => {
                        if !rng.chance(0.5) {
                            idx = 1 + rng.below(n as u64 - 1) as usize;
                        }
                    }
                    ScheduleKind::Pct => {
                        if self.change_points.contains(&(point as u64)) {
                            idx = 1 + rng.below(n as u64 - 1) as usize;
                        }
                    }
                }
            }
            None => {}
        }
        if idx > 0 {
            let leader = ordered[0].id.clone();
            self.demoted.retain(|d| *d != leader);
            self.demoted.push(leader);
        }
        for t in &ordered {
            if let Some(l) = &t.label {
                self.labels.insert(t.id.clone(), l.clone());
            }
        }
        self.decisions.push(ScheduleDecision {
            pick: idx as u32,
            runnable: ordered.iter().map(|t| t.id.clone()).collect(),
        });
        let chosen = ordered[idx];
        runnable
            .iter()
            .position(|t| std::ptr::eq(t, chosen))
            .expect("chosen task is in runnable")
    }

    /// The replay's decisions addressed by label that matched no choice point so far (the
    /// code renamed a task, or the race moved). They never apply by index on the way: an
    /// earlier choice point can't know a label won't come later. A host that wants the
    /// fallback runs the step again with these addressed by index (`among` and `nth` dropped)
    /// and flags it, as tear's engine does for its switch.
    pub fn unmatched(&self) -> Vec<ReplayDecision> {
        match &self.schedule {
            Some(Schedule::Replay { replay, .. }) => replay
                .iter()
                .zip(&self.used)
                .filter(|(d, used)| d.among.is_some() && !**used)
                .map(|(d, _)| d.clone())
                .collect(),
            _ => Vec::new(),
        }
    }

    /// The step's log so far.
    pub fn log(&self) -> ScheduleLog {
        ScheduleLog {
            decisions: self.decisions.clone(),
            labels: self.labels.clone(),
            forced: self.forced,
        }
    }
}

fn find_by_label(
    replay: &[ReplayDecision],
    used: &[bool],
    key: &[String],
    nth: u32,
) -> Option<usize> {
    replay.iter().enumerate().position(|(i, d)| {
        if used[i] || d.nth.unwrap_or(1) != nth {
            return false;
        }
        let Some(among) = &d.among else {
            return false;
        };
        let mut k = among.clone();
        k.sort();
        k == key
    })
}

/// The index in `names` of the task `d` ran: `among[pick]`, counting duplicate names.
fn resolve_label(d: &ReplayDecision, names: &[String]) -> usize {
    let among = d.among.as_deref().unwrap_or_default();
    let pick = (d.pick as usize).min(among.len().saturating_sub(1));
    let Some(target) = among.get(pick) else {
        return 0;
    };
    let dup = among[..pick].iter().filter(|n| *n == target).count();
    names
        .iter()
        .enumerate()
        .filter(|(_, n)| *n == target)
        .nth(dup)
        .or_else(|| names.iter().enumerate().find(|(_, n)| *n == target))
        .map_or(0, |(i, _)| i)
}

fn is_ascii_digits(s: &str) -> bool {
    !s.is_empty() && s.bytes().all(|b| b.is_ascii_digit())
}

fn compare_numeric(a: &str, b: &str) -> Ordering {
    let a_trim = a.trim_start_matches('0');
    let b_trim = b.trim_start_matches('0');
    a_trim
        .len()
        .cmp(&b_trim.len())
        .then_with(|| a_trim.cmp(b_trim))
        .then_with(|| a.len().cmp(&b.len()))
}

/// Orders task ids: numeric-only ids first, in numeric order (equal values break by raw
/// length, so `"0"` sorts before `"00"`), then other ids lexicographically. A strict total
/// order, so the order of the runnable set never depends on the order it was reported in.
pub fn compare_ids(a: &str, b: &str) -> Ordering {
    match (is_ascii_digits(a), is_ascii_digits(b)) {
        (true, true) => compare_numeric(a, b),
        (true, false) => Ordering::Less,
        (false, true) => Ordering::Greater,
        (false, false) => a.cmp(b),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn tasks(ids: &[&str]) -> Vec<Task> {
        ids.iter().map(|id| Task::new(*id)).collect()
    }

    fn drive(s: &mut StepScheduler, schedule: Option<Schedule>, points: usize) -> Vec<String> {
        s.begin(schedule);
        let ts = tasks(&["1", "2", "3"]);
        (0..points).map(|_| ts[s.pick(&ts)].id.clone()).collect()
    }

    fn drive_ids(
        s: &mut StepScheduler,
        schedule: Option<Schedule>,
        ts: &[Task],
        points: usize,
    ) -> String {
        s.begin(schedule);
        (0..points)
            .map(|_| ts[s.pick(ts)].id.clone())
            .collect::<Vec<_>>()
            .join(",")
    }

    fn by_index(picks: &[(u32, u32)]) -> Schedule {
        Schedule::Replay {
            replay: picks
                .iter()
                .map(|&(at, pick)| ReplayDecision {
                    at,
                    pick,
                    among: None,
                    nth: None,
                })
                .collect(),
            calls: None,
        }
    }

    fn strategy(
        strategy: ScheduleKind,
        seed: u64,
        depth: Option<u32>,
        points: Option<u32>,
    ) -> Schedule {
        Schedule::Strategy {
            strategy,
            seed,
            depth,
            points,
            calls: None,
        }
    }

    #[test]
    fn defaults_to_ascending_ids_and_counts_forced_points() {
        let mut s = StepScheduler::default();
        s.begin(None);
        assert_eq!(s.pick(&tasks(&["7"])), 0);
        let ts = tasks(&["10", "9"]);
        assert_eq!(ts[s.pick(&ts)].id, "9");
        assert_eq!(s.log().forced, 1);
        assert_eq!(s.log().decisions[0].runnable, vec!["9", "10"]);
    }

    #[test]
    fn a_deviation_demotes_the_default_task_for_the_rest_of_the_step() {
        let mut s = StepScheduler::default();
        assert_eq!(drive(&mut s, Some(by_index(&[(0, 1)])), 3), ["2", "2", "2"]);
        assert_eq!(
            drive(&mut s, Some(by_index(&[(0, 1), (1, 1)])), 3),
            ["2", "3", "3"]
        );
    }

    #[test]
    fn strategies_replay_from_their_own_log_by_label_and_by_index() {
        for schedule in [
            strategy(ScheduleKind::Random, 42, None, None),
            strategy(ScheduleKind::Pct, 7, Some(3), Some(4)),
        ] {
            let mut s = StepScheduler::default();
            let ran = drive(&mut s, Some(schedule.clone()), 12);
            let log = s.log();
            assert_eq!(
                drive(&mut StepScheduler::default(), Some(schedule), 12),
                ran
            );
            let labeled = Schedule::Replay {
                replay: log.addressed(),
                calls: None,
            };
            assert_eq!(drive(&mut StepScheduler::default(), Some(labeled), 12), ran);
            let picks: Vec<(u32, u32)> = log
                .decisions
                .iter()
                .enumerate()
                .filter(|(_, d)| d.pick != 0)
                .map(|(i, d)| (i as u32, d.pick))
                .collect();
            assert_eq!(
                drive(&mut StepScheduler::default(), Some(by_index(&picks)), 12),
                ran
            );
        }
    }

    /// The same seeds give the same runs in `@tear/host` (`test/schedule.test.ts`).
    #[test]
    fn matches_the_typescript_scheduler_draws() {
        let mut s = StepScheduler::default();
        let random = drive(
            &mut s,
            Some(strategy(ScheduleKind::Random, 42, None, None)),
            10,
        );
        let pct = drive(
            &mut s,
            Some(strategy(ScheduleKind::Pct, u64::MAX, Some(3), Some(6))),
            10,
        );
        assert_eq!(
            (random.join(""), pct.join("")),
            (RANDOM_VECTOR.to_owned(), PCT_VECTOR.to_owned())
        );

        // Mixed and leading-zero ids: the engine, this scheduler, @tear/host and TearHost
        // must order them alike (the old comparators disagreed here), so pin the draws too.
        let mixed = tasks(&["1a", "2", "10", "00", "0"]);
        assert_eq!(
            StepScheduler::default()
                .order(&mixed)
                .iter()
                .map(|t| t.id.as_str())
                .collect::<Vec<_>>(),
            ["0", "00", "2", "10", "1a"]
        );
        let random = drive_ids(
            &mut StepScheduler::default(),
            Some(strategy(ScheduleKind::Random, 42, None, None)),
            &mixed,
            10,
        );
        let pct = drive_ids(
            &mut StepScheduler::default(),
            Some(strategy(ScheduleKind::Pct, u64::MAX, Some(3), Some(6))),
            &mixed,
            10,
        );
        assert_eq!(
            (random.as_str(), pct.as_str()),
            (MIXED_RANDOM_VECTOR, MIXED_PCT_VECTOR)
        );
    }

    const RANDOM_VECTOR: &str = "3311311212";
    const PCT_VECTOR: &str = "1133333333";
    /// The same vector as `test/schedule.test.ts` ("draws the same decisions ... for mixed
    /// and leading-zero ids") and `StepSchedulerTests.swift`.
    const MIXED_RANDOM_VECTOR: &str = "1a,2,0,10,0,10,10,2,1a,2";
    const MIXED_PCT_VECTOR: &str = "0,0,2,1a,2,2,2,2,2,2";

    /// A labelled decision that matches nothing is reported, never applied by index on the way;
    /// replayed by index it applies where it was made, and the caller flags the fallback.
    #[test]
    fn a_renamed_label_is_reported_unmatched_and_replays_by_index() {
        let renamed = ReplayDecision {
            at: 1,
            pick: 1,
            among: Some(vec!["old-a".into(), "old-b".into()]),
            nth: Some(1),
        };
        let race = [Task::new("1").labeled("a"), Task::new("2").labeled("b")];
        let mut s = StepScheduler::default();
        s.begin(Some(Schedule::Replay {
            replay: vec![renamed.clone()],
            calls: None,
        }));
        let ran: Vec<usize> = (0..2).map(|_| s.pick(&race)).collect();
        assert_eq!(ran, [0, 0], "an unmatched label applies nowhere");
        assert_eq!(s.unmatched(), vec![renamed.clone()]);

        let mut again = StepScheduler::default();
        again.begin(Some(Schedule::Replay {
            replay: vec![ReplayDecision {
                among: None,
                nth: None,
                ..renamed
            }],
            calls: None,
        }));
        let ran: Vec<usize> = (0..2).map(|_| again.pick(&race)).collect();
        assert_eq!(ran, [0, 1], "by index, at choice point 1");
        assert!(again.unmatched().is_empty());

        let mut matched = StepScheduler::default();
        matched.begin(Some(Schedule::Replay {
            replay: vec![ReplayDecision {
                at: 0,
                pick: 1,
                among: Some(vec!["a".into(), "b".into()]),
                nth: Some(2),
            }],
            calls: None,
        }));
        matched.pick(&race);
        assert_eq!(
            matched.unmatched().len(),
            1,
            "not yet: its occurrence is the second"
        );
        matched.pick(&race);
        assert!(matched.unmatched().is_empty());
    }

    #[test]
    fn label_addressing_survives_an_extra_choice_point_earlier() {
        let mut s = StepScheduler::default();
        s.begin(None);
        let race = [
            Task::new("1").labeled("charge"),
            Task::new("2").labeled("cashback"),
        ];
        s.pick(&race);
        s.pick(&race);
        let mut log = s.log();
        log.decisions[1].pick = 1;
        let saved = log.addressed();

        // The new code runs an audit pair first: two more choice points before the race.
        let audit = [
            Task::new("1").labeled("audit-a"),
            Task::new("2").labeled("audit-b"),
        ];
        let race = [
            Task::new("3").labeled("charge"),
            Task::new("4").labeled("cashback"),
        ];
        let run = |schedule: Schedule| {
            let mut s = StepScheduler::default();
            s.begin(Some(schedule));
            s.pick(&audit);
            s.pick(&audit);
            s.pick(&race);
            race[s.pick(&race)].label.clone().unwrap()
        };
        let labeled = Schedule::Replay {
            replay: saved.clone(),
            calls: None,
        };
        assert_eq!(run(labeled), "cashback");
        let index_only = Schedule::Replay {
            replay: saved
                .into_iter()
                .map(|d| ReplayDecision {
                    among: None,
                    nth: None,
                    ..d
                })
                .collect(),
            calls: None,
        };
        assert_eq!(
            run(index_only),
            "charge",
            "the index now points at an audit choice"
        );
    }

    #[test]
    fn order_is_a_strict_total_order_across_mixed_and_leading_zero_ids() {
        let s = StepScheduler::default();
        // Previously ["10", "1a", "2"] formed a cycle ("10" < "1a" < "2" < "10")
        // and ["0", "00"] compared equal, making order() input-order-dependent.
        let cases = [
            vec!["1a", "2", "10"],
            vec!["1a", "10", "2"],
            vec!["10", "1a", "2"],
            vec!["2", "10", "1a"],
        ];
        let want = vec!["2", "10", "1a"];
        for ids in cases {
            let ts = tasks(&ids);
            let got: Vec<&str> = s.order(&ts).into_iter().map(|t| t.id.as_str()).collect();
            assert_eq!(got, want, "input={ids:?}");
        }

        let z1 = tasks(&["00", "0", "+1", "18446744073709551616", "9"]);
        let z2 = tasks(&["+1", "9", "0", "18446744073709551616", "00"]);
        let o1: Vec<&str> = s.order(&z1).into_iter().map(|t| t.id.as_str()).collect();
        let o2: Vec<&str> = s.order(&z2).into_iter().map(|t| t.id.as_str()).collect();
        assert_eq!(o1, vec!["0", "00", "9", "18446744073709551616", "+1"]);
        assert_eq!(o1, o2);
    }
}
