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

use crate::schedule::{
    ReplayDecision, Schedule, ScheduleDecision, ScheduleKind, ScheduleLog, MAX_PCT_DEPTH,
};
use std::cmp::Ordering;
use std::collections::{BTreeMap, BTreeSet, HashMap};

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
    /// PCT depth when the schedule has no `depth` (default 2: one change point), clamped to
    /// 1 to [`MAX_PCT_DEPTH`] by [`StepScheduler`].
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
///   points, where one of the others runs; depth is capped at [`MAX_PCT_DEPTH`];
/// - replay: a decision with `among` applies at the `nth` choice point whose runnable tasks have
///   those names and runs `among[pick]`; one without `among` applies at choice point `at`.
#[derive(Clone, Debug)]
struct ReplayIndex {
    by_at: HashMap<u32, Vec<usize>>,
    by_label: HashMap<(Vec<String>, u32), Vec<usize>>,
    has_labels: bool,
}

#[derive(Clone, Debug)]
pub struct StepScheduler {
    opts: StepSchedulerOptions,
    schedule: Option<Schedule>,
    rng: Option<SplitMix64>,
    change_points: BTreeSet<u64>,
    used: Vec<bool>,
    occurrences: BTreeMap<Vec<String>, u32>,
    demoted: Vec<String>,
    demoted_rank: HashMap<String, usize>,
    replay_index: Option<ReplayIndex>,
    decisions: Vec<ScheduleDecision>,
    labels: BTreeMap<String, String>,
    forced: u64,
    total_choices: u64,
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
            demoted_rank: HashMap::new(),
            replay_index: None,
            decisions: Vec::new(),
            labels: BTreeMap::new(),
            forced: 0,
            total_choices: 0,
        }
    }

    /// Starts a step with tear's schedule (`None`: the default order).
    pub fn begin(&mut self, schedule: Option<Schedule>) {
        self.begin_with_continuation(schedule, false);
    }

    /// Starts a request with tear's schedule. A step has several requests, its act and then its
    /// turn; the turn is a `continuation`. A continuation keeps the step's demotions, so a
    /// replay's turn orders its statements as the recorded one did, and under the same strategy
    /// it also keeps the PCT change points, choice counter and PRNG: the turn must not re-apply a
    /// change point the act already spent. Only the request's own decision log starts over. The
    /// engine's `points` estimate may grow between the act and the turn; that is the same step,
    /// so a continuation never compares it.
    pub fn begin_with_continuation(&mut self, schedule: Option<Schedule>, continuation: bool) {
        if continuation {
            let current = match &self.schedule {
                Some(Schedule::Strategy { strategy, .. }) => Some(*strategy),
                _ => None,
            };
            let next = match &schedule {
                Some(Schedule::Strategy { strategy, .. }) => Some(*strategy),
                _ => None,
            };
            if let (Some(current), Some(next)) = (current, next) {
                if current == next {
                    self.schedule = schedule;
                    self.decisions.clear();
                    self.labels.clear();
                    self.forced = 0;
                    return;
                }
            }
            let demoted = std::mem::take(&mut self.demoted);
            self.reset(schedule);
            self.demoted = demoted;
            for (rank, id) in self.demoted.iter().enumerate() {
                self.demoted_rank.insert(id.clone(), rank);
            }
            return;
        }
        self.reset(schedule);
    }

    fn reset(&mut self, schedule: Option<Schedule>) {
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
                let depth = depth.unwrap_or(self.opts.pct_depth).clamp(1, MAX_PCT_DEPTH);
                let k = points.unwrap_or(self.opts.pct_expected_points).max(1);
                for _ in 1..depth {
                    self.change_points.insert(rng.below(u64::from(k)));
                }
            }
            self.rng = Some(rng);
        }
        if let Some(Schedule::Replay { replay, .. }) = &schedule {
            self.used = vec![false; replay.len()];
            let mut by_at: HashMap<u32, Vec<usize>> = HashMap::new();
            let mut by_label: HashMap<(Vec<String>, u32), Vec<usize>> = HashMap::new();
            let mut has_labels = false;
            for (i, decision) in replay.iter().enumerate() {
                if let Some(among) = &decision.among {
                    has_labels = true;
                    let mut key = among.clone();
                    key.sort();
                    by_label
                        .entry((key, decision.nth.unwrap_or(1)))
                        .or_default()
                        .push(i);
                } else {
                    by_at.entry(decision.at).or_default().push(i);
                }
            }
            self.replay_index = Some(ReplayIndex {
                by_at,
                by_label,
                has_labels,
            });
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
        let mut out: Vec<&Task> = runnable.iter().collect();
        out.sort_by_cached_key(|task| {
            let rank = self.demoted_rank.get(&task.id).copied();
            (
                rank.is_some(),
                rank.unwrap_or(0),
                IdKey::new(task.id.as_str()),
            )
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
        let point = self.total_choices;
        self.total_choices += 1;
        let mut idx = 0usize;
        match &self.schedule {
            Some(Schedule::Replay { replay, .. }) => {
                let index = self.replay_index.as_ref();
                let mut label_hit = false;
                if index.is_some_and(|index| index.has_labels) {
                    let names: Vec<String> = ordered.iter().map(|t| t.name().to_owned()).collect();
                    let mut key = names.clone();
                    key.sort();
                    let nth = {
                        let c = self.occurrences.entry(key.clone()).or_insert(0);
                        *c += 1;
                        *c
                    };
                    if let Some(i) = index
                        .and_then(|index| index.by_label.get(&(key, nth)))
                        .and_then(|indices| indices.iter().copied().find(|&i| !self.used[i]))
                    {
                        self.used[i] = true;
                        idx = resolve_label(&replay[i], &names);
                        label_hit = true;
                    }
                }
                if !label_hit {
                    if let Some(i) = u32::try_from(point)
                        .ok()
                        .and_then(|at| index.and_then(|index| index.by_at.get(&at)))
                        .and_then(|indices| indices.iter().copied().find(|&i| !self.used[i]))
                    {
                        self.used[i] = true;
                        idx = (replay[i].pick as usize).min(n - 1);
                    }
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
                        if self.change_points.contains(&point) {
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
            self.demoted_rank.clear();
            for (rank, id) in self.demoted.iter().enumerate() {
                self.demoted_rank.insert(id.clone(), rank);
            }
        }
        for t in &ordered {
            if let Some(l) = &t.label {
                if self.labels.get(&t.id) != Some(l) {
                    self.labels.insert(t.id.clone(), l.clone());
                }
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

    /// The number of choice points recorded so far.
    pub fn decision_count(&self) -> usize {
        self.decisions.len()
    }

    /// The number of forced (single-runnable) points counted so far.
    pub fn forced_count(&self) -> u64 {
        self.forced
    }

    /// How much scheduling work has been recorded, without cloning the log.
    pub fn progress(&self) -> (usize, u64) {
        (self.decisions.len(), self.forced)
    }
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

/// A task id's precomputed sort key: numeric ids by significant digits then raw length,
/// then all other ids lexicographically, matching [`compare_ids`] exactly.
#[derive(Debug, PartialEq, Eq, PartialOrd, Ord)]
enum IdKey<'a> {
    Numeric {
        significant_len: usize,
        significant: &'a str,
        raw_len: usize,
    },
    Text(&'a str),
}

impl<'a> IdKey<'a> {
    fn new(id: &'a str) -> Self {
        if is_ascii_digits(id) {
            let significant = id.trim_start_matches('0');
            Self::Numeric {
                significant_len: significant.len(),
                significant,
                raw_len: id.len(),
            }
        } else {
            Self::Text(id)
        }
    }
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

    #[test]
    fn pct_depth_is_capped_at_max() {
        assert_eq!(MAX_PCT_DEPTH, 1024);
        let seed = u64::MAX;
        let ts = tasks(&["1a", "2", "10", "00", "0"]);
        let schedule = |depth| strategy(ScheduleKind::Pct, seed, Some(depth), Some(6));
        let mut capped = StepScheduler::default();
        let max_ran = drive_ids(&mut capped, Some(schedule(MAX_PCT_DEPTH)), &ts, 12);

        let start = std::time::Instant::now();
        let mut huge = StepScheduler::default();
        let huge_ran = drive_ids(&mut huge, Some(schedule(1_000_000)), &ts, 12);
        let elapsed = start.elapsed();
        assert_eq!(huge_ran, max_ran);
        assert_eq!(huge.log(), capped.log());
        assert!(
            elapsed < std::time::Duration::from_millis(500),
            "capped begin and picks took {elapsed:?}"
        );

        let mut raw = StepScheduler::default();
        raw.begin(Some(schedule(u32::MAX)));

        let opts = StepSchedulerOptions {
            pct_depth: 1_000_000,
            ..StepSchedulerOptions::default()
        };
        let mut from_opts = StepScheduler::new(opts);
        let opts_ran = drive_ids(
            &mut from_opts,
            Some(strategy(ScheduleKind::Pct, seed, None, Some(6))),
            &ts,
            12,
        );
        assert_eq!(opts_ran, max_ran);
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
    fn a_later_request_of_the_same_step_continues_its_strategy_and_a_new_step_starts_over() {
        let schedule = strategy(ScheduleKind::Pct, 6, Some(2), Some(2));
        let mut s = StepScheduler::default();
        s.begin(Some(schedule.clone()));
        let ts = tasks(&["1", "2", "3"]);
        assert_eq!(ts[s.pick(&ts)].id, "3");
        // The step's next request: point 1 is not the change point (0), so the default order
        // runs. The engine's `points` estimate may have grown; the same step keeps its change
        // points and PRNG.
        s.begin_with_continuation(Some(strategy(ScheduleKind::Pct, 6, Some(2), Some(8))), true);
        let ts = tasks(&["2", "3"]);
        assert_eq!(ts[s.pick(&ts)].id, "2");
        // A new step draws change point 0 again and runs the third task.
        s.begin(Some(schedule));
        let ts = tasks(&["1", "2", "3"]);
        assert_eq!(ts[s.pick(&ts)].id, "3");
    }

    #[test]
    fn a_replays_turn_keeps_the_acts_demotions_and_a_new_step_does_not() {
        let mut s = StepScheduler::default();
        s.begin(Some(by_index(&[(0, 1)])));
        let ts = tasks(&["1", "2"]);
        assert_eq!(ts[s.pick(&ts)].id, "2");
        s.begin_with_continuation(
            Some(Schedule::Replay {
                replay: Vec::new(),
                calls: None,
            }),
            true,
        );
        let ts = tasks(&["1", "3"]);
        assert_eq!(ts[s.pick(&ts)].id, "3");
        s.begin(Some(Schedule::Replay {
            replay: Vec::new(),
            calls: None,
        }));
        let ts = tasks(&["1", "3"]);
        assert_eq!(ts[s.pick(&ts)].id, "1");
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

    /// The scheduler as it was before optimization: the reference for equivalence checks.
    #[derive(Clone)]
    struct NaiveScheduler {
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

    impl NaiveScheduler {
        fn new(opts: StepSchedulerOptions) -> Self {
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

        fn begin(&mut self, schedule: Option<Schedule>) {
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

        fn order<'t>(&self, runnable: &'t [Task]) -> Vec<&'t Task> {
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

        fn pick(&mut self, runnable: &[Task]) -> usize {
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
                    if let Some(i) = naive_find_by_label(replay, &self.used, &key, nth) {
                        self.used[i] = true;
                        idx = resolve_label(&replay[i], &names);
                    } else if let Some(i) = replay.iter().enumerate().position(|(i, d)| {
                        !self.used[i] && d.among.is_none() && d.at as usize == point
                    }) {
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

        fn unmatched(&self) -> Vec<ReplayDecision> {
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

        fn log(&self) -> ScheduleLog {
            ScheduleLog {
                decisions: self.decisions.clone(),
                labels: self.labels.clone(),
                forced: self.forced,
            }
        }

        fn progress(&self) -> (usize, u64) {
            (self.decisions.len(), self.forced)
        }
    }

    fn naive_find_by_label(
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

    struct TestRng(u64);

    impl TestRng {
        fn new(seed: u64) -> Self {
            Self(seed)
        }

        fn next(&mut self) -> u64 {
            self.0 = self.0.wrapping_add(0x9E37_79B9_7F4A_7C15);
            let mut z = self.0;
            z = (z ^ (z >> 30)).wrapping_mul(0xBF58_476D_1CE4_E5B9);
            z = (z ^ (z >> 27)).wrapping_mul(0x94D0_49BB_1331_11EB);
            z ^ (z >> 31)
        }

        fn below(&mut self, n: usize) -> usize {
            (self.next() % n as u64) as usize
        }

        fn bool(&mut self) -> bool {
            self.next() & 1 == 1
        }

        fn shuffle<T>(&mut self, items: &mut [T]) {
            for i in (1..items.len()).rev() {
                let j = self.below(i + 1);
                items.swap(i, j);
            }
        }
    }

    fn random_pool(rng: &mut TestRng, with_labels: bool) -> Vec<Task> {
        let ids = [
            "1",
            "2",
            "10",
            "0",
            "00",
            "1a",
            "999999999999999999999999999999999999999",
            "18446744073709551616",
            "3",
            "é",
        ];
        let count = 2 + rng.below(ids.len() - 1);
        let mut chosen: Vec<&str> = ids.to_vec();
        rng.shuffle(&mut chosen);
        chosen.truncate(count);
        let labels = ["a", "b", "a", "c", "x y", ""];
        chosen
            .into_iter()
            .map(|id| {
                let t = Task::new(id);
                if with_labels && rng.below(3) != 0 {
                    let label = labels[rng.below(labels.len())];
                    t.labeled(label)
                } else {
                    t
                }
            })
            .collect()
    }

    fn random_runnable(rng: &mut TestRng, tasks: &[Task]) -> Vec<Task> {
        let mut subset: Vec<Task> = tasks.to_vec();
        rng.shuffle(&mut subset);
        let max = subset.len();
        let len = if rng.below(6) == 0 {
            1
        } else {
            2 + rng.below(max.max(2) - 1)
        };
        subset.truncate(len.min(max));
        subset
    }

    fn mutated_exact_replay(log: &ScheduleLog, rng: &mut TestRng) -> Vec<ReplayDecision> {
        let mut replay = Vec::new();
        for (i, d) in log.decisions.iter().enumerate() {
            if d.pick != 0 || rng.below(4) == 0 {
                let pick = d.pick + u32::from(rng.below(3) == 0);
                replay.push(ReplayDecision {
                    at: i as u32,
                    pick,
                    among: None,
                    nth: None,
                });
            }
        }
        if let Some(first) = replay.first().cloned() {
            replay.push(ReplayDecision {
                at: first.at,
                pick: 1,
                among: None,
                nth: None,
            });
        }
        if rng.bool() {
            replay.push(ReplayDecision {
                at: 0,
                pick: 1,
                among: Some(vec!["renamed-a".into(), "renamed-b".into()]),
                nth: Some(1),
            });
        }
        rng.shuffle(&mut replay);
        replay
    }

    fn mixed_label_replay(log: &ScheduleLog, rng: &mut TestRng) -> Vec<ReplayDecision> {
        let mut replay = log.addressed();
        for d in &mut replay {
            match rng.below(4) {
                0 => {
                    if let Some(among) = &mut d.among {
                        *among = among.iter().map(|n| format!("renamed:{n}")).collect();
                    }
                }
                1 => d.pick = 0,
                2 => d.pick += 1,
                _ => {}
            }
        }
        if let Some(first) = replay.first().cloned() {
            let mut duplicate = first.clone();
            duplicate.pick += 1;
            replay.push(duplicate);
        }
        for (i, d) in log.decisions.iter().enumerate() {
            if rng.below(3) == 0 {
                replay.push(ReplayDecision {
                    at: i as u32,
                    pick: d.pick + 1,
                    among: None,
                    nth: None,
                });
            }
            if rng.below(5) == 0 {
                replay.push(ReplayDecision {
                    at: i as u32,
                    pick: 1,
                    among: Some(vec!["ghost-1".into(), "ghost-2".into()]),
                    nth: Some((i + 1) as u32),
                });
            }
        }
        rng.shuffle(&mut replay);
        replay
    }

    #[test]
    fn optimized_scheduler_is_bit_exact_with_the_naive_reference() {
        let opts = StepSchedulerOptions::default();
        for seed in 0..12u64 {
            let mut rng = TestRng::new(0x1820 + seed);
            let with_labels = seed % 2 == 0;
            let tasks = random_pool(&mut rng, with_labels);
            let mut actual = StepScheduler::new(opts);
            let mut naive = NaiveScheduler::new(opts);
            let mut last_log: Option<ScheduleLog> = None;
            for step in 0..6 {
                let schedule = match step {
                    0 => None,
                    1 => Some(Schedule::default_order()),
                    2 => Some(Schedule::Strategy {
                        strategy: ScheduleKind::Random,
                        seed: rng.next(),
                        depth: None,
                        points: None,
                        calls: None,
                    }),
                    3 => Some(Schedule::Strategy {
                        strategy: ScheduleKind::Pct,
                        seed: rng.next(),
                        depth: Some(1 + rng.below(4) as u32),
                        points: Some(1 + rng.below(8) as u32),
                        calls: None,
                    }),
                    4 => last_log.as_ref().map(|log| Schedule::Replay {
                        replay: mutated_exact_replay(log, &mut rng),
                        calls: None,
                    }),
                    _ => last_log.as_ref().map(|log| Schedule::Replay {
                        replay: mixed_label_replay(log, &mut rng),
                        calls: None,
                    }),
                };
                actual.begin(schedule.clone());
                naive.begin(schedule);
                for pick in 0..24 {
                    let runnable = random_runnable(&mut rng, &tasks);
                    let actual_pick = actual.pick(&runnable);
                    let naive_pick = naive.pick(&runnable);
                    assert_eq!(
                        actual_pick,
                        naive_pick,
                        "seed={seed} step={step} pick={pick} runnable={:?}",
                        runnable
                            .iter()
                            .map(|t| (&t.id, &t.label))
                            .collect::<Vec<_>>()
                    );
                    let actual_order: Vec<&str> = actual
                        .order(&runnable)
                        .iter()
                        .map(|t| t.id.as_str())
                        .collect();
                    let naive_order: Vec<&str> = naive
                        .order(&runnable)
                        .iter()
                        .map(|t| t.id.as_str())
                        .collect();
                    assert_eq!(actual_order, naive_order);
                    assert_eq!(
                        actual.unmatched(),
                        naive.unmatched(),
                        "seed={seed} step={step} pick={pick}"
                    );
                    let actual_log = actual.log();
                    assert_eq!(
                        actual_log,
                        naive.log(),
                        "seed={seed} step={step} pick={pick}"
                    );
                    let (decisions, forced) = actual.progress();
                    assert_eq!(actual.decision_count(), decisions);
                    assert_eq!(actual.forced_count(), forced);
                    assert_eq!((decisions, forced), naive.progress());
                    assert_eq!(
                        (decisions, forced),
                        (actual_log.decisions.len(), actual_log.forced)
                    );
                }
                assert_eq!(actual.log(), naive.log());
                last_log = Some(actual.log());
            }
        }
    }
}
