//! Per-stream schedules for systems: which strategy each named stream (`switch`,
//! `platform:<node>`, `runtime:<node>`, `db:<node>`) follows in exploring runs, and the scheduler
//! the engine itself runs for streams it decides (the switch).

use super::{ScheduleStrategy, MAX_PCT_DEPTH};
use crate::tape::stream_level;
use std::cmp::Ordering;
use tear_pbt_core::derive_subseed;
use tear_protocol::{ReplayDecision, Schedule, ScheduleKind, ScheduleLog, StepScheduler, Task};

/// PCT's expected choice points on a burst step (a release of held traffic, a clock move, a step
/// whose ready set grew to two or more): PCT draws its change points among the first `points`
/// choice points, and a quiet earlier step's estimate of 1 would starve every later deviation.
pub const PCT_BURST_FLOOR: u32 = 8;

/// The least PCT `points` estimate on an ordinary step. A deviation can make a step's later
/// choice points disappear, so the estimates a run learns can stay below what the step makes in
/// its default order (a fiber race at choice point 2 of a step whose deviations at 0 or 1 leave
/// it two): the floor keeps the first few reachable.
pub const PCT_POINTS_FLOOR: u32 = 4;

/// What one stream does in an exploring run.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum StreamStrategy {
    /// Decide with this strategy.
    Strategy(ScheduleStrategy),
    /// The default order (pick 0 everywhere), still recorded.
    Default,
    /// Send no schedule: the host keeps its own order (the switch, which tear decides, runs its
    /// default order).
    None,
}

impl StreamStrategy {
    /// Parses `random`, `pct`, `pct:<depth>`, `default` or `none`.
    pub fn parse(s: &str) -> Option<Self> {
        match s {
            "default" => Some(Self::Default),
            "none" => Some(Self::None),
            _ => ScheduleStrategy::parse(s).map(Self::Strategy),
        }
    }
}

/// The strategies of a run's streams: one for every stream, with per-stream overrides
/// (`--schedule pct`, `--schedule switch=pct,runtime=default,platform=none`).
#[derive(Clone, Debug, Default, PartialEq, Eq)]
pub struct ScheduleSpec {
    /// For streams without an override (`None`: the default order).
    pub global: Option<StreamStrategy>,
    /// By stream class (`switch`, `platform`, `runtime`, `db`) or exact stream name
    /// (`runtime:server`, `db:server`); an exact name wins over its class.
    pub overrides: Vec<(String, StreamStrategy)>,
}

impl ScheduleSpec {
    /// Every stream follows `strategy`.
    pub fn all(strategy: StreamStrategy) -> Self {
        Self {
            global: Some(strategy),
            overrides: Vec::new(),
        }
    }

    /// Adds an override for a stream class or name.
    #[must_use]
    pub fn with(mut self, stream: impl Into<String>, strategy: StreamStrategy) -> Self {
        self.overrides.push((stream.into(), strategy));
        self
    }

    /// Parses a comma-separated list of `strategy` (every stream) and `stream=strategy`
    /// entries.
    pub fn parse(s: &str) -> Result<Self, String> {
        let mut spec = Self::default();
        for part in s.split(',').map(str::trim).filter(|p| !p.is_empty()) {
            if let Some((stream, strategy)) = part.split_once('=') {
                let stream = stream.trim();
                let valid = matches!(stream, "switch" | "platform" | "runtime" | "db")
                    || stream.starts_with("platform:")
                    || stream.starts_with("runtime:")
                    || stream.starts_with("db:");
                if !valid {
                    return Err(format!(
                        "unknown stream {stream:?}: use switch, platform, runtime, db, platform:<node>, runtime:<node> or db:<node>"
                    ));
                }
                let st = StreamStrategy::parse(strategy.trim()).ok_or_else(|| {
                    format!(
                        "unknown strategy {strategy:?} for {stream}: use random, pct, pct:<depth> (depth 1..={MAX_PCT_DEPTH}), default or none"
                    )
                })?;
                spec.overrides.push((stream.to_owned(), st));
            } else {
                let st = StreamStrategy::parse(part).ok_or_else(|| {
                    format!(
                        "unknown strategy {part:?}: use random, pct, pct:<depth> (depth 1..={MAX_PCT_DEPTH}), default or none"
                    )
                })?;
                spec.global = Some(st);
            }
        }
        Ok(spec)
    }

    /// The strategy stream `name` follows.
    pub fn for_stream(&self, name: &str) -> StreamStrategy {
        let class = name.split(':').next().unwrap_or(name);
        self.overrides
            .iter()
            .rev()
            .find(|(s, _)| s == name)
            .or_else(|| self.overrides.iter().rev().find(|(s, _)| s == class))
            .map(|(_, st)| *st)
            .or(self.global)
            .unwrap_or(StreamStrategy::Default)
    }

    /// The schedule stream `name` follows in step `step` of trial `trial_seed`, for its
    /// `ordinal`-th request in the step, expecting `points` choice points. `None` for a
    /// stream that sends no schedule.
    pub fn schedule_for(
        &self,
        name: &str,
        trial_seed: u64,
        step: usize,
        ordinal: u32,
        points: u32,
    ) -> Option<Schedule> {
        match self.for_stream(name) {
            StreamStrategy::None => None,
            StreamStrategy::Default => Some(Schedule::default_order()),
            StreamStrategy::Strategy(s) => Some(Schedule::Strategy {
                strategy: s.kind,
                seed: stream_seed(trial_seed, step, name, ordinal),
                depth: s.depth,
                points: (s.kind == ScheduleKind::Pct).then_some(points),
                calls: None,
            }),
        }
    }
}

/// Stream tag of the switch's per-step seeds ("SWITCHSD"); other streams fold their name in.
const TAG_STREAM: u64 = 0x5357_4954_4348_5344;

/// The seed of stream `name`'s `ordinal`-th request in step `step`.
pub fn stream_seed(trial_seed: u64, step: usize, name: &str, ordinal: u32) -> u64 {
    let tag = name.bytes().fold(0xcbf2_9ce4_8422_2325_u64, |h, b| {
        (h ^ u64::from(b)).wrapping_mul(0x0000_0100_0000_01b3)
    }) ^ TAG_STREAM;
    derive_subseed(
        derive_subseed(trial_seed, step as u64, tag),
        u64::from(ordinal),
        tag,
    )
}

/// PCT's `points` for a step: the last estimate, never below the floor (`PCT_BURST_FLOOR` on
/// a burst step).
pub fn points_with_floor(last: Option<u32>, burst: bool) -> u32 {
    let floor = if burst {
        PCT_BURST_FLOOR
    } else {
        PCT_POINTS_FLOOR
    };
    last.unwrap_or(floor).max(floor)
}

/// Compares two streams by level (switch, platform, runtime, db), then name.
pub fn by_level(a: &str, b: &str) -> Ordering {
    stream_level(a).cmp(&stream_level(b)).then_with(|| a.cmp(b))
}

/// The scheduler for a stream the engine decides itself (the switch): `StepScheduler`'s rule
/// and draws, bit for bit, plus one thing: it reports the recorded decisions addressed by label
/// that matched no choice point ([`Self::unmatched`]).
///
/// While replaying it can't tell a renamed label from one whose race simply hasn't come yet, so
/// a labelled decision applies only where its names race. A replay whose step left labelled
/// decisions unmatched runs again with them addressed by index and flagged (the engine's
/// `replay_trial`): code that renamed a message still gets the deviation where the run first
/// made it, and code that added an earlier choice point doesn't move it.
#[derive(Clone, Debug, Default)]
pub struct StreamScheduler {
    inner: StepScheduler,
}

impl StreamScheduler {
    /// Starts a step with `schedule` (`None`: the default order).
    pub fn begin(&mut self, schedule: Option<Schedule>) {
        self.inner.begin(schedule);
    }

    /// The runnable tasks in the default order: numeric-only ids first in numeric order (equal
    /// values broken by raw length, so "0" sorts before "00"), then other ids lexicographically;
    /// demoted tasks last. The same rule as `tear_protocol::compare_ids`.
    pub fn order<'t>(&self, runnable: &'t [Task]) -> Vec<&'t Task> {
        self.inner.order(runnable)
    }

    /// Picks the task to run among `runnable` (not empty) and records the decision; returns its
    /// index in `runnable`.
    pub fn pick(&mut self, runnable: &[Task]) -> usize {
        self.inner.pick(runnable)
    }

    /// The step's log so far.
    pub fn log(&self) -> ScheduleLog {
        self.inner.log()
    }

    /// The replayed decisions addressed by label that matched no choice point so far.
    pub fn unmatched(&self) -> Vec<ReplayDecision> {
        self.inner.unmatched()
    }

    /// The number of choice points recorded so far.
    pub fn decision_count(&self) -> usize {
        self.inner.decision_count()
    }

    /// The number of forced (single-runnable) points counted so far.
    pub fn forced_count(&self) -> u64 {
        self.inner.forced_count()
    }

    /// How much scheduling work has been recorded, without cloning the log.
    pub fn progress(&self) -> (usize, u64) {
        self.inner.progress()
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::collections::{BTreeMap, BTreeSet};
    use tear_protocol::{compare_ids, ScheduleDecision};

    fn tasks(names: &[(&str, &str)]) -> Vec<Task> {
        names
            .iter()
            .map(|(id, l)| Task::new(*id).labeled(*l))
            .collect()
    }

    /// The engine's default order is the protocol's: numeric-only ids first (by value, equal
    /// values by raw length), then other ids lexicographically. Before this it parsed with
    /// `u64` and fell back to text, so ["1a", "2", "10"] formed a cycle and "0"/"00" compared
    /// equal, while `StepScheduler` ordered them as a strict total order.
    #[test]
    fn orders_mixed_and_leading_zero_ids_like_the_step_scheduler() {
        let mixed = tasks(&[("1a", "a"), ("2", "b"), ("10", "c")]);
        let zeros = tasks(&[("00", "a"), ("0", "b")]);
        let ours = StreamScheduler::default();
        let theirs = StepScheduler::default();
        for set in [&mixed[..], &zeros[..]] {
            let our_ids: Vec<&str> = ours.order(set).iter().map(|t| t.id.as_str()).collect();
            let their_ids: Vec<&str> = theirs.order(set).iter().map(|t| t.id.as_str()).collect();
            assert_eq!(
                our_ids, their_ids,
                "the engine and the protocol must order alike"
            );
        }
        assert_eq!(
            ours.order(&mixed)
                .iter()
                .map(|t| t.id.as_str())
                .collect::<Vec<_>>(),
            ["2", "10", "1a"]
        );
        assert_eq!(
            ours.order(&zeros)
                .iter()
                .map(|t| t.id.as_str())
                .collect::<Vec<_>>(),
            ["0", "00"]
        );
    }

    #[test]
    fn draws_like_the_step_scheduler() {
        // Mixed and leading-zero ids are the ones the old comparators disagreed on. Their order
        // and the seeded draws are pinned here and in `tear-protocol`'s
        // `matches_the_typescript_scheduler_draws` (and its TypeScript and Swift twins), so a
        // drift between the engine, the protocol, the TS host and the Swift host changes a pick.
        let ts = tasks(&[
            ("1a", "a"),
            ("2", "b"),
            ("10", "c"),
            ("00", "d"),
            ("0", "e"),
        ]);
        let schedules = [
            Schedule::Strategy {
                strategy: ScheduleKind::Random,
                seed: 42,
                depth: None,
                points: None,
                calls: None,
            },
            Schedule::Strategy {
                strategy: ScheduleKind::Pct,
                seed: u64::MAX,
                depth: Some(3),
                points: Some(6),
                calls: None,
            },
        ];
        let mut runs = Vec::new();
        for schedule in schedules {
            let mut ours = StreamScheduler::default();
            let mut theirs = StepScheduler::default();
            ours.begin(Some(schedule.clone()));
            theirs.begin(Some(schedule));
            assert_eq!(
                ours.order(&ts)
                    .iter()
                    .map(|t| t.id.as_str())
                    .collect::<Vec<_>>(),
                ["0", "00", "2", "10", "1a"]
            );
            let mut ran = Vec::new();
            for _ in 0..10 {
                let ours_pick = ours.pick(&ts);
                assert_eq!(ours_pick, theirs.pick(&ts));
                ran.push(ts[ours_pick].id.clone());
            }
            assert_eq!(ours.log(), theirs.log());
            runs.push(ran.join(","));
        }
        assert_eq!(runs, [MIXED_RANDOM_VECTOR, MIXED_PCT_VECTOR]);
    }

    /// The same vectors as `test/schedule.test.ts` and `StepSchedulerTests.swift`.
    const MIXED_RANDOM_VECTOR: &str = "1a,2,0,10,0,10,10,2,1a,2";
    const MIXED_PCT_VECTOR: &str = "0,0,2,1a,2,2,2,2,2,2";

    #[test]
    fn a_label_that_matches_nothing_is_reported_for_an_index_pass() {
        let saved = ReplayDecision {
            at: 1,
            pick: 1,
            among: Some(vec![
                "server>tui:response POST /old".into(),
                "server>tui:chunk GET /event".into(),
            ]),
            nth: Some(1),
        };
        let mut s = StreamScheduler::default();
        s.begin(Some(Schedule::Replay {
            replay: vec![saved.clone()],
            calls: None,
        }));
        let first = tasks(&[("1", "x"), ("2", "y")]);
        assert_eq!(s.pick(&first), 0);
        let renamed = tasks(&[
            ("3", "server>tui:response POST /new"),
            ("4", "server>tui:chunk GET /event"),
        ]);
        assert_eq!(
            renamed[s.pick(&renamed)].id,
            "3",
            "not applied while replaying"
        );
        assert_eq!(s.unmatched(), std::slice::from_ref(&saved));

        // The engine's second pass addresses it by index: it lands where it was made.
        let mut again = StreamScheduler::default();
        again.begin(Some(Schedule::Replay {
            replay: vec![ReplayDecision {
                among: None,
                nth: None,
                ..saved
            }],
            calls: None,
        }));
        again.pick(&first);
        assert_eq!(renamed[again.pick(&renamed)].id, "4");
        assert!(again.unmatched().is_empty());
    }

    #[test]
    fn parses_per_stream_strategies() {
        let spec =
            ScheduleSpec::parse("switch=pct,runtime=default,platform=none,db=random").unwrap();
        assert_eq!(
            spec.for_stream("switch"),
            StreamStrategy::Strategy(ScheduleStrategy::pct(2))
        );
        assert_eq!(spec.for_stream("runtime:server"), StreamStrategy::Default);
        assert_eq!(
            spec.for_stream("platform:do:Inventory/a"),
            StreamStrategy::None
        );
        assert_eq!(
            spec.for_stream("db:server"),
            StreamStrategy::Strategy(ScheduleStrategy::random())
        );
        assert!(ScheduleSpec::parse("db:server=pct").is_ok());
        let spec = ScheduleSpec::parse("pct:3,runtime:tui=random").unwrap();
        assert_eq!(
            spec.for_stream("runtime:server"),
            StreamStrategy::Strategy(ScheduleStrategy::pct(3))
        );
        assert_eq!(
            spec.for_stream("runtime:tui"),
            StreamStrategy::Strategy(ScheduleStrategy::random())
        );
        let max = ScheduleSpec::parse(&format!("pct:{MAX_PCT_DEPTH}")).unwrap();
        assert_eq!(
            max.for_stream("switch"),
            StreamStrategy::Strategy(ScheduleStrategy::pct(MAX_PCT_DEPTH))
        );
        let e = ScheduleSpec::parse(&format!("pct:{}", MAX_PCT_DEPTH + 1)).unwrap_err();
        assert!(e.contains(&MAX_PCT_DEPTH.to_string()), "{e}");
        assert!(ScheduleSpec::parse("switch=pct:4294967295").is_err());
        assert!(ScheduleSpec::parse("fibers=pct").is_err());
        assert!(spec.schedule_for("platform:x", 1, 0, 0, 2).is_some());
        assert_eq!(
            ScheduleSpec::parse("platform=none")
                .unwrap()
                .schedule_for("platform:x", 1, 0, 0, 2),
            None
        );
    }

    #[test]
    fn pct_depth_is_capped_at_max() {
        let seed = u64::MAX;
        let ts = tasks(&[
            ("1a", "a"),
            ("2", "b"),
            ("10", "c"),
            ("00", "d"),
            ("0", "e"),
        ]);
        let schedule = |depth| Schedule::Strategy {
            strategy: ScheduleKind::Pct,
            seed,
            depth: Some(depth),
            points: Some(6),
            calls: None,
        };
        let mut capped = StreamScheduler::default();
        capped.begin(Some(schedule(MAX_PCT_DEPTH)));
        let start = std::time::Instant::now();
        let mut huge = StreamScheduler::default();
        huge.begin(Some(schedule(1_000_000)));
        let mut capped_picks = Vec::new();
        let mut huge_picks = Vec::new();
        for _ in 0..12 {
            capped_picks.push(capped.pick(&ts));
            huge_picks.push(huge.pick(&ts));
        }
        let elapsed = start.elapsed();
        assert_eq!(huge_picks, capped_picks);
        assert_eq!(huge.log(), capped.log());
        assert!(
            elapsed < std::time::Duration::from_millis(500),
            "capped begin and picks took {elapsed:?}"
        );
    }

    /// A step whose third choice point (index 2) races two fibers: PCT's change point on the
    /// first step of a trial, with no estimate yet, must be able to land there.
    #[test]
    fn a_first_step_reaches_choice_point_two() {
        let reached = (0..64u64).any(|seed| {
            let mut s = StreamScheduler::default();
            s.begin(Some(Schedule::Strategy {
                strategy: ScheduleKind::Pct,
                seed,
                depth: Some(2),
                points: Some(points_with_floor(None, false)),
                calls: None,
            }));
            let ts = tasks(&[("1", "a"), ("2", "b")]);
            (0..3).map(|_| s.pick(&ts)).collect::<Vec<_>>() == [0, 0, 1]
        });
        assert!(reached);
    }

    #[test]
    fn burst_steps_keep_a_points_floor() {
        assert_eq!(points_with_floor(Some(1), false), PCT_POINTS_FLOOR);
        assert_eq!(points_with_floor(Some(1), true), PCT_BURST_FLOOR);
        assert_eq!(points_with_floor(Some(20), true), 20);
        assert_eq!(points_with_floor(None, false), PCT_POINTS_FLOOR);
    }

    /// SplitMix64, bit for bit the generator the pre-delegation scheduler used.
    #[derive(Clone, Debug)]
    struct NaiveSplitMix64(u64);

    impl NaiveSplitMix64 {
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

    /// The engine's `StreamScheduler` as it was before delegating to `StepScheduler`: a
    /// standalone reference, so the equivalence check below catches any delegation bug instead
    /// of comparing `StreamScheduler` with the `StepScheduler` it delegates to.
    #[derive(Clone, Debug, Default)]
    struct NaiveStreamScheduler {
        schedule: Option<Schedule>,
        rng: Option<NaiveSplitMix64>,
        change_points: BTreeSet<u64>,
        used: Vec<bool>,
        occurrences: BTreeMap<Vec<String>, u32>,
        demoted: Vec<String>,
        decisions: Vec<ScheduleDecision>,
        labels: BTreeMap<String, String>,
        forced: u64,
    }

    impl NaiveStreamScheduler {
        fn begin(&mut self, schedule: Option<Schedule>) {
            *self = Self::default();
            if let Some(Schedule::Strategy {
                strategy,
                seed,
                depth,
                points,
                ..
            }) = &schedule
            {
                let mut rng = NaiveSplitMix64(*seed);
                if *strategy == ScheduleKind::Pct {
                    let depth = depth.unwrap_or(2).max(1);
                    let k = points.unwrap_or(8).max(1);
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

        fn name(t: &Task) -> &str {
            t.label.as_deref().unwrap_or(&t.id)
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
            let names: Vec<String> = ordered.iter().map(|t| Self::name(t).to_owned()).collect();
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
                        idx = naive_resolve_label(&replay[i], &names);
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

        fn log(&self) -> ScheduleLog {
            ScheduleLog {
                decisions: self.decisions.clone(),
                labels: self.labels.clone(),
                forced: self.forced,
            }
        }

        fn unmatched(&self) -> Vec<ReplayDecision> {
            match &self.schedule {
                Some(Schedule::Replay { replay, .. }) => replay
                    .iter()
                    .zip(&self.used)
                    .filter(|(d, used)| !**used && d.among.is_some())
                    .map(|(d, _)| d.clone())
                    .collect(),
                _ => Vec::new(),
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

    fn naive_resolve_label(d: &ReplayDecision, names: &[String]) -> usize {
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

    struct StreamTestRng(u64);

    impl StreamTestRng {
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
    }

    #[test]
    fn stream_scheduler_stays_bit_exact_with_naive_reference_randomized() {
        let pool = [
            Task::new("1").labeled("a"),
            Task::new("2").labeled("a"),
            Task::new("10").labeled("b"),
            Task::new("00"),
            Task::new("1a").labeled("c"),
            Task::new("999999999999999999999999999999"),
        ];
        let mut rng = StreamTestRng(0x5104);
        for _ in 0..10 {
            let mut stream = StreamScheduler::default();
            let mut naive = NaiveStreamScheduler::default();
            let mut last_log: Option<ScheduleLog> = None;
            for round in 0..5 {
                let schedule = match round {
                    0 => None,
                    1 => Some(Schedule::Strategy {
                        strategy: ScheduleKind::Random,
                        seed: rng.next(),
                        depth: None,
                        points: None,
                        calls: None,
                    }),
                    2 => Some(Schedule::Strategy {
                        strategy: ScheduleKind::Pct,
                        seed: rng.next(),
                        depth: Some(1 + rng.below(4) as u32),
                        points: Some(1 + rng.below(6) as u32),
                        calls: None,
                    }),
                    3 => last_log.as_ref().map(|log| {
                        let mut replay = Vec::new();
                        for (i, d) in log.decisions.iter().enumerate() {
                            if d.pick != 0 || rng.below(3) == 0 {
                                replay.push(ReplayDecision {
                                    at: i as u32,
                                    pick: d.pick + u32::from(rng.below(2) == 0),
                                    among: None,
                                    nth: None,
                                });
                            }
                        }
                        replay.push(ReplayDecision {
                            at: 0,
                            pick: 1,
                            among: Some(vec!["missing-1".into(), "missing-2".into()]),
                            nth: Some(1),
                        });
                        Schedule::Replay {
                            replay,
                            calls: None,
                        }
                    }),
                    _ => last_log.as_ref().map(|log| Schedule::Replay {
                        replay: {
                            let mut replay = log.addressed();
                            if let Some(first) = replay.first_mut() {
                                if rng.below(2) == 0 {
                                    first.pick = 0;
                                }
                            }
                            replay.push(ReplayDecision {
                                at: 1,
                                pick: 1,
                                among: Some(vec!["a".into(), "b".into()]),
                                nth: Some(1),
                            });
                            replay
                        },
                        calls: None,
                    }),
                };
                stream.begin(schedule.clone());
                naive.begin(schedule);
                for _ in 0..18 {
                    let mut runnable: Vec<Task> = pool.to_vec();
                    let rotate = rng.below(runnable.len());
                    runnable.rotate_left(rotate);
                    let max = 1 + rng.below(runnable.len());
                    runnable.truncate(if rng.below(5) == 0 { 1 } else { max.max(1) });
                    let a = stream.pick(&runnable);
                    let b = naive.pick(&runnable);
                    assert_eq!(a, b);
                    let ao: Vec<&str> = stream
                        .order(&runnable)
                        .iter()
                        .map(|t| t.id.as_str())
                        .collect();
                    let bo: Vec<&str> = naive
                        .order(&runnable)
                        .iter()
                        .map(|t| t.id.as_str())
                        .collect();
                    assert_eq!(ao, bo);
                    assert_eq!(stream.log(), naive.log());
                    assert_eq!(stream.unmatched(), naive.unmatched());
                    let (d, f) = stream.progress();
                    assert_eq!((d, f), naive.progress());
                    assert_eq!(stream.decision_count(), d);
                    assert_eq!(stream.forced_count(), f);
                }
                assert_eq!(stream.log(), naive.log());
                last_log = Some(naive.log());
            }
        }
    }
}

#[cfg(test)]
mod review_tests {
    use super::*;

    /// B1: a decision addressed by label applies where its tasks race, even when code added an
    /// earlier choice point at the index it was recorded at.
    #[test]
    fn an_earlier_choice_point_does_not_take_a_labelled_decision() {
        let saved = ReplayDecision {
            at: 0,
            pick: 1,
            among: Some(vec![
                "server>tui:response POST /session/*/message".into(),
                "server>tui:chunk GET /event".into(),
            ]),
            nth: Some(1),
        };
        let mut s = StreamScheduler::default();
        s.begin(Some(Schedule::Replay {
            replay: vec![saved],
            calls: None,
        }));
        let boot = [
            Task::new("1").labeled("boot-a"),
            Task::new("2").labeled("boot-b"),
        ];
        assert_eq!(
            boot[s.pick(&boot)].id,
            "1",
            "the new choice point keeps its default"
        );
        let race = [
            Task::new("3").labeled("server>tui:response POST /session/*/message"),
            Task::new("4").labeled("server>tui:chunk GET /event"),
        ];
        assert_eq!(
            race[s.pick(&race)].id,
            "4",
            "the labelled deviation lands on its race"
        );
    }
}
