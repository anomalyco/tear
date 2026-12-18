//! tear-mbt-core: the engine for tests that drive real apps: seeded choice tapes, concurrency,
//! systems of hosts, shrinking and replay tokens.
//!
//! The engine does no I/O: no processes, sockets, files, threads, clock or system randomness.
//! Every run is a [`Run`] its caller drives; [`drive`] does that over a [`HostAdapter`].
//! Host processes, stand-in services, drivers and recordings are in `tear-run`.

pub mod actions;
pub mod assert_diff;
pub mod gen_desc;
pub mod guided;
pub mod labels;
pub mod run;
pub mod schedule;
pub mod services;
pub mod shrink;
pub mod system;
pub mod tape;
pub mod tape_walk;
pub mod test;

pub use actions::{
    merge_action_summaries, ActionMergePart, ActionSummary, ActionTally, MergedActions,
    TrialActions, MAX_ACTION_TAGS_PER_RUN, MAX_DROPPED_ACTION_TAGS,
};
pub use assert_diff::{diff_pattern, diff_values, json_contains, variant_name, FieldDiff};
pub use gen_desc::{desc_accepts, gen_from_desc};
pub use guided::{
    replay_guided, run_guided, shrink_token, ActionWeight, BootOutcome, FailureOccurrence,
    GuidedConfig, GuidedFailure, GuidedFailureKind, GuidedReport, GuidedStep, IdentityCount, Masks,
    StepCommand, StepFailure, StepNext, StepOutcome, TestStepper,
};
pub use labels::{
    cover_of, coverage_status, evaluate_coverage, format_coverage_failure, merge_label_summaries,
    CheckPoint, CoverageOutcome, CoverageReport, CoverageStatus, CoverageTracker, CoverageVerdict,
    LabelAggregate, LabelKey, LabelSummary, LabelWitness, MAX_DROPPED_KEYS, MAX_LABEL_KEYS_PER_RUN,
};
pub use run::{
    drive, Acted, Checked, ChoicesReply, HostAdapter, HostCaps, HostError, Idle, Need, Next,
    Opened, Reply, RoundReply, Run, StreamLogs,
};
pub use schedule::{
    ReplayDecision, Schedule, ScheduleDecision, ScheduleKind, ScheduleLog, ScheduleStrategy,
    StepScheduler, StepSchedulerOptions, Task, MAX_PCT_DEPTH,
};
pub use system::{
    drive_system, explore_system, explore_system_trial, finish_system_batch, message_label,
    path_pattern, replay_system, replay_system_traced, shrink_system, timers_label, BatchPoints,
    BatchTrial, Body, BootOutcome as SystemBootOutcome, DoneAct, ExportServiceFrame,
    ExportServiceStep, HeaderValue, Headers, HostDecl, HostError as SystemHostError, HostErrorKind,
    HostEvent, HostReply, Links, Message, MessageKind, NodeInfo, StepCommand as SystemStepCommand,
    StepNext as SystemStepNext, StepOutcome as SystemStepOutcome, SystemAdapter, SystemAnswer,
    SystemBatch, SystemConfig, SystemExportStep, SystemFailure, SystemFailureKind, SystemNeed,
    SystemNext, SystemOccurrence, SystemReply, SystemReport, SystemRun, SystemRunConfig,
    SystemStep, SystemStepper, SystemTrialReport, TurnItem,
};
pub use tape::{decode_token, encode_token, StatefulHeader, StatefulTape, StepFrame, Tape};
pub use tape_walk::{draw_choice_at, is_stale_token, TraceStep, STALE_TOKEN};
pub use test::{
    action_label, action_tag, assert_operators, canonical_json, drawable_choice, error_origin,
    failure_info, glob_match, known_bug_origin, route_of, with_routes, Choice, ChoiceKind,
    ChoiceWire, FailureInfo, FailureWire, Name, OpenCall, ReplyPart, Routes, TestInfo,
};
