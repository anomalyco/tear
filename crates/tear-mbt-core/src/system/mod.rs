//! Deterministic systems: several nodes driven by one test, with every message between them,
//! every clock reading and every scheduling decision decided and recorded by the engine.
//!
//! A system is hosts (each with static nodes, and nodes it may create on demand), the test's fake
//! services, and the links that say who may talk to whom ([SystemConfig]). The engine runs it as
//! a [SystemRun] its caller drives, one [SystemNeed] at a time:
//!
//! - **The switch** holds every message nodes send, per connection and in order, and delivers one
//!   ready item at a time.
//! - **One clock** T (Unix-epoch nanoseconds from 2026-01-01): at global quiet, time advances to the
//!   earliest timer within the step's horizon, unless the test holds it.
//! - **Actions are route-keyed**: {"tui": ...} goes to node tui, {"llm": ...} to fake service
//!   llm, {"env": ...} to the environment (hold, release, cut, restart, evict, advance).
//! - **The driver** holds the test: it lists choices for a [World] of snapshots, open calls and
//!   events, records the commands its act sends, receives each send's reply, and checks its
//!   invariants at global quiet.
//! - **Boot**: after open, the system settles in the default order before step 1.
//! - **Pending sends** may stay pending across steps while an open fake-service call, held
//!   traffic or a timer explains them; at the end of a trial any other fails as PendingAct
//!   unless the test allows pending sends.
//! - **Tokens and shrinking**: each step records its streams (switch, platform:<node>,
//!   runtime:<node>, db:<node>); a failure shrinks its actions and then its streams, coarse to
//!   fine.

pub mod config;
mod fabric;
pub mod label;
pub mod message;
pub mod run;
mod trial;

pub use config::{HostDecl, Links, SystemConfig, DEFAULT_HORIZON_NS, DEFAULT_TURN_LIMIT, EPOCH_NS};
pub use label::{message_label, path_pattern, timers_label};
pub use message::{
    Body, DoneAct, HeaderValue, Headers, HostError, HostErrorKind, HostEvent, HostReply, Message,
    MessageKind, NodeInfo,
};
pub use run::{
    drive_system, SystemAdapter, SystemAnswer, SystemNeed, SystemNext, SystemReply, SystemRun,
    TurnItem,
};
pub use trial::{BootOutcome, StepCommand, StepNext, StepOutcome, SystemStepper};

use crate::actions::{ActionSummary, ActionTally};
use crate::assert_diff::FieldDiff;
use crate::guided::{ActionWeight, BatchProgress, Masks, ProgressCallback, StopCallback};
use crate::labels::{
    CoverageOutcome, CoverageTracker, CoverageVerdict, LabelAggregate, LabelSummary,
};
use crate::schedule::{
    shrink_lists_pass, Horizon, ListResult, ScheduleKind, ScheduleSpec, ShrinkPass, StreamStrategy,
    PCT_POINTS_FLOOR,
};
use crate::tape::{
    decode_token, encode_stateful, encode_token, stream_level, StatefulTape, StreamDecisions, Tape,
};
use crate::test::{assert_operators, error_origin, known_bug_origin, Name};
use run::SysPort;
use serde::Serialize;
use serde_json::Value;
use std::collections::{BTreeMap, BTreeSet};
use tear_pbt_core::shrink::{CandidateOutcome, ShrinkConfig};
use tear_pbt_core::{FailureOrigin, SplitMix64, TokenDecodeError};
use tear_protocol::{CoverRequirement, Event, Label, ReplayDecision};
use trial::{run_trial, Capture, Source, StepPoints, TrialOut};

/// How a system run explores.
pub struct SystemRunConfig<'a> {
    /// Trials in the batch. One trial uses `seed` literally; more derive each trial's seed from
    /// it by run index.
    pub runs: usize,
    pub seed: u64,
    pub max_steps: usize,
    /// Every stream's strategy, with per-stream overrides.
    pub schedule: ScheduleSpec,
    pub shrink: ShrinkConfig,
    /// The planted bug sent to every host's open.
    pub bug: Option<String>,
    pub action_weights: &'a [ActionWeight],
    pub masks: Masks,
    /// Run every trial of an exploring batch instead of stopping at the first failure.
    pub keep_going: bool,
    /// Sends still pending at trial end are OK.
    pub allow_pending: bool,
    /// The test's id, kept in failure identities.
    pub test_id: String,
    /// Stops starting new trials once it returns true (the caller's time budget).
    pub should_stop: Option<StopCallback>,
    /// Called after each trial with the batch's counts so far.
    pub progress: Option<ProgressCallback>,
    /// Declared cover requirements from the test's TestInfo.
    pub cover: Vec<CoverRequirement>,
}

impl Default for SystemRunConfig<'_> {
    fn default() -> Self {
        Self {
            runs: 100,
            seed: 0,
            max_steps: 12,
            schedule: ScheduleSpec::default(),
            shrink: ShrinkConfig::default(),
            bug: None,
            action_weights: &[],
            masks: Masks::Skip,
            keep_going: false,
            allow_pending: false,
            test_id: String::new(),
            should_stop: None,
            progress: None,
            cover: Vec::new(),
        }
    }
}

/// One step of a system trial, for reports.
#[derive(Clone, Debug, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SystemStep {
    pub index: usize,
    /// The route-keyed action.
    pub action: Value,
    /// Its route-qualified tag (tui/type).
    pub tag: String,
    /// The route it was sent to.
    pub route: String,
    /// The action's reply, when it replied in its own step.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub reply: Option<Value>,
    /// The test's state after the step, when it keeps any.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub state: Option<Value>,
    /// Every node's snapshot at quiet, keyed by node.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub snapshot: Option<Value>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub events: Vec<Event>,
    /// The failures this step reported.
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub failures: Vec<String>,
    /// The step's decisions, stream by stream (deviations only).
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub streams: Vec<StreamDecisions>,
    /// Recorded switch decisions whose labels matched nothing and that applied by index.
    #[serde(default, skip_serializing_if = "is_zero")]
    pub fallbacks: usize,
    /// Turns the step's settling took.
    pub turns: usize,
    /// The clock when the step started.
    pub start_ns: u64,
    /// The clock at the end of the step.
    pub now_ns: u64,
    /// Labels this step's check collected.
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub labels: Vec<Label>,
}

const fn is_zero(n: &usize) -> bool {
    *n == 0
}

/// The shapes a system choice takes, as the `unknownRoute` failure and the CLI say them: a route
/// keyed by a node name (a host's key unless it names its node), a declared service, or `env`.
pub const UNKNOWN_ROUTE_HINT: &str = "a system choice must be keyed by a node name, usually the host key ({ <node>: action }), a service (service(...)) or env.*; a custom act doesn't change routing";

/// A node that keeps setting a timer (a Durable Object's alarm) for the same time, already come.
#[derive(Clone, Debug, PartialEq, Eq, Serialize)]
pub struct StuckTimer {
    pub node: String,
    pub due_ns: u64,
}

/// Why a system trial failed.
#[derive(Clone, Debug, Serialize)]
#[allow(clippy::large_enum_variant)]
#[serde(tag = "kind", rename_all = "camelCase")]
pub enum SystemFailureKind {
    Assert {
        step: Option<usize>,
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
    KnownBug {
        step: Option<usize>,
        name: String,
        /// The issue tracking it, when the test gave one.
        #[serde(default, skip_serializing_if = "Option::is_none")]
        issue: Option<String>,
    },
    Error {
        step: Option<usize>,
        phase: String,
        message: String,
        /// Where the driver threw: a few stack frames, one per line, when it sent them.
        #[serde(skip_serializing_if = "Option::is_none")]
        stack: Option<String>,
    },
    /// Traffic the system doesn't allow.
    UnhookedTraffic {
        step: Option<usize>,
        from: String,
        to: String,
        reason: String,
    },
    /// The step took more turns than the limit; the last ones, oldest first.
    NoQuiet {
        step: Option<usize>,
        turns: usize,
        last: Vec<String>,
        /// The nodes behind it, when those turns only fired timers set again and again for one
        /// time that has already come.
        #[serde(skip_serializing_if = "Vec::is_empty")]
        stuck: Vec<StuckTimer>,
    },
    /// An env.advance jump exceeded its catch-up timer firing budget.
    TimerStorm {
        step: Option<usize>,
        firings: usize,
        limit: usize,
        target_ns: u64,
    },
    /// A host failed a request, or its link broke.
    NodeFailed {
        step: Option<usize>,
        node: String,
        error: String,
        #[serde(skip_serializing_if = "Option::is_none")]
        stack: Option<String>,
    },
    /// A send never got its reply and nothing left could produce it.
    PendingAct {
        step: usize,
        host: String,
        tag: String,
    },
    /// A node read a clock or set a timer around the virtual clock.
    UnhookedTime {
        step: Option<usize>,
        node: String,
        reason: String,
    },
    /// A page used WebGPU under `webgpu: "refuse"`.
    WebgpuRefused {
        step: Option<usize>,
        node: String,
        reason: String,
    },
    /// A node did work while being observed.
    SettleDidWork { step: Option<usize>, node: String },
    /// An action whose route is no node, fake service or env action.
    UnknownRoute { step: usize, action: String },
}

impl SystemFailureKind {
    /// The failure's identities, primary first.
    pub fn origins(&self, test_id: &str) -> Vec<FailureOrigin> {
        let o = |op: String, verdict: &str| FailureOrigin::new(test_id, op, verdict);
        match self {
            Self::Assert { name, diffs, .. } => assert_operators(name, diffs)
                .into_iter()
                .map(|op| o(op, "assert"))
                .collect(),
            Self::KnownBug { name, .. } => vec![known_bug_origin(test_id, name)],
            Self::Error { phase, .. } => vec![error_origin(test_id, phase)],
            Self::UnhookedTraffic { from, to, .. } => {
                vec![o(
                    format!("unhooked-traffic:{from}>{to}"),
                    "unhookedTraffic",
                )]
            }
            Self::NoQuiet { .. } => vec![o("no-quiet".to_owned(), "noQuiet")],
            Self::TimerStorm { .. } => vec![o("timer-storm".to_owned(), "timerStorm")],
            Self::UnhookedTime { node, .. } => {
                vec![o(format!("unhooked-time:{node}"), "unhookedTime")]
            }
            Self::WebgpuRefused { node, .. } => {
                vec![o(format!("webgpu-refused:{node}"), "webgpuRefused")]
            }
            Self::NodeFailed { node, .. } => vec![o(format!("node:{node}"), "nodeFailed")],
            Self::PendingAct { host, tag, .. } => {
                vec![o(format!("pending-act:{host}:{tag}"), "pendingAct")]
            }
            Self::SettleDidWork { node, .. } => {
                vec![o(format!("settle-did-work:{node}"), "settleDidWork")]
            }
            Self::UnknownRoute { .. } => vec![o("unknown-route".to_owned(), "unknownRoute")],
        }
    }

    /// The primary identity.
    pub fn origin(&self, test_id: &str) -> FailureOrigin {
        self.origins(test_id)
            .into_iter()
            .next()
            .expect("an identity")
    }

    /// The step it fired at, if any.
    pub fn step(&self) -> Option<usize> {
        match self {
            Self::Assert { step, .. }
            | Self::KnownBug { step, .. }
            | Self::Error { step, .. }
            | Self::UnhookedTraffic { step, .. }
            | Self::NoQuiet { step, .. }
            | Self::TimerStorm { step, .. }
            | Self::NodeFailed { step, .. }
            | Self::UnhookedTime { step, .. }
            | Self::WebgpuRefused { step, .. }
            | Self::SettleDidWork { step, .. } => *step,
            Self::PendingAct { step, .. } | Self::UnknownRoute { step, .. } => Some(*step),
        }
    }

    /// A one-line description.
    pub fn message(&self) -> String {
        let at = |step: Option<usize>| {
            step.map_or_else(
                || "at the start".to_owned(),
                |s| format!("at step {}", s + 1),
            )
        };
        match self {
            Self::Assert {
                step,
                phase,
                name,
                message,
                ..
            } => format!("{phase} assertion {name} failed {}: {message}", at(*step)),
            Self::KnownBug { step, name, .. } => format!("known bug {name} {}", at(*step)),
            Self::Error {
                step,
                phase,
                message,
                ..
            } => format!("{phase} error {}: {message}", at(*step)),
            Self::UnhookedTraffic {
                step,
                from,
                to,
                reason,
            } => format!("unhooked traffic {from}>{to} {}: {reason}", at(*step)),
            Self::NoQuiet { step, turns, .. } => {
                format!("no quiet after {turns} turns {}", at(*step))
            }
            Self::TimerStorm {
                step,
                firings,
                limit,
                ..
            } => format!("timer storm {firings} > {limit} {}", at(*step)),
            Self::NodeFailed {
                step, node, error, ..
            } => format!("node {node} failed {}: {error}", at(*step)),
            Self::PendingAct { step, host, tag } => {
                format!("pending act {tag} on {host} at step {}", step + 1)
            }
            Self::UnhookedTime { step, node, reason } => {
                format!("unhooked time on {node} {}: {reason}", at(*step))
            }
            Self::WebgpuRefused { step, node, reason } => {
                format!("WebGPU refused on {node} {}: {reason}", at(*step))
            }
            Self::SettleDidWork { step, node } => {
                format!("node {node} did work while observed {}", at(*step))
            }
            Self::UnknownRoute { step, action } => {
                format!(
                    "unknown route for {action} at step {}: {UNKNOWN_ROUTE_HINT}",
                    step + 1
                )
            }
        }
    }
}

/// A failure found in a system, shrunk.
#[derive(Clone, Debug)]
pub struct SystemFailure {
    pub seed: u64,
    pub run_index: usize,
    pub origin: FailureOrigin,
    pub kind: SystemFailureKind,
    pub steps: Vec<SystemStep>,
    pub replay_token: String,
    /// The trial as found, before shrinking.
    pub unshrunk_token: String,
    pub unshrunk_steps: usize,
    pub shrink_trials: usize,
}

impl SystemFailure {
    /// Deviations per stream in the shrunk case.
    pub fn deviations(&self) -> BTreeMap<String, usize> {
        let mut out = BTreeMap::new();
        for s in &self.steps {
            for st in &s.streams {
                *out.entry(st.stream.clone()).or_insert(0) += st.decisions.len();
            }
        }
        out
    }
}

/// A failing trial of an exploring batch, as found (unshrunk).
#[derive(Clone, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SystemOccurrence {
    pub origin: FailureOrigin,
    pub run_index: usize,
    pub seed: u64,
    pub step: Option<usize>,
    pub replay_token: String,
}

/// What an exploring system run found.
#[derive(Clone, Debug)]
pub struct SystemReport {
    pub runs_executed: usize,
    pub total_steps: usize,
    pub total_turns: usize,
    pub failure: Option<SystemFailure>,
    pub failures: Vec<SystemFailure>,
    pub failed_runs: usize,
    pub occurrences: Vec<SystemOccurrence>,
    pub masked: BTreeMap<Name, usize>,
    /// The issue tracking each masked bug, when its test gave one.
    pub masked_issues: BTreeMap<Name, String>,
    pub last_token: String,
    /// The batch stopped for its stop callback before it ran every trial.
    pub stopped_early: bool,
    /// A failure without `--keep-going` stopped the batch before it ran every planned trial.
    pub stopped_on_failure: bool,
    /// Collected labels over passing trials, in PBT table order.
    pub labels: Vec<LabelSummary>,
    /// Distinct dropped labels when the 256-key cap was reached.
    pub labels_dropped: usize,
    /// The dropped count is a lower bound (the hashed set filled).
    pub labels_dropped_at_least: bool,
    /// Declared cover results over passing trials.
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

/// One de-framed wire part produced by a fake-service delivery step, for static test export.
#[derive(Clone, Debug, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ExportServiceFrame {
    pub kind: &'static str,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub status: Option<u16>,
    #[serde(default, skip_serializing_if = "Headers::is_empty")]
    pub headers: Headers,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub body: Option<Body>,
}

/// Fake-service delivery details captured for a single step during export replay.
#[derive(Clone, Debug, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ExportServiceStep {
    pub service: String,
    /// The open call's engine id (llm#1).
    pub call: String,
    /// Zero-based position among open calls with the same service, method and path.
    pub occurrence: usize,
    pub method: String,
    pub path: String,
    pub part: crate::test::ReplyPart,
    pub frames: Vec<ExportServiceFrame>,
}

/// Export-ready metadata for one step of a replayed system trial.
#[derive(Clone, Debug, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SystemExportStep {
    pub index: usize,
    pub route: String,
    pub inner: Value,
    pub tag: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub reply: Option<Value>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub state: Option<Value>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub snapshot: Option<Value>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub service_step: Option<ExportServiceStep>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub switch_decisions: Vec<ReplayDecision>,
    #[serde(default, skip_serializing_if = "BTreeMap::is_empty")]
    pub platform_decisions: BTreeMap<String, Vec<ReplayDecision>>,
    #[serde(default, skip_serializing_if = "BTreeMap::is_empty")]
    pub runtime_decisions: BTreeMap<String, Vec<ReplayDecision>>,
    #[serde(default, skip_serializing_if = "BTreeMap::is_empty")]
    pub db_decisions: BTreeMap<String, Vec<ReplayDecision>>,
}

/// What one replayed trial did.
#[derive(Clone, Debug)]
pub struct SystemTrialReport {
    pub failure: Option<(FailureOrigin, SystemFailureKind)>,
    pub steps: Vec<SystemStep>,
    pub export_steps: Vec<SystemExportStep>,
    /// The test's state at boot.
    pub boot_state: Option<Value>,
    /// Labels the boot check collected.
    pub boot_labels: Vec<Label>,
    pub token: String,
    /// What the switch did with every message, and the trial's events, each entry stamped with
    /// its step: kept only by [replay_system_traced].
    pub trace: Vec<Value>,
    pub masked: BTreeMap<Name, usize>,
    /// The issue tracking each masked bug, when its test gave one.
    pub masked_issues: BTreeMap<Name, String>,
    /// The step a masked known bug ended; None if none did, or if it fired at boot.
    pub masked_step: Option<usize>,
    pub turns: usize,
}

type Payload = (SystemFailureKind, Vec<SystemStep>);

/// Explores sys with the test behind the driver: up to rc.runs trials; the first failure is
/// shrunk (with [SystemRunConfig::keep_going], every distinct failure is shrunk).
pub fn explore_system<'a>(
    sys: &'a SystemConfig,
    rc: &'a SystemRunConfig<'a>,
) -> SystemRun<'a, SystemReport> {
    SystemRun::new(sys.routes(), async move |port| {
        explore(&port, sys, rc).await
    })
}

/// Replays the trial token records.
pub fn replay_system<'a>(
    sys: &'a SystemConfig,
    rc: &'a SystemRunConfig<'a>,
    token: &str,
) -> Result<SystemRun<'a, SystemTrialReport>, TokenDecodeError> {
    replay_with(sys, rc, token, Capture::from(true))
}

/// Replays the trial token records, keeping the switch's trace too.
pub fn replay_system_traced<'a>(
    sys: &'a SystemConfig,
    rc: &'a SystemRunConfig<'a>,
    token: &str,
) -> Result<SystemRun<'a, SystemTrialReport>, TokenDecodeError> {
    replay_with(
        sys,
        rc,
        token,
        Capture {
            export: true,
            trace: true,
        },
    )
}

fn replay_with<'a>(
    sys: &'a SystemConfig,
    rc: &'a SystemRunConfig<'a>,
    token: &str,
    capture: Capture,
) -> Result<SystemRun<'a, SystemTrialReport>, TokenDecodeError> {
    let (seed, tape) = stateful(token)?;
    Ok(SystemRun::new(sys.routes(), async move |port| {
        let out = replay_trial(&port, sys, rc, seed, &tape, None, capture).await;
        SystemTrialReport {
            failure: out.failure.map(|k| (k.origin(&rc.test_id), k)),
            token: encode_token(seed, &Tape::Stateful(out.tape)),
            steps: out.steps,
            export_steps: out.export_steps,
            boot_state: out.boot_state,
            boot_labels: out.boot_labels,
            trace: out.trace,
            masked: out.masked,
            masked_issues: out.masked_issues,
            masked_step: out.masked_step,
            turns: out.turns,
        }
    }))
}

/// Replays the trial token records and, if it fails, shrinks it.
pub fn shrink_system<'a>(
    sys: &'a SystemConfig,
    rc: &'a SystemRunConfig<'a>,
    token: &str,
) -> Result<SystemRun<'a, Option<SystemFailure>>, TokenDecodeError> {
    let (seed, tape) = stateful(token)?;
    Ok(SystemRun::new(sys.routes(), async move |port| {
        let out = replay_trial(&port, sys, rc, seed, &tape, None, false).await;
        out.failure.as_ref()?;
        let unshrunk_token = encode_stateful(seed, &out.tape);
        Some(shrunk(&port, sys, rc, seed, 0, out, unshrunk_token).await)
    }))
}

/// A replay of a token as given (`--replay` or `--shrink`), or a shrink candidate, whose
/// steps were cut and so may offer fewer choices than their frames recorded.
fn replay_source(tape: &StatefulTape, explicit: bool) -> Source<'_> {
    if explicit {
        Source::Replay { tape }
    } else {
        Source::Candidate { tape }
    }
}

async fn replay_trial(
    port: &SysPort,
    sys: &SystemConfig,
    rc: &SystemRunConfig<'_>,
    seed: u64,
    tape: &StatefulTape,
    target: Option<&FailureOrigin>,
    capture: impl Into<Capture>,
) -> TrialOut {
    let capture: Capture = capture.into();
    let explicit = target.is_none();
    let out = run_trial(port, sys, rc, seed, replay_source(tape, explicit), capture).await;
    if out.unmatched.is_empty() {
        return out;
    }
    if let (Some(target), Some(k)) = (target, &out.failure) {
        if &k.origin(&rc.test_id) == target {
            return out;
        }
    }
    let mut by_index = tape.clone();
    let mut flagged: BTreeMap<usize, usize> = BTreeMap::new();
    for (i, step, ds) in &out.unmatched {
        let Some(frame) = by_index.steps.get_mut(*i) else {
            continue;
        };
        let list: Vec<ReplayDecision> = frame
            .stream("switch")
            .iter()
            .map(|d| {
                if ds.contains(d) {
                    ReplayDecision {
                        among: None,
                        nth: None,
                        ..d.clone()
                    }
                } else {
                    d.clone()
                }
            })
            .collect();
        frame.set_stream("switch", list);
        flagged.insert(*step, ds.len());
    }
    let mut again = run_trial(
        port,
        sys,
        rc,
        seed,
        replay_source(&by_index, explicit),
        capture,
    )
    .await;
    for (i, n) in flagged {
        if let Some(s) = again.steps.get_mut(i) {
            s.fallbacks = n;
        }
    }
    again
}

fn stateful(token: &str) -> Result<(u64, StatefulTape), TokenDecodeError> {
    let decoded = decode_token(token)?;
    match decoded.tape {
        Tape::Stateful(t) => Ok((decoded.seed, t)),
        Tape::Plain(_) => Err(TokenDecodeError(
            "a system needs a stateful token".to_owned(),
        )),
    }
}

async fn explore(port: &SysPort, sys: &SystemConfig, rc: &SystemRunConfig<'_>) -> SystemReport {
    if let Err(e) = sys.validate() {
        panic!("invalid system: {e}");
    }
    let mut batch = SystemBatch::new(rc);
    loop {
        if batch.should_stop() {
            break;
        }
        let Some(run) = batch.next_run() else {
            break;
        };
        let trial = batch_trial(port, sys, rc, run, batch.points()).await;
        batch.commit(trial);
    }
    conclude(port, sys, rc, &batch).await
}

/// The choice points the earlier trials of a batch made, by stream and action tag.
#[derive(Clone, Debug, Default, PartialEq, Eq)]
pub struct BatchPoints(StepPoints);

/// One trial of an exploring batch, run on its own by [explore_system_trial].
#[derive(Clone)]
pub struct BatchTrial {
    run: usize,
    seed: u64,
    carried: BatchPoints,
    out: TrialOut,
}

impl BatchTrial {
    pub const fn run(&self) -> usize {
        self.run
    }

    pub const fn failed(&self) -> bool {
        self.out.failure.is_some()
    }

    pub fn token(&self) -> String {
        encode_stateful(self.seed, &self.out.tape)
    }
}

/// An exploring batch, its trials taken in order.
#[derive(Clone)]
pub struct SystemBatch {
    runs: usize,
    next: usize,
    keep_going: bool,
    schedule: ScheduleSpec,
    points: BatchPoints,
    report: SystemReport,
    found: Vec<BatchTrial>,
    /// A pending pass supplies the final token; after a failure, the latest occurrence supplies
    /// it. Either way a batch ended by a stop mask, a failure or the stop callback still reports
    /// the trial that ran.
    last_pass: Option<(u64, StatefulTape)>,
    stopped: bool,
    test_id: String,
    should_stop: Option<StopCallback>,
    progress: Option<ProgressCallback>,
    labels: LabelAggregate,
    coverage: CoverageTracker,
    actions: ActionTally,
}

impl SystemBatch {
    pub fn new(rc: &SystemRunConfig<'_>) -> Self {
        let runs = rc.runs.max(1);
        let requirements = rc.cover.clone();
        let coverage = CoverageTracker::new(requirements.clone());
        let mut labels = LabelAggregate::new();
        labels.pre_register(&requirements);
        Self {
            runs,
            next: 0,
            keep_going: rc.keep_going,
            schedule: rc.schedule.clone(),
            points: BatchPoints::default(),
            report: SystemReport {
                runs_executed: 0,
                total_steps: 0,
                total_turns: 0,
                failure: None,
                failures: Vec::new(),
                failed_runs: 0,
                occurrences: Vec::new(),
                masked: BTreeMap::new(),
                masked_issues: BTreeMap::new(),
                last_token: String::new(),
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
            },
            found: Vec::new(),
            last_pass: None,
            stopped: false,
            test_id: rc.test_id.clone(),
            should_stop: rc.should_stop.clone(),
            progress: rc.progress.clone(),
            labels,
            coverage,
            actions: ActionTally::new(),
        }
    }

    pub const fn runs(&self) -> usize {
        self.runs
    }

    pub const fn taken(&self) -> usize {
        self.report.runs_executed
    }

    pub fn next_run(&self) -> Option<usize> {
        if self.stopped || (!self.keep_going && !self.found.is_empty()) || self.next >= self.runs {
            None
        } else {
            Some(self.next)
        }
    }

    /// Whether the stop callback says to start no more trials.
    pub fn should_stop(&self) -> bool {
        self.should_stop.as_ref().is_some_and(StopCallback::reached)
    }

    /// Whether the stop callback ended the batch before its last trial (rather than a failure).
    pub fn stopped_early(&self) -> bool {
        let failure_stop = !self.keep_going && !self.found.is_empty();
        self.next < self.runs && !self.stopped && !failure_stop && self.should_stop()
    }

    /// Whether a failure without `--keep-going` stopped the batch before its last trial.
    pub fn stopped_on_failure(&self) -> bool {
        !self.keep_going
            && !self.found.is_empty()
            && self.report.runs_executed > 0
            && self.report.runs_executed < self.runs
    }

    pub fn points(&self) -> BatchPoints {
        self.points.clone()
    }

    pub const fn keeps_going(&self) -> bool {
        self.keep_going
    }

    pub fn takes(&self, trial: &BatchTrial) -> bool {
        self.next_run() == Some(trial.run) && trial.carried == self.points
    }

    pub fn takes_run(&self, run: usize, carried: &BatchPoints) -> bool {
        self.next_run() == Some(run) && *carried == self.points
    }

    pub fn commit(&mut self, trial: BatchTrial) {
        assert!(self.takes(&trial), "trial {} is not the next", trial.run);
        let out = &trial.out;
        self.actions.commit_trial(&out.actions);
        for ((stream, tag), n) in &out.points {
            let pct = matches!(
                self.schedule.for_stream(stream),
                StreamStrategy::Strategy(s) if s.kind == ScheduleKind::Pct
            );
            if pct && *n > PCT_POINTS_FLOOR {
                let most = self
                    .points
                    .0
                    .entry((stream.clone(), tag.clone()))
                    .or_insert(0);
                *most = (*most).max(*n);
            }
        }
        let r = &mut self.report;
        r.runs_executed += 1;
        r.total_steps += out.steps.len();
        r.total_turns += out.turns;
        for (bug, n) in &out.masked {
            *r.masked.entry(bug.clone()).or_insert(0) += n;
        }
        for (bug, issue) in &out.masked_issues {
            r.masked_issues
                .entry(bug.clone())
                .or_insert_with(|| issue.clone());
        }
        if out.failure.is_none() {
            self.labels.commit_trial(
                trial.seed,
                trial.run,
                0,
                out.tape.header,
                &out.tape.steps,
                &out.check_points,
            );
        }
        self.next += 1;
        if out.stop_batch {
            self.stopped = true;
        }
        if let Some(kind) = &out.failure {
            self.last_pass = None;
            let origin = kind.origin(&self.test_id);
            r.failed_runs += 1;
            r.occurrences.push(SystemOccurrence {
                origin: origin.clone(),
                run_index: trial.run,
                seed: trial.seed,
                step: kind.step(),
                replay_token: trial.token(),
            });
            let seen = self.found.iter().any(|t| {
                t.out
                    .failure
                    .as_ref()
                    .is_some_and(|k| k.origin(&self.test_id) == origin)
            });
            if !seen {
                self.found.push(trial);
            }
        } else {
            self.last_pass = Some((trial.seed, trial.out.tape));
        }
        if let Some(progress) = &self.progress {
            progress.report(BatchProgress {
                runs: self.report.runs_executed,
                total: self.runs,
                failures: self.report.failed_runs,
            });
        }
    }
}

/// Runs trial run of the batch rc explores, from carried, on hosts of its own.
pub fn explore_system_trial<'a>(
    sys: &'a SystemConfig,
    rc: &'a SystemRunConfig<'a>,
    run: usize,
    carried: BatchPoints,
) -> SystemRun<'a, BatchTrial> {
    if let Err(e) = sys.validate() {
        panic!("invalid system: {e}");
    }
    SystemRun::new(sys.routes(), async move |port| {
        batch_trial(&port, sys, rc, run, carried).await
    })
}

/// The report of a batch whose trials are all taken.
pub fn finish_system_batch<'a>(
    sys: &'a SystemConfig,
    rc: &'a SystemRunConfig<'a>,
    batch: &'a SystemBatch,
) -> SystemRun<'a, SystemReport> {
    if let Err(e) = sys.validate() {
        panic!("invalid system: {e}");
    }
    assert!(
        batch.next_run().is_none() || batch.should_stop(),
        "the batch still has trial {:?} to take",
        batch.next_run()
    );
    SystemRun::new(sys.routes(), async move |port| {
        conclude(&port, sys, rc, batch).await
    })
}

async fn batch_trial(
    port: &SysPort,
    sys: &SystemConfig,
    rc: &SystemRunConfig<'_>,
    run: usize,
    carried: BatchPoints,
) -> BatchTrial {
    let seed = if rc.runs == 1 {
        rc.seed
    } else {
        crate::guided::run_seed(rc.seed, run)
    };
    let out = run_trial(
        port,
        sys,
        rc,
        seed,
        Source::Explore {
            rng: SplitMix64::new(seed),
            max_steps: rc.max_steps,
            points: carried.0.clone(),
        },
        false,
    )
    .await;
    BatchTrial {
        run,
        seed,
        carried,
        out,
    }
}

async fn conclude(
    port: &SysPort,
    _sys: &SystemConfig,
    rc: &SystemRunConfig<'_>,
    batch: &SystemBatch,
) -> SystemReport {
    let mut report = batch.report.clone();
    report.stopped_early = batch.stopped_early();
    report.stopped_on_failure = batch.stopped_on_failure();
    if let Some((seed, tape)) = &batch.last_pass {
        report.last_token = encode_stateful(*seed, tape);
    } else if let Some(last) = report.occurrences.last() {
        report.last_token.clone_from(&last.replay_token);
    }
    let coverage = if report.stopped_on_failure {
        batch.coverage.finalize_skipped(&batch.labels)
    } else {
        batch.coverage.finalize(&batch.labels)
    };
    report.labels = batch.labels.summaries();
    report.labels_dropped = batch.labels.labels_dropped();
    report.labels_dropped_at_least = batch.labels.labels_dropped_at_least();
    report.coverage = coverage.results;
    report.coverage_verdict = coverage.verdict;
    report.coverage_message = coverage.message;
    report.coverage_replay_token = coverage.replay_token;
    report.actions = batch.actions.summaries();
    report.actions_dropped = batch.actions.dropped();
    report.actions_dropped_at_least = batch.actions.dropped_at_least();
    report.actions_dropped_tags = batch.actions.dropped_tags().clone();
    if !batch.found.is_empty() {
        for t in &batch.found {
            let occurrence = report
                .occurrences
                .iter()
                .find(|o| o.run_index == t.run)
                .expect("a failing trial has an occurrence");
            let f = shrunk(
                port,
                _sys,
                rc,
                t.seed,
                t.run,
                t.out.clone(),
                occurrence.replay_token.clone(),
            )
            .await;
            report.failures.push(f);
        }
        report.failure = report.failures.first().cloned();
    }
    report
}

/// Whether a failure is a replay stopping on a token that no longer fits, rather than
/// a failure the token recorded.
fn stale_failure(kind: &SystemFailureKind) -> bool {
    matches!(
        kind,
        SystemFailureKind::Error { phase, message, .. }
            if crate::tape_walk::is_stale_token(phase, message)
    )
}

async fn shrunk(
    port: &SysPort,
    sys: &SystemConfig,
    rc: &SystemRunConfig<'_>,
    seed: u64,
    run_index: usize,
    found: TrialOut,
    unshrunk_token: String,
) -> SystemFailure {
    let kind = found.failure.expect("a failing trial");
    let origin = kind.origin(&rc.test_id);
    let unshrunk_steps = found.steps.len();
    if stale_failure(&kind) {
        // A stale token has no recorded failure to shrink: every candidate is non-failing by
        // construction. Keep the stale failure, spend no trials, and return the recorded tape
        // so its token is stale on replay again.
        return SystemFailure {
            seed,
            run_index,
            origin,
            kind,
            steps: found.steps,
            replay_token: unshrunk_token.clone(),
            unshrunk_token,
            unshrunk_steps,
            shrink_trials: 0,
        };
    }
    let (tape, (kind, steps), trials) = shrink_trial(
        port,
        sys,
        rc,
        seed,
        &origin,
        found.tape,
        (kind, found.steps),
    )
    .await;
    SystemFailure {
        seed,
        run_index,
        origin,
        kind,
        steps,
        replay_token: encode_token(seed, &Tape::Stateful(tape)),
        unshrunk_token,
        unshrunk_steps,
        shrink_trials: trials,
    }
}

async fn candidate(
    port: &SysPort,
    sys: &SystemConfig,
    rc: &SystemRunConfig<'_>,
    seed: u64,
    target: &FailureOrigin,
    tape: &StatefulTape,
) -> CandidateOutcome<StatefulTape, Payload> {
    let out = replay_trial(port, sys, rc, seed, tape, Some(target), false).await;
    match out.failure {
        None => CandidateOutcome::NonFailing {
            effective_tape: out.tape,
        },
        Some(k) => {
            // The candidate's primary identity only, as in guided shrinking.
            CandidateOutcome::Failed {
                origin: k.origin(&rc.test_id),
                effective_tape: out.tape,
                value: (k, out.steps),
            }
        }
    }
}

async fn shrink_trial(
    port: &SysPort,
    sys: &SystemConfig,
    rc: &SystemRunConfig<'_>,
    seed: u64,
    target: &FailureOrigin,
    tape: StatefulTape,
    value: Payload,
) -> (StatefulTape, Payload, usize) {
    let same = async |cand: &StatefulTape| match candidate(port, sys, rc, seed, target, cand).await
    {
        CandidateOutcome::Failed {
            origin,
            effective_tape,
            value,
        } if &origin == target => Some((effective_tape, value)),
        _ => None,
    };
    let (tape, value, coarse) = shrink_steps_coarse(
        tape,
        value,
        rc.shrink,
        |v: &Payload| v.1.iter().map(|s| s.tag.clone()).collect(),
        same,
    )
    .await;
    let rest = ShrinkConfig {
        max_trials: rc.shrink.max_trials.saturating_sub(coarse),
        ..rc.shrink
    };
    let primary = crate::shrink::shrink_stateful_async(
        tape,
        value,
        target,
        rest,
        async |cand: &StatefulTape| candidate(port, sys, rc, seed, target, cand).await,
    )
    .await;
    let mut trials = coarse + primary.trials;
    let (mut tape, mut value) = (primary.best_tape, primary.best_value);
    'windows: loop {
        let len = tape.steps.len();
        for size in (2..len).rev() {
            for start in 0..=len - size {
                if trials >= rc.shrink.max_trials {
                    break 'windows;
                }
                let mut cand = tape.clone();
                cand.steps.drain(start..start + size);
                trials += 1;
                if let CandidateOutcome::Failed {
                    origin,
                    effective_tape,
                    value: v,
                } = candidate(port, sys, rc, seed, target, &cand).await
                {
                    if &origin == target && effective_tape.steps.len() < len {
                        tape = effective_tape;
                        value = v;
                        continue 'windows;
                    }
                }
            }
        }
        break;
    }
    if rc.shrink.max_trials == 0 {
        return (tape, value, trials);
    }
    let budget = rc.shrink.max_trials.saturating_sub(trials);
    let (tape, value, more) =
        shrink_streams(
            tape,
            value,
            budget,
            async |cand: &StatefulTape| match candidate(port, sys, rc, seed, target, cand).await {
                CandidateOutcome::Failed {
                    origin,
                    effective_tape,
                    value,
                } if &origin == target => Some((effective_tape, value)),
                _ => None,
            },
        )
        .await;
    trials += more;
    (tape, value, trials)
}

/// Steps a failing tape needs at least for the coarse step passes.
const COARSE_MIN_STEPS: usize = 6;

/// Coarse step deletion, before the per-step search.
pub(crate) async fn shrink_steps_coarse<T>(
    mut best: StatefulTape,
    mut value: T,
    cfg: ShrinkConfig,
    tags: impl Fn(&T) -> Vec<String>,
    mut run: impl AsyncFnMut(&StatefulTape) -> Option<(StatefulTape, T)>,
) -> (StatefulTape, T, usize) {
    let (mut trials, mut stalls) = (0usize, 0usize);
    let budget_ok =
        |trials: usize, stalls: usize| trials < cfg.max_trials && stalls < cfg.max_stalls;
    macro_rules! attempt {
        ($cand:expr) => {{
            trials += 1;
            match run(&$cand).await {
                Some((t, v)) if t.steps.len() < best.steps.len() => {
                    best = t;
                    value = v;
                    stalls = 0;
                    true
                }
                _ => {
                    stalls += 1;
                    false
                }
            }
        }};
    }
    let order = {
        let tags = tags(&value);
        let mut counts: Vec<(String, usize)> = Vec::new();
        for t in &tags {
            match counts.iter_mut().find(|(c, _)| c == t) {
                Some((_, n)) => *n += 1,
                None => counts.push((t.clone(), 1)),
            }
        }
        if tags.len() != best.steps.len() || counts.len() < 2 {
            Vec::new()
        } else {
            counts.sort_by_key(|c| std::cmp::Reverse(c.1));
            counts
                .into_iter()
                .filter(|(_, n)| *n >= 2)
                .map(|(t, _)| t)
                .collect()
        }
    };
    for tag in order {
        if best.steps.len() < COARSE_MIN_STEPS || !budget_ok(trials, stalls) {
            break;
        }
        let now = tags(&value);
        if now.len() != best.steps.len() || now.iter().filter(|t| **t == tag).count() < 2 {
            continue;
        }
        let mut cand = best.clone();
        cand.steps = best
            .steps
            .iter()
            .zip(&now)
            .filter(|(_, t)| **t != tag)
            .map(|(f, _)| f.clone())
            .collect();
        if cand.steps.is_empty() {
            continue;
        }
        attempt!(cand);
    }
    let mut n = 2usize;
    while best.steps.len() >= COARSE_MIN_STEPS && budget_ok(trials, stalls) {
        let len = best.steps.len();
        let size = len.div_ceil(n.min(len));
        if size < 2 {
            break;
        }
        let mut dropped = false;
        let mut start = 0;
        while start < len && budget_ok(trials, stalls) {
            let end = (start + size).min(len);
            if end - start >= 2 {
                let mut cand = best.clone();
                cand.steps.drain(start..end);
                if attempt!(cand) {
                    dropped = true;
                    break;
                }
            }
            start = end;
        }
        if dropped {
            n = (n - 1).max(2);
        } else if size <= 2 {
            break;
        } else {
            n *= 2;
        }
    }
    (best, value, trials)
}

fn stream_names(tape: &StatefulTape) -> Vec<String> {
    let mut names: Vec<String> = tape
        .steps
        .iter()
        .flat_map(|f| f.streams.iter().map(|s| s.stream.clone()))
        .collect();
    names.sort_by(|a, b| crate::tape::stream_order(a, b));
    names.dedup();
    names
}

/// Shrinks a failing tape's decision streams (its actions stay).
pub async fn shrink_streams<T>(
    mut best: StatefulTape,
    mut value: T,
    max_trials: usize,
    mut run: impl AsyncFnMut(&StatefulTape) -> Option<(StatefulTape, T)>,
) -> (StatefulTape, T, usize) {
    let mut trials = 0usize;
    if stream_names(&best).len() >= 2 && trials < max_trials {
        let mut cand = best.clone();
        for f in &mut cand.steps {
            f.streams.clear();
        }
        trials += 1;
        if let Some((t, v)) = run(&cand).await {
            best = t;
            value = v;
        }
    }
    for name in stream_names(&best) {
        if trials >= max_trials {
            break;
        }
        let mut cand = best.clone();
        for f in &mut cand.steps {
            f.set_stream(&name, Vec::new());
        }
        if cand == best {
            continue;
        }
        trials += 1;
        if let Some((t, v)) = run(&cand).await {
            best = t;
            value = v;
        }
    }
    let mut phase3_max_at: std::collections::HashMap<(usize, String), Horizon> =
        std::collections::HashMap::new();
    // Run Phases 1-3 across every stream level before spending leftover budget on Phase 4 tail
    // probes (> MAX_SINGLE_POINTS), so one long stream cannot starve later stream levels.
    let mut tail_round = false;
    'rounds: loop {
        let mut level = 0u8;
        while level <= crate::tape::MAX_STREAM_LEVEL {
            let layout: Vec<(usize, String)> = best
                .steps
                .iter()
                .enumerate()
                .flat_map(|(i, f)| {
                    f.streams
                        .iter()
                        .filter(|s| stream_level(&s.stream) == level)
                        .map(move |s| (i, s.stream.clone()))
                })
                .collect();
            if layout.is_empty() || trials >= max_trials {
                level += 1;
                continue;
            }
            let lists: Vec<Vec<ReplayDecision>> = layout
                .iter()
                .map(|(i, s)| best.steps[*i].stream(s).to_vec())
                .collect();
            let pass = if tail_round {
                let horizons: Vec<Horizon> = layout
                    .iter()
                    .map(|(i, s)| {
                        let list = best.steps[*i].stream(s);
                        let stored = phase3_max_at
                            .get(&(*i, s.clone()))
                            .copied()
                            .unwrap_or_default();
                        Horizon {
                            len: list.len(),
                            pre_polish_max: stored.for_list(list),
                            post_polish_max: list.iter().map(|d| d.at).max().unwrap_or(0),
                        }
                    })
                    .collect();
                if !lists.iter().any(|l| l.len() > 1) {
                    level += 1;
                    continue;
                }
                ShrinkPass::TailOnly(horizons)
            } else {
                let carried = (!phase3_max_at.is_empty()).then(|| {
                    layout
                        .iter()
                        .map(|(i, s)| {
                            phase3_max_at
                                .get(&(*i, s.clone()))
                                .copied()
                                .unwrap_or_default()
                        })
                        .collect()
                });
                ShrinkPass::Main(carried)
            };
            let read = |t: &StatefulTape| -> Vec<Vec<ReplayDecision>> {
                layout
                    .iter()
                    .map(|(i, s)| {
                        t.steps
                            .get(*i)
                            .map_or_else(Vec::new, |f| f.stream(s).to_vec())
                    })
                    .collect()
            };
            let mut truncated = false;
            let (_, spent, horizons) = shrink_lists_pass(
                lists,
                max_trials - trials,
                pass,
                async |cand: &[Vec<ReplayDecision>]| {
                    if truncated {
                        return ListResult::Rejected;
                    }
                    let mut t = best.clone();
                    for ((i, s), l) in layout.iter().zip(cand) {
                        if let Some(f) = t.steps.get_mut(*i) {
                            f.set_stream(s, l.clone());
                        }
                    }
                    let Some((eff, v)) = run(&t).await else {
                        return ListResult::Rejected;
                    };
                    truncated = eff.steps.len() < best.steps.len();
                    let lists = read(&eff);
                    best = eff;
                    value = v;
                    if truncated {
                        ListResult::LayoutChanged(lists)
                    } else {
                        ListResult::Accepted(lists)
                    }
                },
            )
            .await;
            trials += spent;
            if !tail_round {
                if let Some(h) = horizons {
                    for ((i, s), entry) in layout.iter().zip(h) {
                        phase3_max_at.insert((*i, s.clone()), entry);
                    }
                }
            }
            if truncated {
                phase3_max_at.retain(|&(i, _), _| i < best.steps.len());
                if tail_round {
                    // A tail probe truncated the tape: let all levels re-run their cheap passes.
                    phase3_max_at.clear();
                    tail_round = false;
                    continue 'rounds;
                }
            } else {
                level += 1;
            }
        }
        if tail_round || trials >= max_trials {
            break 'rounds;
        }
        tail_round = true;
    }
    (best, value, trials)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::system::message::{Message, MessageKind};
    use crate::system::run::{SystemAnswer, SystemReply};
    use crate::test::ChoiceWire;
    use serde_json::json;
    use tear_protocol::{DriverReply, DriverReplyOutcome, FailureWire};

    #[derive(Default)]
    struct FakeSystem {
        bug_planted: bool,
        known_check: bool,
        a_flag: bool,
        b_flag: bool,
        a_sent: bool,
        sends: u32,
        closed: bool,
    }

    fn quiet_driver() -> SystemReply {
        Ok(SystemAnswer::Driver(DriverReply {
            id: 0,
            outcome: DriverReplyOutcome::Plain,
            state: None,
            labels: Vec::new(),
        }))
    }

    fn quiet_host() -> SystemReply {
        Ok(SystemAnswer::Host(HostReply::quiet()))
    }

    fn raw(value: Value) -> Box<serde_json::value::RawValue> {
        serde_json::value::to_raw_value(&value).unwrap()
    }

    /// The default act of these fake drivers: every drawn action goes to its route as a send.
    fn send_all(actions: &[Value], sends: &mut u32) -> SystemReply {
        let mut commands = Vec::new();
        for action in actions {
            let Some(route) = action.as_object().and_then(|o| o.keys().next()) else {
                continue;
            };
            *sends += 1;
            commands.push(json!({
                "send": {
                    "host": route,
                    "action": action[route],
                    "id": format!("{route}#{sends}"),
                }
            }));
        }
        Ok(SystemAnswer::Driver(DriverReply {
            id: 0,
            outcome: DriverReplyOutcome::Result(raw(json!({ "commands": commands }))),
            state: None,
            labels: Vec::new(),
        }))
    }

    impl SystemAdapter for FakeSystem {
        fn answer(&mut self, need: SystemNeed) -> SystemReply {
            match need {
                SystemNeed::Open { host, bug, .. } => {
                    self.bug_planted = bug.as_deref() == Some("drop");
                    if host == "a" {
                        self.a_flag = false;
                        self.a_sent = false;
                    } else {
                        self.b_flag = false;
                    }
                    quiet_host()
                }
                SystemNeed::Act { node, .. } => {
                    if node == "a" {
                        self.a_flag = true;
                        self.a_sent = true;
                        let mut reply = HostReply::quiet();
                        reply.result = Some(json!({ "ok": true }));
                        reply.out.push(Message {
                            seq: 0,
                            conn: "a/1".to_owned(),
                            from: "a".to_owned(),
                            to: "b".to_owned(),
                            kind: MessageKind::Request {
                                method: "POST".to_owned(),
                                url: "http://b.tear.test/x".to_owned(),
                                headers: Headers::new(),
                                body: None,
                                cf: false,
                            },
                        });
                        Ok(SystemAnswer::Host(reply))
                    } else {
                        let mut reply = HostReply::quiet();
                        reply.result = Some(json!({}));
                        Ok(SystemAnswer::Host(reply))
                    }
                }
                SystemNeed::Turn { item, .. } => {
                    if let TurnItem::Deliver(m) = item {
                        if m.to == "b" && !self.bug_planted {
                            self.b_flag = true;
                        }
                    }
                    quiet_host()
                }
                SystemNeed::Settle { node, .. } => {
                    let flag = if node == "a" {
                        self.a_flag
                    } else {
                        self.b_flag
                    };
                    let mut reply = HostReply::quiet();
                    reply.result = Some(json!({ "flag": flag }));
                    Ok(SystemAnswer::Host(reply))
                }
                SystemNeed::Close { .. } => {
                    self.closed = true;
                    quiet_host()
                }
                SystemNeed::DriverOpen { bug, .. } => {
                    self.bug_planted = bug.is_some();
                    Ok(SystemAnswer::Driver(DriverReply {
                        id: 0,
                        outcome: DriverReplyOutcome::Plain,
                        state: Some(raw(json!({ "open": true }))),
                        labels: Vec::new(),
                    }))
                }
                SystemNeed::DriverChoices { world } => {
                    let choices = if world.step == 1 && !self.a_sent {
                        vec![ChoiceWire::Exact {
                            weight: None,
                            action: raw(json!({ "a": { "kind": "go" } })),
                        }]
                    } else {
                        Vec::new()
                    };
                    Ok(SystemAnswer::Driver(DriverReply {
                        id: 0,
                        outcome: DriverReplyOutcome::Result(raw(json!({ "choices": choices }))),
                        state: None,
                        labels: Vec::new(),
                    }))
                }
                SystemNeed::DriverAct { actions, .. } => send_all(&actions, &mut self.sends),
                SystemNeed::DriverReply { .. } => quiet_driver(),
                SystemNeed::DriverCheck { world } => {
                    let a = world.snapshots.get("a").map(|v| v.get()).unwrap_or("");
                    let b = world.snapshots.get("b").map(|v| v.get()).unwrap_or("");
                    let flags_differ = a.contains("\"flag\":true") && b.contains("\"flag\":false");
                    if flags_differ {
                        let failure = FailureWire {
                            name: Some(if self.known_check {
                                "late".to_owned()
                            } else {
                                "flags-agree".to_owned()
                            }),
                            message: "true != false".to_owned(),
                            expected: Some(raw(json!({ "flag": true }))),
                            observed: Some(raw(json!({ "flag": false }))),
                            pattern: None,
                            known_bug: self.known_check,
                            issue: None,
                        };
                        Ok(SystemAnswer::Driver(DriverReply {
                            id: 0,
                            outcome: DriverReplyOutcome::Failed(tear_protocol::ReplyError {
                                kind: tear_protocol::ErrorKind::Assert,
                                message: "flags-agree: true != false".to_owned(),
                                stack: None,
                                failure: Some(failure),
                                phase: None,
                            }),
                            state: None,
                            labels: Vec::new(),
                        }))
                    } else {
                        quiet_driver()
                    }
                }
                SystemNeed::DriverClose => quiet_driver(),
                other => panic!("unexpected need {other:?}"),
            }
        }
    }

    fn sys() -> SystemConfig {
        SystemConfig::new([("a", vec!["a"]), ("b", vec!["b"])], Vec::<String>::new())
            .links(Links::default().allow("a", ["b"]))
    }

    fn rc() -> SystemRunConfig<'static> {
        SystemRunConfig {
            runs: 1,
            seed: 1,
            max_steps: 3,
            bug: Some("drop".to_owned()),
            shrink: ShrinkConfig {
                max_trials: 20,
                max_stalls: 10,
            },
            keep_going: false,
            ..SystemRunConfig::default()
        }
    }

    #[test]
    fn a_system_trial_finds_a_bug_with_a_fake_driver_and_hosts() {
        let mut hosts = FakeSystem::default();
        let report = drive_system(explore_system(&sys(), &rc()), &mut hosts);
        let failure = report.failure.expect("the planted bug is found");
        assert_eq!(failure.origin.operator, "assert:flags-agree@/flag");
        assert!(hosts.closed, "the hosts were closed");
        assert!(!failure.replay_token.is_empty());

        let mut replay = FakeSystem::default();
        let replayed = drive_system(
            replay_system(&sys(), &rc(), &failure.replay_token).expect("a token"),
            &mut replay,
        );
        assert_eq!(
            replayed.failure.map(|(o, _)| o),
            Some(failure.origin.clone())
        );
    }

    #[test]
    fn a_step_that_fails_its_check_keeps_the_snapshot_it_checked() {
        let sys = sys();
        let rc = rc();
        let mut stepper = SystemStepper::new(&sys, &rc, 1);
        let mut hosts = FakeSystem::default();
        let booted = loop {
            match stepper.next() {
                StepNext::Need(need) => stepper.report(hosts.answer(need)),
                StepNext::Booted(boot) => break boot,
                other => panic!("unexpected {other:?}"),
            }
        };
        assert!(booted.failure.is_none(), "{:?}", booted.failure);
        stepper.send(StepCommand::Step {
            choice: 0,
            frame: None,
        });
        let stepped = loop {
            match stepper.next() {
                StepNext::Need(need) => stepper.report(hosts.answer(need)),
                StepNext::Stepped(step) => break step,
                other => panic!("unexpected {other:?}"),
            }
        };
        let failure = stepped.failure.expect("the check fails");
        assert_eq!(failure.origin("test").operator, "assert:flags-agree@/flag");
        let snapshot = stepped
            .step
            .snapshot
            .expect("the failing step keeps a snapshot");
        assert_eq!(
            snapshot,
            json!({ "a": { "flag": true }, "b": { "flag": false } }),
            "the snapshot the failing check saw, not the boot's"
        );
    }

    #[test]
    fn a_stop_masked_batch_reports_the_last_trial_token() {
        let rc = SystemRunConfig {
            runs: 5,
            masks: Masks::Stop,
            ..rc()
        };
        let mut hosts = FakeSystem {
            known_check: true,
            ..FakeSystem::default()
        };
        let report = drive_system(explore_system(&sys(), &rc), &mut hosts);
        assert!(report.failure.is_none(), "{:?}", report.failure);
        assert_eq!(
            report.runs_executed, 1,
            "stop ends the batch at the masked trial"
        );
        assert_eq!(report.masked.get("late").copied(), Some(1));
        assert!(
            !report.last_token.is_empty(),
            "a stop masked trial that is neither last nor failing still reports a token"
        );

        let mut replay = FakeSystem {
            known_check: true,
            ..FakeSystem::default()
        };
        let replayed = drive_system(
            replay_system(&sys(), &rc, &report.last_token).expect("a token"),
            &mut replay,
        );
        assert!(replayed.failure.is_none(), "{:?}", replayed.failure);
        assert_eq!(replayed.masked.get("late").copied(), Some(1));
    }

    #[test]
    fn the_same_system_passes_fixed() {
        let mut hosts = FakeSystem::default();
        let report = drive_system(
            explore_system(&sys(), &SystemRunConfig { bug: None, ..rc() }),
            &mut hosts,
        );
        assert!(report.failure.is_none(), "{:?}", report.failure);
    }

    #[test]
    fn passing_system_batch_encodes_only_its_last_trial() {
        let sys = sys();
        let rc = SystemRunConfig {
            runs: 8,
            bug: None,
            ..rc()
        };
        let before = crate::tape::encode_count();
        let report = drive_system(explore_system(&sys, &rc), &mut FakeSystem::default());
        assert_eq!(report.runs_executed, 8);
        assert!(report.failure.is_none(), "{:?}", report.failure);
        assert_eq!(report.failed_runs, 0);
        assert_eq!(crate::tape::encode_count() - before, 1);
        let decoded = decode_token(&report.last_token).expect("a token");
        assert_eq!(decoded.seed, crate::guided::run_seed(rc.seed, 7));
        let final_trial = drive_system(
            explore_system_trial(&sys, &rc, 7, BatchPoints::default()),
            &mut FakeSystem::default(),
        );
        assert_eq!(final_trial.token(), report.last_token);
    }

    #[test]
    fn system_reuses_each_unshrunk_occurrence_token() {
        let sys = sys();
        let rc = SystemRunConfig {
            runs: 8,
            keep_going: true,
            shrink: ShrinkConfig {
                max_trials: 0,
                max_stalls: 10,
            },
            ..rc()
        };
        let before = crate::tape::encode_count();
        let report = drive_system(explore_system(&sys, &rc), &mut FakeSystem::default());
        assert_eq!(report.failed_runs, 8);
        assert_eq!(report.occurrences.len(), 8);
        assert_eq!(report.failures.len(), 1);
        assert_eq!(crate::tape::encode_count() - before, 9);
        for (run, occ) in report.occurrences.iter().enumerate() {
            let decoded = decode_token(&occ.replay_token).expect("a token");
            assert_eq!(decoded.seed, crate::guided::run_seed(rc.seed, run));
        }
        let failure = report.failure.expect("the failure");
        assert_eq!(failure.unshrunk_token, report.occurrences[0].replay_token);
        assert_eq!(report.last_token, report.occurrences[7].replay_token);
        assert_eq!(failure.replay_token, report.occurrences[0].replay_token);
        assert_eq!(failure.shrink_trials, 0);
    }

    #[test]
    fn system_last_token_tracks_the_last_commit_across_passes_and_failures() {
        let sys = sys();
        let rc = SystemRunConfig {
            runs: 2,
            keep_going: true,
            masks: Masks::Skip,
            ..rc()
        };

        for order in [[true, false], [false, true]] {
            let mut batch = SystemBatch::new(&rc);
            let mut final_token = String::new();

            for (run, known_check) in order.into_iter().enumerate() {
                let mut hosts = FakeSystem {
                    known_check,
                    ..FakeSystem::default()
                };
                let trial = drive_system(
                    explore_system_trial(&sys, &rc, run, batch.points()),
                    &mut hosts,
                );

                assert_eq!(trial.failed(), !known_check);
                final_token = trial.token();
                batch.commit(trial);
            }

            let report = drive_system(
                finish_system_batch(&sys, &rc, &batch),
                &mut FakeSystem::default(),
            );

            assert_eq!(report.runs_executed, 2);
            assert_eq!(report.failed_runs, 1);
            assert_eq!(report.occurrences.len(), 1);
            assert_eq!(report.last_token, final_token);

            if !order[1] {
                assert_eq!(
                    report.last_token,
                    report.occurrences.last().unwrap().replay_token
                );
            } else {
                assert_ne!(
                    report.last_token,
                    report.occurrences.last().unwrap().replay_token
                );
            }
        }
    }

    /// Fails the check on two paths once the app saw "late".
    #[derive(Default)]
    struct TwoPaths {
        late: bool,
        sends: u32,
    }

    impl SystemAdapter for TwoPaths {
        fn answer(&mut self, need: SystemNeed) -> SystemReply {
            match need {
                SystemNeed::Open { .. } | SystemNeed::Turn { .. } | SystemNeed::Close { .. } => {
                    quiet_host()
                }
                SystemNeed::Act { action, .. } => {
                    if action["kind"] == json!("late") {
                        self.late = true;
                    }
                    let mut r = HostReply::quiet();
                    r.result = Some(json!({}));
                    Ok(SystemAnswer::Host(r))
                }
                SystemNeed::Settle { .. } => {
                    let mut r = HostReply::quiet();
                    r.result = Some(json!({ "late": self.late }));
                    Ok(SystemAnswer::Host(r))
                }
                SystemNeed::DriverOpen { .. } => quiet_driver(),
                SystemNeed::DriverAct { actions, .. } => send_all(&actions, &mut self.sends),
                SystemNeed::DriverReply { .. } => quiet_driver(),
                SystemNeed::DriverChoices { .. } => Ok(SystemAnswer::Driver(DriverReply {
                    id: 0,
                    outcome: DriverReplyOutcome::Result(raw(json!({
                        "choices": [{ "action": { "app": { "kind": "late" } } }]
                    }))),
                    state: None,
                    labels: Vec::new(),
                })),
                SystemNeed::DriverCheck { .. } => {
                    if !self.late {
                        return quiet_driver();
                    }
                    let failure = FailureWire {
                        name: Some("late".to_owned()),
                        message: "1 != 0".to_owned(),
                        expected: Some(raw(json!({ "early": 0, "late": false }))),
                        observed: Some(raw(json!({ "early": 1, "late": true }))),
                        pattern: None,
                        known_bug: false,
                        issue: None,
                    };
                    Ok(SystemAnswer::Driver(DriverReply {
                        id: 0,
                        outcome: DriverReplyOutcome::Failed(tear_protocol::ReplyError {
                            kind: tear_protocol::ErrorKind::Assert,
                            message: "late: 1 != 0".to_owned(),
                            stack: None,
                            failure: Some(failure),
                            phase: None,
                        }),
                        state: None,
                        labels: Vec::new(),
                    }))
                }
                SystemNeed::DriverClose => quiet_driver(),
                other => panic!("unexpected need {other:?}"),
            }
        }
    }

    #[derive(Default)]
    struct BadChoices {
        invalid: bool,
        throw: bool,
        sends: u32,
    }

    impl SystemAdapter for BadChoices {
        fn answer(&mut self, need: SystemNeed) -> SystemReply {
            match need {
                SystemNeed::Open { .. } | SystemNeed::Turn { .. } | SystemNeed::Close { .. } => {
                    quiet_host()
                }
                SystemNeed::Act { .. } | SystemNeed::Settle { .. } => {
                    let mut r = HostReply::quiet();
                    r.result = Some(json!({}));
                    Ok(SystemAnswer::Host(r))
                }
                SystemNeed::DriverOpen { .. }
                | SystemNeed::DriverCheck { .. }
                | SystemNeed::DriverClose => quiet_driver(),
                SystemNeed::DriverAct { actions, .. } => send_all(&actions, &mut self.sends),
                SystemNeed::DriverReply { .. } => quiet_driver(),
                SystemNeed::DriverChoices { .. } => {
                    if self.throw {
                        return Ok(SystemAnswer::Driver(DriverReply {
                            id: 0,
                            outcome: DriverReplyOutcome::Failed(tear_protocol::ReplyError {
                                kind: tear_protocol::ErrorKind::Assert,
                                message: "choices broke".to_owned(),
                                stack: None,
                                failure: Some(FailureWire {
                                    message: "choices broke".to_owned(),
                                    ..FailureWire::default()
                                }),
                                phase: None,
                            }),
                            state: None,
                            labels: Vec::new(),
                        }));
                    }
                    let choices = if self.invalid {
                        json!([{ "name": "bad", "gen": { "kind": "nope" } }])
                    } else {
                        json!([])
                    };
                    Ok(SystemAnswer::Driver(DriverReply {
                        id: 0,
                        outcome: DriverReplyOutcome::Result(raw(json!({ "choices": choices }))),
                        state: None,
                        labels: Vec::new(),
                    }))
                }
                other => panic!("unexpected need {other:?}"),
            }
        }
    }

    /// Offers a choice whose shape is not a route: a custom `act` does not decide routing.
    #[derive(Default)]
    struct BadRoute {
        sends: u32,
    }

    impl SystemAdapter for BadRoute {
        fn answer(&mut self, need: SystemNeed) -> SystemReply {
            match need {
                SystemNeed::Open { .. }
                | SystemNeed::Act { .. }
                | SystemNeed::Turn { .. }
                | SystemNeed::Close { .. } => quiet_host(),
                SystemNeed::Settle { .. } => {
                    let mut r = HostReply::quiet();
                    r.result = Some(json!({}));
                    Ok(SystemAnswer::Host(r))
                }
                SystemNeed::DriverOpen { .. }
                | SystemNeed::DriverReply { .. }
                | SystemNeed::DriverCheck { .. }
                | SystemNeed::DriverClose => quiet_driver(),
                SystemNeed::DriverChoices { .. } => Ok(SystemAnswer::Driver(DriverReply {
                    id: 0,
                    outcome: DriverReplyOutcome::Result(raw(json!({
                        "choices": [{ "action": { "tag": "client", "action": { "kind": "go" } } }]
                    }))),
                    state: None,
                    labels: Vec::new(),
                })),
                SystemNeed::DriverAct { actions, .. } => send_all(&actions, &mut self.sends),
                other => panic!("unexpected need {other:?}"),
            }
        }
    }

    /// Fails an act with a non-JSON state, the way the driver reports it.
    #[derive(Default)]
    struct StatePhase;

    impl SystemAdapter for StatePhase {
        fn answer(&mut self, need: SystemNeed) -> SystemReply {
            match need {
                SystemNeed::DriverOpen { .. }
                | SystemNeed::DriverReply { .. }
                | SystemNeed::DriverCheck { .. }
                | SystemNeed::DriverClose => quiet_driver(),
                SystemNeed::Open { .. }
                | SystemNeed::Act { .. }
                | SystemNeed::Turn { .. }
                | SystemNeed::Close { .. } => quiet_host(),
                SystemNeed::Settle { .. } => {
                    let mut r = HostReply::quiet();
                    r.result = Some(json!({}));
                    Ok(SystemAnswer::Host(r))
                }
                SystemNeed::DriverChoices { world } => {
                    let choices = if world.step == 1 {
                        vec![json!({ "action": { "app": { "kind": "go" } } })]
                    } else {
                        Vec::new()
                    };
                    Ok(SystemAnswer::Driver(DriverReply {
                        id: 0,
                        outcome: DriverReplyOutcome::Result(raw(json!({ "choices": choices }))),
                        state: None,
                        labels: Vec::new(),
                    }))
                }
                SystemNeed::DriverAct { .. } => Ok(SystemAnswer::Driver(DriverReply {
                    id: 0,
                    outcome: DriverReplyOutcome::Failed(tear_protocol::ReplyError {
                        kind: tear_protocol::ErrorKind::Defect,
                        message: "state.n is a bigint; convert it first".to_owned(),
                        stack: None,
                        phase: Some("state".to_owned()),
                        failure: None,
                    }),
                    state: None,
                    labels: Vec::new(),
                })),
                other => panic!("unexpected need {other:?}"),
            }
        }
    }

    #[test]
    fn a_driver_state_error_keeps_its_phase() {
        let sys = SystemConfig::new([("app", vec!["app"])], Vec::<String>::new());
        let report = drive_system(explore_system(&sys, &rc()), &mut StatePhase);
        let failure = report.failure.expect("the state report fails the trial");
        assert_eq!(failure.origin.operator, "error:state");
        assert!(
            failure.kind.message().starts_with("state error"),
            "{}",
            failure.kind.message()
        );
    }

    /// Fails an act with a defect carrying a stack trace.
    #[derive(Default)]
    struct DefectWithStack;

    impl SystemAdapter for DefectWithStack {
        fn answer(&mut self, need: SystemNeed) -> SystemReply {
            match need {
                SystemNeed::DriverOpen { .. }
                | SystemNeed::DriverReply { .. }
                | SystemNeed::DriverCheck { .. }
                | SystemNeed::DriverClose => quiet_driver(),
                SystemNeed::Open { .. }
                | SystemNeed::Act { .. }
                | SystemNeed::Turn { .. }
                | SystemNeed::Close { .. } => quiet_host(),
                SystemNeed::Settle { .. } => {
                    let mut r = HostReply::quiet();
                    r.result = Some(json!({}));
                    Ok(SystemAnswer::Host(r))
                }
                SystemNeed::DriverChoices { world } => {
                    let choices = if world.step == 1 {
                        vec![json!({ "action": { "app": { "kind": "go" } } })]
                    } else {
                        Vec::new()
                    };
                    Ok(SystemAnswer::Driver(DriverReply {
                        id: 0,
                        outcome: DriverReplyOutcome::Result(raw(json!({ "choices": choices }))),
                        state: None,
                        labels: Vec::new(),
                    }))
                }
                SystemNeed::DriverAct { .. } => Ok(SystemAnswer::Driver(DriverReply {
                    id: 0,
                    outcome: DriverReplyOutcome::Failed(tear_protocol::ReplyError {
                        kind: tear_protocol::ErrorKind::Defect,
                        message: "boom".to_owned(),
                        stack: Some("at boom (app/main.ts:3:9)".to_owned()),
                        phase: None,
                        failure: None,
                    }),
                    state: None,
                    labels: Vec::new(),
                })),
                other => panic!("unexpected need {other:?}"),
            }
        }
    }

    #[test]
    fn a_driver_defect_error_keeps_its_stack() {
        let sys = SystemConfig::new([("app", vec!["app"])], Vec::<String>::new());
        let report = drive_system(explore_system(&sys, &rc()), &mut DefectWithStack);
        let failure = report.failure.expect("the defect fails the trial");
        let kind = serde_json::to_value(&failure.kind).expect("failure kind serializes");
        assert_eq!(kind["kind"], "error", "{kind}");
        assert_eq!(kind["stack"], "at boom (app/main.ts:3:9)", "{kind}");
    }

    #[test]
    fn an_invalid_system_choice_fails_the_choices_phase() {
        let sys = SystemConfig::new([("app", vec!["app"])], Vec::<String>::new());
        let mut hosts = BadChoices {
            invalid: true,
            ..BadChoices::default()
        };
        let report = drive_system(explore_system(&sys, &rc()), &mut hosts);
        match report.failure.map(|f| f.kind) {
            Some(SystemFailureKind::Error { phase, message, .. }) => {
                assert_eq!(phase, "choices");
                assert!(message.contains("generator"), "{message}");
            }
            other => panic!("unexpected {other:?}"),
        }
    }

    #[test]
    fn a_choices_failure_at_system_boot_is_reported() {
        let sys = SystemConfig::new([("app", vec!["app"])], Vec::<String>::new());
        let rc = rc();
        let mut stepper = SystemStepper::new(&sys, &rc, 1);
        let mut hosts = BadChoices {
            throw: true,
            ..BadChoices::default()
        };
        let booted = loop {
            match stepper.next() {
                StepNext::Need(need) => stepper.report(hosts.answer(need)),
                StepNext::Booted(boot) => break boot,
                other => panic!("unexpected {other:?}"),
            }
        };
        let failure = booted.failure.expect("choices() failed");
        assert_eq!(failure.origin("test").operator, "assert:choices");
        assert!(booted.choices.is_empty());
    }

    #[test]
    fn an_unknown_route_names_the_shapes_a_system_choice_takes() {
        let sys = SystemConfig::new([("app", vec!["app"])], Vec::<String>::new());
        let report = drive_system(explore_system(&sys, &rc()), &mut BadRoute::default());
        let failure = report.failure.expect("a choice that is not a route fails");
        assert_eq!(failure.origin.operator, "unknown-route");
        let message = failure.kind.message();
        assert!(message.contains("node name"), "{message}");
        assert!(message.contains("usually the host key"), "{message}");
        assert!(message.contains("{ <node>: action }"), "{message}");
        assert!(message.contains("service(...)"), "{message}");
        assert!(message.contains("env.*"), "{message}");
        assert!(
            message.contains("custom act doesn't change routing"),
            "{message}"
        );
    }

    #[test]
    fn a_shrink_candidate_reports_its_primary_identity_not_a_target_it_also_contains() {
        let sys = SystemConfig::new([("app", vec!["app"])], Vec::<String>::new());
        let rc = SystemRunConfig {
            runs: 1,
            seed: 1,
            max_steps: 2,
            test_id: "two-paths".to_owned(),
            ..SystemRunConfig::default()
        };
        let frame = crate::tape::StepFrame::new(
            crate::tape::StepPhase::Fuzz,
            tear_pbt_core::ChoiceAtom::new(0, 1, 0),
            tear_pbt_core::PlainTape::default(),
            Vec::new(),
        );
        let tape = StatefulTape {
            header: Default::default(),
            steps: vec![frame.clone(), frame],
        };
        let target = FailureOrigin::new("two-paths", "assert:late@/late", "assert");
        let sys_ref = &sys;
        let rc_ref = &rc;
        let tape_ref = &tape;
        let target_ref = &target;
        let run = SystemRun::new(sys.routes(), async move |port| {
            candidate(&port, sys_ref, rc_ref, 1, target_ref, tape_ref).await
        });
        let out = drive_system(run, &mut TwoPaths::default());
        match out {
            CandidateOutcome::Failed { origin, .. } => {
                assert_eq!(
                    origin.operator, "assert:late@/early",
                    "the candidate's primary identity, not the /late target it also contains"
                );
                assert_ne!(origin, target);
            }
            CandidateOutcome::NonFailing { .. } => panic!("the candidate fails"),
        }
    }

    /// Cutting steps shortens the driver's `choices()`, so a candidate's recorded position can
    /// be past the list it is offered. That clamps, as it did before stale replays were an error.
    #[test]
    fn a_shrink_candidate_whose_choice_is_no_longer_offered_clamps_instead_of_erroring() {
        let sys = sys();
        let rc = SystemRunConfig {
            test_id: "clamped".to_owned(),
            ..rc()
        };
        let tape = StatefulTape {
            header: Default::default(),
            steps: vec![crate::tape::StepFrame::new(
                crate::tape::StepPhase::Fuzz,
                tear_pbt_core::ChoiceAtom::new(5, 8, 0),
                tear_pbt_core::PlainTape::default(),
                Vec::new(),
            )],
        };
        let target = FailureOrigin::new("clamped", "assert:flags-agree@/flag", "assert");
        let sys_ref = &sys;
        let rc_ref = &rc;
        let tape_ref = &tape;
        let target_ref = &target;
        let run = SystemRun::new(sys.routes(), async move |port| {
            candidate(&port, sys_ref, rc_ref, 1, target_ref, tape_ref).await
        });
        let out = drive_system(run, &mut FakeSystem::default());
        match out {
            CandidateOutcome::Failed { origin, .. } => {
                assert_eq!(
                    origin, target,
                    "the clamped candidate runs the planted failure, not error:choices"
                );
            }
            CandidateOutcome::NonFailing { .. } => {
                panic!("the clamped candidate runs the planted failure");
            }
        }
    }
}
