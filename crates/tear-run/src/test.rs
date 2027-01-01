//! Running a test for the CLI: seeded batches, replays and shrinking over a warm host link,
//! a live stepper for the tree explorer, and the same for systems with their driver.

use crate::host_link::capture_wire_hashes;
use crate::host_link::{HostCommand, HostLink, LinkHost, ProcessLink, SocketLink};
use crate::system::{self, Divergence, SystemHosts};
use serde::Serialize;
use serde_json::{json, Value};
use std::collections::{BTreeMap, BTreeSet};
use std::path::Path;
use std::time::Duration;
use tear_mbt_core::diff_values;
use tear_mbt_core::guided::{
    replay_guided, run_guided, shrink_token, ActionWeight, BatchProgress, FailureOccurrence,
    GuidedConfig, GuidedFailure, GuidedReport, ProgressCallback, StopCallback,
};
use tear_mbt_core::schedule::ScheduleStrategy;
use tear_mbt_core::system::{
    explore_system, replay_system, shrink_system, SystemConfig, SystemFailure, SystemReport,
    SystemRunConfig, SystemTrialReport,
};
use tear_mbt_core::tape::StepFrame;
use tear_mbt_core::test::CoverRequirement;
use tear_mbt_core::{
    coverage_status, evaluate_coverage, format_coverage_failure, merge_action_summaries,
    merge_label_summaries, ActionMergePart, ActionSummary, BootOutcome, CoverageOutcome,
    CoverageStatus, CoverageVerdict, HostAdapter, LabelAggregate, LabelSummary, Masks, Need,
    StepCommand, StepNext, StepOutcome, TestStepper,
};
use tear_pbt_core::shrink::ShrinkConfig;
use tear_pbt_core::TokenDecodeError;

/// Everything one CLI run of a single-host test is configured with.
#[derive(Clone, Debug)]
pub struct BatchConfig<'a> {
    /// The test to open; None opens the host's only test.
    pub test: Option<String>,
    /// The seed of a single batch.
    pub seed: u64,
    /// `runs` trials per seed in the inclusive range, instead of a batch at seed.
    pub seeds: Option<(u64, u64)>,
    /// Trials in the batch, and per seed when seeds is a range.
    pub runs: usize,
    /// 0 uses the test's maxSteps, else 32.
    pub max_steps: usize,
    pub weights: &'a [ActionWeight],
    pub schedule: Option<ScheduleStrategy>,
    /// Actions drawn per step, when at least 2: overrides the test's own `concurrency`.
    pub concurrency: usize,
    pub masks: Masks,
    pub keep_going: bool,
    pub quiet_runs: usize,
    /// Whether a failure is shrunk.
    pub shrink: bool,
    pub shrink_config: ShrinkConfig,
    /// The planted bug sent to open.
    pub bug: Option<String>,
    /// Declared cover requirements from the test's describe; reported with zero trials when a
    /// seed range stops before any seed starts.
    pub cover: Vec<CoverRequirement>,
    /// Stops starting new trials once it returns true (the caller's time budget).
    pub should_stop: Option<StopCallback>,
    /// Called after each trial with the batch's counts so far.
    pub progress: Option<ProgressCallback>,
}

impl Default for BatchConfig<'_> {
    fn default() -> Self {
        Self {
            test: None,
            seed: 1,
            seeds: None,
            runs: 1,
            max_steps: 0,
            weights: &[],
            schedule: None,
            concurrency: 0,
            masks: Masks::Skip,
            keep_going: false,
            quiet_runs: 0,
            shrink: true,
            shrink_config: ShrinkConfig {
                max_trials: 1_000,
                max_stalls: 200,
            },
            bug: None,
            cover: Vec::new(),
            should_stop: None,
            progress: None,
        }
    }
}

impl<'a> BatchConfig<'a> {
    fn guided(&self, seed: u64, runs: usize, literal: bool) -> GuidedConfig<'a> {
        let mut cfg = GuidedConfig::new()
            .with_seed(seed)
            .with_runs(runs)
            .with_max_steps(self.max_steps)
            .with_action_weights(self.weights)
            .with_concurrency(self.concurrency)
            .with_masks(self.masks)
            .with_shrink_config(self.shrink_config)
            .with_bug(self.bug.clone());
        if let Some(test) = &self.test {
            cfg = cfg.with_test(test.clone());
        }
        if self.keep_going {
            cfg = cfg.with_keep_going();
        }
        if self.quiet_runs > 0 {
            cfg = cfg.with_quiet_runs(self.quiet_runs);
        }
        if !self.shrink {
            cfg = cfg.without_shrinking();
        }
        if let Some(strategy) = self.schedule {
            cfg = cfg.with_schedule(strategy);
        }
        if literal {
            cfg = cfg.with_literal_seed();
        }
        if let Some(stop) = &self.should_stop {
            cfg = cfg.with_should_stop(stop.clone());
        }
        if let Some(progress) = &self.progress {
            cfg = cfg.with_progress(progress.clone());
        }
        cfg
    }
}

/// One seed's report.
#[derive(Clone, Debug)]
pub struct SeedReport {
    pub seed: u64,
    pub runs: usize,
    pub report: GuidedReport,
}

/// A batch's reports, with the failures of every seed gathered.
#[derive(Clone, Debug)]
pub struct BatchReport {
    pub test_id: String,
    /// One entry per seed: the seeds range, or the one batch seed.
    pub seeds: Vec<SeedReport>,
    pub runs_executed: usize,
    /// Total trials planned for the batch (across all seeds when `--seeds` is set).
    pub runs_planned: usize,
    pub failed_runs: usize,
    pub total_steps: usize,
    pub masked_bugs: BTreeMap<String, usize>,
    /// The issue tracking each masked bug, when its test gave one.
    pub masked_issues: BTreeMap<String, String>,
    pub failure: Option<GuidedFailure>,
    pub failures: Vec<GuidedFailure>,
    pub secondary_failures: Vec<GuidedFailure>,
    pub occurrences: Vec<FailureOccurrence>,
    pub last_replay_token: Option<String>,
    /// The test's state after open, from the seed whose steps the report ends on (the first
    /// failing one, else the last).
    pub boot_state: Option<Value>,
    /// The host's snapshot at quiet after open, from that same trial.
    pub boot_snapshot: Option<Value>,
    /// The batch stopped for its stop callback before it ran every trial.
    pub stopped_early: bool,
    /// A failure without `--keep-going` stopped the batch before it ran every planned trial.
    pub stopped_on_failure: bool,
    /// Collected labels over passing trials, merged in seed order.
    pub labels: Vec<LabelSummary>,
    /// Distinct dropped labels when the 256-key cap was reached.
    pub labels_dropped: usize,
    /// The dropped count is a lower bound (the hashed set filled).
    pub labels_dropped_at_least: bool,
    /// Declared cover results over passing trials, in seed order.
    pub coverage: Vec<CoverageOutcome>,
    /// The coverage verdict, when evaluated.
    pub coverage_verdict: Option<CoverageVerdict>,
    /// The coverage failure message, when the verdict is fail.
    pub coverage_message: Option<String>,
    /// The first unmet cover label's witness token, when it has one.
    pub coverage_replay_token: Option<String>,
    /// How often each choice action was offered and chosen over explored trials.
    pub actions: Vec<ActionSummary>,
    /// Distinct dropped action tags when the 256-tag cap was reached.
    pub actions_dropped: usize,
    /// The dropped count is a lower bound (the dropped-tag set filled).
    pub actions_dropped_at_least: bool,
    /// Distinct dropped action tag identities, kept for merging seeds.
    pub actions_dropped_tags: BTreeSet<String>,
}

impl BatchReport {
    pub fn is_ok(&self) -> bool {
        self.failure.is_none()
    }
}

/// A replay's report, with whether a second replay answered every request the same way.
#[derive(Clone, Debug)]
pub struct ReplayReport {
    pub report: GuidedReport,
    /// The first run's report, when the token was replayed twice.
    pub first: Option<GuidedReport>,
    /// None when it wasn't run twice, or nothing ran; otherwise whether both runs were identical.
    pub identical: Option<bool>,
    /// The first difference between the two runs, when there was one.
    pub divergence: Option<ReplayDivergence>,
}

/// The first difference between two replays of one token.
#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ReplayDivergence {
    /// The step (0-based) the runs first differ at, when the difference is in the steps.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub step: Option<usize>,
    /// What differed: a step's `reply`, `state`, `snapshot`, `step`, `events`, `failures` or
    /// `schedules`; `steps` for a count; a report field; or `replyFrame`.
    pub field: String,
    /// A JSON Pointer within `field`, when the difference is inside a value.
    #[serde(skip_serializing_if = "String::is_empty")]
    pub path: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub first: Option<Value>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub second: Option<Value>,
}

impl ReplayDivergence {
    /// One line naming the first difference: its step (or frame) and the field that differed.
    pub fn describe(&self) -> String {
        let first = format_divergence_value(self.first.as_ref());
        let second = format_divergence_value(self.second.as_ref());
        if self.field == "replyFrame" {
            let frame = self.path.parse::<usize>().map_or(0, |i| i + 1);
            return format!("reply frame {frame}: {first} -> {second}");
        }
        let at = self
            .step
            .map_or_else(|| "the report".to_owned(), |s| format!("step {}", s + 1));
        let field = if self.path.is_empty() {
            self.field.clone()
        } else {
            format!("{}.{}", self.field, self.path)
        };
        format!("{at} {field}: {first} -> {second}")
    }
}

fn format_divergence_value(value: Option<&Value>) -> String {
    match value {
        Some(v) => v.to_string(),
        None => "(missing)".to_owned(),
    }
}

/// A single-host test over one warm host link.
pub struct SingleTest<L: HostLink> {
    host: LinkHost<L>,
}

impl<L: HostLink> SingleTest<L> {
    pub fn new(host: LinkHost<L>) -> Self {
        Self { host }
    }

    pub fn host(&self) -> &LinkHost<L> {
        &self.host
    }

    pub fn host_mut(&mut self) -> &mut LinkHost<L> {
        &mut self.host
    }

    /// The directory sent with every open as the trial's dataDir.
    #[must_use]
    pub fn with_data_dir(mut self, dir: impl AsRef<Path>) -> Self {
        self.host = self.host.with_data_dir(dir);
        self
    }

    /// The directory sent with every open as the trial's recordDir, emptied when a trial opens
    /// so it holds the last trial's recording. A relative path is from the current directory.
    #[must_use]
    pub fn with_record_dir(mut self, dir: impl AsRef<Path>) -> Self {
        self.host = self.host.with_record_dir(dir);
        self
    }

    /// Sets (or clears) the recordDir sent with every open.
    pub fn set_record_dir(&mut self, dir: Option<&Path>) {
        self.host.set_record_dir(dir);
    }

    /// How long to wait for each host reply.
    #[must_use]
    pub fn with_call_timeout(mut self, d: Duration) -> Self {
        self.host = self.host.with_call_timeout(d);
        self
    }

    /// How long to wait for an open reply once the host process has started.
    #[must_use]
    pub fn with_open_timeout(mut self, d: Duration) -> Self {
        self.host = self.host.with_open_timeout(d);
        self
    }

    /// How long to wait for a freshly started host process's first open reply.
    #[must_use]
    pub fn with_first_open_timeout(mut self, d: Duration) -> Self {
        self.host = self.host.with_first_open_timeout(d);
        self
    }

    /// The stand-in service steps of the last trial.
    pub fn service_steps(&self) -> &[crate::host_link::ServiceStepRecord] {
        self.host.service_steps()
    }

    /// Runs the configured batch (or its trials for each seed), shrinking failures.
    pub fn run(&mut self, cfg: &BatchConfig<'_>) -> BatchReport {
        let runs = cfg.runs.max(1);
        let runs_planned = match cfg.seeds {
            Some((first, last)) => usize::try_from(last.saturating_sub(first).saturating_add(1))
                .unwrap_or(usize::MAX)
                .saturating_mul(runs),
            None => runs,
        };
        let mut stopped_early = false;
        let seeds: Vec<SeedReport> = match cfg.seeds {
            Some((first, last)) => {
                let seed_count = usize::try_from(last.saturating_sub(first).saturating_add(1))
                    .unwrap_or(usize::MAX);
                let total = seed_count.saturating_mul(runs);
                let mut reports: Vec<SeedReport> = Vec::new();
                let (mut runs_so_far, mut failures_so_far) = (0usize, 0usize);
                for seed in first..=last {
                    if cfg.should_stop.as_ref().is_some_and(StopCallback::reached) {
                        stopped_early = true;
                        break;
                    }
                    // Each seed runs its own batch, so its progress counts alone; count them
                    // across the whole sweep instead.
                    let mut one = cfg.guided(seed, runs, runs == 1);
                    if let Some(progress) = &cfg.progress {
                        let progress = progress.clone();
                        one = one.with_progress(ProgressCallback::new(move |p| {
                            progress.report(BatchProgress {
                                runs: runs_so_far + p.runs,
                                total,
                                failures: failures_so_far + p.failures,
                            });
                        }));
                    }
                    let report = run_guided(&mut self.host, &one);
                    runs_so_far += report.runs_executed;
                    failures_so_far += report.failed_runs;
                    stopped_early |= report.stopped_early;
                    reports.push(SeedReport {
                        seed,
                        runs: report.runs_executed,
                        report,
                    });
                    if stopped_early {
                        break;
                    }
                }
                reports
            }
            None => {
                let report = run_guided(&mut self.host, &cfg.guided(cfg.seed, runs, false));
                stopped_early = report.stopped_early;
                vec![SeedReport {
                    seed: cfg.seed,
                    runs: report.runs_executed,
                    report,
                }]
            }
        };
        let stopped_on_failure = seeds.iter().any(|s| s.report.stopped_on_failure);
        let mut out = BatchReport {
            test_id: cfg.test.clone().unwrap_or_default(),
            seeds,
            runs_executed: 0,
            runs_planned,
            failed_runs: 0,
            total_steps: 0,
            masked_bugs: BTreeMap::new(),
            masked_issues: BTreeMap::new(),
            failure: None,
            failures: Vec::new(),
            secondary_failures: Vec::new(),
            occurrences: Vec::new(),
            last_replay_token: None,
            boot_state: None,
            boot_snapshot: None,
            stopped_early,
            stopped_on_failure,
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
            actions_dropped_tags: BTreeSet::new(),
        };
        for seed in &out.seeds {
            let report = &seed.report;
            if out.test_id.is_empty() {
                out.test_id.clone_from(&report.test_id);
            }
            out.runs_executed += report.runs_executed;
            out.failed_runs += report.failed_runs;
            out.total_steps += report.total_steps;
            for (name, count) in &report.masked_bugs {
                *out.masked_bugs.entry(name.to_string()).or_insert(0) += count;
            }
            for (name, issue) in &report.masked_issues {
                out.masked_issues
                    .entry(name.to_string())
                    .or_insert_with(|| issue.clone());
            }
            out.failures.extend(report.failures.iter().cloned());
            out.secondary_failures
                .extend(report.secondary_failures.iter().cloned());
            out.occurrences.extend(report.occurrences.iter().cloned());
            if let Some(token) = &report.last_replay_token {
                out.last_replay_token = Some(token.clone());
            }
        }
        out.failure = out
            .seeds
            .iter()
            .find_map(|seed| seed.report.failure.clone());
        let source = out
            .seeds
            .iter()
            .find(|seed| seed.report.failure.is_some())
            .or_else(|| out.seeds.last());
        if let Some(seed) = source {
            out.boot_state.clone_from(&seed.report.boot_state);
            out.boot_snapshot.clone_from(&seed.report.boot_snapshot);
        }
        if out.seeds.is_empty() {
            // A seed range stopped before its first seed still reports the declared cover
            // exactly as a single seed that ran no trials does.
            let mut aggregate = LabelAggregate::new();
            aggregate.pre_register(&cfg.cover);
            out.labels = aggregate.summaries();
            out.coverage = evaluate_coverage(&cfg.cover, &aggregate);
        } else if out.seeds.len() <= 1 {
            if let Some(seed) = out.seeds.first() {
                let report = &seed.report;
                out.labels = report.labels.clone();
                out.labels_dropped = report.labels_dropped;
                out.labels_dropped_at_least = report.labels_dropped_at_least;
                out.coverage = report.coverage.clone();
                out.coverage_verdict = report.coverage_verdict;
                out.coverage_message = report.coverage_message.clone();
                out.coverage_replay_token = report.coverage_replay_token.clone();
                out.actions = report.actions.clone();
                out.actions_dropped = report.actions_dropped;
                out.actions_dropped_at_least = report.actions_dropped_at_least;
                out.actions_dropped_tags = report.actions_dropped_tags.clone();
            }
        } else {
            let passing: Vec<usize> = out
                .seeds
                .iter()
                .map(|s| s.report.runs_executed.saturating_sub(s.report.failed_runs))
                .collect();
            let parts: Vec<(usize, Vec<LabelSummary>)> = passing
                .iter()
                .zip(&out.seeds)
                .map(|(passing, s)| (*passing, s.report.labels.clone()))
                .collect();
            out.labels = merge_label_summaries(&parts);
            out.labels_dropped = out.seeds.iter().map(|s| s.report.labels_dropped).sum();
            out.labels_dropped_at_least =
                out.seeds.iter().any(|s| s.report.labels_dropped_at_least);
            let (coverage, verdict, message, token) =
                merge_seed_coverage(&out.seeds, &out.labels, out.stopped_on_failure);
            out.coverage = coverage;
            out.coverage_verdict = verdict;
            out.coverage_message = message;
            out.coverage_replay_token = token;
            let parts: Vec<ActionMergePart> = out
                .seeds
                .iter()
                .map(|s| ActionMergePart {
                    actions: s.report.actions.clone(),
                    dropped_tags: s.report.actions_dropped_tags.clone(),
                    dropped_at_least: s.report.actions_dropped_at_least,
                })
                .collect();
            let merged = merge_action_summaries(&parts);
            out.actions_dropped = merged.dropped();
            out.actions_dropped_at_least = merged.dropped_at_least;
            out.actions = merged.actions;
            out.actions_dropped_tags = merged.dropped_tags;
        }
        out
    }

    /// Replays one token; with twice, replays it again and compares both runs.
    pub fn replay(
        &mut self,
        cfg: &BatchConfig<'_>,
        token: &str,
        twice: bool,
    ) -> Result<ReplayReport, TokenDecodeError> {
        let guided = cfg.guided(cfg.seed, cfg.runs.max(1), false);
        // The describe before open counts requests too: start both runs at 1.
        self.host.reset_request_ids();
        let (first, first_wire) =
            capture_wire_hashes(twice, || replay_guided(&mut self.host, token, &guided));
        let first = first?;
        if !twice {
            return Ok(ReplayReport {
                report: first,
                first: None,
                identical: None,
                divergence: None,
            });
        }
        self.host.reset_request_ids();
        let (second, second_wire) =
            capture_wire_hashes(true, || replay_guided(&mut self.host, token, &guided));
        let second = second?;
        let divergence = replay_divergence(&first, &second, &first_wire, &second_wire);
        let identical = if divergence.is_some() {
            Some(false)
        } else if first.total_steps == 0 {
            None
        } else {
            Some(!second_wire.is_empty())
        };
        Ok(ReplayReport {
            report: second,
            first: Some(first),
            identical,
            divergence,
        })
    }

    /// Replays the trial a token records and, if it fails, shrinks it.
    pub fn shrink(
        &mut self,
        cfg: &BatchConfig<'_>,
        token: &str,
    ) -> Result<Option<GuidedFailure>, TokenDecodeError> {
        let guided = cfg.guided(cfg.seed, cfg.runs.max(1), false);
        shrink_token(&mut self.host, token, &guided)
    }
}

/// Merges several seeds' cover outcomes into one report, in seed order. On equal witness
/// prefixes the earlier seed wins; the verdict follows the combined passing trials.
fn merge_seed_coverage(
    seeds: &[SeedReport],
    labels: &[LabelSummary],
    stopped_on_failure: bool,
) -> (
    Vec<CoverageOutcome>,
    Option<CoverageVerdict>,
    Option<String>,
    Option<String>,
) {
    let Some(first) = seeds
        .iter()
        .find_map(|s| (!s.report.coverage.is_empty()).then_some(&s.report.coverage))
    else {
        return (Vec::new(), None, None, None);
    };
    let total: usize = seeds
        .iter()
        .map(|s| s.report.runs_executed.saturating_sub(s.report.failed_runs))
        .sum();
    let results: Vec<CoverageOutcome> = first
        .iter()
        .map(|req| {
            let trials: usize = seeds
                .iter()
                .map(|s| {
                    s.report
                        .coverage
                        .iter()
                        .find(|c| c.label == req.label && c.min_percent == req.min_percent)
                        .map_or(0, |c| c.trials)
                })
                .sum();
            let percent = if total == 0 {
                0.0
            } else {
                trials as f64 / total as f64 * 100.0
            };
            let status = if stopped_on_failure {
                CoverageStatus::Skipped
            } else {
                coverage_status(total, trials, req.min_percent)
            };
            CoverageOutcome {
                label: req.label.clone(),
                min_percent: req.min_percent,
                trials,
                percent,
                status,
            }
        })
        .collect();
    if stopped_on_failure || total == 0 {
        return (results, None, None, None);
    }
    let all_met = results.iter().all(|r| r.status == CoverageStatus::Met);
    let verdict = if all_met {
        Some(CoverageVerdict::Pass)
    } else {
        Some(CoverageVerdict::Fail)
    };
    let (message, token) = match verdict {
        Some(CoverageVerdict::Fail) => {
            let message = format_coverage_failure(&results, total);
            let first_unmet = results.iter().find(|r| r.status != CoverageStatus::Met);
            let token = first_unmet.and_then(|r| {
                labels
                    .iter()
                    .find(|l| l.category.is_none() && l.tag == r.label)
                    .and_then(|l| l.witness.as_ref())
                    .map(|w| w.replay_token.clone())
            });
            (Some(message), token)
        }
        _ => (None, None),
    };
    (results, verdict, message, token)
}

/// The first field the two runs answered differently, if any.
fn replay_divergence(
    first: &GuidedReport,
    second: &GuidedReport,
    first_wire: &[u64],
    second_wire: &[u64],
) -> Option<ReplayDivergence> {
    let shared = first.steps.len().min(second.steps.len());
    for i in 0..shared {
        let (a, b) = (&first.steps[i], &second.steps[i]);
        // Compare the fields a reader cares about in that order, not the JSON's key order.
        let fields = [
            ("reply", json!(a.reply), json!(b.reply)),
            ("state", json!(a.state), json!(b.state)),
            ("snapshot", json!(a.snapshot), json!(b.snapshot)),
            ("step", json!(a.step), json!(b.step)),
            ("events", json!(a.events), json!(b.events)),
            ("failures", json!(a.failures), json!(b.failures)),
            ("schedules", json!(a.schedules), json!(b.schedules)),
        ];
        for (field, first_value, second_value) in fields {
            if first_value == second_value {
                continue;
            }
            let diff = diff_values(&first_value, &second_value)
                .into_iter()
                .next()?;
            return Some(ReplayDivergence {
                step: Some(i),
                field: field.to_owned(),
                path: diff.path.strip_prefix('/').unwrap_or(&diff.path).to_owned(),
                first: diff.expected,
                second: diff.observed,
            });
        }
    }
    if first.steps.len() != second.steps.len() {
        return Some(ReplayDivergence {
            step: Some(shared),
            field: "steps".to_owned(),
            path: "length".to_owned(),
            first: Some(json!(first.steps.len())),
            second: Some(json!(second.steps.len())),
        });
    }
    for (field, a, b) in [
        (
            "totalSteps",
            json!(first.total_steps),
            json!(second.total_steps),
        ),
        (
            "maskedBugs",
            json!(first.masked_bugs),
            json!(second.masked_bugs),
        ),
        (
            "lastReplayToken",
            json!(first.last_replay_token),
            json!(second.last_replay_token),
        ),
        ("failure", json!(first.failure), json!(second.failure)),
    ] {
        if a == b {
            continue;
        }
        let diff = diff_values(&a, &b).into_iter().next()?;
        let (_, path) = split_pointer(&diff.path);
        return Some(ReplayDivergence {
            step: None,
            field: field.to_owned(),
            path,
            first: diff.expected,
            second: diff.observed,
        });
    }
    let shared = first_wire.len().min(second_wire.len());
    for i in 0..shared {
        if first_wire[i] != second_wire[i] {
            return Some(ReplayDivergence {
                step: None,
                field: "replyFrame".to_owned(),
                path: i.to_string(),
                first: Some(json!(first_wire[i])),
                second: Some(json!(second_wire[i])),
            });
        }
    }
    if first_wire.len() != second_wire.len() {
        return Some(ReplayDivergence {
            step: None,
            field: "replyFrames".to_owned(),
            path: "length".to_owned(),
            first: Some(json!(first_wire.len())),
            second: Some(json!(second_wire.len())),
        });
    }
    None
}

/// Splits a JSON Pointer into its first field and the rest of the path.
fn split_pointer(pointer: &str) -> (String, String) {
    let rest = pointer.strip_prefix('/').unwrap_or(pointer);
    match rest.split_once('/') {
        Some((field, path)) => (field.to_owned(), path.to_owned()),
        None => (rest.to_owned(), String::new()),
    }
}

impl SingleTest<ProcessLink> {
    /// Runs a host command: one warm host process for every trial.
    pub fn process(command: HostCommand) -> Self {
        Self::new(LinkHost::new(ProcessLink::new(command)))
    }

    /// `--no-namespaces`: keep Ring 1's shim and ASLR setting, skip only `unshare()`.
    #[must_use]
    pub fn with_no_namespaces(mut self, enabled: bool) -> Self {
        self.host.link_mut().set_no_namespaces(enabled);
        self
    }

    /// Names the environment variable that carries the planted bug's name to the process.
    #[must_use]
    pub fn with_bug_env(mut self, env_var: impl Into<String>) -> Self {
        self.host = self.host.with_bug_env(env_var);
        self
    }
}

impl SingleTest<SocketLink> {
    /// Listens at path for a host that dials in (the CLI's --listen).
    #[cfg(unix)]
    pub fn listen(path: impl AsRef<Path>) -> std::io::Result<Self> {
        Ok(Self::new(LinkHost::listen(path)?))
    }

    /// Listens on a loopback TCP address for a host that dials in (port 0 for an ephemeral one).
    pub fn listen_addr(addr: std::net::SocketAddr) -> std::io::Result<Self> {
        Ok(Self::new(LinkHost::listen_addr(addr)?))
    }

    /// Listens on what a `--listen` value names: a loopback TCP address or a Unix socket path.
    pub fn listen_on(target: &str) -> Result<Self, String> {
        Ok(Self::new(LinkHost::listen_on(target)?))
    }
}

/// A single-host test over one warm host link, one step at a time: the tree explorer's driver.
pub struct LiveTest<'a, L: HostLink> {
    host: &'a mut LinkHost<L>,
    cfg: &'a GuidedConfig<'a>,
    seed: u64,
    stepper: TestStepper<'a>,
    frames: Vec<StepFrame>,
    now_ns: u64,
    position: LivePosition,
    closed: bool,
}

/// Where a live stepper is parked: after boot, or after a prefix of replayed steps.
#[derive(Clone, Debug, Default)]
pub struct LivePosition {
    pub state: Option<Value>,
    pub snapshot: Option<Value>,
    pub now_ns: u64,
    pub choices: Vec<tear_protocol::ChoiceWire>,
    pub failure: Option<tear_mbt_core::guided::GuidedFailureKind>,
    pub replay_token: String,
}

impl<'a, L: HostLink> LiveTest<'a, L> {
    /// Starts a live trial of cfg's test with seed; the host stays warm between rewinds.
    pub fn new(host: &'a mut LinkHost<L>, cfg: &'a GuidedConfig<'a>, seed: u64) -> Self {
        Self {
            host,
            cfg,
            seed,
            stepper: TestStepper::new(cfg, seed),
            frames: Vec::new(),
            now_ns: 0,
            position: LivePosition::default(),
            closed: false,
        }
    }

    /// Boots the trial: opens the test, settles it and reads its first choices.
    pub fn boot(&mut self) -> Result<LivePosition, String> {
        let booted = match self.next()? {
            StepNext::Booted(boot) => boot,
            StepNext::Stepped(_) => return Err("the stepper stepped before it booted".to_owned()),
            StepNext::Closed => return Err("the stepper closed before it booted".to_owned()),
            StepNext::Need(_) => unreachable!("needs are answered while advancing"),
        };
        let position = position_from_boot(&booted, self.now_ns);
        self.position = position.clone();
        Ok(position)
    }

    /// Runs the choice at index, and returns the step with the choices after it.
    pub fn step(&mut self, choice: usize) -> Result<StepOutcome, String> {
        self.run_step(StepCommand::Step {
            choice,
            frame: None,
        })
    }

    /// Runs a recorded step frame (a replay), and returns the step with the choices after it.
    pub fn step_frame(&mut self, frame: StepFrame) -> Result<StepOutcome, String> {
        self.run_step(StepCommand::Step {
            choice: 0,
            frame: Some(frame),
        })
    }

    /// Replays the first depth steps on the same warm host process and parks there.
    pub fn rewind(&mut self, depth: usize) -> Result<LivePosition, String> {
        let depth = depth.min(self.frames.len());
        self.close_trial()?;
        self.frames.truncate(depth);
        let replay = self.frames.clone();
        self.stepper = TestStepper::new(self.cfg, self.seed);
        self.closed = false;
        let mut position = self.boot()?;
        for (i, frame) in replay.iter().enumerate() {
            self.stepper.send(StepCommand::Step {
                choice: 0,
                frame: Some(frame.clone()),
            });
            match self.next()? {
                StepNext::Stepped(step) => {
                    if step.failure.is_some() {
                        // Park on the failing step: the tree's leaf is where it failed.
                        self.frames.truncate(i + 1);
                        position = position_from_step(&step, self.now_ns);
                        self.position = position.clone();
                        return Ok(position);
                    }
                    position = position_from_step(&step, self.now_ns);
                }
                StepNext::Booted(_) => {
                    return Err("the stepper booted in the middle of a rewind".to_owned())
                }
                StepNext::Closed => {
                    self.closed = true;
                    return Err("the stepper closed in the middle of a rewind".to_owned());
                }
                StepNext::Need(_) => unreachable!("needs are answered while advancing"),
            }
        }
        self.position = position.clone();
        Ok(position)
    }

    /// The frames of the steps taken so far: the prefix a rewind replays.
    pub fn frames(&self) -> &[StepFrame] {
        &self.frames
    }

    /// Where the stepper is parked now.
    pub fn position(&self) -> &LivePosition {
        &self.position
    }

    fn run_step(&mut self, cmd: StepCommand) -> Result<StepOutcome, String> {
        self.stepper.send(cmd);
        match self.next()? {
            StepNext::Stepped(step) => {
                self.frames.push(step.frame.clone());
                self.position = position_from_step(&step, self.now_ns);
                Ok(step)
            }
            StepNext::Booted(_) => Err("the stepper booted in the middle of a step".to_owned()),
            StepNext::Closed => {
                self.closed = true;
                Err("the stepper closed in the middle of a step".to_owned())
            }
            StepNext::Need(_) => unreachable!("needs are answered while advancing"),
        }
    }

    /// Advances until the stepper needs something else: answers every need from the host.
    fn next(&mut self) -> Result<StepNext, String> {
        loop {
            match self.stepper.next() {
                StepNext::Need(need) => {
                    match &need {
                        Need::Choices { now_ns, .. } | Need::Check { now_ns, .. } => {
                            self.now_ns = self.now_ns.max(*now_ns);
                        }
                        _ => {}
                    }
                    let reply = self.host.answer(need);
                    self.stepper.report(reply);
                }
                other => return Ok(other),
            }
        }
    }

    fn close_trial(&mut self) -> Result<(), String> {
        if self.closed {
            return Ok(());
        }
        self.stepper.send(StepCommand::Close);
        match self.next()? {
            StepNext::Closed => {
                self.closed = true;
                Ok(())
            }
            StepNext::Booted(_) | StepNext::Stepped(_) => {
                Err("the stepper kept going after close".to_owned())
            }
            StepNext::Need(_) => unreachable!("needs are answered while advancing"),
        }
    }
}

impl<L: HostLink> Drop for LiveTest<'_, L> {
    fn drop(&mut self) {
        let _ = self.close_trial();
    }
}

fn position_from_boot(boot: &BootOutcome, now_ns: u64) -> LivePosition {
    LivePosition {
        state: boot.state.clone(),
        snapshot: boot.snapshot.clone(),
        now_ns,
        choices: boot.choices.clone(),
        failure: boot.failure.clone(),
        replay_token: boot.replay_token.clone(),
    }
}

fn position_from_step(step: &StepOutcome, now_ns: u64) -> LivePosition {
    LivePosition {
        state: step.step.state.clone(),
        snapshot: step.step.snapshot.clone(),
        now_ns,
        choices: step.choices.clone(),
        failure: step.failure.clone(),
        replay_token: step.replay_token.clone(),
    }
}

/// A system's test over its warm host processes and driver.
pub struct SystemTest {
    hosts: SystemHosts,
}

impl SystemTest {
    /// Wraps a system's processes (built with SystemHosts::new and with_driver).
    pub fn new(hosts: SystemHosts) -> Self {
        Self { hosts }
    }

    pub fn hosts(&self) -> &SystemHosts {
        &self.hosts
    }

    pub fn hosts_mut(&mut self) -> &mut SystemHosts {
        &mut self.hosts
    }

    /// Explores the configured batch, shrinking every distinct failure.
    pub fn run(
        &mut self,
        sys: &SystemConfig,
        rc: &SystemRunConfig<'_>,
    ) -> Result<SystemReport, Box<Divergence>> {
        system::drive(explore_system(sys, rc), &mut self.hosts)
    }

    /// Runs the configured batch's trials for each seed in the inclusive range.
    pub fn run_seeds(
        &mut self,
        sys: &SystemConfig,
        rc: &SystemRunConfig<'_>,
        first: u64,
        last: u64,
    ) -> Result<Vec<(u64, SystemReport)>, Box<Divergence>> {
        let total = usize::try_from(last.saturating_sub(first).saturating_add(1))
            .unwrap_or(usize::MAX)
            .saturating_mul(rc.runs.max(1));
        let mut out: Vec<(u64, SystemReport)> = Vec::new();
        let (mut runs_so_far, mut failures_so_far) = (0usize, 0usize);
        for seed in first..=last {
            if rc.should_stop.as_ref().is_some_and(StopCallback::reached) {
                break;
            }
            let progress = rc.progress.clone().map(|progress| {
                ProgressCallback::new(move |p| {
                    progress.report(BatchProgress {
                        runs: runs_so_far + p.runs,
                        total,
                        failures: failures_so_far + p.failures,
                    });
                })
            });
            let one = SystemRunConfig {
                runs: rc.runs.max(1),
                seed,
                max_steps: rc.max_steps,
                schedule: rc.schedule.clone(),
                shrink: rc.shrink,
                bug: rc.bug.clone(),
                action_weights: rc.action_weights,
                masks: rc.masks,
                keep_going: rc.keep_going,
                allow_pending: rc.allow_pending,
                test_id: rc.test_id.clone(),
                should_stop: rc.should_stop.clone(),
                progress,
                cover: rc.cover.clone(),
            };
            let report = self.run(sys, &one)?;
            runs_so_far += report.runs_executed;
            failures_so_far += report.failed_runs;
            let stopped = report.stopped_early;
            out.push((seed, report));
            if stopped {
                break;
            }
        }
        Ok(out)
    }

    /// Replays the trial a token records.
    pub fn replay(
        &mut self,
        sys: &SystemConfig,
        rc: &SystemRunConfig<'_>,
        token: &str,
    ) -> Result<Result<SystemTrialReport, Box<Divergence>>, TokenDecodeError> {
        Ok(system::drive(
            replay_system(sys, rc, token)?,
            &mut self.hosts,
        ))
    }

    /// Replays a token and, if it fails, shrinks it.
    pub fn shrink(
        &mut self,
        sys: &SystemConfig,
        rc: &SystemRunConfig<'_>,
        token: &str,
    ) -> Result<Result<Option<SystemFailure>, Box<Divergence>>, TokenDecodeError> {
        Ok(system::drive(
            shrink_system(sys, rc, token)?,
            &mut self.hosts,
        ))
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::host_link::WIRE_REPLY_HASH_CALLS;
    use tear_mbt_core::guided::GuidedStep;
    use tear_mbt_core::tape_walk::TraceStep;
    use tear_protocol::{decode_request, encode_reply, Limits, ReplyOutcome, Request};

    #[derive(Default)]
    struct ReplayLink {
        reply: Vec<u8>,
        replies: usize,
        opens: usize,
        act_whitespace: bool,
    }

    impl HostLink for ReplayLink {
        fn start(&mut self, _: u64, _: Option<&str>) -> Result<(), String> {
            Ok(())
        }

        fn send(&mut self, frame: &[u8]) -> Result<(), String> {
            let (id, request) = decode_request(frame, Limits::default()).unwrap();
            let mut reply = tear_protocol::Reply::quiet(id);
            let result = match &request {
                Request::Describe => Some(json!({"tests": [{"id": "wire", "hosts": ["app"]}]})),
                Request::Open { .. } => {
                    self.opens += 1;
                    None
                }
                Request::Choices { .. } => {
                    Some(json!({"choices": [{"weight": 1, "action": "go"}]}))
                }
                Request::Act { .. } => Some(json!(1)),
                _ => None,
            };
            if let Some(result) = result {
                reply.outcome =
                    ReplyOutcome::Result(serde_json::value::to_raw_value(&result).unwrap());
            }
            self.reply = encode_reply(&reply).unwrap();
            if self.opens.is_multiple_of(2) && matches!(request, Request::Act { .. }) {
                if self.act_whitespace {
                    // Leading whitespace is valid and ignored by the decoder.
                    self.reply.insert(0, b' ');
                } else {
                    self.reply.extend_from_slice(b" \r\n");
                }
            }
            Ok(())
        }

        fn recv(&mut self, _: Duration) -> Result<Vec<u8>, String> {
            self.replies += 1;
            Ok(std::mem::take(&mut self.reply))
        }
    }

    #[test]
    fn only_twice_replay_hashes_replies_even_inside_another_capture() {
        let mut test = SingleTest::<ReplayLink>::new(LinkHost::new(ReplayLink::default()));
        let cfg = BatchConfig {
            runs: 1,
            max_steps: 1,
            ..BatchConfig::default()
        };
        WIRE_REPLY_HASH_CALLS.set(0);
        let run = test.run(&cfg);
        assert!(run.is_ok());
        assert_eq!(run.total_steps, 1);
        assert_eq!(WIRE_REPLY_HASH_CALLS.get(), 0, "batch hashed replies");
        let token = run.last_replay_token.unwrap();

        let (plain, outer) =
            capture_wire_hashes(true, || test.replay(&cfg, &token, false).unwrap());
        assert_eq!(plain.identical, None);
        assert!(
            outer.is_empty(),
            "plain replay leaked into its parent capture"
        );
        assert_eq!(
            WIRE_REPLY_HASH_CALLS.get(),
            0,
            "plain replay hashed replies"
        );

        let before = test.host().link().replies;
        let twice = test.replay(&cfg, &token, true).unwrap();
        assert_eq!(
            twice.identical,
            Some(true),
            "trailing whitespace is ignored"
        );
        assert_eq!(
            WIRE_REPLY_HASH_CALLS.get(),
            test.host().link().replies - before
        );

        test.host_mut().link_mut().act_whitespace = true;
        let twice = test.replay(&cfg, &token, true).unwrap();
        assert_eq!(twice.identical, Some(false));
        let divergence = twice.divergence.unwrap();
        assert_eq!(divergence.field, "replyFrame");

        let hashes = WIRE_REPLY_HASH_CALLS.get();
        test.replay(&cfg, &token, false).unwrap();
        assert!(test.run(&cfg).is_ok());
        assert_eq!(WIRE_REPLY_HASH_CALLS.get(), hashes, "capture was left on");
    }

    fn report() -> GuidedReport {
        GuidedReport {
            test_id: "t".to_owned(),
            runs_executed: 1,
            total_steps: 1,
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
            actions_dropped_tags: BTreeSet::new(),
        }
    }

    fn step(reply: Value) -> GuidedStep {
        GuidedStep {
            index: 0,
            step: TraceStep::Action(json!({ "kind": "go" })),
            reply: Some(reply),
            state: None,
            events: Vec::new(),
            snapshot: None,
            failures: Vec::new(),
            schedules: BTreeMap::new(),
            labels: Vec::new(),
        }
    }

    #[test]
    fn twice_compares_both_replays_wire_frames() {
        let first = report();
        let second = report();
        assert!(replay_divergence(&first, &second, &[1, 2, 3], &[1, 2, 3]).is_none());
        let frame = replay_divergence(&first, &second, &[1, 2, 3], &[1, 2, 4])
            .expect("a different wire frame makes the replays differ");
        assert_eq!(frame.field, "replyFrame");
        assert_eq!(frame.path, "2");
        assert_eq!(
            replay_divergence(&first, &second, &[1], &[1, 2])
                .expect("a reply the second replay didn't make makes them differ")
                .field,
            "replyFrames"
        );
    }

    #[test]
    fn a_divergence_names_the_first_step_and_field() {
        let mut first = report();
        first.steps = vec![step(json!({ "n": 1 }))];
        let mut second = report();
        second.steps = vec![step(json!({ "n": 2 }))];
        let divergence = replay_divergence(&first, &second, &[1], &[1]).expect("a divergence");
        assert_eq!(divergence.step, Some(0));
        assert_eq!(divergence.field, "reply");
        assert_eq!(divergence.path, "n");
        assert_eq!(divergence.first, Some(json!(1)));
        assert_eq!(divergence.second, Some(json!(2)));
        assert_eq!(divergence.describe(), "step 1 reply.n: 1 -> 2");
    }

    #[test]
    fn a_null_field_vs_missing_field_is_still_a_divergence() {
        let mut first = report();
        first.steps = vec![step(json!({ "a": null }))];
        let mut second = report();
        second.steps = vec![step(json!({}))];
        let divergence =
            replay_divergence(&first, &second, &[1], &[1]).expect("null vs missing key diverges");
        assert_eq!(divergence.step, Some(0));
        assert_eq!(divergence.field, "reply");
        assert_eq!(divergence.path, "a");
        assert_eq!(divergence.first, Some(Value::Null));
        assert_eq!(divergence.second, None);
        assert_eq!(divergence.describe(), "step 1 reply.a: null -> (missing)");

        let reverse =
            replay_divergence(&second, &first, &[1], &[1]).expect("missing key vs null diverges");
        assert_eq!(reverse.first, None);
        assert_eq!(reverse.second, Some(Value::Null));
        assert_eq!(reverse.describe(), "step 1 reply.a: (missing) -> null");
    }

    #[test]
    fn merge_seed_coverage_skips_verdict_when_any_seed_stopped_on_failure() {
        let mut s1 = report();
        s1.runs_executed = 3;
        s1.failed_runs = 1;
        s1.stopped_on_failure = true;
        s1.coverage = vec![
            CoverageOutcome {
                label: "hit".to_owned(),
                min_percent: 50.0,
                trials: 2,
                percent: 100.0,
                status: CoverageStatus::Skipped,
            },
            CoverageOutcome {
                label: "rare".to_owned(),
                min_percent: 50.0,
                trials: 0,
                percent: 0.0,
                status: CoverageStatus::Skipped,
            },
        ];
        let mut s2 = report();
        s2.runs_executed = 10;
        s2.failed_runs = 0;
        s2.coverage = vec![
            CoverageOutcome {
                label: "hit".to_owned(),
                min_percent: 50.0,
                trials: 10,
                percent: 100.0,
                status: CoverageStatus::Met,
            },
            CoverageOutcome {
                label: "rare".to_owned(),
                min_percent: 50.0,
                trials: 0,
                percent: 0.0,
                status: CoverageStatus::Insufficient,
            },
        ];
        let seeds = vec![
            SeedReport {
                seed: 1,
                runs: 3,
                report: s1,
            },
            SeedReport {
                seed: 2,
                runs: 10,
                report: s2,
            },
        ];
        let (cov, verdict, msg, token) = merge_seed_coverage(&seeds, &[], true);
        assert_eq!(cov.len(), 2);
        assert!(cov.iter().all(|c| c.status == CoverageStatus::Skipped));
        assert_eq!(cov[0].trials, 12);
        assert_eq!(cov[1].trials, 0);
        assert_eq!(verdict, None);
        assert!(msg.is_none());
        assert!(token.is_none());

        // When stopped_on_failure is false (e.g. --keep-going or full sweep), coverage evaluates.
        let (cov, verdict, msg, _) = merge_seed_coverage(&seeds, &[], false);
        assert_eq!(cov[0].status, CoverageStatus::Met);
        assert_eq!(cov[1].status, CoverageStatus::Insufficient);
        assert_eq!(verdict, Some(CoverageVerdict::Fail));
        assert!(msg.is_some());
    }
}
