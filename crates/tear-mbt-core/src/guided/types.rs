//! Configuration and report structures for guided runs.

use crate::actions::ActionSummary;
use crate::assert_diff::FieldDiff;
use crate::labels::{CoverageOutcome, CoverageVerdict, LabelSummary};
use crate::tape_walk::{ActionWeight, TraceStep};
use crate::test::{assert_operators, error_origin, known_bug_origin, Name};
use serde::{Deserialize, Serialize};
use serde_json::Value;
use std::collections::{BTreeMap, BTreeSet};
use std::sync::Arc;
use tear_pbt_core::shrink::ShrinkConfig;
use tear_pbt_core::FailureOrigin;
use tear_protocol::{Event, Label};

/// Whether to stop starting new trials. The engine never reads a clock: its caller does, and
/// returns true once its budget is spent (the CLI's `--time`).
#[derive(Clone)]
pub struct StopCallback(Arc<dyn Fn() -> bool + Send + Sync>);

impl StopCallback {
    pub fn new(f: impl Fn() -> bool + Send + Sync + 'static) -> Self {
        Self(Arc::new(f))
    }

    pub fn reached(&self) -> bool {
        (self.0)()
    }
}

impl std::fmt::Debug for StopCallback {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str("StopCallback")
    }
}

/// How far a batch has got, for a caller's progress output.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct BatchProgress {
    /// Trials that have run.
    pub runs: usize,
    /// Trials the batch runs without stopping first.
    pub total: usize,
    /// Trials that failed, counting repeats of an identity.
    pub failures: usize,
}

/// Called after each trial of a batch with its counts so far.
#[derive(Clone)]
pub struct ProgressCallback(Arc<dyn Fn(BatchProgress) + Send + Sync>);

impl ProgressCallback {
    pub fn new(f: impl Fn(BatchProgress) + Send + Sync + 'static) -> Self {
        Self(Arc::new(f))
    }

    pub fn report(&self, progress: BatchProgress) {
        (self.0)(progress);
    }
}

impl std::fmt::Debug for ProgressCallback {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str("ProgressCallback")
    }
}

/// What a guided run does when a test reports a known bug (`knownBug(name)`) thrown from
/// `open`, `choices`, `act`, `reply` or `check`.
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum Masks {
    /// End the trial cleanly, count the bug, and go on with the next run.
    #[default]
    Skip,
    /// End the trial cleanly before the bug's step, and stop the batch.
    Stop,
    /// Fail the trial with identity `known-bug:{name}`, so it shrinks.
    Run,
}

impl Masks {
    /// Whether known bugs are sent and checked.
    pub const fn runs_masked(self) -> bool {
        matches!(self, Self::Run)
    }

    pub const fn as_str(self) -> &'static str {
        match self {
            Self::Skip => "skip",
            Self::Stop => "stop",
            Self::Run => "run",
        }
    }

    pub fn parse(s: &str) -> Option<Self> {
        match s {
            "skip" => Some(Self::Skip),
            "stop" => Some(Self::Stop),
            "run" => Some(Self::Run),
            _ => None,
        }
    }
}

/// Configuration for guided runs, shrinking and replay.
#[derive(Clone)]
pub struct GuidedConfig<'a> {
    /// The test to open; `None` opens the host's only test.
    pub test: Option<String>,
    pub seed: u64,
    pub runs: usize,
    /// `0` uses the test's `maxSteps`, else 32.
    pub max_steps: usize,
    /// Per-choice weights for exploration (see [`ActionWeight`]).
    pub action_weights: &'a [ActionWeight],
    pub keep_going: bool,
    /// Stop a batch after this many passing runs, when above zero.
    pub quiet_runs: usize,
    pub shrink: bool,
    pub shrink_config: ShrinkConfig,
    /// The most actions one step may draw, in the same tick (0 or 1: one action).
    pub concurrency: usize,
    /// What to do with a known bug (default [`Masks::Skip`]).
    pub masks: Masks,
    /// The strategy sent with each exploring step to hosts that schedule their own tasks
    /// ([crate::HostCaps::schedules]). `None` keeps the host's default order.
    pub schedule: Option<crate::schedule::ScheduleStrategy>,
    /// The planted bug sent to `open`.
    pub bug: Option<String>,
    /// Use seed literally for a single-trial explicit-seed run instead of deriving it.
    pub literal_seed: bool,
    /// Stops starting new trials once it returns true (the caller's time budget).
    pub should_stop: Option<StopCallback>,
    /// Called after each trial with the batch's counts so far.
    pub progress: Option<ProgressCallback>,
}

impl Default for GuidedConfig<'_> {
    fn default() -> Self {
        Self::new()
    }
}

impl<'a> GuidedConfig<'a> {
    /// A configuration for a single deterministic trial (`runs: 1`, `seed: 1`, `shrink: true`,
    /// one action per step, `masks: Masks::Skip`).
    pub const fn new() -> Self {
        Self {
            test: None,
            seed: 1,
            runs: 1,
            max_steps: 0,
            action_weights: &[],
            keep_going: false,
            quiet_runs: 0,
            shrink: true,
            shrink_config: ShrinkConfig {
                max_trials: 1_000,
                max_stalls: 200,
            },
            concurrency: 0,
            masks: Masks::Skip,
            schedule: None,
            bug: None,
            literal_seed: false,
            should_stop: None,
            progress: None,
        }
    }

    pub fn with_test(mut self, test: impl Into<String>) -> Self {
        self.test = Some(test.into());
        self
    }

    pub const fn with_seed(mut self, seed: u64) -> Self {
        self.seed = seed;
        self
    }

    pub const fn with_runs(mut self, runs: usize) -> Self {
        self.runs = runs;
        self
    }

    pub const fn with_max_steps(mut self, max_steps: usize) -> Self {
        self.max_steps = max_steps;
        self
    }

    pub const fn with_concurrency(mut self, concurrency: usize) -> Self {
        self.concurrency = concurrency;
        self
    }

    pub const fn with_masks(mut self, masks: Masks) -> Self {
        self.masks = masks;
        self
    }

    pub const fn with_shrink_config(mut self, cfg: ShrinkConfig) -> Self {
        self.shrink_config = cfg;
        self
    }

    pub const fn without_shrinking(mut self) -> Self {
        self.shrink = false;
        self
    }

    pub fn with_bug(mut self, bug: Option<String>) -> Self {
        self.bug = bug;
        self
    }

    /// Multiplies the weight of matching choices while exploring (see [`ActionWeight`]).
    pub const fn with_action_weights(mut self, weights: &'a [ActionWeight]) -> Self {
        self.action_weights = weights;
        self
    }

    pub const fn with_keep_going(mut self) -> Self {
        self.keep_going = true;
        self
    }

    pub const fn with_quiet_runs(mut self, quiet_runs: usize) -> Self {
        self.quiet_runs = quiet_runs;
        self
    }

    /// Uses the seed literally for a single-trial explicit-seed run.
    pub const fn with_literal_seed(mut self) -> Self {
        self.literal_seed = true;
        self
    }

    /// Sends `strategy` with each exploring step to hosts that schedule their own tasks.
    pub const fn with_schedule(mut self, strategy: crate::schedule::ScheduleStrategy) -> Self {
        self.schedule = Some(strategy);
        self
    }

    /// Stops starting new trials once `stop` returns true.
    pub fn with_should_stop(mut self, stop: StopCallback) -> Self {
        self.should_stop = Some(stop);
        self
    }

    /// Reports the batch's counts after each trial.
    pub fn with_progress(mut self, progress: ProgressCallback) -> Self {
        self.progress = Some(progress);
        self
    }
}

/// One failure a step reported, as its report names it.
#[derive(Clone, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct StepFailure {
    pub name: String,
    pub operator: String,
    pub message: String,
}

/// One executed step of a guided run.
#[derive(Clone, Debug, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct GuidedStep {
    pub index: usize,
    pub step: TraceStep<Value>,
    /// The action's reply (each round action's, in order).
    pub reply: Option<Value>,
    /// The test's state after the step, when it keeps any.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub state: Option<Value>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub events: Vec<Event>,
    /// The host's snapshot at quiet.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub snapshot: Option<Value>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub failures: Vec<StepFailure>,
    /// The decisions the host made during this step, by stream (`runtime:app`, `db:app`); a
    /// stream without deviations is left out.
    #[serde(rename = "schedules", skip_serializing_if = "BTreeMap::is_empty")]
    pub schedules: BTreeMap<String, crate::schedule::ScheduleLog>,
    /// Labels this step's check collected.
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub labels: Vec<Label>,
}

fn is_zero(n: &usize) -> bool {
    *n == 0
}

fn is_false(b: &bool) -> bool {
    !*b
}

/// Classification of why a guided run failed.
#[derive(Clone, Debug, Serialize)]
#[allow(clippy::large_enum_variant)]
#[serde(tag = "kind", rename_all = "camelCase")]
pub enum GuidedFailureKind {
    Assert {
        step: Option<usize>,
        /// `open`, `choices`, `act`, `reply`, `check`, `observe`, `settle` or `close`.
        phase: String,
        name: String,
        message: String,
        #[serde(skip_serializing_if = "Option::is_none")]
        expected: Option<Value>,
        #[serde(skip_serializing_if = "Option::is_none")]
        observed: Option<Value>,
        #[serde(skip_serializing_if = "Option::is_none")]
        pattern: Option<Value>,
        #[serde(default, skip_serializing_if = "Vec::is_empty")]
        diffs: Vec<FieldDiff>,
    },
    /// A known bug a failing mask run reports.
    KnownBug {
        step: Option<usize>,
        name: String,
        /// The issue tracking it, when the test gave one.
        #[serde(default, skip_serializing_if = "Option::is_none")]
        issue: Option<String>,
    },
    /// A host never reached quiet: its step, with the decisions that led to it, is kept so the
    /// token replays the stuck step.
    NoQuiet {
        step: Option<usize>,
        phase: String,
        message: String,
    },
    /// A problem outside the test's assertions: the host link, a malformed reply, an illegal
    /// action.
    Error {
        step: Option<usize>,
        phase: String,
        message: String,
        /// Where the host threw: a few stack frames, one per line, when the host sent them.
        #[serde(skip_serializing_if = "Option::is_none")]
        stack: Option<String>,
    },
}

impl GuidedFailureKind {
    /// Every identity this failure has, in a fixed order. Never empty.
    pub fn origins(&self, property: &str) -> Vec<FailureOrigin> {
        match self {
            Self::Assert { name, diffs, .. } => assert_operators(name, diffs)
                .into_iter()
                .map(|op| FailureOrigin::new(property, op, "assert"))
                .collect(),
            Self::KnownBug { name, .. } => vec![known_bug_origin(property, name)],
            Self::NoQuiet { .. } => vec![FailureOrigin::new(property, "no-quiet", "noQuiet")],
            Self::Error { phase, .. } => vec![error_origin(property, phase)],
        }
    }

    /// The primary identity.
    pub fn origin(&self, property: &str) -> FailureOrigin {
        self.origins(property)
            .into_iter()
            .next()
            .expect("an identity")
    }

    /// The step this failure fired at, if it belongs to one.
    pub const fn step(&self) -> Option<usize> {
        match self {
            Self::Assert { step, .. }
            | Self::KnownBug { step, .. }
            | Self::NoQuiet { step, .. }
            | Self::Error { step, .. } => *step,
        }
    }

    /// A one-line description including the failure's own message.
    pub fn message(&self) -> String {
        match self {
            Self::Assert {
                step,
                phase,
                name,
                message,
                ..
            } => {
                let at = step.map_or_else(
                    || "at the start".to_owned(),
                    |s| format!("at step {}", s + 1),
                );
                format!("{phase} assertion {name} failed {at}: {message}")
            }
            Self::KnownBug { step, name, .. } => {
                let at = step.map_or_else(
                    || "at the start".to_owned(),
                    |s| format!("at step {}", s + 1),
                );
                format!("known bug {name} {at}")
            }
            Self::NoQuiet {
                step,
                phase,
                message,
            } => {
                let at = step.map_or_else(
                    || "at the start".to_owned(),
                    |s| format!("at step {}", s + 1),
                );
                format!("{phase} didn't go quiet {at}: {message}")
            }
            Self::Error {
                step,
                phase,
                message,
                ..
            } => {
                let at = step.map_or_else(
                    || "at the start".to_owned(),
                    |s| format!("at step {}", s + 1),
                );
                format!("{phase} error {at}: {message}")
            }
        }
    }
}

/// Complete counterexample witness (shrunk when shrinking is enabled) with its tpbt1_ token.
#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct GuidedFailure {
    pub seed: u64,
    pub kind: GuidedFailureKind,
    pub origin: FailureOrigin,
    pub steps: Vec<GuidedStep>,
    pub replay_token: String,
    pub unshrunk_steps: usize,
    pub shrink_trials: usize,
    /// Which run of the batch found it (0-based; 0 for a replay).
    pub run_index: usize,
    /// The step it fired at in that run, before shrinking.
    pub step: Option<usize>,
    /// Milliseconds from the start of the batch to when the run that found it ended.
    pub elapsed_ms: u64,
}

/// One failing run of a guided batch, recorded whether or not its identity was new.
#[derive(Clone, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct FailureOccurrence {
    /// The primary identity.
    pub origin: FailureOrigin,
    /// Every identity of the failure.
    pub origins: Vec<FailureOrigin>,
    pub run_index: usize,
    pub seed: u64,
    /// The step it fired at.
    pub step: Option<usize>,
    /// Milliseconds from the start of the batch to the end of the run.
    pub elapsed_ms: u64,
    /// The failure's message: tells apart root causes that share an identity.
    pub message: String,
    /// Replays this run as found, unshrunk.
    pub replay_token: String,
}

/// How often one identity failed in a guided batch ([`GuidedReport::identity_counts`]).
#[derive(Clone, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct IdentityCount {
    pub origin: FailureOrigin,
    pub count: usize,
    /// Distinct failure messages under this identity (with the step left out), in the order
    /// first seen.
    pub messages: Vec<String>,
    pub first_run_index: usize,
    /// The unshrunk token of the first occurrence.
    pub first_replay_token: String,
}

/// Typed outcome of a guided batch, a replay, or a single trial.
#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct GuidedReport {
    pub test_id: String,
    pub runs_executed: usize,
    pub total_steps: usize,
    pub masked_bugs: BTreeMap<Name, usize>,
    /// The issue tracking each masked bug, when its test gave one.
    #[serde(default, skip_serializing_if = "BTreeMap::is_empty")]
    pub masked_issues: BTreeMap<Name, String>,
    /// In a replay, the step a masked known bug ended; None if none did, or if it fired at boot.
    #[serde(skip)]
    pub masked_step: Option<usize>,
    pub failure: Option<GuidedFailure>,
    pub failures: Vec<GuidedFailure>,
    pub secondary_failures: Vec<GuidedFailure>,
    pub last_replay_token: Option<String>,
    /// Steps executed in the last (or counterexample) trial.
    pub steps: Vec<GuidedStep>,
    /// The test's state after open, as the boot check observed it.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub boot_state: Option<Value>,
    /// The host's snapshot at quiet after open.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub boot_snapshot: Option<Value>,
    /// Labels the boot check collected.
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub boot_labels: Vec<Label>,
    /// Runs that failed, counting repeats of an identity already seen.
    pub failed_runs: usize,
    /// Every failing run, in run order, including those whose identity was already seen.
    pub occurrences: Vec<FailureOccurrence>,
    /// The batch stopped for its stop callback before it ran every trial.
    #[serde(default)]
    pub stopped_early: bool,
    /// A failure without `--keep-going` stopped the batch before it ran every planned trial.
    #[serde(default, skip_serializing_if = "is_false")]
    pub stopped_on_failure: bool,
    /// Collected labels over passing trials, in PBT table order.
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub labels: Vec<LabelSummary>,
    /// Distinct dropped labels when the 256-key cap was reached.
    #[serde(default, skip_serializing_if = "is_zero")]
    pub labels_dropped: usize,
    /// The dropped count is a lower bound (the hashed set filled).
    #[serde(default, skip_serializing_if = "is_false")]
    pub labels_dropped_at_least: bool,
    /// Declared cover results over passing trials.
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub coverage: Vec<CoverageOutcome>,
    /// The coverage verdict, when evaluated.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub coverage_verdict: Option<CoverageVerdict>,
    /// The coverage failure message, when the verdict is fail.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub coverage_message: Option<String>,
    /// The first unmet cover label's witness token, when it has one.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub coverage_replay_token: Option<String>,
    /// How often each choice action was offered and chosen over explored trials.
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub actions: Vec<ActionSummary>,
    /// Distinct dropped action tags when the 256-tag cap was reached.
    #[serde(default, skip_serializing_if = "is_zero")]
    pub actions_dropped: usize,
    /// The dropped count is a lower bound (the dropped-tag set filled).
    #[serde(default, skip_serializing_if = "is_false")]
    pub actions_dropped_at_least: bool,
    /// Distinct dropped action tag identities, kept for merging seeds.
    #[serde(skip)]
    pub actions_dropped_tags: BTreeSet<String>,
}

impl GuidedReport {
    pub const fn is_ok(&self) -> bool {
        self.failure.is_none()
    }

    /// The occurrences grouped by primary identity, in the order each identity first failed.
    pub fn identity_counts(&self) -> Vec<IdentityCount> {
        let mut out: Vec<IdentityCount> = Vec::new();
        for occ in &self.occurrences {
            let message = without_step(&occ.message);
            match out.iter_mut().find(|c| c.origin == occ.origin) {
                Some(c) => {
                    c.count += 1;
                    if !c.messages.contains(&message) {
                        c.messages.push(message);
                    }
                }
                None => out.push(IdentityCount {
                    origin: occ.origin.clone(),
                    count: 1,
                    messages: vec![message],
                    first_run_index: occ.run_index,
                    first_replay_token: occ.replay_token.clone(),
                }),
            }
        }
        out
    }
}

/// `message` without its " at step N", so the same symptom at different steps reads the same.
fn without_step(message: &str) -> String {
    let Some(at) = message.find(" at step ") else {
        return message.to_owned();
    };
    let rest = &message[at + " at step ".len()..];
    let digits = rest.len() - rest.trim_start_matches(|c: char| c.is_ascii_digit()).len();
    format!("{}{}", &message[..at], &rest[digits..])
}
