//! Guided runs: batches, replay from a tpbt1_ token, and shrinking.

pub mod stepper;
pub mod trial;
pub mod types;

pub use crate::tape_walk::ActionWeight;
pub use stepper::{BootOutcome, StepCommand, StepNext, StepOutcome, TestStepper};
pub use types::{
    BatchProgress, FailureOccurrence, GuidedConfig, GuidedFailure, GuidedFailureKind, GuidedReport,
    GuidedStep, IdentityCount, Masks, ProgressCallback, StepFailure, StopCallback,
};

use crate::actions::ActionTally;
use crate::labels::{cover_of, CoverageTracker, LabelAggregate};
use crate::run::{drive, Port, Run};
use crate::schedule::shrink_schedules;
use crate::shrink::shrink_stateful_async;
use crate::tape::{decode_token, encode_stateful, encode_token, StatefulTape, Tape};
use crate::test::TestInfo;
use serde_json::Value;
use std::collections::{BTreeMap, HashSet};
use tear_pbt_core::shrink::{CandidateOutcome, ShrinkConfig};
use tear_pbt_core::{FailureOrigin, SplitMix64, TokenDecodeError};
use tear_protocol::Label;
use trial::{run_single_trial, select_test, StepSource, TrialRun};

struct ShrinkPayload {
    kind: GuidedFailureKind,
    steps: Vec<GuidedStep>,
}

impl Clone for ShrinkPayload {
    fn clone(&self) -> Self {
        Self {
            kind: self.kind.clone(),
            steps: self.steps.clone(),
        }
    }
}

/// Runs 1..=cfg.runs guided trials against host, shrinking any failure and emitting a portable
/// tpbt1_ replay token.
pub fn run_guided(
    host: &mut (impl crate::run::HostAdapter + ?Sized),
    cfg: &GuidedConfig<'_>,
) -> GuidedReport {
    drive(Run::guided(cfg), host)
}

impl<'a> Run<'a, GuidedReport> {
    /// A guided run: [`run_guided`] as a [`Run`] its caller drives.
    pub fn guided(cfg: &'a GuidedConfig<'a>) -> Self {
        Run::new(async move |mut port| guided_run(&mut port, cfg).await)
    }

    /// A replay of one trial: [`replay_guided`] as a [`Run`] (the token is decoded first).
    pub fn replay(cfg: &'a GuidedConfig<'a>, token: &str) -> Result<Self, TokenDecodeError> {
        let decoded = decode_token(token)?;
        let Tape::Stateful(tape) = decoded.tape else {
            return Err(TokenDecodeError(
                "replay_guided expected a stateful tpbt1_ token".to_owned(),
            ));
        };
        let seed = decoded.seed;
        Ok(Run::new(async move |mut port| {
            replay_tape(&mut port, cfg, seed, &tape).await
        }))
    }
}

/// Replays one trial from a tpbt1_ token.
pub fn replay_guided(
    host: &mut (impl crate::run::HostAdapter + ?Sized),
    token: &str,
    cfg: &GuidedConfig<'_>,
) -> Result<GuidedReport, TokenDecodeError> {
    Ok(drive(Run::replay(cfg, token)?, host))
}

/// Replays the trial a token records and, if it fails, shrinks it. `Err` if the token isn't a
/// stateful one; `Ok(None)` if the trial passes.
pub fn shrink_token(
    host: &mut (impl crate::run::HostAdapter + ?Sized),
    token: &str,
    cfg: &GuidedConfig<'_>,
) -> Result<Option<GuidedFailure>, TokenDecodeError> {
    Ok(drive(Run::shrink(cfg, token)?, host))
}

impl<'a> Run<'a, Option<GuidedFailure>> {
    /// Replays the trial `token` records and, if it fails, shrinks it: [`shrink_token`] as a
    /// [`Run`]. `None` if the trial passes.
    pub fn shrink(cfg: &'a GuidedConfig<'a>, token: &str) -> Result<Self, TokenDecodeError> {
        let decoded = decode_token(token)?;
        let Tape::Stateful(tape) = decoded.tape else {
            return Err(TokenDecodeError(
                "shrink expected a stateful tpbt1_ token".to_owned(),
            ));
        };
        let seed = decoded.seed;
        Ok(Run::new(async move |mut port| {
            shrink_tape(&mut port, cfg, seed, tape).await
        }))
    }
}

/// The test to open, from `describe`.
#[allow(clippy::result_large_err)]
async fn describe(port: &mut Port, cfg: &GuidedConfig<'_>) -> Result<TestInfo, GuidedFailureKind> {
    match port.describe().await {
        Ok(tests) => select_test(&tests, cfg.test.as_deref()),
        Err(e) => Err(GuidedFailureKind::Error {
            step: None,
            phase: "describe".to_owned(),
            message: e.message(),
            stack: e.stack,
        }),
    }
}

fn max_steps(cfg: &GuidedConfig<'_>, info: &TestInfo) -> usize {
    if cfg.max_steps > 0 {
        cfg.max_steps
    } else {
        info.max_steps.map(|n| n as usize).unwrap_or(32)
    }
}

fn concurrency(cfg: &GuidedConfig<'_>, info: &TestInfo) -> usize {
    if cfg.concurrency > 0 {
        cfg.concurrency
    } else {
        info.concurrency.unwrap_or(0) as usize
    }
}

pub(crate) fn run_seed(base: u64, run: usize) -> u64 {
    tear_pbt_core::derive_subseed(base, run as u64, tear_pbt_core::TAG_RUN_INDEX)
}

fn report_progress(cfg: &GuidedConfig<'_>, runs: usize, total: usize, failures: usize) {
    if let Some(progress) = &cfg.progress {
        progress.report(BatchProgress {
            runs,
            total,
            failures,
        });
    }
}

fn empty_report(test_id: String) -> GuidedReport {
    GuidedReport {
        test_id,
        runs_executed: 0,
        total_steps: 0,
        masked_bugs: BTreeMap::new(),
        masked_issues: BTreeMap::new(),
        masked_step: None,
        failure: None,
        failures: Vec::new(),
        secondary_failures: Vec::new(),
        last_replay_token: None,
        steps: Vec::new(),
        boot_state: None,
        boot_snapshot: None,
        boot_labels: Vec::new(),
        failed_runs: 0,
        occurrences: Vec::new(),
        stopped_early: false,
        stopped_on_failure: false,
        labels: Vec::new(),
        labels_dropped: 0,
        labels_dropped_at_least: false,
        coverage: Vec::new(),
        coverage_verdict: None,
        coverage_message: None,
        coverage_replay_token: None,
        actions: Vec::new(),
        actions_dropped: 0,
        actions_dropped_at_least: false,
        actions_dropped_tags: Default::default(),
    }
}

fn failed_report(test_id: String, kind: GuidedFailureKind, seed: u64) -> GuidedReport {
    let mut report = empty_report(test_id.clone());
    let failure = GuidedFailure {
        seed,
        origin: kind.origin(&test_id),
        kind,
        steps: Vec::new(),
        replay_token: String::new(),
        unshrunk_steps: 0,
        shrink_trials: 0,
        run_index: 0,
        step: None,
        elapsed_ms: 0,
    };
    report.occurrences.push(occurrence(&test_id, &failure, 0));
    report.failed_runs = 1;
    report.failures = vec![failure.clone()];
    report.failure = Some(failure);
    report
}

fn occurrence(test_id: &str, failure: &GuidedFailure, run_index: usize) -> FailureOccurrence {
    FailureOccurrence {
        origin: failure.origin.clone(),
        origins: failure.kind.origins(test_id),
        run_index,
        seed: failure.seed,
        step: failure.step,
        elapsed_ms: failure.elapsed_ms,
        message: failure.kind.message(),
        replay_token: failure.replay_token.clone(),
    }
}

pub(crate) async fn guided_run(port: &mut Port, cfg: &GuidedConfig<'_>) -> GuidedReport {
    let test_id = cfg.test.clone().unwrap_or_default();
    let info = match describe(port, cfg).await {
        Ok(info) => info,
        Err(kind) => return failed_report(test_id, kind, cfg.seed),
    };
    let test_id = info.id.clone();
    let max_steps = max_steps(cfg, &info);
    let concurrency = concurrency(cfg, &info);
    let initial_runs = cfg.runs.max(1);
    let runs_target = initial_runs;
    let requirements = cover_of(&info);
    let tracker = CoverageTracker::new(requirements.clone());
    let mut aggregate = LabelAggregate::new();
    let mut action_tally = ActionTally::new();
    aggregate.pre_register(&requirements);
    let mut report = empty_report(test_id.clone());
    let mut seen_origins: HashSet<FailureOrigin> = HashSet::new();
    let mut harvested_secondary: Vec<GuidedFailure> = Vec::new();
    let mut runs_since_new = 0usize;
    let mut last_steps: Vec<GuidedStep> = Vec::new();
    let mut last_boot: (Option<Value>, Option<Value>, Vec<Label>) = (None, None, Vec::new());
    let mut failure_boot: (Option<Value>, Option<Value>, Vec<Label>) = (None, None, Vec::new());
    let mut last_pass: Option<(u64, StatefulTape)> = None;
    let mut stop = false;

    for run_idx in 0.. {
        if stop || run_idx >= runs_target {
            break;
        }
        if cfg.should_stop.as_ref().is_some_and(StopCallback::reached) {
            report.stopped_early = true;
            break;
        }
        let trial_seed = if cfg.literal_seed && initial_runs == 1 && run_idx == 0 {
            cfg.seed
        } else {
            run_seed(cfg.seed, run_idx)
        };
        let rng = SplitMix64::new(trial_seed);
        let outcome = run_single_trial(
            port,
            cfg,
            trial_seed,
            &info,
            max_steps,
            concurrency,
            StepSource::Explore { rng },
        )
        .await;
        action_tally.commit_trial(&outcome.actions);
        let boot = (
            outcome.boot_state.clone(),
            outcome.boot_snapshot.clone(),
            outcome.boot_labels.clone(),
        );
        last_boot = boot.clone();
        report.runs_executed += 1;
        report.total_steps += outcome.steps.len();
        for (bug, count) in outcome.masked_bugs {
            *report.masked_bugs.entry(bug).or_insert(0) += count;
        }
        report.masked_issues.extend(outcome.masked_issues);
        if outcome.stop_batch {
            stop = true;
        }
        let Some(fail_kind) = outcome.failure else {
            aggregate.commit_trial(
                trial_seed,
                run_idx,
                0,
                outcome.effective_tape.header,
                &outcome.effective_tape.steps,
                &outcome.check_points,
            );
            last_pass = Some((trial_seed, outcome.effective_tape));
            last_steps = outcome.steps;
            runs_since_new += 1;
            report_progress(cfg, report.runs_executed, runs_target, report.failed_runs);
            if stop {
                break;
            }
            if cfg.quiet_runs > 0
                && runs_since_new >= cfg.quiet_runs
                && report.runs_executed < runs_target
            {
                break;
            }
            continue;
        };

        let initial_token = encode_stateful(trial_seed, &outcome.effective_tape);
        report.failed_runs += 1;
        let origin = fail_kind.origin(&test_id);
        let unshrunk_steps = outcome.steps.len();
        let found_step = fail_kind.step();
        report.occurrences.push(FailureOccurrence {
            origin: origin.clone(),
            origins: fail_kind.origins(&test_id),
            run_index: run_idx,
            seed: trial_seed,
            step: found_step,
            elapsed_ms: 0,
            message: fail_kind.message(),
            replay_token: initial_token.clone(),
        });

        if !seen_origins.insert(origin.clone()) {
            runs_since_new += 1;
            report_progress(cfg, report.runs_executed, runs_target, report.failed_runs);
            if cfg.quiet_runs > 0
                && runs_since_new >= cfg.quiet_runs
                && report.runs_executed < runs_target
            {
                break;
            }
            continue;
        }
        runs_since_new = 0;

        if !cfg.shrink {
            report.failures.push(GuidedFailure {
                seed: trial_seed,
                kind: fail_kind,
                origin,
                steps: outcome.steps,
                replay_token: initial_token,
                unshrunk_steps,
                shrink_trials: 0,
                run_index: run_idx,
                step: found_step,
                elapsed_ms: 0,
            });
            if report.failures.len() == 1 {
                failure_boot = boot;
            }
            report_progress(cfg, report.runs_executed, runs_target, report.failed_runs);
            if !cfg.keep_going {
                break;
            }
            continue;
        }

        let (failures, secondary, shrink_trials) = shrink_trial(
            port,
            cfg,
            &info,
            trial_seed,
            origin.clone(),
            TrialRun {
                effective_tape: outcome.effective_tape,
                steps: outcome.steps,
                masked_bugs: BTreeMap::new(),
                masked_issues: BTreeMap::new(),
                masked_step: None,
                failure: Some(fail_kind),
                stop_batch: false,
                boot_state: outcome.boot_state,
                boot_snapshot: outcome.boot_snapshot,
                check_points: outcome.check_points,
                boot_labels: outcome.boot_labels,
                actions: outcome.actions,
            },
        )
        .await;
        let best = failures.expect("a shrunk failure");
        report.failures.push(GuidedFailure {
            seed: trial_seed,
            kind: best.kind,
            origin,
            steps: best.steps,
            replay_token: best.replay_token,
            unshrunk_steps,
            shrink_trials,
            run_index: run_idx,
            step: found_step,
            elapsed_ms: 0,
        });
        if report.failures.len() == 1 {
            failure_boot = boot;
        }
        for sec in secondary {
            let sec_origin = sec.kind.origin(&test_id);
            let sec_step = sec.kind.step();
            let sec_unshrunk = sec.steps.len();
            harvested_secondary.push(GuidedFailure {
                seed: trial_seed,
                kind: sec.kind,
                origin: sec_origin,
                steps: sec.steps,
                replay_token: sec.replay_token,
                unshrunk_steps: sec_unshrunk,
                shrink_trials: sec.shrink_trials,
                run_index: run_idx,
                step: sec_step,
                elapsed_ms: 0,
            });
        }
        report_progress(cfg, report.runs_executed, runs_target, report.failed_runs);
        if stop || !cfg.keep_going {
            break;
        }
    }

    let stopped_on_failure = !cfg.keep_going
        && !report.failures.is_empty()
        && report.runs_executed > 0
        && report.runs_executed < runs_target;
    report.stopped_on_failure = stopped_on_failure;
    let coverage = if stopped_on_failure {
        tracker.finalize_skipped(&aggregate)
    } else {
        tracker.finalize(&aggregate)
    };
    report.labels = aggregate.summaries();
    report.labels_dropped = aggregate.labels_dropped();
    report.labels_dropped_at_least = aggregate.labels_dropped_at_least();
    report.coverage = coverage.results;
    report.coverage_verdict = coverage.verdict;
    report.coverage_message = coverage.message;
    report.coverage_replay_token = coverage.replay_token;
    report.actions = action_tally.summaries();
    report.actions_dropped = action_tally.dropped();
    report.actions_dropped_at_least = action_tally.dropped_at_least();
    report.actions_dropped_tags = action_tally.dropped_tags().clone();

    if let Some(first) = report.failures.first().cloned() {
        let secondary_failures = if cfg.keep_going {
            let mut seen = seen_origins;
            harvested_secondary
                .into_iter()
                .filter(|f| seen.insert(f.origin.clone()))
                .collect()
        } else {
            harvested_secondary
        };
        let steps = first.steps.clone();
        let last_replay_token =
            (!first.replay_token.is_empty()).then(|| first.replay_token.clone());
        report.failure = Some(first);
        report.secondary_failures = secondary_failures;
        report.steps = steps;
        report.boot_state = failure_boot.0;
        report.boot_snapshot = failure_boot.1;
        report.boot_labels = failure_boot.2;
        report.last_replay_token = last_replay_token;
        return report;
    }

    report.last_replay_token = last_pass.map(|(seed, tape)| encode_stateful(seed, &tape));
    report.steps = last_steps;
    report.boot_state = last_boot.0;
    report.boot_snapshot = last_boot.1;
    report.boot_labels = last_boot.2;
    report
}

/// Whether a failure is a replay stopping on a token that no longer fits, rather than
/// a failure the token recorded.
fn stale_failure(kind: &GuidedFailureKind) -> bool {
    matches!(
        kind,
        GuidedFailureKind::Error { phase, message, .. }
            if crate::tape_walk::is_stale_token(phase, message)
    )
}

async fn replay_tape(
    port: &mut Port,
    cfg: &GuidedConfig<'_>,
    seed: u64,
    tape: &StatefulTape,
) -> GuidedReport {
    let test_id = cfg.test.clone().unwrap_or_default();
    let info = match describe(port, cfg).await {
        Ok(info) => info,
        Err(kind) => return failed_report(test_id, kind, seed),
    };
    let test_id = info.id.clone();
    let max_steps = max_steps(cfg, &info);
    let outcome = run_single_trial(
        port,
        cfg,
        seed,
        &info,
        max_steps,
        concurrency(cfg, &info),
        StepSource::Replay { tape },
    )
    .await;
    let mut report = empty_report(test_id.clone());
    report.runs_executed = 1;
    report.total_steps = outcome.steps.len();
    report.boot_state = outcome.boot_state;
    report.boot_snapshot = outcome.boot_snapshot;
    report.boot_labels = outcome.boot_labels;
    report.masked_bugs = outcome.masked_bugs;
    report.masked_issues = outcome.masked_issues;
    report.masked_step = outcome.masked_step;
    // A stale replay keeps the recorded tape as its token: the effective tape holds
    // only what this host applied, so encoding it would drop the part that did not
    // fit and the returned token would pass on replay.
    let token = if outcome.failure.as_ref().is_some_and(stale_failure) {
        encode_stateful(seed, tape)
    } else {
        encode_token(seed, &Tape::Stateful(outcome.effective_tape))
    };
    report.last_replay_token = Some(token);
    report.steps = outcome.steps;
    if let Some(kind) = outcome.failure {
        let origin = kind.origin(&test_id);
        let step = kind.step();
        let failure = GuidedFailure {
            seed,
            origin,
            kind,
            steps: report.steps.clone(),
            replay_token: report.last_replay_token.clone().unwrap_or_default(),
            unshrunk_steps: report.steps.len(),
            shrink_trials: 0,
            run_index: 0,
            step,
            elapsed_ms: 0,
        };
        report.occurrences.push(occurrence(&test_id, &failure, 0));
        report.failed_runs = 1;
        report.failures = vec![failure.clone()];
        report.failure = Some(failure);
    }
    report
}

async fn shrink_tape(
    port: &mut Port,
    cfg: &GuidedConfig<'_>,
    seed: u64,
    tape: StatefulTape,
) -> Option<GuidedFailure> {
    let info = describe(port, cfg).await.ok()?;
    let test_id = info.id.clone();
    let max_steps = max_steps(cfg, &info);
    let concurrency = concurrency(cfg, &info);
    let initial = run_single_trial(
        port,
        cfg,
        seed,
        &info,
        max_steps,
        concurrency,
        StepSource::Replay { tape: &tape },
    )
    .await;
    let kind = initial.failure.clone()?;
    let origin = kind.origin(&test_id);
    let unshrunk_steps = initial.steps.len();
    let found_step = kind.step();
    if stale_failure(&kind) {
        // A stale token has no recorded failure to shrink: every candidate is
        // non-failing by construction, and the effective tape would drop the
        // unmatched recorded deviation. Keep the stale failure, spend no trials,
        // and return the recorded tape so its token is stale on replay again.
        return Some(GuidedFailure {
            seed,
            kind,
            origin,
            steps: initial.steps,
            replay_token: encode_token(seed, &Tape::Stateful(tape)),
            unshrunk_steps,
            shrink_trials: 0,
            run_index: 0,
            step: found_step,
            elapsed_ms: 0,
        });
    }
    let (best, _, _) = shrink_trial(port, cfg, &info, seed, origin.clone(), initial).await;
    let best = best?;
    Some(GuidedFailure {
        seed,
        kind: best.kind,
        origin,
        steps: best.steps,
        replay_token: best.replay_token,
        unshrunk_steps,
        shrink_trials: best.shrink_trials,
        run_index: 0,
        step: found_step,
        elapsed_ms: 0,
    })
}

struct Shrunk {
    kind: GuidedFailureKind,
    steps: Vec<GuidedStep>,
    replay_token: String,
    shrink_trials: usize,
}

/// Shrinks one failing trial: its host schedules first, then its steps and atoms, then the
/// schedules once more. Returns the shrunk failure, any secondary failures harvested, and the
/// trials spent.
async fn shrink_trial(
    port: &mut Port,
    cfg: &GuidedConfig<'_>,
    info: &TestInfo,
    seed: u64,
    origin: FailureOrigin,
    initial: TrialRun,
) -> (Option<Shrunk>, Vec<Shrunk>, usize) {
    let max_steps = max_steps(cfg, info);
    let concurrency = concurrency(cfg, info);
    let max_trials = cfg.shrink_config.max_trials;
    let sched_budget = max_trials / 4;
    let (tape, payload, pre_trials) = shrink_schedules(
        initial.effective_tape,
        ShrinkPayload {
            kind: initial.failure.expect("a failing trial"),
            steps: initial.steps,
        },
        &origin,
        sched_budget,
        async |cand: &StatefulTape| {
            eval_candidate(port, cfg, info, seed, max_steps, concurrency, cand).await
        },
    )
    .await;
    // Every phase draws from the same budget: pre-shrinking schedules and the stateful pass
    // cannot together spend more than max_trials, and the post-schedule pass gets only what is
    // left.
    let spent = pre_trials;
    let primary_cfg = ShrinkConfig {
        max_trials: max_trials.saturating_sub(spent),
        ..cfg.shrink_config
    };
    let mut primary = shrink_stateful_async(
        tape,
        payload,
        &origin,
        primary_cfg,
        async |cand: &StatefulTape| {
            eval_candidate(port, cfg, info, seed, max_steps, concurrency, cand).await
        },
    )
    .await;
    let spent = spent + primary.trials;
    let (best_tape, best_value, post_trials) = shrink_schedules(
        primary.best_tape,
        primary.best_value,
        &origin,
        max_trials.saturating_sub(spent),
        async |cand: &StatefulTape| {
            eval_candidate(port, cfg, info, seed, max_steps, concurrency, cand).await
        },
    )
    .await;
    primary.best_tape = best_tape;
    primary.best_value = best_value;
    primary.trials = spent + post_trials;

    let sec_cfg = ShrinkConfig {
        max_trials: max_trials / 4,
        max_stalls: cfg.shrink_config.max_stalls,
    };
    let mut secondary = Vec::new();
    for (sec_origin, bug) in std::mem::take(&mut primary.secondary) {
        let sres = shrink_stateful_async(
            bug.tape,
            bug.value,
            &sec_origin,
            sec_cfg,
            async |cand: &StatefulTape| {
                eval_candidate(port, cfg, info, seed, max_steps, concurrency, cand).await
            },
        )
        .await;
        // A secondary failure stays within its own cap too; its schedule pass gets the
        // remainder after the stateful pass.
        let (best_tape, best_value, sched_trials) = shrink_schedules(
            sres.best_tape,
            sres.best_value,
            &sec_origin,
            sec_cfg.max_trials.saturating_sub(sres.trials),
            async |cand: &StatefulTape| {
                eval_candidate(port, cfg, info, seed, max_steps, concurrency, cand).await
            },
        )
        .await;
        secondary.push(Shrunk {
            kind: best_value.kind,
            steps: best_value.steps,
            replay_token: encode_token(seed, &Tape::Stateful(best_tape)),
            shrink_trials: sres.trials + sched_trials,
        });
    }

    let replay_token = encode_token(seed, &Tape::Stateful(primary.best_tape));
    let shrunk = Shrunk {
        kind: primary.best_value.kind,
        steps: primary.best_value.steps,
        replay_token,
        shrink_trials: primary.trials,
    };
    (Some(shrunk), secondary, primary.trials)
}

#[allow(clippy::too_many_arguments)]
async fn eval_candidate(
    port: &mut Port,
    cfg: &GuidedConfig<'_>,
    info: &TestInfo,
    seed: u64,
    max_steps: usize,
    concurrency: usize,
    cand: &StatefulTape,
) -> CandidateOutcome<StatefulTape, ShrinkPayload> {
    let res = run_single_trial(
        port,
        cfg,
        seed,
        info,
        max_steps,
        concurrency,
        StepSource::Candidate { tape: cand },
    )
    .await;
    match res.failure {
        None => CandidateOutcome::NonFailing {
            effective_tape: res.effective_tape,
        },
        Some(fk) => {
            // Any stale token did not reproduce the target failure; it is not a second
            // bug to harvest. This intercept matches the stale error kind generally.
            if stale_failure(&fk) {
                return CandidateOutcome::NonFailing {
                    effective_tape: res.effective_tape,
                };
            }
            // The candidate's primary identity only. Rewriting it to a target that is
            // merely also present would claim an origin the replayed token does not have.
            CandidateOutcome::Failed {
                origin: fk.origin(&info.id),
                effective_tape: res.effective_tape,
                value: ShrinkPayload {
                    kind: fk,
                    steps: res.steps,
                },
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::run::{HostAdapter, HostCaps, Idle, Opened, Reply};
    use crate::test::{ChoiceWire, FailureWire, TestInfo};
    use serde_json::{json, Value};

    #[derive(Default)]
    struct FakeHost {
        committed: i64,
        noops: usize,
        bug: bool,
        known: bool,
        closed: bool,
    }

    impl FakeHost {
        fn failure(&self, known: bool) -> FailureWire {
            FailureWire {
                name: Some(if known {
                    "late".to_owned()
                } else {
                    "committed-agrees".to_owned()
                }),
                message: "1 != 0".to_owned(),
                expected: Some(
                    serde_json::value::to_raw_value(&json!({ "committed": 1 })).unwrap(),
                ),
                observed: Some(
                    serde_json::value::to_raw_value(&json!({ "committed": 0 })).unwrap(),
                ),
                pattern: None,
                known_bug: known,
                issue: None,
            }
        }

        fn state(&self) -> Value {
            json!({ "committed": self.committed })
        }
    }

    impl HostAdapter for FakeHost {
        #[allow(clippy::result_large_err)]
        fn answer(&mut self, need: crate::run::Need) -> Reply {
            use crate::run::Need;
            match need {
                Need::Describe => Reply::Described(Ok(vec![TestInfo {
                    id: "fake".to_owned(),
                    description: None,
                    max_steps: Some(12),
                    bug: Some("drop".to_owned()),
                    services: None,
                    hosts: vec!["app".to_owned()],
                    concurrency: None,
                    allow_pending: None,
                    processes: None,
                    cover: None,
                }])),
                Need::Open { bug, seed, .. } => {
                    self.bug = bug.as_deref() == Some("drop");
                    self.committed = 0;
                    self.noops = 0;
                    let _ = seed;
                    Reply::Opened(Ok(Opened {
                        caps: HostCaps::default(),
                        state: Some(self.state()),
                        ..Opened::default()
                    }))
                }
                Need::Choices { .. } => {
                    let choices = if self.noops == 0 {
                        vec![ChoiceWire::Exact {
                            weight: None,
                            action: serde_json::value::to_raw_value(&json!({ "kind": "noop" }))
                                .unwrap(),
                        }]
                    } else {
                        vec![
                            ChoiceWire::Exact {
                                weight: Some(10),
                                action: serde_json::value::to_raw_value(&json!({ "kind": "noop" }))
                                    .unwrap(),
                            },
                            ChoiceWire::Exact {
                                weight: Some(1),
                                action: serde_json::value::to_raw_value(
                                    &json!({ "kind": "abort" }),
                                )
                                .unwrap(),
                            },
                        ]
                    };
                    Reply::Choices(Ok(crate::run::ChoicesReply {
                        choices,
                        state: Some(self.state()),
                        ..crate::run::ChoicesReply::default()
                    }))
                }
                Need::Act { action, .. } => {
                    let kind = action.get("kind").and_then(Value::as_str).unwrap_or("");
                    if kind == "noop" {
                        self.noops += 1;
                        Reply::Acted(Ok(crate::run::Acted {
                            result: Value::Null,
                            commands: Vec::new(),
                            state: Some(self.state()),
                            events: Vec::new(),
                            log: None,
                        }))
                    } else if self.bug && self.noops >= 1 {
                        let known = self.known;
                        Reply::Acted(Err(crate::run::HostError::assertion(self.failure(known))))
                    } else {
                        self.committed = 0;
                        Reply::Acted(Ok(crate::run::Acted {
                            result: Value::Null,
                            commands: Vec::new(),
                            state: Some(self.state()),
                            events: Vec::new(),
                            log: None,
                        }))
                    }
                }
                Need::Round { actions, .. } => {
                    let results = actions
                        .iter()
                        .map(|a| {
                            let kind = a.get("kind").and_then(Value::as_str).unwrap_or("");
                            if kind == "noop" {
                                Ok(Value::Null)
                            } else if self.bug {
                                Err(self.failure(self.known))
                            } else {
                                Ok(Value::Null)
                            }
                        })
                        .collect();
                    Reply::Rounded(Ok(crate::run::RoundReply {
                        results,
                        commands: Vec::new(),
                        state: Some(self.state()),
                        events: Vec::new(),
                        log: None,
                    }))
                }
                Need::ServiceReply { .. } => Reply::ServiceReplied(Ok(())),
                Need::Advance { .. } => Reply::Advanced(Ok(Idle {
                    state: Some(self.state()),
                    ..Idle::default()
                })),
                Need::Turn { .. } => Reply::Turned(Ok(Idle {
                    state: Some(self.state()),
                    ..Idle::default()
                })),
                Need::Settle => Reply::Settled(Ok(Idle {
                    snapshot: Some(self.state()),
                    state: Some(self.state()),
                    ..Idle::default()
                })),
                Need::Reply { .. } => Reply::Replied(Ok(Idle {
                    state: Some(self.state()),
                    ..Idle::default()
                })),
                Need::Check { .. } => Reply::Checked(Ok(crate::run::Checked {
                    failures: Vec::new(),
                    state: Some(self.state()),
                    ..crate::run::Checked::default()
                })),
                Need::Close => {
                    self.closed = true;
                    Reply::Done(Ok(()))
                }
            }
        }
    }

    /// Sabotage breaks `state` on /z only when armed and a > 0, on /a and /z when unarmed
    /// with a > 0 and z > 0, and on /a only when unarmed with a > 0 and z == 0. With a == 0
    /// it passes either way. The choices always offer the same four actions in the same
    /// order, so a tape frame names an action in every state; only the weights steer
    /// exploration toward inc-a, inc-z, arm, sabotage.
    #[derive(Default)]
    struct PrimaryShiftHost {
        a: i64,
        z: i64,
        armed: bool,
    }

    impl PrimaryShiftHost {
        fn state(&self) -> Value {
            json!({ "a": self.a, "z": self.z, "armed": self.armed })
        }

        fn choices(&self) -> Vec<ChoiceWire> {
            let weights = if self.armed {
                [1, 1, 1, 1_000]
            } else if self.a > 0 && self.z > 0 {
                [1, 1, 1_000, 1]
            } else if self.a > 0 {
                [1, 1_000, 1, 1]
            } else {
                [1_000, 1, 1, 1]
            };
            ["inc-a", "inc-z", "arm", "sabotage"]
                .iter()
                .zip(weights)
                .map(|(kind, weight)| ChoiceWire::Exact {
                    weight: Some(weight),
                    action: serde_json::value::to_raw_value(&json!({ "kind": kind })).unwrap(),
                })
                .collect()
        }

        fn sabotage_observed(&self) -> Option<Value> {
            if self.armed {
                (self.a > 0).then(|| json!({ "a": 0, "z": 1 }))
            } else if self.a > 0 && self.z > 0 {
                Some(json!({ "a": 1, "z": 1 }))
            } else if self.a > 0 {
                Some(json!({ "a": 1, "z": 0 }))
            } else {
                None
            }
        }
    }

    impl HostAdapter for PrimaryShiftHost {
        #[allow(clippy::result_large_err)]
        fn answer(&mut self, need: crate::run::Need) -> Reply {
            use crate::run::Need;
            match need {
                Need::Describe => Reply::Described(Ok(vec![TestInfo {
                    id: "primary-shift".to_owned(),
                    description: None,
                    max_steps: Some(12),
                    bug: None,
                    services: None,
                    hosts: vec!["app".to_owned()],
                    concurrency: None,
                    allow_pending: None,
                    processes: None,
                    cover: None,
                }])),
                Need::Open { .. } => {
                    self.a = 0;
                    self.z = 0;
                    self.armed = false;
                    Reply::Opened(Ok(Opened {
                        caps: HostCaps::default(),
                        state: Some(self.state()),
                        ..Opened::default()
                    }))
                }
                Need::Choices { .. } => Reply::Choices(Ok(crate::run::ChoicesReply {
                    choices: self.choices(),
                    state: Some(self.state()),
                    ..crate::run::ChoicesReply::default()
                })),
                Need::Act { action, .. } => {
                    let kind = action.get("kind").and_then(Value::as_str).unwrap_or("");
                    match kind {
                        "inc-a" => self.a += 1,
                        "inc-z" => self.z += 1,
                        "arm" => self.armed = true,
                        "sabotage" => {
                            if let Some(observed) = self.sabotage_observed() {
                                return Reply::Acted(Err(crate::run::HostError::assertion(
                                    FailureWire {
                                        name: Some("state".to_owned()),
                                        message: "state differs".to_owned(),
                                        expected: Some(
                                            serde_json::value::to_raw_value(
                                                &json!({ "a": 0, "z": 0 }),
                                            )
                                            .unwrap(),
                                        ),
                                        observed: Some(
                                            serde_json::value::to_raw_value(&observed).unwrap(),
                                        ),
                                        pattern: None,
                                        known_bug: false,
                                        issue: None,
                                    },
                                )));
                            }
                        }
                        _ => {}
                    }
                    Reply::Acted(Ok(crate::run::Acted {
                        result: Value::Null,
                        commands: Vec::new(),
                        state: Some(self.state()),
                        events: Vec::new(),
                        log: None,
                    }))
                }
                Need::Round { actions, .. } => {
                    let results = actions.iter().map(|_| Ok(Value::Null)).collect();
                    Reply::Rounded(Ok(crate::run::RoundReply {
                        results,
                        commands: Vec::new(),
                        state: Some(self.state()),
                        events: Vec::new(),
                        log: None,
                    }))
                }
                Need::ServiceReply { .. } => Reply::ServiceReplied(Ok(())),
                Need::Advance { .. } => Reply::Advanced(Ok(Idle {
                    state: Some(self.state()),
                    ..Idle::default()
                })),
                Need::Turn { .. } => Reply::Turned(Ok(Idle {
                    state: Some(self.state()),
                    ..Idle::default()
                })),
                Need::Settle => Reply::Settled(Ok(Idle {
                    snapshot: Some(self.state()),
                    state: Some(self.state()),
                    ..Idle::default()
                })),
                Need::Reply { .. } => Reply::Replied(Ok(Idle {
                    state: Some(self.state()),
                    ..Idle::default()
                })),
                Need::Check { .. } => Reply::Checked(Ok(crate::run::Checked {
                    failures: Vec::new(),
                    state: Some(self.state()),
                    ..crate::run::Checked::default()
                })),
                Need::Close => Reply::Done(Ok(())),
            }
        }
    }

    fn cfg() -> GuidedConfig<'static> {
        GuidedConfig::new()
            .with_test("fake")
            .with_bug(Some("drop".to_owned()))
            .with_max_steps(40)
            .with_seed(3)
    }

    fn primary_shift_cfg() -> GuidedConfig<'static> {
        GuidedConfig::new()
            .with_test("primary-shift")
            .with_max_steps(12)
            .with_seed(3)
    }

    fn step_kinds(steps: &[GuidedStep]) -> Vec<String> {
        steps
            .iter()
            .map(|s| match &s.step {
                crate::tape_walk::TraceStep::Action(action) => action
                    .get("kind")
                    .and_then(Value::as_str)
                    .unwrap_or_default()
                    .to_owned(),
                crate::tape_walk::TraceStep::Round { .. } => "round".to_owned(),
            })
            .collect()
    }

    #[test]
    fn a_trial_finds_shrinks_and_replays_a_planted_bug() {
        let mut host = FakeHost::default();
        let report = run_guided(&mut host, &cfg());
        let failure = report.failure.clone().expect("the planted bug is found");
        assert!(host.closed, "the host is closed");
        assert_eq!(
            failure.origin.operator, "assert:committed-agrees@/committed",
            "{:?}",
            failure.origin
        );
        assert!(
            failure.steps.len() < failure.unshrunk_steps,
            "shrunk {} of {}",
            failure.steps.len(),
            failure.unshrunk_steps
        );
        assert!(!failure.replay_token.is_empty());
        assert_eq!(report.boot_state, Some(json!({ "committed": 0 })));
        assert_eq!(report.boot_snapshot, Some(json!({ "committed": 0 })));
        assert!(report
            .identity_counts()
            .iter()
            .any(|c| c.origin == failure.origin));

        let mut replay = FakeHost::default();
        let again = replay_guided(&mut replay, &failure.replay_token, &cfg()).expect("a token");
        let replayed = again.failure.expect("the token replays the failure");
        assert_eq!(replayed.origin, failure.origin);
        assert_eq!(replayed.steps.len(), failure.steps.len());

        let occurrence = report
            .occurrences
            .first()
            .expect("the failing run has an occurrence");
        let mut original = FakeHost::default();
        let unshrunk = replay_guided(&mut original, &occurrence.replay_token, &cfg())
            .expect("a token")
            .failure
            .expect("the unshrunk token replays the failure");
        assert_eq!(unshrunk.steps.len(), failure.unshrunk_steps);
        assert_eq!(
            report.last_replay_token.as_deref(),
            Some(failure.replay_token.as_str())
        );
        assert_ne!(occurrence.replay_token, failure.replay_token);
    }

    #[test]
    fn passing_guided_batch_encodes_only_its_last_trial() {
        let cfg = cfg().with_bug(None).with_runs(8);
        let mut host = FakeHost::default();
        let before = crate::tape::encode_count();
        let report = run_guided(&mut host, &cfg);
        assert_eq!(report.runs_executed, 8);
        assert!(report.is_ok(), "{:?}", report.failure);
        assert_eq!(crate::tape::encode_count() - before, 1);
        let token = report.last_replay_token.expect("a last token");
        let decoded = decode_token(&token).expect("a token");
        assert_eq!(decoded.seed, run_seed(cfg.seed, 7));
        let mut replay = FakeHost::default();
        let again = replay_guided(&mut replay, &token, &cfg).expect("a token");
        assert_eq!(again.steps, report.steps);
    }

    #[test]
    fn guided_quiet_stop_keeps_the_last_executed_token() {
        let cfg = cfg().with_bug(None).with_runs(8).with_quiet_runs(2);
        let mut host = FakeHost::default();
        let before = crate::tape::encode_count();
        let report = run_guided(&mut host, &cfg);
        assert_eq!(report.runs_executed, 2);
        assert_eq!(crate::tape::encode_count() - before, 1);
        let token = report.last_replay_token.expect("a last token");
        let decoded = decode_token(&token).expect("a token");
        assert_eq!(decoded.seed, run_seed(cfg.seed, 1));

        let cfg = cfg.with_should_stop(StopCallback::new(|| true));
        let mut host = FakeHost::default();
        let before = crate::tape::encode_count();
        let report = run_guided(&mut host, &cfg);
        assert_eq!(report.runs_executed, 0);
        assert_eq!(crate::tape::encode_count() - before, 0);
        assert_eq!(report.last_replay_token, None);
    }

    #[test]
    fn a_fixed_host_passes_the_same_test() {
        let mut host = FakeHost::default();
        let report = run_guided(&mut host, &cfg().with_bug(None));
        assert!(report.is_ok(), "{:?}", report.failure);
        assert_eq!(report.failed_runs, 0);
    }

    #[test]
    fn known_bugs_skip_stop_or_fail_by_mask() {
        let mut host = FakeHost {
            known: true,
            ..FakeHost::default()
        };
        let report = run_guided(&mut host, &cfg());
        assert!(report.is_ok(), "{:?}", report.failure);
        assert_eq!(report.masked_bugs.get("late").copied(), Some(1));

        let mut host = FakeHost {
            known: true,
            ..FakeHost::default()
        };
        let stopped = run_guided(&mut host, &cfg().with_masks(Masks::Stop));
        assert!(stopped.is_ok(), "{:?}", stopped.failure);
        assert_eq!(stopped.runs_executed, 1);

        let mut host = FakeHost {
            known: true,
            ..FakeHost::default()
        };
        let run = run_guided(&mut host, &cfg().with_masks(Masks::Run));
        assert_eq!(
            run.boot_state,
            Some(json!({ "committed": 0 })),
            "a boot failure keeps the state its check saw"
        );
        let failure = run.failure.expect("a known bug under run fails");
        assert_eq!(failure.origin.operator, "known-bug:late");
    }

    #[test]
    fn a_shrunk_report_keeps_the_primary_identity_its_token_replays() {
        let mut host = PrimaryShiftHost::default();
        let report = run_guided(&mut host, &primary_shift_cfg());
        let failure = report.failure.clone().expect("armed sabotage is found");
        assert_eq!(
            failure.origin.operator,
            "assert:state@/z",
            "exploration fails on /z only, shrunk steps {:?}",
            step_kinds(&failure.steps)
        );

        let mut replay = PrimaryShiftHost::default();
        let again = replay_guided(&mut replay, &failure.replay_token, &primary_shift_cfg())
            .expect("a token");
        let replayed = again.failure.expect("the token replays the failure");
        assert_eq!(
            replayed.origin,
            failure.origin,
            "shrunk steps {:?} under {} replay as {}",
            step_kinds(&failure.steps),
            failure.origin.operator,
            replayed.origin.operator
        );
        assert_eq!(
            step_kinds(&failure.steps),
            ["inc-a", "arm", "sabotage"],
            "only the armed sequence is a /z primary failure"
        );
        assert!(
            report
                .secondary_failures
                .iter()
                .any(|s| s.origin.operator == "assert:state@/a"
                    && step_kinds(&s.steps) == ["inc-a", "sabotage"]),
            "the /a candidates are harvested as a secondary, got {:?}",
            report
                .secondary_failures
                .iter()
                .map(|s| (s.origin.operator.clone(), step_kinds(&s.steps)))
                .collect::<Vec<_>>()
        );
    }

    #[test]
    fn a_host_error_stack_is_preserved_in_guided_failure() {
        let mut masking = crate::guided::trial::Masking::default();
        let error = crate::run::HostError::other("boom")
            .with_stack(Some("at boom (app/test.ts:4:7)".to_owned()));
        let kind = masking
            .classify("check", "check", Some(0), error)
            .expect("a host error fails the trial");
        let value = serde_json::to_value(&kind).expect("failure kind serializes");
        assert_eq!(value["kind"], "error", "{value}");
        assert_eq!(value["stack"], "at boom (app/test.ts:4:7)", "{value}");
    }

    /// Throws in `describe`, with a stack.
    struct ThrowsInDescribe;

    impl HostAdapter for ThrowsInDescribe {
        fn answer(&mut self, need: crate::run::Need) -> Reply {
            assert!(matches!(need, crate::run::Need::Describe), "{need:?}");
            Reply::Described(Err(crate::run::HostError::other("boom")
                .with_stack(Some("at describe (app/test.ts:4:7)".to_owned()))))
        }
    }

    #[test]
    fn an_error_thrown_in_describe_keeps_its_stack() {
        let cfg = GuidedConfig::new();
        let report = run_guided(&mut ThrowsInDescribe, &cfg);
        let batch = report.failure.expect("the run fails").kind;

        let mut stepper = stepper::TestStepper::new(&cfg, 1);
        let live = loop {
            match stepper.next() {
                stepper::StepNext::Need(need) => stepper.report(ThrowsInDescribe.answer(need)),
                stepper::StepNext::Booted(boot) => break boot.failure.expect("the boot fails"),
                other => panic!("unexpected {other:?}"),
            }
        };

        for kind in [batch, live] {
            let value = serde_json::to_value(&kind).expect("failure kind serializes");
            assert_eq!(value["phase"], "describe", "{value}");
            assert_eq!(value["stack"], "at describe (app/test.ts:4:7)", "{value}");
        }
    }
}
