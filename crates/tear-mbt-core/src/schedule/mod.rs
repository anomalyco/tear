//! Host-side task scheduling, engine side: the strategy sent with each step to hosts that
//! schedule their own tasks, the schedule log they return, and how that log is stored, replayed
//! and shrunk.
//!
//! A step's logs are stored in its frame's host streams ([`HOST_STREAM`](crate::tape::HOST_STREAM)
//! and [`DB_STREAM`](crate::tape::DB_STREAM)) as their deviations only, each addressed by task
//! label and occurrence ("at the 2nd choice point where {charge, cashback} are runnable, run
//! cashback"), with the choice point's index as well. A single-node host has two: its runtime
//! stream and its database stream. Replay tokens carry them, saved cases carry them per step, and
//! [`shrink_schedules`] removes deviations, coarse to fine, until only the ones the failure
//! needs are left.

pub mod stream;

use crate::tape::{stream_order, validate_decisions, StatefulTape, MAX_TASK_NAME_BYTES};
use std::collections::btree_map::Entry;
use std::collections::BTreeMap;
pub use stream::{
    points_with_floor, ScheduleSpec, StreamScheduler, StreamStrategy, PCT_BURST_FLOOR,
    PCT_POINTS_FLOOR,
};
use tear_pbt_core::derive_subseed;
pub use tear_protocol::{
    ReplayDecision, Schedule, ScheduleDecision, ScheduleKind, ScheduleLog, StepScheduler,
    StepSchedulerOptions, Task, MAX_PCT_DEPTH,
};

/// Stream tag deriving the runtime stream's per-step schedule seeds from the trial seed
/// ("HOSTSCHD").
const TAG_HOST_SCHED: u64 = 0x484F_5354_5343_4844;

/// The database stream's tag ("DBSCHED"), so its seed never repeats the runtime stream's.
const TAG_DB_SCHED: u64 = 0x0044_4253_4348_4544;

/// Which strategy guided runs send to hosts that schedule their own tasks.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct ScheduleStrategy {
    pub kind: ScheduleKind,
    /// PCT depth (change points + 1). Ignored by `random`.
    pub depth: Option<u32>,
}

impl ScheduleStrategy {
    /// At each choice point, the default task with probability 1/2, otherwise another one.
    pub const fn random() -> Self {
        Self {
            kind: ScheduleKind::Random,
            depth: None,
        }
    }

    /// PCT with `depth - 1` change points per step; host schedulers cap depth at
    /// [`MAX_PCT_DEPTH`].
    pub const fn pct(depth: u32) -> Self {
        Self {
            kind: ScheduleKind::Pct,
            depth: Some(depth),
        }
    }

    /// Parses `random`, `pct` (depth 2) or `pct:<depth>`, where depth is 1 to [`MAX_PCT_DEPTH`].
    pub fn parse(s: &str) -> Option<Self> {
        match s {
            "random" => Some(Self::random()),
            "pct" => Some(Self::pct(2)),
            _ => s
                .strip_prefix("pct:")
                .and_then(|d| d.parse().ok())
                .filter(|&d: &u32| (1..=MAX_PCT_DEPTH).contains(&d))
                .map(Self::pct),
        }
    }

    /// The runtime stream's schedule for step `step` of the trial seeded `trial_seed`, expecting
    /// `points` choice points (PCT's change points are drawn among them). An estimate is never
    /// below [`PCT_POINTS_FLOOR`], so a step after one with a single choice point can still
    /// change priority past its first; with none the host's own default applies.
    pub fn for_step(&self, trial_seed: u64, step: usize, points: Option<u32>) -> Schedule {
        self.for_tag(trial_seed, step, points, TAG_HOST_SCHED)
    }

    /// The database stream's schedule for the same step: the same strategy, a seed of its own.
    pub fn for_db_step(&self, trial_seed: u64, step: usize, points: Option<u32>) -> Schedule {
        self.for_tag(trial_seed, step, points, TAG_DB_SCHED)
    }

    fn for_tag(&self, trial_seed: u64, step: usize, points: Option<u32>, tag: u64) -> Schedule {
        Schedule::Strategy {
            strategy: self.kind,
            seed: derive_subseed(trial_seed, step as u64, tag),
            depth: self.depth,
            points: if self.kind == ScheduleKind::Pct {
                points.map(|p| p.max(PCT_POINTS_FLOOR))
            } else {
                None
            },
            calls: None,
        }
    }
}

/// A log's deviations as stored in a step frame: addressed by label and occurrence, with names
/// too long for the tape falling back to the index.
pub fn decisions_from_log(log: &ScheduleLog) -> Vec<ReplayDecision> {
    log.addressed()
        .into_iter()
        .filter(|d| {
            d.among
                .as_ref()
                .is_none_or(|a| a.len() >= 2 && (d.pick as usize) < a.len())
        })
        .map(|d| {
            if d.among
                .as_ref()
                .is_some_and(|a| a.iter().any(|n| n.len() > MAX_TASK_NAME_BYTES))
            {
                ReplayDecision {
                    among: None,
                    nth: None,
                    ..d
                }
            } else {
                d
            }
        })
        .collect()
}

/// One labelled deviation as a comparable key: its occurrence of the runnable set, that
/// set as a multiset, and the task it ran (by name, counting duplicate names before it in
/// the default order). The choice point index is not part of the key: host label lookup
/// ignores it, so a deviation applied after other choice points still matches.
type LabelledKey = (u32, Vec<String>, String, usize);

fn labelled_key(d: &ReplayDecision) -> Option<LabelledKey> {
    let among = d.among.as_ref()?;
    let nth = d.nth?;
    let pick = d.pick as usize;
    let target = among.get(pick)?.clone();
    let dup = among[..pick]
        .iter()
        .filter(|n| n.as_str() == target.as_str())
        .count();
    let mut set = among.clone();
    set.sort();
    Some((nth, set, target, dup))
}

/// The applied decisions as labelled keys, pick 0 included.
///
/// [`ScheduleLog::addressed`] keeps deviations only, so it drops a recorded deviation
/// that resolves to the first task in this host's default order (the order swapped, so
/// the named task now runs at pick 0). That task did run, so its occurrence counts here.
/// Occurrences count every decision, as `addressed` does, deviations and defaults alike.
fn applied_labelled_keys(applied: &ScheduleLog) -> Vec<Option<LabelledKey>> {
    let mut seen: std::collections::BTreeMap<Vec<String>, u32> = std::collections::BTreeMap::new();
    applied
        .decisions
        .iter()
        .map(|d| {
            let names: Vec<String> = d
                .runnable
                .iter()
                .map(|id| applied.name(id).to_owned())
                .collect();
            let mut set = names.clone();
            set.sort();
            let nth = seen.entry(set.clone()).or_insert(0);
            *nth += 1;
            let nth = *nth;
            if names.len() < 2 || names.iter().any(|n| n.len() > MAX_TASK_NAME_BYTES) {
                return None;
            }
            let pick = d.pick as usize;
            let target = names.get(pick)?.clone();
            let dup = names[..pick]
                .iter()
                .filter(|n| n.as_str() == target.as_str())
                .count();
            Some((nth, set, target, dup))
        })
        .collect()
}

/// The first recorded decision addressed by label that `applied` did not make, if any.
///
/// A recorded decision matches only an applied one at the same occurrence of the same
/// runnable names, running the same named task; the choice point index does not count,
/// matching host label lookup. Index-addressed recorded decisions are not checked here.
/// If another host applies the identical labelled deviation at the same occurrence, set,
/// and target, no miss is detected; total choice points are not in the token.
pub(crate) fn unmatched_labelled<'a>(
    recorded: &'a [ReplayDecision],
    applied: &ScheduleLog,
) -> Option<&'a ReplayDecision> {
    let mut keys: Vec<Option<LabelledKey>> = applied_labelled_keys(applied);
    recorded.iter().find(|d| {
        if d.among.is_none() {
            return false;
        }
        let Some(key) = labelled_key(d) else {
            return true;
        };
        match keys.iter().position(|k| k.as_ref() == Some(&key)) {
            Some(i) => {
                keys[i] = None;
                false
            }
            None => true,
        }
    })
}

/// Adds one request's log to a step's log: its task ids are prefixed with `ordinal`, so
/// requests that address different tasks under the same ids stay apart, and the deviations keep
/// their place in the step. Returns whether a task id already in the step got a new label,
/// which renames the choice points before this request.
fn merge_log(into: &mut ScheduleLog, log: &ScheduleLog, ordinal: u32) -> bool {
    let id = |t: &str| format!("{ordinal}.{t}");
    let mut relabeled = false;
    for d in &log.decisions {
        for t in &d.runnable {
            let label = log.labels.get(t).cloned().unwrap_or_else(|| t.clone());
            match into.labels.entry(id(t)) {
                Entry::Vacant(e) => {
                    e.insert(label);
                }
                Entry::Occupied(mut e) => {
                    if *e.get() != label {
                        e.insert(label);
                        relabeled = true;
                    }
                }
            }
        }
        into.decisions.push(ScheduleDecision {
            pick: d.pick,
            runnable: d.runnable.iter().map(|t| id(t)).collect(),
        });
    }
    into.forced += log.forced;
    relabeled
}

/// One stream's log in the current step, merged one request's log at a time, with the
/// occurrences of its choice points counted as far as the last rebase, so that rebasing the
/// next request counts only the choice points since.
#[derive(Clone, Debug, Default)]
pub(crate) struct StepLog {
    log: ScheduleLog,
    /// How many of the first `counted` choice points each set of runnable names (sorted) had.
    seen: BTreeMap<Vec<String>, u32>,
    counted: usize,
    /// Every choice point [`StepLog::rebase`] has counted, recounts included, for tests.
    #[cfg(test)]
    work: usize,
}

impl StepLog {
    /// The step's log so far.
    pub(crate) const fn log(&self) -> &ScheduleLog {
        &self.log
    }

    /// Adds one request's log, as [`merge_log`] does.
    pub(crate) fn merge(&mut self, log: &ScheduleLog, ordinal: u32) {
        if merge_log(&mut self.log, log, ordinal) {
            // An earlier choice point's task was renamed: count them all again.
            self.seen.clear();
            self.counted = 0;
        }
    }

    /// The recorded decisions of the request that follows the choice points made so far:
    /// rebased to that request's own numbering. A labeled decision applies only when its
    /// occurrence hasn't passed yet; an unlabeled one when its choice point is still ahead.
    pub(crate) fn rebase(&mut self, recorded: &[ReplayDecision]) -> Vec<ReplayDecision> {
        let made = self.log.decisions.len();
        for d in &self.log.decisions[self.counted..] {
            #[cfg(test)]
            {
                self.work += 1;
            }
            let mut key: Vec<String> = d
                .runnable
                .iter()
                .map(|t| self.log.name(t).to_owned())
                .collect();
            key.sort();
            *self.seen.entry(key).or_insert(0) += 1;
        }
        self.counted = made;
        rebase_from(recorded, made as u32, &self.seen)
    }
}

/// How many distinct runnable sets one [`rebase_from`] remembers the lookup of.
const MAX_LOOKED_UP_SETS: usize = 16;

/// [`StepLog::rebase`] after `offset` choice points, `seen` counting them by their sorted names.
fn rebase_from(
    recorded: &[ReplayDecision],
    offset: u32,
    seen: &BTreeMap<Vec<String>, u32>,
) -> Vec<ReplayDecision> {
    // A step's deviations name few distinct sets of tasks: look each one up once.
    let mut looked_up: Vec<(&[String], u32)> = Vec::new();
    recorded
        .iter()
        .filter_map(|d| match (&d.among, d.nth) {
            (Some(among), Some(nth)) => {
                let before = match looked_up.iter().find(|(a, _)| *a == among.as_slice()) {
                    Some(&(_, before)) => before,
                    None => {
                        let mut key = among.clone();
                        key.sort();
                        let before = seen.get(&key).copied().unwrap_or(0);
                        if looked_up.len() < MAX_LOOKED_UP_SETS {
                            looked_up.push((among, before));
                        }
                        before
                    }
                };
                (nth > before).then(|| ReplayDecision {
                    at: d.at.checked_sub(offset).unwrap_or(u32::MAX),
                    nth: Some(nth - before),
                    ..d.clone()
                })
            }
            _ => (d.at >= offset).then(|| ReplayDecision {
                at: d.at - offset,
                ..d.clone()
            }),
        })
        .collect()
}

/// `(steps with deviations, deviations)` over a tape, every stream included.
pub fn tape_stats(tape: &StatefulTape) -> (usize, usize) {
    tape.steps.iter().fold((0, 0), |(s, d), f| {
        let deviations: usize = f.streams.iter().map(|st| st.decisions.len()).sum();
        (s + usize::from(deviations > 0), d + deviations)
    })
}

/// The streams a tape records decisions for, coarse to fine (runtime before database).
fn stream_names(tape: &StatefulTape) -> Vec<String> {
    let mut names: Vec<String> = tape
        .steps
        .iter()
        .flat_map(|f| f.streams.iter().map(|s| s.stream.clone()))
        .collect();
    names.sort_by(|a, b| stream_order(a, b));
    names.dedup();
    names
}

/// Choice points the first single-deviation detour pass of [`shrink_lists_pass`] covers. The ones
/// after it are probed last, with the trials left over.
const MAX_SINGLE_POINTS: u32 = 128;

/// Choice points the pair pass of [`shrink_lists_pass`] covers (at most 528 candidates per step).
const MAX_PAIR_POINTS: u32 = 32;

/// "At choice point `at`, run the second task of the default order."
const fn index_deviation(at: u32) -> ReplayDecision {
    ReplayDecision {
        at,
        pick: 1,
        among: None,
        nth: None,
    }
}

/// The outcome of one [`shrink_lists_pass`] candidate.
pub(crate) enum ListResult {
    /// The failure didn't reproduce (or the candidate was rejected).
    Rejected,
    /// The failure still reproduces; the run used these lists.
    Accepted(Vec<Vec<ReplayDecision>>),
    /// The failure still reproduces, but the run changed the tape's step layout (for example
    /// it truncated steps). Accept these lists and stop this pass so the caller can restart
    /// from the new layout.
    LayoutChanged(Vec<Vec<ReplayDecision>>),
}

enum Attempt {
    Rejected,
    Accepted,
    Stop,
}

/// A step's pre-Phase-3 search horizon paired with its deviation count and post-Phase-3 maximum.
/// Once a step has fewer than `len` deviations, or its maximum drops below `post_polish_max`
/// outside its own Phase 3 polish, the recorded `pre_polish_max` is stale and ignored.
#[derive(Clone, Copy, Default)]
pub(crate) struct Horizon {
    pub(crate) len: usize,
    pub(crate) pre_polish_max: u32,
    pub(crate) post_polish_max: u32,
}

impl Horizon {
    fn from_list(list: &[ReplayDecision]) -> Self {
        let m = max_at(list);
        Self {
            len: list.len(),
            pre_polish_max: m,
            post_polish_max: m,
        }
    }

    pub(crate) fn for_list(self, list: &[ReplayDecision]) -> u32 {
        let cur = max_at(list);
        if list.len() < self.len || cur < self.post_polish_max {
            cur
        } else {
            cur.max(self.pre_polish_max)
        }
    }
}

/// Which phases [`shrink_lists_pass`] runs.
pub(crate) enum ShrinkPass {
    /// Phases 1-3 (plus post-detour re-clear), then Phase 4 late probes (plus re-clear).
    /// Optional carried pre-Phase-3 horizons apply only to steps not shortened since recording.
    Full(Option<Vec<Horizon>>),
    /// Phases 1-3 (plus post-detour re-clear), deferring Phase 4 late probes so sibling streams get
    /// their ordinary passes first. Optional carried pre-Phase-3 horizons apply only to steps not
    /// shortened since recording.
    Main(Option<Vec<Horizon>>),
    /// Phase 4 late probes using the pre-Phase-3 horizons (plus post-detour re-clear).
    TailOnly(Vec<Horizon>),
}

fn has_invalid_sibling(best: &[Vec<ReplayDecision>], skip: usize) -> bool {
    best.iter()
        .enumerate()
        .any(|(j, l)| j != skip && validate_decisions(l).is_err())
}

fn max_at(list: &[ReplayDecision]) -> u32 {
    list.iter().map(|d| d.at).max().unwrap_or(0)
}

/// Drops any recorded horizon whose step became shorter or whose `max_at` fell below its
/// `post_polish_max`, when the list layout still aligns.
fn reconcile_horizons(horizons: &mut Option<Vec<Horizon>>, best: &[Vec<ReplayDecision>]) {
    if let Some(h) = horizons.as_mut() {
        if best.len() == h.len() {
            for (slot, l) in h.iter_mut().zip(best) {
                if l.len() < slot.len || max_at(l) < slot.post_polish_max {
                    *slot = Horizon::from_list(l);
                }
            }
        }
    }
}

#[cfg(test)]
async fn shrink_lists(
    best: Vec<Vec<ReplayDecision>>,
    max_trials: usize,
    try_cand: impl AsyncFnMut(&[Vec<ReplayDecision>]) -> ListResult,
) -> (Vec<Vec<ReplayDecision>>, usize) {
    let (lists, trials, _) =
        shrink_lists_pass(best, max_trials, ShrinkPass::Full(None), try_cand).await;
    (lists, trials)
}

/// Shrinks per-step deviation lists in four phases:
/// 1. Cheap reductions across every step: drop all deviations at once, then per step clear it,
///    keep the first half, and drop deviations one at a time (keeping the rest by label, then by
///    index when labels were present).
/// 2. Detour probes for steps that still need multiple deviations: try each single deviation up
///    to `MAX_SINGLE_POINTS`, then each pair up to `MAX_PAIR_POINTS` for steps with > 2.
/// 3. Polish every remaining step: move each deviation one choice point earlier and lower each
///    pick.
/// 4. Late detours: try each single deviation past `MAX_SINGLE_POINTS` up to just past the step's
///    highest `at` (preserving each step's pre-Phase-3 horizon).
///
/// After a Phase 2 detour, phase 1 runs once more before Phase 4 so cheap reductions aren't
/// starved by tail probes; after a Phase 4 detour, phase 1 runs once more too.
///
/// `try_cand` runs a candidate and returns the lists the run actually used when it still fails
/// the same way. Returns the smallest lists found, the trials spent, and each step's pre-Phase-3
/// horizon if Phase 3 was reached.
pub(crate) async fn shrink_lists_pass(
    mut best: Vec<Vec<ReplayDecision>>,
    max_trials: usize,
    pass: ShrinkPass,
    mut try_cand: impl AsyncFnMut(&[Vec<ReplayDecision>]) -> ListResult,
) -> (Vec<Vec<ReplayDecision>>, usize, Option<Vec<Horizon>>) {
    let mut trials = 0usize;
    let mut attempt = async |cand: Vec<Vec<ReplayDecision>>,
                             best: &mut Vec<Vec<ReplayDecision>>| {
        if trials >= max_trials {
            return Attempt::Stop;
        }
        if cand == *best || cand.iter().any(|l| validate_decisions(l).is_err()) {
            return Attempt::Rejected;
        }
        trials += 1;
        match try_cand(&cand).await {
            ListResult::Accepted(effective) => {
                *best = effective;
                Attempt::Accepted
            }
            ListResult::Rejected => Attempt::Rejected,
            ListResult::LayoutChanged(effective) => {
                *best = effective;
                Attempt::Stop
            }
        }
    };

    #[derive(Clone, Copy, PartialEq, Eq)]
    enum Stage {
        Initial,
        AfterPhase2Detour,
        Tail,
        AfterTailDetour,
    }

    let carried_horizons: Option<Vec<Horizon>> = match &pass {
        ShrinkPass::Full(h) | ShrinkPass::Main(h) => h.clone(),
        ShrinkPass::TailOnly(_) => None,
    };
    let mut phase3_horizons: Option<Vec<Horizon>> = match &pass {
        ShrinkPass::TailOnly(h) => Some(h.clone()),
        ShrinkPass::Full(_) | ShrinkPass::Main(_) => None,
    };
    let mut rejected_empty_len: Option<usize> = None;
    let mut stage = match &pass {
        ShrinkPass::TailOnly(_) => Stage::Tail,
        ShrinkPass::Full(_) | ShrinkPass::Main(_) => Stage::Initial,
    };

    'pass: loop {
        if stage == Stage::Tail {
            // Phase 4: the single deviations phase 2 left out, in steps with that many choice
            // points, preserving each step's pre-Phase-3 search horizon.
            let horizons = phase3_horizons.as_deref().unwrap_or(&[]);
            let mut late_detour = false;
            let mut s = 0;
            while s < best.len() {
                if best[s].len() <= 1 || has_invalid_sibling(&best, s) {
                    s += 1;
                    continue;
                }
                let last = horizons
                    .get(s)
                    .copied()
                    .unwrap_or_default()
                    .for_list(&best[s]);
                for at in MAX_SINGLE_POINTS + 1..=last.saturating_add(1) {
                    if best.get(s).is_none_or(|l| l.len() <= 1) {
                        break;
                    }
                    let mut cand = best.clone();
                    cand[s] = vec![index_deviation(at)];
                    match attempt(cand, &mut best).await {
                        Attempt::Accepted => {
                            late_detour = true;
                            if has_invalid_sibling(&best, s) {
                                break;
                            }
                        }
                        Attempt::Rejected => {}
                        Attempt::Stop => break 'pass,
                    }
                }
                s += 1;
            }
            if late_detour {
                stage = Stage::AfterTailDetour;
                continue;
            }
            break 'pass;
        }

        if stage == Stage::Initial && best.iter().any(|l| !l.is_empty()) {
            let len = best.len();
            let cand = vec![Vec::new(); len];
            match attempt(cand, &mut best).await {
                Attempt::Stop => break 'pass,
                Attempt::Rejected => rejected_empty_len = Some(len),
                Attempt::Accepted => {}
            }
        }

        // Phase 1: cheap O(k) reductions across all steps before any brute-force detour probes.
        let mut s = 0;
        while s < best.len() {
            if best[s].is_empty() {
                s += 1;
                continue;
            }
            let mut cleared_rejected = false;
            let non_empty = best.iter().filter(|l| !l.is_empty()).count();
            if non_empty > 1 {
                let mut cand = best.clone();
                cand[s].clear();
                match attempt(cand, &mut best).await {
                    Attempt::Stop => break 'pass,
                    Attempt::Accepted => {
                        s += 1;
                        continue;
                    }
                    Attempt::Rejected => cleared_rejected = true,
                }
            }
            // Deleting a step's only deviation tries the same empty candidate only when clearing
            // that step just failed, or when it is the sole non-empty step and the tape length
            // matches the rejected all-empty check.
            let already_tried_empty =
                cleared_rejected || (non_empty == 1 && rejected_empty_len == Some(best.len()));
            if already_tried_empty && best.get(s).is_some_and(|l| l.len() == 1) {
                s += 1;
                continue;
            }
            while let Some(len) = best.get(s).map(Vec::len) {
                if len < 2 {
                    break;
                }
                let mut cand = best.clone();
                cand[s].truncate(len / 2);
                match attempt(cand, &mut best).await {
                    Attempt::Accepted => {}
                    Attempt::Rejected => break,
                    Attempt::Stop => break 'pass,
                }
            }
            let mut i = 0;
            while best.get(s).is_some_and(|l| i < l.len()) {
                let mut cand = best.clone();
                cand[s].remove(i);
                match attempt(cand.clone(), &mut best).await {
                    Attempt::Accepted => continue,
                    Attempt::Stop => break 'pass,
                    Attempt::Rejected => {}
                }
                // Without it, the later deviations may need to land by index, where the run first
                // put them, rather than on the tasks they named.
                let had_labels = cand[s]
                    .iter()
                    .skip(i)
                    .any(|d| d.among.is_some() || d.nth.is_some());
                if had_labels {
                    cand[s].iter_mut().skip(i).for_each(|d| {
                        d.among = None;
                        d.nth = None;
                    });
                    match attempt(cand, &mut best).await {
                        Attempt::Accepted => continue,
                        Attempt::Rejected => {}
                        Attempt::Stop => break 'pass,
                    }
                }
                i += 1;
            }
            s += 1;
        }

        match stage {
            Stage::AfterTailDetour => break 'pass,
            Stage::AfterPhase2Detour => {
                // If post-detour Phase 1 dropped deviations from a step, lower its pre-Phase-3
                // horizon to the remaining maximum so stray deleted deviations are not probed.
                reconcile_horizons(&mut phase3_horizons, &best);
                if matches!(pass, ShrinkPass::Full(_)) {
                    stage = Stage::Tail;
                    continue;
                }
                break 'pass;
            }
            Stage::Initial => {}
            Stage::Tail => unreachable!(),
        }

        // Phase 2: detour-replacement probes for steps that still need multiple deviations.
        let mut detour = false;
        let mut s = 0;
        while s < best.len() {
            if best[s].len() <= 1 || has_invalid_sibling(&best, s) {
                s += 1;
                continue;
            }
            // Several deviations may stand in for one the run never made: try each single
            // deviation up to just past the last one, then each pair.
            let last = max_at(&best[s]);
            let end = last.saturating_add(1).min(MAX_SINGLE_POINTS);
            for at in 0..=end {
                if best.get(s).is_none_or(|l| l.len() <= 1) {
                    break;
                }
                let mut cand = best.clone();
                cand[s] = vec![index_deviation(at)];
                match attempt(cand, &mut best).await {
                    Attempt::Accepted => {
                        detour = true;
                        if has_invalid_sibling(&best, s) {
                            break;
                        }
                    }
                    Attempt::Rejected => {}
                    Attempt::Stop => break 'pass,
                }
            }
            // Then each pair, for failures that need two deviations: a detour the run took on
            // the way can't be dropped one deviation at a time.
            if best.get(s).is_some_and(|l| l.len() > 2) && !has_invalid_sibling(&best, s) {
                let last = max_at(&best[s]);
                let end = last.saturating_add(1).min(MAX_PAIR_POINTS);
                'pairs: for a in 0..end {
                    for b in a + 1..=end {
                        if best.get(s).is_none_or(|l| l.len() <= 2) {
                            break 'pairs;
                        }
                        let mut cand = best.clone();
                        cand[s] = vec![index_deviation(a), index_deviation(b)];
                        match attempt(cand, &mut best).await {
                            Attempt::Accepted => {
                                detour = true;
                                if has_invalid_sibling(&best, s) {
                                    break 'pairs;
                                }
                            }
                            Attempt::Rejected => {}
                            Attempt::Stop => break 'pass,
                        }
                    }
                }
            }
            s += 1;
        }

        // Capture each step's pre-Phase-3 search horizon now, after Phases 1 and 2 have dropped
        // stray deviations. Any carried horizon from a prior Phase 3 truncation applies only while
        // the step has not become shorter than when that horizon was recorded.
        phase3_horizons = Some(
            best.iter()
                .enumerate()
                .map(|(s, l)| {
                    let carried = carried_horizons
                        .as_ref()
                        .and_then(|h| h.get(s).copied())
                        .unwrap_or_default();
                    Horizon {
                        len: l.len(),
                        pre_polish_max: carried.for_list(l),
                        post_polish_max: max_at(l),
                    }
                })
                .collect(),
        );

        // Phase 3: polish each remaining step (shift earlier, lower pick).
        let mut s = 0;
        while s < best.len() {
            if best[s].is_empty() {
                s += 1;
                continue;
            }
            // Move each deviation one choice point earlier, as far as it still fails.
            let mut i = 0;
            while best.get(s).is_some_and(|l| i < l.len()) {
                let d = &best[s][i];
                if d.at == 0 || d.nth == Some(1) {
                    i += 1;
                    continue;
                }
                let old_max = max_at(&best[s]);
                let expected_min = if d.at == old_max {
                    old_max.saturating_sub(1)
                } else {
                    old_max
                };
                let mut cand = best.clone();
                cand[s][i].at -= 1;
                if let Some(n) = cand[s][i].nth.as_mut() {
                    *n -= 1;
                }
                let res = attempt(cand, &mut best).await;
                if matches!(res, Attempt::Accepted | Attempt::Stop) {
                    if let Some(h) = phase3_horizons.as_mut() {
                        if best.len() == h.len() {
                            for (j, (slot, list)) in h.iter_mut().zip(&best).enumerate() {
                                let new_max = max_at(list);
                                if j == s {
                                    if list.len() < slot.len
                                        || old_max < slot.post_polish_max
                                        || new_max < expected_min
                                    {
                                        *slot = Horizon::from_list(list);
                                    } else {
                                        slot.post_polish_max = slot.post_polish_max.min(new_max);
                                    }
                                } else if list.len() < slot.len || new_max < slot.post_polish_max {
                                    *slot = Horizon::from_list(list);
                                }
                            }
                        }
                    }
                }
                match res {
                    Attempt::Accepted => {}
                    Attempt::Rejected => i += 1,
                    Attempt::Stop => break 'pass,
                }
            }
            let mut i = 0;
            while best.get(s).is_some_and(|l| i < l.len()) {
                if best[s][i].pick > 1 {
                    let mut cand = best.clone();
                    cand[s][i].pick -= 1;
                    let res = attempt(cand, &mut best).await;
                    if matches!(res, Attempt::Accepted | Attempt::Stop) {
                        reconcile_horizons(&mut phase3_horizons, &best);
                    }
                    match res {
                        Attempt::Accepted => continue,
                        Attempt::Rejected => {}
                        Attempt::Stop => break 'pass,
                    }
                }
                i += 1;
            }
            s += 1;
        }

        if detour {
            stage = Stage::AfterPhase2Detour;
        } else if matches!(pass, ShrinkPass::Full(_)) {
            stage = Stage::Tail;
        } else {
            break 'pass;
        }
    }
    // Lower any recorded horizon whose step was shortened before an early return (for example a
    // budget stop or LayoutChanged during post-detour re-clear), when the list layout still aligns.
    reconcile_horizons(&mut phase3_horizons, &best);
    (best, trials, phase3_horizons)
}

/// A stateful tape with each stream's per-step lists set from `lists`, which runs stream by
/// stream (coarse to fine), `steps` entries each.
fn with_lists(
    tape: &StatefulTape,
    streams: &[String],
    lists: &[Vec<ReplayDecision>],
) -> StatefulTape {
    let mut t = tape.clone();
    let batch = t.steps.len().max(1);
    for (stream, chunk) in streams.iter().zip(lists.chunks(batch)) {
        for (f, l) in t.steps.iter_mut().zip(chunk) {
            f.set_stream(stream, l.clone());
        }
    }
    t
}

/// Every step's list for every stream, stream by stream (coarse to fine).
fn lists_of(tape: &StatefulTape, streams: &[String]) -> Vec<Vec<ReplayDecision>> {
    streams
        .iter()
        .flat_map(|stream| tape.steps.iter().map(move |f| f.stream(stream).to_vec()))
        .collect()
}

/// Shrinks the host schedules of a failing tape (see [`shrink_lists_pass`]). A candidate is kept
/// when it still fails with `target`; the tape the run produced becomes the new best.
pub(crate) async fn shrink_schedules<T>(
    best_tape: StatefulTape,
    best_value: T,
    target: &tear_pbt_core::FailureOrigin,
    max_trials: usize,
    mut run: impl AsyncFnMut(&StatefulTape) -> tear_pbt_core::shrink::CandidateOutcome<StatefulTape, T>,
) -> (StatefulTape, T, usize) {
    if tape_stats(&best_tape).1 == 0 {
        return (best_tape, best_value, 0);
    }
    let mut tape = best_tape;
    let mut value = best_value;
    let mut phase3_max_at: std::collections::HashMap<(usize, String), Horizon> =
        std::collections::HashMap::new();
    let mut trials = 0usize;
    while trials < max_trials {
        let streams = stream_names(&tape);
        if streams.is_empty() {
            break;
        }
        let pass_steps = tape.steps.len();
        let lists = lists_of(&tape, &streams);
        let carried = (!phase3_max_at.is_empty()).then(|| {
            streams
                .iter()
                .flat_map(|stream| {
                    (0..pass_steps).map(|i| {
                        phase3_max_at
                            .get(&(i, stream.clone()))
                            .copied()
                            .unwrap_or_default()
                    })
                })
                .collect()
        });
        let mut layout_changed = false;
        let (_, spent, horizons) = shrink_lists_pass(
            lists,
            max_trials - trials,
            ShrinkPass::Full(carried),
            async |cand: &[Vec<ReplayDecision>]| {
                let candidate = with_lists(&tape, &streams, cand);
                match run(&candidate).await {
                    tear_pbt_core::shrink::CandidateOutcome::Failed {
                        origin,
                        effective_tape,
                        value: v,
                    } if &origin == target => {
                        let old_steps = tape.steps.len();
                        let shifted = streams.len() > 1 && effective_tape.steps.len() != old_steps;
                        tape = effective_tape;
                        value = v;
                        let next = lists_of(&tape, &streams);
                        if shifted {
                            layout_changed = true;
                            ListResult::LayoutChanged(next)
                        } else {
                            ListResult::Accepted(next)
                        }
                    }
                    _ => ListResult::Rejected,
                }
            },
        )
        .await;
        trials += spent;
        if !layout_changed {
            break;
        }
        if let Some(h) = horizons {
            for (si, stream) in streams.iter().enumerate() {
                for i in 0..pass_steps {
                    if let Some(&entry) = h.get(si * pass_steps + i) {
                        phase3_max_at.insert((i, stream.clone()), entry);
                    }
                }
            }
        }
        phase3_max_at.retain(|&(i, _), _| i < tape.steps.len());
    }
    (tape, value, trials)
}

fn ordinal(n: u32) -> String {
    let suffix = match (n % 10, n % 100) {
        (1, 11) | (2, 12) | (3, 13) => "th",
        (1, _) => "st",
        (2, _) => "nd",
        (3, _) => "rd",
        _ => "th",
    };
    format!("{n}{suffix}")
}

/// One stored deviation in words: "at the 2nd choice point where {cashback, charge} are
/// runnable, ran cashback before charge".
pub fn describe_decision(d: &ReplayDecision) -> String {
    match (&d.among, d.nth) {
        (Some(among), Some(nth)) => {
            let mut set = among.clone();
            set.sort();
            let ran = among.get(d.pick as usize).map_or("?", String::as_str);
            let default = among.first().map_or("?", String::as_str);
            format!(
                "at the {} choice point where {{{}}} are runnable, ran {ran} before {default}",
                ordinal(nth),
                set.join(", ")
            )
        }
        _ => format!(
            "at choice point {}, ran the task at index {} of the default order",
            d.at + 1,
            d.pick
        ),
    }
}

/// A step's schedule log in one line, naming its stream when it is a database stream so a
/// failure reads which statements moved.
pub fn describe_stream(stream: &str, log: &ScheduleLog) -> String {
    let text = describe(log);
    if stream.starts_with("db:") {
        format!("{stream}: {text}")
    } else {
        text
    }
}

/// A step's schedule log in one line: its choice points and deviations.
pub fn describe(log: &ScheduleLog) -> String {
    let devs: Vec<String> = decisions_from_log(log)
        .iter()
        .map(describe_decision)
        .collect();
    format!(
        "{} choice point{}, {} deviation{}{}{}",
        log.decisions.len(),
        if log.decisions.len() == 1 { "" } else { "s" },
        devs.len(),
        if devs.len() == 1 { "" } else { "s" },
        if devs.is_empty() { "" } else { ": " },
        devs.join("; ")
    )
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::schedule::ScheduleDecision;
    use tear_pbt_core::shrink::ready;

    fn log(picks: &[u32]) -> ScheduleLog {
        ScheduleLog {
            decisions: picks
                .iter()
                .map(|&p| ScheduleDecision {
                    pick: p,
                    runnable: vec!["1".into(), "2".into(), "3".into()],
                })
                .collect(),
            labels: [("2".to_owned(), "cashback".to_owned())]
                .into_iter()
                .collect(),
            forced: 0,
        }
    }

    #[test]
    fn stores_deviations_by_label_and_occurrence() {
        let d = decisions_from_log(&log(&[0, 2, 0, 1]));
        assert_eq!(d.len(), 2);
        assert_eq!((d[0].at, d[0].pick, d[0].nth), (1, 2, Some(2)));
        assert_eq!(d[1].among.as_deref().unwrap()[1], "cashback");
        assert_eq!(
            describe(&log(&[0, 1])),
            "2 choice points, 1 deviation: at the 2nd choice point where {1, 3, cashback} are \
             runnable, ran cashback before 1"
        );
        // A database stream names itself, so a failure reads which statements moved.
        assert_eq!(
            describe_stream(crate::tape::DB_STREAM, &log(&[0, 1])),
            "db:app: 2 choice points, 1 deviation: at the 2nd choice point where {1, 3, cashback} \
             are runnable, ran cashback before 1"
        );
    }

    #[test]
    fn shrinks_to_the_deviations_the_failure_needs() {
        let d = |at: u32, pick: u32| ReplayDecision {
            at,
            pick,
            among: None,
            nth: None,
        };
        // Fails while step 1 keeps a deviation at choice point 4 with pick >= 1.
        let start = vec![vec![d(0, 1), d(2, 2)], vec![d(1, 2), d(4, 2), d(6, 1)]];
        let (best, trials) = ready(shrink_lists(
            start,
            100,
            async |cand: &[Vec<ReplayDecision>]| {
                if cand.get(1).is_some_and(|l| l.iter().any(|x| x.at == 4)) {
                    ListResult::Accepted(cand.to_vec())
                } else {
                    ListResult::Rejected
                }
            },
        ));
        assert_eq!(best, vec![vec![], vec![d(4, 1)]]);
        assert!(trials > 0);
    }

    #[test]
    fn shrinks_a_detour_to_the_pair_of_deviations_the_failure_needs() {
        let d = index_deviation;
        // The run took a detour (3, 4) on the way; without it the window needs 6 and 8, and no
        // single deviation or removal of one deviation fails.
        let detour = vec![d(3), d(4), d(7), d(8)];
        let witness = vec![d(6), d(8)];
        let (best, _) = ready(shrink_lists(
            vec![detour.clone()],
            1000,
            async |cand: &[Vec<ReplayDecision>]| {
                if cand[0] == detour || cand[0] == witness {
                    ListResult::Accepted(cand.to_vec())
                } else {
                    ListResult::Rejected
                }
            },
        ));
        assert_eq!(best, vec![witness]);
    }

    #[test]
    fn halving_and_deletion_run_before_detour_probes() {
        let d = |at: u32, pick: u32| ReplayDecision {
            at,
            pick,
            among: None,
            nth: None,
        };
        // Step 0 has 8 deviations up to choice point 120; the failure needs two of them
        // (at 50 and 80). Running halving + 1-by-1 deletion before the single/pair brute-force
        // probes shrinks this within the typical 250-trial pre-shrink budget instead of burning
        // >500 trials on detour probes first.
        let start = vec![vec![
            d(2, 1),
            d(5, 1),
            d(11, 1),
            d(20, 1),
            d(35, 1),
            d(50, 1),
            d(80, 1),
            d(120, 1),
        ]];
        let (best, trials) = ready(shrink_lists(
            start,
            250,
            async |cand: &[Vec<ReplayDecision>]| {
                let has = |at: u32| cand[0].iter().any(|x| x.at == at);
                if has(50) && has(80) {
                    ListResult::Accepted(cand.to_vec())
                } else {
                    ListResult::Rejected
                }
            },
        ));
        assert_eq!(best, vec![vec![d(50, 1), d(80, 1)]]);
        assert!(
            trials <= 150,
            "expected deletion before brute-force probes to stay well under budget, spent {trials}"
        );
    }

    #[test]
    fn clears_later_steps_before_spending_budget_on_detour_probes() {
        let d = index_deviation;
        // Step 0 genuinely needs 3 deviations (so detour probes cannot reduce it), while Step 1
        // has 5 completely irrelevant deviations. Under a 250-trial budget, Step 1 must still be
        // cleared and Step 0's extra deviations deleted.
        let start = vec![
            vec![d(1), d(5), d(10), d(15), d(25), d(30)],
            vec![d(2), d(4), d(6), d(8), d(10)],
        ];
        let (best, trials) = ready(shrink_lists(
            start,
            250,
            async |cand: &[Vec<ReplayDecision>]| {
                let has = |at: u32| cand[0].iter().any(|x| x.at == at);
                if has(5) && has(15) && has(25) {
                    ListResult::Accepted(cand.to_vec())
                } else {
                    ListResult::Rejected
                }
            },
        ));
        assert_eq!(best, vec![vec![d(5), d(15), d(25)], vec![]]);
        assert!(trials <= 250);
    }

    #[test]
    fn single_needed_deviation_skips_detour_probes_entirely() {
        let d = |at: u32, pick: u32| ReplayDecision {
            at,
            pick,
            among: None,
            nth: None,
        };
        // Fails only when at=80 has pick >= 2 (so index_deviation(at) with pick=1 never matches).
        let start = vec![vec![
            d(2, 1),
            d(5, 1),
            d(11, 1),
            d(20, 1),
            d(35, 1),
            d(50, 1),
            d(80, 2),
            d(120, 1),
        ]];
        let (best, trials) = ready(shrink_lists(
            start,
            1000,
            async |cand: &[Vec<ReplayDecision>]| {
                if cand[0].iter().any(|x| x.at == 80 && x.pick >= 2) {
                    ListResult::Accepted(cand.to_vec())
                } else {
                    ListResult::Rejected
                }
            },
        ));
        assert_eq!(best, vec![vec![d(80, 2)]]);
        // Before: 122 (single) + 528 (pair) + deletion = ~660+ trials.
        // After: halving + deletion + shift/pick = ~12 trials.
        assert!(
            trials <= 25,
            "expected ~12 trials without running detour probes, spent {trials}"
        );
    }

    #[test]
    fn a_detour_clears_the_other_steps_it_leaves_redundant() {
        let d = index_deviation;
        // As recorded, step 1 also needs the steps on either side of it. The pair it stands for
        // needs neither.
        let start = vec![vec![d(1)], vec![d(3), d(4), d(7), d(8)], vec![d(2)]];
        let witness = vec![d(6), d(8)];
        let mut tried = Vec::new();
        let (best, _) = ready(shrink_lists(
            start.clone(),
            1000,
            async |cand: &[Vec<ReplayDecision>]| {
                tried.push(cand.to_vec());
                if cand == start || cand[1] == witness {
                    ListResult::Accepted(cand.to_vec())
                } else {
                    ListResult::Rejected
                }
            },
        ));
        assert_eq!(best, vec![vec![], witness, vec![]]);
        // The second time over only looks for deviations to drop.
        let count = |f: &dyn Fn(&[Vec<ReplayDecision>]) -> bool| {
            tried.iter().filter(|c| f(c.as_slice())).count()
        };
        assert_eq!(count(&|c| c.iter().all(Vec::is_empty)), 1);
        assert_eq!(count(&|c| c[1] == [d(0)]), 1);
    }

    #[test]
    fn single_deviations_past_the_cap_are_probed_after_every_other_phase() {
        let d = |at: u32, pick: u32| ReplayDecision {
            at,
            pick,
            among: None,
            nth: None,
        };
        // Step 0 needs its two deviations, or the one just past them. Step 1 needs its second.
        let pair = vec![d(40, 1), d(200, 1)];
        let start = vec![pair.clone(), vec![d(2, 1), d(5, 3)]];
        let mut tried = Vec::new();
        let (best, _) = ready(shrink_lists(
            start,
            1000,
            async |cand: &[Vec<ReplayDecision>]| {
                tried.push(cand.to_vec());
                let late = cand[0] == pair || cand[0] == [d(201, 1)];
                if late && cand[1].iter().any(|x| x.at == 5 && x.pick >= 2) {
                    ListResult::Accepted(cand.to_vec())
                } else {
                    ListResult::Rejected
                }
            },
        ));
        assert_eq!(best, vec![vec![d(201, 1)], vec![d(5, 2)]]);
        let first = tried
            .iter()
            .find(|c| c[0] == [d(MAX_SINGLE_POINTS + 1, 1)])
            .expect("a probe past the cap");
        assert_eq!(first[1], [d(5, 2)], "step 1 was as small as it gets");
    }

    #[test]
    fn a_detours_own_pair_shrinks_by_label() {
        let d = index_deviation;
        let labelled = ReplayDecision {
            among: Some(vec!["charge".to_owned(), "cashback".to_owned()]),
            nth: Some(3),
            ..d(8)
        };
        // The run stores the pair's second deviation by label. On its own, that one finds its
        // tasks at a choice point that no probe by index reached.
        let start = vec![d(3), d(4), d(7), d(8)];
        let (best, _) = ready(shrink_lists(
            vec![start.clone()],
            1000,
            async |cand: &[Vec<ReplayDecision>]| {
                if cand[0] == [d(6), d(8)] {
                    ListResult::Accepted(vec![vec![d(6), labelled.clone()]])
                } else if cand[0] == start || cand[0] == [labelled.clone()] {
                    ListResult::Accepted(cand.to_vec())
                } else {
                    ListResult::Rejected
                }
            },
        ));
        assert_eq!(best, vec![vec![labelled]]);
    }

    #[test]
    fn a_step_with_one_deviation_is_tried_empty_once() {
        let d = index_deviation;
        let start = vec![vec![d(4)], vec![d(2)]];
        let mut tried = Vec::new();
        let (best, trials) = ready(shrink_lists(
            start.clone(),
            1000,
            async |cand: &[Vec<ReplayDecision>]| {
                tried.push(cand.to_vec());
                ListResult::Rejected
            },
        ));
        assert_eq!(best, start);
        assert_eq!(trials, tried.len());
        assert_eq!(
            tried,
            [
                [vec![], vec![]],
                [vec![], vec![d(2)]],
                [vec![d(4)], vec![]],
                [vec![d(3)], vec![d(2)]],
                [vec![d(4)], vec![d(1)]],
            ]
        );
    }

    #[test]
    fn singleton_shortcut_still_clears_after_tape_truncation() {
        let d = index_deviation;
        let start = vec![vec![d(0)], vec![d(0)], vec![d(0)]];
        let (best, trials) = ready(shrink_lists(
            start,
            10,
            async |cand: &[Vec<ReplayDecision>]| {
                if cand == [vec![], vec![d(0)], vec![d(0)]] {
                    ListResult::Accepted(vec![vec![], vec![d(0)]])
                } else if cand == [vec![], vec![]] {
                    ListResult::Accepted(vec![vec![], vec![]])
                } else {
                    ListResult::Rejected
                }
            },
        ));
        assert_eq!(best, vec![vec![], vec![]]);
        assert_eq!(trials, 3);
    }

    #[test]
    fn phase4_preserves_pre_polish_horizon_and_does_not_reprobe_cap() {
        let d = index_deviation;
        let start = vec![vec![d(40), d(MAX_SINGLE_POINTS)]];
        let mut tried = Vec::new();
        let (best, _) = ready(shrink_lists(
            start,
            1000,
            async |cand: &[Vec<ReplayDecision>]| {
                tried.push(cand.to_vec());
                let hit = cand[0] == [d(MAX_SINGLE_POINTS + 1)]
                    || cand[0] == [d(40), d(MAX_SINGLE_POINTS - 1)]
                    || cand[0] == [d(40), d(MAX_SINGLE_POINTS)];
                if hit {
                    ListResult::Accepted(cand.to_vec())
                } else {
                    ListResult::Rejected
                }
            },
        ));
        assert_eq!(best, vec![vec![d(MAX_SINGLE_POINTS + 1)]]);
        let phase4_pos = tried
            .iter()
            .position(|c| c[0] == [d(MAX_SINGLE_POINTS + 1)])
            .expect("Phase 4 probed MAX_SINGLE_POINTS + 1");
        assert_ne!(
            tried[phase4_pos - 1][0],
            [d(MAX_SINGLE_POINTS)],
            "Phase 4 must start at MAX_SINGLE_POINTS + 1, not re-probe MAX_SINGLE_POINTS"
        );
    }

    #[test]
    fn phase4_handles_u32_max_and_skips_invalid_sibling_steps() {
        let d = index_deviation;
        // Invalid sibling step must not cause Phase 2/4 to spin across huge `at` ranges.
        let invalid = vec![vec![d(1), d(u32::MAX)], vec![d(1), d(1)]];
        let (best, trials) = ready(shrink_lists(
            invalid.clone(),
            20,
            async |_: &[Vec<ReplayDecision>]| ListResult::Rejected,
        ));
        assert_eq!(best, invalid);
        assert!(trials <= 20);

        // Valid step ending at u32::MAX must not overflow saturating_add(1).
        let huge = vec![vec![d(40), d(u32::MAX)]];
        let (_, spent) = ready(shrink_lists(
            huge,
            150,
            async |_: &[Vec<ReplayDecision>]| ListResult::Rejected,
        ));
        assert_eq!(spent, 150);
    }

    #[test]
    fn phase2_detour_clears_other_steps_before_phase4_tail_probes() {
        let d = index_deviation;
        let start = vec![vec![d(0), d(3)], vec![d(40), d(1000)], vec![d(5)]];
        let (best, trials) = ready(shrink_lists(
            start.clone(),
            500,
            async |cand: &[Vec<ReplayDecision>]| {
                let step1_ok = cand[1] == [d(40), d(1000)];
                let ok = (cand[0] == [d(1)] && step1_ok)
                    || (cand[0] == [d(0), d(3)] && step1_ok && cand[2] == [d(5)]);
                if ok {
                    ListResult::Accepted(cand.to_vec())
                } else {
                    ListResult::Rejected
                }
            },
        ));
        assert_eq!(best, vec![vec![d(1)], vec![d(40), d(1000)], vec![]]);
        assert_eq!(trials, 500);
    }

    #[test]
    fn shrink_schedules_preserves_later_stream_horizon_across_truncation() {
        let d = index_deviation;
        let empty_step = || {
            crate::tape::StepFrame::new(
                crate::tape::StepPhase::Fuzz,
                tear_pbt_core::ChoiceAtom::new(0, 1, 0),
                tear_pbt_core::PlainTape::default(),
                Vec::new(),
            )
        };
        let mut s0 = empty_step();
        s0.set_stream(crate::tape::HOST_STREAM, vec![d(0)]);
        s0.set_stream(crate::tape::DB_STREAM, vec![d(40), d(MAX_SINGLE_POINTS)]);
        let tape = StatefulTape {
            steps: vec![s0, empty_step(), empty_step()],
            ..StatefulTape::default()
        };
        let origin = tear_pbt_core::FailureOrigin::plain_assertion();
        let (best, (), trials) = ready(shrink_schedules(
            tape,
            (),
            &origin,
            1000,
            async |cand: &StatefulTape| {
                let db = cand.steps[0].stream(crate::tape::DB_STREAM);
                let ok = db == [d(40), d(MAX_SINGLE_POINTS)]
                    || db == [d(40), d(MAX_SINGLE_POINTS - 1)]
                    || db == [d(MAX_SINGLE_POINTS + 1)];
                if !ok {
                    return tear_pbt_core::shrink::CandidateOutcome::NonFailing {
                        effective_tape: cand.clone(),
                    };
                }
                let mut effective_tape = cand.clone();
                if cand.steps[0].stream(crate::tape::HOST_STREAM).is_empty()
                    && effective_tape.steps.len() > 2
                {
                    effective_tape.steps.truncate(2);
                }
                tear_pbt_core::shrink::CandidateOutcome::Failed {
                    origin: origin.clone(),
                    effective_tape,
                    value: (),
                }
            },
        ));
        assert_eq!(best.steps.len(), 2);
        assert!(best.steps[0].stream(crate::tape::HOST_STREAM).is_empty());
        assert_eq!(
            best.steps[0].stream(crate::tape::DB_STREAM),
            [d(MAX_SINGLE_POINTS + 1)]
        );
        assert!(trials <= 1000);
    }

    #[test]
    fn shrink_schedules_preserves_horizon_when_phase3_truncates() {
        let d = index_deviation;
        let empty_step = || {
            crate::tape::StepFrame::new(
                crate::tape::StepPhase::Fuzz,
                tear_pbt_core::ChoiceAtom::new(0, 1, 0),
                tear_pbt_core::PlainTape::default(),
                Vec::new(),
            )
        };
        let mut s0 = empty_step();
        s0.set_stream(crate::tape::HOST_STREAM, vec![d(40), d(MAX_SINGLE_POINTS)]);
        s0.set_stream(crate::tape::DB_STREAM, vec![d(1)]);
        let tape = StatefulTape {
            steps: vec![s0, empty_step(), empty_step()],
            ..StatefulTape::default()
        };
        let origin = tear_pbt_core::FailureOrigin::plain_assertion();
        let (best, (), trials) = ready(shrink_schedules(
            tape,
            (),
            &origin,
            1000,
            async |cand: &StatefulTape| {
                let host = cand.steps[0].stream(crate::tape::HOST_STREAM);
                let db = cand.steps[0].stream(crate::tape::DB_STREAM);
                let host_ok = host == [d(40), d(MAX_SINGLE_POINTS)]
                    || host == [d(40), d(MAX_SINGLE_POINTS - 1)]
                    || host == [d(MAX_SINGLE_POINTS + 1)];
                let db_ok = db == [d(1)] || db == [d(0)];
                if !(host_ok && db_ok) {
                    return tear_pbt_core::shrink::CandidateOutcome::NonFailing {
                        effective_tape: cand.clone(),
                    };
                }
                let mut effective_tape = cand.clone();
                if db == [d(0)] && effective_tape.steps.len() > 2 {
                    effective_tape.steps.truncate(2);
                }
                tear_pbt_core::shrink::CandidateOutcome::Failed {
                    origin: origin.clone(),
                    effective_tape,
                    value: (),
                }
            },
        ));
        assert_eq!(best.steps.len(), 2);
        assert_eq!(
            best.steps[0].stream(crate::tape::HOST_STREAM),
            [d(MAX_SINGLE_POINTS + 1)]
        );
        assert_eq!(best.steps[0].stream(crate::tape::DB_STREAM), [d(0)]);
        assert!(trials <= 1000);
    }

    #[test]
    fn phase4_uses_pre_phase3_horizon_not_initial_max() {
        let d = index_deviation;
        let mut probed_past_cap = false;
        let (best, trials) = ready(shrink_lists(
            vec![vec![d(2), d(5), d(500)]],
            1000,
            async |cand: &[Vec<ReplayDecision>]| {
                if cand[0].iter().any(|x| x.at > MAX_SINGLE_POINTS) && cand[0].len() == 1 {
                    probed_past_cap = true;
                }
                if cand[0].iter().any(|x| x.at == 2) && cand[0].iter().any(|x| x.at == 5) {
                    ListResult::Accepted(cand.to_vec())
                } else {
                    ListResult::Rejected
                }
            },
        ));
        assert_eq!(best, vec![vec![d(2), d(5)]]);
        assert!(
            !probed_past_cap,
            "Phase 4 must not probe past 128 after Phase 1 dropped 500"
        );
        assert!(trials <= 20, "spent {trials} trials");

        let mut many = vec![d(2), d(5)];
        for k in 0..200u32 {
            many.push(d(300 + k * 20));
        }
        let mut probed_past_cap_many = false;
        let (best_many, trials_many) = ready(shrink_lists(
            vec![many],
            1000,
            async |cand: &[Vec<ReplayDecision>]| {
                if cand[0].iter().any(|x| x.at > MAX_SINGLE_POINTS) && cand[0].len() == 1 {
                    probed_past_cap_many = true;
                }
                if cand[0].iter().any(|x| x.at == 2) && cand[0].iter().any(|x| x.at == 5) {
                    ListResult::Accepted(cand.to_vec())
                } else {
                    ListResult::Rejected
                }
            },
        ));
        assert_eq!(best_many, vec![vec![d(2), d(5)]]);
        assert!(!probed_past_cap_many);
        assert!(trials_many <= 25, "spent {trials_many} trials");
    }

    #[test]
    fn phase4_stops_if_accepted_candidate_leaves_invalid_sibling() {
        let d = index_deviation;
        let mut phase4_probes = 0usize;
        let (best, trials, _) = ready(shrink_lists_pass(
            vec![vec![d(40), d(1_000_000)], vec![d(1)]],
            100,
            ShrinkPass::TailOnly(vec![
                Horizon {
                    len: 2,
                    pre_polish_max: 1_000_000,
                    post_polish_max: 1_000_000,
                },
                Horizon {
                    len: 1,
                    pre_polish_max: 1,
                    post_polish_max: 1,
                },
            ]),
            async |cand: &[Vec<ReplayDecision>]| {
                if cand[0].len() == 1 && cand[0][0].at > MAX_SINGLE_POINTS {
                    phase4_probes += 1;
                }
                if cand[0] == [d(MAX_SINGLE_POINTS + 1)] {
                    // Return an effective tape with a malformed sibling step while step 0 still
                    // has two deviations: Phase 4 must stop instead of spinning over 1_000_000.
                    ListResult::Accepted(vec![vec![d(40), d(1_000_000)], vec![d(1), d(1)]])
                } else {
                    ListResult::Rejected
                }
            },
        ));
        assert_eq!(phase4_probes, 1);
        assert!(trials <= 10, "spent {trials} trials");
        assert_eq!(best, vec![vec![d(40), d(1_000_000)], vec![d(1), d(1)]]);
    }

    #[test]
    fn shrink_schedules_ignores_stale_carried_horizon_after_step_shortens_and_truncates() {
        let d = index_deviation;
        let empty_step = || {
            crate::tape::StepFrame::new(
                crate::tape::StepPhase::Fuzz,
                tear_pbt_core::ChoiceAtom::new(0, 1, 0),
                tear_pbt_core::PlainTape::default(),
                Vec::new(),
            )
        };
        let mut s0 = empty_step();
        s0.set_stream(crate::tape::HOST_STREAM, vec![d(2), d(5), d(500)]);
        s0.set_stream(crate::tape::DB_STREAM, vec![d(1)]);
        let tape = StatefulTape {
            steps: vec![s0, empty_step(), empty_step()],
            ..StatefulTape::default()
        };
        let origin = tear_pbt_core::FailureOrigin::plain_assertion();
        let mut probed_past_cap = false;
        let (best, (), trials) = ready(shrink_schedules(
            tape,
            (),
            &origin,
            1000,
            async |cand: &StatefulTape| {
                let host = cand.steps[0].stream(crate::tape::HOST_STREAM);
                let db = cand.steps[0].stream(crate::tape::DB_STREAM);
                if host.len() == 1 && host[0].at > MAX_SINGLE_POINTS {
                    probed_past_cap = true;
                }
                // Pass 1 needs [2, 5, 500] while db == [1], so Phase 3 records (len=3, max_at=500).
                // Once Phase 3 shifts db to [0], the tape truncates to 2 steps and 500 is no longer
                // needed; dropping 500 in Pass 2's Phase 1 truncates again to 1 step before Phase 3.
                let ok = (db == [d(1)] && host == [d(2), d(5), d(500)])
                    || (db == [d(0)] && (host == [d(2), d(5), d(500)] || host == [d(2), d(5)]));
                if !ok {
                    return tear_pbt_core::shrink::CandidateOutcome::NonFailing {
                        effective_tape: cand.clone(),
                    };
                }
                let mut effective_tape = cand.clone();
                if db == [d(0)] && host == [d(2), d(5)] && effective_tape.steps.len() > 1 {
                    effective_tape.steps.truncate(1);
                } else if db == [d(0)] && effective_tape.steps.len() > 2 {
                    effective_tape.steps.truncate(2);
                }
                tear_pbt_core::shrink::CandidateOutcome::Failed {
                    origin: origin.clone(),
                    effective_tape,
                    value: (),
                }
            },
        ));
        assert_eq!(best.steps.len(), 1);
        assert_eq!(best.steps[0].stream(crate::tape::HOST_STREAM), [d(2), d(5)]);
        assert_eq!(best.steps[0].stream(crate::tape::DB_STREAM), [d(0)]);
        assert!(
            !probed_past_cap,
            "Phase 4 must not probe past 128 once [2, 5, 500] shortened to [2, 5]"
        );
        assert!(trials < 1000, "spent {trials} trials");
    }

    #[test]
    fn parses_strategies() {
        assert_eq!(MAX_PCT_DEPTH, 1024);
        assert_eq!(
            ScheduleStrategy::parse("random"),
            Some(ScheduleStrategy::random())
        );
        assert_eq!(
            ScheduleStrategy::parse("pct:3"),
            Some(ScheduleStrategy::pct(3))
        );
        assert_eq!(
            ScheduleStrategy::parse(&format!("pct:{MAX_PCT_DEPTH}")),
            Some(ScheduleStrategy::pct(MAX_PCT_DEPTH))
        );
        for bad in [
            "pct:0".to_owned(),
            format!("pct:{}", MAX_PCT_DEPTH + 1),
            "pct:4294967295".to_owned(),
            "pct:4294967296".to_owned(),
        ] {
            assert_eq!(ScheduleStrategy::parse(&bad), None, "{bad}");
        }
    }

    /// `merge_log` as it was before [`StepLog`]: every label inserted again.
    fn merge_log_rebuilt(into: &mut ScheduleLog, log: &ScheduleLog, ordinal: u32) {
        let id = |t: &str| format!("{ordinal}.{t}");
        for d in &log.decisions {
            for t in &d.runnable {
                into.labels.insert(
                    id(t),
                    log.labels.get(t).cloned().unwrap_or_else(|| t.clone()),
                );
            }
            into.decisions.push(ScheduleDecision {
                pick: d.pick,
                runnable: d.runnable.iter().map(|t| id(t)).collect(),
            });
        }
        into.forced += log.forced;
    }

    /// `rebase` as it was before [`StepLog`]: every choice point so far counted again.
    fn rebase_rebuilt(recorded: &[ReplayDecision], so_far: &ScheduleLog) -> Vec<ReplayDecision> {
        let offset = so_far.decisions.len() as u32;
        let mut seen: BTreeMap<Vec<String>, u32> = BTreeMap::new();
        for d in &so_far.decisions {
            let mut key: Vec<String> = d
                .runnable
                .iter()
                .map(|t| so_far.name(t).to_owned())
                .collect();
            key.sort();
            *seen.entry(key).or_insert(0) += 1;
        }
        recorded
            .iter()
            .filter_map(|d| match (&d.among, d.nth) {
                (Some(among), Some(nth)) => {
                    let mut key = among.clone();
                    key.sort();
                    let before = seen.get(&key).copied().unwrap_or(0);
                    (nth > before).then(|| ReplayDecision {
                        at: d.at.checked_sub(offset).unwrap_or(u32::MAX),
                        nth: Some(nth - before),
                        ..d.clone()
                    })
                }
                _ => (d.at >= offset).then(|| ReplayDecision {
                    at: d.at - offset,
                    ..d.clone()
                }),
            })
            .collect()
    }

    #[test]
    fn a_step_log_merged_reply_by_reply_matches_one_rebuilt_from_scratch() {
        let mut rng = tear_pbt_core::SplitMix64::new(180);
        let mut below = |n: u64| rng.next_u64() % n;
        let long = "x".repeat(MAX_TASK_NAME_BYTES + 1);
        let names = ["log", "metrics", "flush", long.as_str()];
        let mut relabels = 0;
        for _ in 0..400 {
            let mut step = StepLog::default();
            let mut rebuilt = ScheduleLog::default();
            let mut ordinal = 0;
            for _ in 0..below(24) + 1 {
                // Mostly a new request, at times another reply to the same one, whose ids
                // can come back under other labels.
                if below(4) != 0 {
                    ordinal += 1;
                }
                let mut reply = ScheduleLog {
                    forced: below(3),
                    ..ScheduleLog::default()
                };
                for t in 1..=4u64 {
                    if below(3) != 0 {
                        let name = names[below(names.len() as u64) as usize];
                        reply.labels.insert(t.to_string(), name.to_owned());
                    }
                }
                for _ in 0..below(6) {
                    let runnable: Vec<String> = (0..below(4) + 1)
                        .map(|_| (below(4) + 1).to_string())
                        .collect();
                    let pick = below(runnable.len() as u64 + 1) as u32;
                    reply.decisions.push(ScheduleDecision { pick, runnable });
                }
                let before = rebuilt.clone();
                step.merge(&reply, ordinal);
                merge_log_rebuilt(&mut rebuilt, &reply, ordinal);
                if before
                    .decisions
                    .iter()
                    .any(|d| d.runnable.iter().any(|t| before.name(t) != rebuilt.name(t)))
                {
                    relabels += 1;
                }
                assert_eq!(step.log(), &rebuilt);
                // Not every reply is followed by a request: some rebases count several replies.
                if below(3) == 0 {
                    continue;
                }
                let recorded: Vec<ReplayDecision> = (0..below(12))
                    .map(|_| {
                        let among: Vec<String> = (0..below(4) + 1)
                            .map(|_| names[below(names.len() as u64) as usize].to_owned())
                            .collect();
                        let labelled = below(3) != 0;
                        ReplayDecision {
                            at: below(48) as u32,
                            pick: below(among.len() as u64) as u32,
                            nth: labelled.then(|| below(8) as u32 + 1),
                            among: labelled.then_some(among),
                        }
                    })
                    .collect();
                assert_eq!(
                    step.rebase(&recorded),
                    rebase_rebuilt(&recorded, &rebuilt),
                    "{recorded:?} over {rebuilt:?}"
                );
            }
        }
        assert!(
            relabels > 0,
            "some reply renamed an earlier choice point's task"
        );
    }

    #[test]
    fn a_step_log_counts_each_choice_point_once() {
        let mut step = StepLog::default();
        let reply = ScheduleLog {
            decisions: (0..4)
                .map(|i| ScheduleDecision {
                    pick: i % 2,
                    runnable: vec!["1".into(), "2".into()],
                })
                .collect(),
            labels: [("1".to_owned(), "log".to_owned())].into_iter().collect(),
            forced: 0,
        };
        for ordinal in 0..64 {
            let _ = step.rebase(&[]);
            step.merge(&reply, ordinal);
        }
        let _ = step.rebase(&[]);
        assert_eq!(step.log().decisions.len(), 256);
        assert_eq!(
            step.work, 256,
            "no request counts the choice points before it again"
        );
        // The same ids under another label rename the earlier choice points: count them again.
        let renamed = ScheduleLog {
            labels: [("1".to_owned(), "flush".to_owned())].into_iter().collect(),
            ..reply
        };
        step.merge(&renamed, 63);
        let _ = step.rebase(&[]);
        assert_eq!(step.work, 256 + 260);
    }
}
