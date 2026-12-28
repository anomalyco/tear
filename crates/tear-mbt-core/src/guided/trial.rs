//! One guided or replayed trial against a host.

use crate::actions::TrialActions;
use crate::guided::types::{GuidedConfig, GuidedFailureKind, GuidedStep, Masks, StepFailure};
use crate::labels::CheckPoint;
use crate::run::{HostCaps, HostError, Idle, Port, StreamLogs};
use crate::schedule::{decisions_from_log, Schedule, ScheduleLog, StepLog};
use crate::tape::{StatefulHeader, StatefulTape, StepFrame, DB_STREAM, HOST_STREAM, HOST_STREAMS};
use crate::tape_walk::{draw_step_frame, stale_choice, stale_schedule, DrawCursor, TraceStep};
use crate::test::{action_tag, failure_info, Choice, Name, ReplyPart, TestInfo};
use serde_json::{json, Value};
use std::collections::BTreeMap;
use tear_pbt_core::SplitMix64;
use tear_protocol::{ChoiceWire, Command, ErrorKind, Event, Label, OpenCall, StepSchedules};

pub(crate) struct TrialRun {
    pub effective_tape: StatefulTape,
    pub steps: Vec<GuidedStep>,
    pub masked_bugs: BTreeMap<Name, usize>,
    /// The issue tracking each masked bug, when its test gave one.
    pub masked_issues: BTreeMap<Name, String>,
    /// The step a masked known bug ended; None if none did, or if it fired at boot.
    pub masked_step: Option<usize>,
    pub failure: Option<GuidedFailureKind>,
    pub stop_batch: bool,
    /// The test's state after open, and the host's snapshot at that quiet.
    pub boot_state: Option<Value>,
    pub boot_snapshot: Option<Value>,
    /// Every check point's labels, for passing trials to commit.
    pub check_points: Vec<CheckPoint>,
    /// The boot check's labels.
    pub boot_labels: Vec<Label>,
    /// Offered and chosen action tags from this explored trial (empty on replay/candidates).
    pub actions: TrialActions,
}

impl TrialRun {
    pub fn aborted(kind: GuidedFailureKind) -> Self {
        Self {
            effective_tape: StatefulTape::default(),
            steps: Vec::new(),
            masked_bugs: BTreeMap::new(),
            masked_issues: BTreeMap::new(),
            masked_step: None,
            failure: Some(kind),
            stop_batch: false,
            boot_state: None,
            boot_snapshot: None,
            check_points: Vec::new(),
            boot_labels: Vec::new(),
            actions: TrialActions::default(),
        }
    }
}

/// Why opening a trial failed, and what the host showed before it did.
pub(crate) struct BootFailure {
    /// `None` when a known bug ended the trial cleanly.
    pub kind: Option<GuidedFailureKind>,
    pub state: Option<Value>,
    pub snapshot: Option<Value>,
    pub now_ns: u64,
}

pub(crate) enum StepSource<'a> {
    Explore {
        rng: SplitMix64,
    },
    /// A token replayed as given: `--replay` or `--shrink`.
    Replay {
        tape: &'a StatefulTape,
    },
    /// A shrink candidate: deleting steps routinely shortens `choices()` at later ones, so an
    /// out-of-range choice is clamped as it always has been, never an `error:choices`.
    Candidate {
        tape: &'a StatefulTape,
    },
}

/// What a known bug does to a trial under the configured masks.
#[derive(Default)]
pub(crate) struct Masking {
    pub masks: Masks,
    pub masked: BTreeMap<Name, usize>,
    /// The issue tracking each masked bug, when its test gave one.
    pub masked_issues: BTreeMap<Name, String>,
    pub masked_step: Option<usize>,
    /// The trials of the batch stop here (Masks::Stop).
    pub stop: bool,
    /// A known bug ended the current trial cleanly.
    pub masked_clean: bool,
}

impl Masking {
    pub fn new(masks: Masks) -> Self {
        Self {
            masks,
            ..Self::default()
        }
    }

    /// Classifies a host failure: Some(kind) fails the trial; None means a known bug ended it
    /// cleanly under skip or stop.
    pub fn classify(
        &mut self,
        phase: &str,
        default_name: &str,
        step: Option<usize>,
        error: HostError,
    ) -> Option<GuidedFailureKind> {
        let phase = error.phase.as_deref().unwrap_or(phase);
        let Some(failure) = error.failure else {
            let message = error.message;
            return Some(match error.kind {
                Some(ErrorKind::NoQuiet) => GuidedFailureKind::NoQuiet {
                    step,
                    phase: phase.to_owned(),
                    message,
                },
                _ => GuidedFailureKind::Error {
                    step,
                    phase: phase.to_owned(),
                    message,
                    stack: error.stack,
                },
            });
        };
        if failure.known_bug {
            let name = failure
                .name
                .clone()
                .filter(|n| !n.is_empty())
                .unwrap_or_else(|| default_name.to_owned());
            let issue = failure.issue.clone().filter(|i| !i.is_empty());
            if self.masks.runs_masked() {
                return Some(GuidedFailureKind::KnownBug { step, name, issue });
            }
            let name = Name::Owned(name);
            *self.masked.entry(name.clone()).or_insert(0) += 1;
            if let Some(issue) = issue {
                self.masked_issues.insert(name, issue);
            }
            self.stop = self.masks == Masks::Stop;
            self.masked_clean = true;
            self.masked_step = step;
            return None;
        }
        let info = failure_info(phase, default_name, &failure);
        Some(GuidedFailureKind::Assert {
            step,
            phase: phase.to_owned(),
            name: info.name,
            message: failure.message,
            expected: failure
                .expected
                .as_deref()
                .and_then(|r| serde_json::from_str(r.get()).ok()),
            observed: failure
                .observed
                .as_deref()
                .and_then(|r| serde_json::from_str(r.get()).ok()),
            pattern: failure
                .pattern
                .as_deref()
                .and_then(|r| serde_json::from_str(r.get()).ok()),
            diffs: info.diffs,
        })
    }

    /// Classifies a plain transport error.
    pub fn error(
        &mut self,
        phase: &str,
        step: Option<usize>,
        message: String,
    ) -> GuidedFailureKind {
        GuidedFailureKind::Error {
            step,
            phase: phase.to_owned(),
            message,
            stack: None,
        }
    }
}

/// The test selected from a host's describe.
#[allow(clippy::result_large_err)]
pub(crate) fn select_test(
    tests: &[TestInfo],
    wanted: Option<&str>,
) -> Result<TestInfo, GuidedFailureKind> {
    let test = match wanted {
        Some(id) => tests.iter().find(|t| t.id == id),
        None => tests.first(),
    };
    test.cloned().ok_or_else(|| GuidedFailureKind::Error {
        step: None,
        phase: "describe".to_owned(),
        message: match wanted {
            Some(id) => format!("no test {id:?}"),
            None => "the host serves no tests".to_owned(),
        },
        stack: None,
    })
}

/// What an open trial keeps between steps.
pub(crate) struct Session {
    pub services: Vec<String>,
    pub caps: HostCaps,
    pub now_ns: u64,
    pub calls: Vec<OpenCall>,
    pub state: Option<Value>,
    pub snapshot: Option<Value>,
    pub schedule: Option<crate::schedule::ScheduleStrategy>,
    pub seed: u64,
    /// Labels the boot check collected, from the open reply and the boot check reply together.
    pub boot_labels: Vec<Label>,
    /// The choice points each host stream made in the last step that had any (PCT's estimate).
    last_points: BTreeMap<&'static str, u32>,
    /// The decisions the host has made in the current step, across its replies, by stream.
    step_logs: BTreeMap<&'static str, StepLog>,
    /// How many of the current step's replies have carried decisions, by stream.
    step_replies: BTreeMap<&'static str, u32>,
}

impl Session {
    /// Opens the test and runs its first quiet check.
    #[allow(clippy::result_large_err)]
    pub async fn open(
        port: &mut Port,
        cfg: &GuidedConfig<'_>,
        seed: u64,
        info: &TestInfo,
        masking: &mut Masking,
    ) -> Result<Self, BootFailure> {
        let services = info.services.clone().unwrap_or_default();
        let test_id = cfg.test.clone().unwrap_or_else(|| info.id.clone());
        let opened = match port
            .open(&test_id, seed, cfg.bug.as_deref(), &services)
            .await
        {
            Ok(opened) => opened,
            Err(e) => {
                let state = e.state.clone();
                let kind = masking.classify("open", "open", None, e);
                let _ = port.close().await;
                return Err(BootFailure {
                    kind,
                    state,
                    snapshot: None,
                    now_ns: 0,
                });
            }
        };
        let mut boot_labels = opened.labels;
        let mut session = Self {
            services,
            caps: opened.caps,
            now_ns: opened.now_ns.unwrap_or(0),
            calls: Vec::new(),
            state: opened.state,
            snapshot: None,
            schedule: cfg.schedule,
            seed,
            boot_labels: Vec::new(),
            last_points: BTreeMap::new(),
            step_logs: BTreeMap::new(),
            step_replies: BTreeMap::new(),
        };
        let settled = match session.settle(port, None).await {
            Ok(idle) => idle,
            Err(e) => {
                let kind = masking.classify("settle", "settle", None, e);
                let _ = port.close().await;
                return Err(BootFailure {
                    kind,
                    state: session.state,
                    snapshot: session.snapshot,
                    now_ns: session.now_ns,
                });
            }
        };
        session.state = settled.state.or(session.state);
        session.snapshot = settled.snapshot;
        session.calls = settled.calls;
        let checked = match port.check(session.now_ns, &session.calls).await {
            Ok(checked) => checked,
            Err(e) => {
                let state = e.state.clone().or(session.state.clone());
                let kind = masking.classify("check", "check", None, e);
                let _ = port.close().await;
                return Err(BootFailure {
                    kind,
                    state,
                    snapshot: session.snapshot,
                    now_ns: session.now_ns,
                });
            }
        };
        session.state = checked.state.or(session.state);
        for label in checked.labels {
            let key = (label.category.clone(), label.tag.clone());
            if !boot_labels
                .iter()
                .any(|l| (l.category.clone(), l.tag.clone()) == key)
            {
                boot_labels.push(label);
            }
        }
        session.boot_labels = boot_labels;
        if let Some(failure) = checked.failures.first() {
            let kind = masking.classify(
                "check",
                "check",
                None,
                HostError::assertion(failure.clone()),
            );
            let _ = port.close().await;
            return Err(BootFailure {
                kind,
                state: session.state,
                snapshot: session.snapshot,
                now_ns: session.now_ns,
            });
        }
        Ok(session)
    }

    /// Starts a step: forgets the decisions the last step made.
    pub fn begin_step(&mut self) {
        self.step_logs.clear();
        self.step_replies.clear();
    }

    /// The decisions the host has made in this step, stream by stream; streams without any
    /// deviation are left out.
    pub fn step_logs(&self) -> BTreeMap<String, ScheduleLog> {
        self.step_logs
            .iter()
            .filter(|(_, log)| !log.log().is_empty())
            .map(|(stream, log)| ((*stream).to_owned(), log.log().clone()))
            .collect()
    }

    #[allow(clippy::result_large_err)]
    pub async fn turn(
        &mut self,
        port: &mut Port,
        schedules: StepSchedules,
        frame: Option<&mut StepFrame>,
    ) -> Result<Idle, HostError> {
        let idle = port.turn(schedules).await?;
        self.note_idle(&idle, frame);
        Ok(idle)
    }

    #[allow(clippy::result_large_err)]
    pub async fn settle(
        &mut self,
        port: &mut Port,
        frame: Option<&mut StepFrame>,
    ) -> Result<Idle, HostError> {
        let idle = port.settle().await?;
        self.note_idle(&idle, frame);
        Ok(idle)
    }

    fn note_idle(&mut self, idle: &Idle, frame: Option<&mut StepFrame>) {
        if let Some(now) = idle.now_ns {
            self.now_ns = self.now_ns.max(now);
        }
        if !idle.calls.is_empty() || idle.snapshot.is_some() {
            self.calls.clone_from(&idle.calls);
        }
        if let Some(state) = &idle.state {
            self.state = Some(state.clone());
        }
        if idle.snapshot.is_some() {
            self.snapshot.clone_from(&idle.snapshot);
        }
        if let Some(frame) = frame {
            self.note_log(frame, idle.log.clone());
        }
    }

    /// The schedules for the next reply of this step: the runtime stream and, with a seed of its
    /// own, the database stream.
    pub fn next_schedule(&mut self, step: usize, recorded: Option<&StepFrame>) -> StepSchedules {
        let mut out = StepSchedules::default();
        if !self.caps.schedules {
            return out;
        }
        for stream in HOST_STREAMS {
            let schedule = match recorded {
                Some(frame) => {
                    let decisions = match self.step_logs.get_mut(stream) {
                        Some(log) => log.rebase(frame.stream(stream)),
                        None => StepLog::default().rebase(frame.stream(stream)),
                    };
                    (!decisions.is_empty()).then_some(Schedule::Replay {
                        replay: decisions,
                        calls: None,
                    })
                }
                None => self.schedule.map(|strategy| {
                    let points = self.last_points.get(stream).copied();
                    if stream == DB_STREAM {
                        strategy.for_db_step(self.seed, step, points)
                    } else {
                        strategy.for_step(self.seed, step, points)
                    }
                }),
            };
            if stream == DB_STREAM {
                out.db = schedule;
            } else {
                out.runtime = schedule;
            }
        }
        out
    }

    /// Keeps a reply's decisions in the step's frame, stream by stream, after those of the
    /// replies before it.
    pub fn note_log(&mut self, frame: &mut StepFrame, logs: Option<StreamLogs>) {
        let Some(logs) = logs else { return };
        for (stream, log) in [(HOST_STREAM, logs.runtime), (DB_STREAM, logs.db)] {
            let Some(log) = log else { continue };
            let replies = self.step_replies.entry(stream).or_insert(0);
            *replies += 1;
            let merged = self.step_logs.entry(stream).or_default();
            merged.merge(&log, *replies);
            let points = merged.log().decisions.len();
            if points > 0 {
                self.last_points
                    .insert(stream, u32::try_from(points).unwrap_or(u32::MAX));
            }
            frame.set_stream(stream, decisions_from_log(merged.log()));
        }
    }
}

/// The failure a step reports in its record.
fn step_failure(kind: &GuidedFailureKind) -> StepFailure {
    match kind {
        GuidedFailureKind::Assert {
            phase,
            name,
            message,
            ..
        } => StepFailure {
            name: name.clone(),
            operator: kind.origin(phase).operator,
            message: message.clone(),
        },
        GuidedFailureKind::KnownBug { name, .. } => StepFailure {
            name: format!("known-bug:{name}"),
            operator: format!("known-bug:{name}"),
            message: kind.message(),
        },
        GuidedFailureKind::NoQuiet { message, .. } => StepFailure {
            name: "no-quiet".to_owned(),
            operator: "no-quiet".to_owned(),
            message: message.clone(),
        },
        GuidedFailureKind::Error { phase, message, .. } => StepFailure {
            name: phase.clone(),
            operator: format!("error:{phase}"),
            message: message.clone(),
        },
    }
}

/// Records a step: the frame carries the decisions made so far, so the token replays the
/// step itself and the effective tape ends at this step.
#[allow(clippy::too_many_arguments)]
fn record_step(
    steps: &mut Vec<GuidedStep>,
    frames: &mut Vec<StepFrame>,
    session: &Session,
    index: usize,
    trace_step: &TraceStep<Value>,
    reply: Option<Value>,
    state: Option<Value>,
    events: Vec<Event>,
    snapshot: Option<Value>,
    frame: StepFrame,
    failures: Vec<StepFailure>,
) {
    steps.push(GuidedStep {
        index,
        step: trace_step.clone(),
        reply,
        state,
        events,
        snapshot,
        failures,
        schedules: session.step_logs(),
        labels: Vec::new(),
    });
    frames.push(frame);
}

/// Records a step that failed after its action (or at its turn or settle).
#[allow(clippy::too_many_arguments)]
fn record_failed_step(
    steps: &mut Vec<GuidedStep>,
    frames: &mut Vec<StepFrame>,
    session: &Session,
    index: usize,
    trace_step: &TraceStep<Value>,
    reply: Option<Value>,
    state: Option<Value>,
    events: Vec<Event>,
    snapshot: Option<Value>,
    frame: StepFrame,
    failure: &GuidedFailureKind,
) {
    record_step(
        steps,
        frames,
        session,
        index,
        trace_step,
        reply,
        state,
        events,
        snapshot,
        frame,
        vec![step_failure(failure)],
    );
}

/// Records a step a masked known bug ended cleanly. Like the check phase under a mask, the
/// step carries no failures: the trial passes, the bug is counted as masked, and the frame
/// still terminates the tape so a replay reaches the culprit step.
#[allow(clippy::too_many_arguments)]
fn record_masked_step(
    steps: &mut Vec<GuidedStep>,
    frames: &mut Vec<StepFrame>,
    session: &Session,
    index: usize,
    trace_step: &TraceStep<Value>,
    reply: Option<Value>,
    state: Option<Value>,
    events: Vec<Event>,
    snapshot: Option<Value>,
    frame: StepFrame,
) {
    record_step(
        steps,
        frames,
        session,
        index,
        trace_step,
        reply,
        state,
        events,
        snapshot,
        frame,
        Vec::new(),
    );
}

pub(crate) fn reply_json(results: &[Result<Value, tear_protocol::FailureWire>]) -> Option<Value> {
    if results.len() == 1 {
        return results.first().and_then(|r| r.as_ref().ok().cloned());
    }
    Some(Value::Array(
        results
            .iter()
            .map(|r| match r {
                Ok(v) => v.clone(),
                Err(f) => json!({ "failure": f.name, "message": f.message }),
            })
            .collect(),
    ))
}

pub(crate) async fn run_single_trial(
    port: &mut Port,
    cfg: &GuidedConfig<'_>,
    seed: u64,
    info: &TestInfo,
    max_steps: usize,
    concurrency: usize,
    mut source: StepSource<'_>,
) -> TrialRun {
    let mut masking = Masking::new(cfg.masks);
    let mut session = match Session::open(port, cfg, seed, info, &mut masking).await {
        Ok(s) => s,
        Err(boot) => {
            let masked_only = boot.kind.is_none();
            let mut run = TrialRun::aborted(boot.kind.unwrap_or(GuidedFailureKind::Error {
                step: None,
                phase: "open".to_owned(),
                message: "known bug".to_owned(),
                stack: None,
            }));
            if masked_only {
                run.failure = None;
            }
            run.masked_bugs = masking.masked;
            run.masked_issues = masking.masked_issues;
            run.stop_batch = masking.stop;
            run.boot_state = boot.state;
            run.boot_snapshot = boot.snapshot;
            return run;
        }
    };
    let boot_state = session.state.clone();
    let boot_snapshot = session.snapshot.clone();
    let boot_labels = session.boot_labels.clone();
    let mut check_points: Vec<CheckPoint> = Vec::new();
    if !boot_labels.is_empty() {
        check_points.push(CheckPoint {
            step: None,
            prefix_len: 0,
            labels: boot_labels.clone(),
            clean: true,
        });
    }
    let is_command_route = {
        let services = session.services.clone();
        move |route: &str| route == "env" || services.iter().any(|s| s == route)
    };
    let explicit_replay = matches!(&source, StepSource::Replay { .. });
    let header = match &source {
        StepSource::Replay { tape } | StepSource::Candidate { tape } => tape.header,
        StepSource::Explore { .. } => StatefulHeader::default(),
    };
    let mut frames: Vec<StepFrame> = Vec::new();
    let mut steps: Vec<GuidedStep> = Vec::new();
    let mut failure: Option<GuidedFailureKind> = None;
    let mut actions = TrialActions::default();

    let frames_to_run: Vec<Option<StepFrame>> = match &source {
        StepSource::Explore { .. } => vec![None; max_steps],
        StepSource::Replay { tape } | StepSource::Candidate { tape } => {
            tape.steps.iter().cloned().map(Some).collect()
        }
    };
    let frames_to_run_len = frames_to_run.len();

    for recorded in frames_to_run {
        let index = steps.len();
        let choices_result = port.choices(session.now_ns, &session.calls).await;
        let choices = match choices_result {
            Ok(reply) => {
                session.state = reply.state.or(session.state.clone());
                match drawable_choices(&reply.choices) {
                    Ok(c) => c,
                    Err(message) => {
                        failure = Some(masking.error("choices", Some(index), message));
                        break;
                    }
                }
            }
            Err(e) => {
                failure = masking.classify("choices", "choices", Some(index), e);
                break;
            }
        };
        if explicit_replay {
            if let Some(frame) = &recorded {
                if let Some(message) = stale_choice(frame, &choices, index) {
                    failure = Some(masking.error("choices", Some(index), message));
                    break;
                }
            }
        }
        if choices.is_empty() {
            break;
        }
        let cursor = match &recorded {
            Some(frame) => DrawCursor::Replaying { frame },
            None => match &mut source {
                StepSource::Explore { rng, .. } => DrawCursor::Exploring {
                    rng,
                    weights: cfg.action_weights,
                },
                StepSource::Replay { .. } | StepSource::Candidate { .. } => unreachable!(),
            },
        };
        let Some((trace_step, mut frame)) =
            draw_step_frame(&choices, concurrency, &is_command_route, cursor)
        else {
            break;
        };
        if matches!(source, StepSource::Explore { .. }) {
            actions.record_step(&choices, &frame);
        }
        session.begin_step();
        let mut events = Vec::new();
        let mut reply = None;
        let mut state = None;
        let executed: Result<(), GuidedFailureKind> = match &trace_step {
            TraceStep::Round { round } => {
                let step_schedule = session.next_schedule(index, recorded.as_ref());
                match port.round(round, step_schedule).await {
                    Ok(rounded) => {
                        session.note_log(&mut frame, rounded.log.clone());
                        events.extend(rounded.events);
                        state = rounded.state.clone();
                        reply = reply_json(&rounded.results);
                        if let Some((i, err)) = rounded
                            .results
                            .iter()
                            .enumerate()
                            .find_map(|(i, r)| r.as_ref().err().map(|e| (i, e.clone())))
                        {
                            let default = round
                                .get(i)
                                .map(action_tag)
                                .unwrap_or_else(|| "act".to_owned());
                            match masking.classify(
                                "act",
                                &default,
                                Some(index),
                                HostError::assertion(err),
                            ) {
                                Some(kind) => Err(kind),
                                None => Ok(()),
                            }
                        } else {
                            perform_commands(port, &mut session, &rounded.commands, Some(index))
                                .await
                        }
                    }
                    Err(mut e) => {
                        state = e.state.clone().or(state);
                        events.extend(e.events.clone());
                        session.note_log(&mut frame, e.log.take());
                        Err(masking.classify("act", "act", Some(index), e).unwrap_or(
                            GuidedFailureKind::Error {
                                step: Some(index),
                                phase: "act".to_owned(),
                                message: "known bug".to_owned(),
                                stack: None,
                            },
                        ))
                    }
                }
            }
            TraceStep::Action(action) => {
                let step_schedule = session.next_schedule(index, recorded.as_ref());
                match port.act(action, step_schedule).await {
                    Ok(acted) => {
                        session.note_log(&mut frame, acted.log);
                        events.extend(acted.events);
                        state = acted.state.clone();
                        reply = Some(acted.result);
                        perform_commands(port, &mut session, &acted.commands, Some(index)).await
                    }
                    Err(mut e) => {
                        state = e.state.clone().or(state);
                        events.extend(e.events.clone());
                        session.note_log(&mut frame, e.log.take());
                        let kind = masking.classify("act", &action_tag(action), Some(index), e);
                        kind.map_or(Ok(()), Err)
                    }
                }
            }
        };
        if let Err(kind) = executed {
            if masking.masked_clean {
                record_masked_step(
                    &mut steps,
                    &mut frames,
                    &session,
                    index,
                    &trace_step,
                    reply,
                    state,
                    events,
                    None,
                    frame,
                );
                break;
            }
            record_failed_step(
                &mut steps,
                &mut frames,
                &session,
                index,
                &trace_step,
                reply,
                state,
                events,
                None,
                frame,
                &kind,
            );
            failure = Some(kind);
            break;
        }
        if masking.masked_clean {
            record_masked_step(
                &mut steps,
                &mut frames,
                &session,
                index,
                &trace_step,
                reply,
                state,
                events,
                None,
                frame,
            );
            break;
        }
        let turn_schedule = session.next_schedule(index, recorded.as_ref());
        let idle = match session.turn(port, turn_schedule, Some(&mut frame)).await {
            Ok(idle) => idle,
            Err(mut e) => {
                state = e.state.clone().or(state);
                events.extend(e.events.clone());
                session.note_log(&mut frame, e.log.take());
                let kind = masking.classify("turn", "turn", Some(index), e);
                if masking.masked_clean {
                    record_masked_step(
                        &mut steps,
                        &mut frames,
                        &session,
                        index,
                        &trace_step,
                        reply,
                        state,
                        events,
                        None,
                        frame,
                    );
                    break;
                }
                let kind = kind.expect("a host error always fails the trial");
                record_failed_step(
                    &mut steps,
                    &mut frames,
                    &session,
                    index,
                    &trace_step,
                    reply,
                    state,
                    events,
                    None,
                    frame,
                    &kind,
                );
                failure = Some(kind);
                break;
            }
        };
        events.extend(idle.events.clone());
        let mut snapshot = idle.snapshot.clone();
        state = idle.state.clone().or(state).or(session.state.clone());
        let settled = match session.settle(port, Some(&mut frame)).await {
            Ok(idle) => idle,
            Err(mut e) => {
                state = e.state.clone().or(state);
                events.extend(e.events.clone());
                session.note_log(&mut frame, e.log.take());
                let kind = masking.classify("settle", "settle", Some(index), e);
                if masking.masked_clean {
                    record_masked_step(
                        &mut steps,
                        &mut frames,
                        &session,
                        index,
                        &trace_step,
                        reply,
                        state,
                        events,
                        snapshot,
                        frame,
                    );
                    break;
                }
                let kind = kind.expect("a host error always fails the trial");
                record_failed_step(
                    &mut steps,
                    &mut frames,
                    &session,
                    index,
                    &trace_step,
                    reply,
                    state,
                    events,
                    snapshot,
                    frame,
                    &kind,
                );
                failure = Some(kind);
                break;
            }
        };
        events.extend(settled.events);
        if settled.snapshot.is_some() {
            snapshot = settled.snapshot.clone();
        }
        state = settled.state.clone().or(state).or(session.state.clone());
        session.calls.clone_from(&settled.calls);
        let mut step_failures = Vec::new();
        let mut step_failure_kind: Option<GuidedFailureKind> = None;
        let mut check_labels: Vec<Label> = Vec::new();
        match port.reply(session.now_ns, &session.calls).await {
            Ok(replied) => {
                session.note_log(&mut frame, replied.log);
                events.extend(replied.events);
                state = replied.state.clone().or(state);
                session.calls.clone_from(&replied.calls);
            }
            Err(mut e) => {
                state = e.state.clone().or(state);
                events.extend(e.events.clone());
                session.note_log(&mut frame, e.log.take());
                step_failure_kind = masking.classify("reply", "reply", Some(index), e);
                if masking.masked_clean {
                    record_masked_step(
                        &mut steps,
                        &mut frames,
                        &session,
                        index,
                        &trace_step,
                        reply,
                        state,
                        events,
                        snapshot,
                        frame,
                    );
                    break;
                }
            }
        }
        if step_failure_kind.is_none() {
            match port.check(session.now_ns, &session.calls).await {
                Ok(checked) => {
                    session.note_log(&mut frame, checked.log);
                    events.extend(checked.events);
                    state = checked.state.clone().or(state);
                    check_labels = checked.labels.clone();
                    if !check_labels.is_empty() {
                        check_points.push(CheckPoint {
                            step: Some(index),
                            prefix_len: frames.len() + 1,
                            labels: check_labels.clone(),
                            clean: true,
                        });
                    }
                    if let Some(failure) = checked.failures.first() {
                        let kind = masking.classify(
                            "check",
                            "check",
                            Some(index),
                            HostError::assertion(failure.clone()),
                        );
                        if kind.is_some() {
                            step_failures = checked
                                .failures
                                .iter()
                                .map(|f| {
                                    if f.known_bug {
                                        let name = f
                                            .name
                                            .clone()
                                            .filter(|n| !n.is_empty())
                                            .unwrap_or_else(|| "check".to_owned());
                                        let issue = f.issue.clone().filter(|i| !i.is_empty());
                                        step_failure(&GuidedFailureKind::KnownBug {
                                            step: Some(index),
                                            name,
                                            issue,
                                        })
                                    } else {
                                        let info = failure_info("check", "check", f);
                                        StepFailure {
                                            name: info.name,
                                            operator: info.operators[0].clone(),
                                            message: f.message.clone(),
                                        }
                                    }
                                })
                                .collect();
                        }
                        step_failure_kind = kind;
                    }
                }
                Err(mut e) => {
                    state = e.state.clone().or(state);
                    events.extend(e.events.clone());
                    session.note_log(&mut frame, e.log.take());
                    step_failure_kind = masking.classify("check", "check", Some(index), e);
                }
            }
        }
        // Labelled deviations only: index-addressed decisions keep today's semantics.
        if step_failure_kind.is_none() && !masking.masked_clean {
            if let Some(recorded_frame) = &recorded {
                if let Some(message) = stale_schedule(recorded_frame, &session.step_logs(), index) {
                    step_failure_kind = Some(masking.error("choices", Some(index), message));
                }
            }
        }
        if let Some(kind) = &step_failure_kind {
            if step_failures.is_empty() {
                step_failures.push(step_failure(kind));
            }
        }
        steps.push(GuidedStep {
            index,
            step: trace_step.clone(),
            reply,
            state,
            events,
            snapshot,
            failures: step_failures,
            schedules: session.step_logs(),
            labels: check_labels,
        });
        frames.push(frame);
        if let Some(kind) = step_failure_kind {
            failure = Some(kind);
            break;
        }
        if masking.masked_clean {
            break;
        }
    }

    if matches!(
        source,
        StepSource::Replay { .. } | StepSource::Candidate { .. }
    ) && failure.is_none()
        && !masking.masked_clean
        && !masking.stop
        && steps.len() == frames_to_run_len
    {
        let index = steps.len();
        match port.choices(session.now_ns, &session.calls).await {
            Ok(reply) => {
                session.state = reply.state.or(session.state.clone());
                if let Err(message) = drawable_choices(&reply.choices) {
                    failure = Some(masking.error("choices", Some(index), message));
                }
            }
            Err(e) => {
                failure = masking.classify("choices", "choices", Some(index), e);
            }
        }
    }

    if failure.is_none() {
        if let Err(message) = port.close().await {
            failure = Some(masking.error("close", None, message));
        }
    } else {
        let _ = port.close().await;
    }

    TrialRun {
        effective_tape: StatefulTape {
            header,
            steps: frames,
        },
        steps,
        masked_bugs: masking.masked,
        masked_issues: masking.masked_issues,
        masked_step: masking.masked_step,
        failure,
        stop_batch: masking.stop,
        boot_state,
        boot_snapshot,
        check_points,
        boot_labels,
        actions,
    }
}

/// Performs the commands an act recorded, in call order: service replies through the runner's
/// stand-ins and environment advances on the local clock. A local host performs its own sends.
#[allow(clippy::result_large_err)]
pub(crate) async fn perform_commands(
    port: &mut Port,
    session: &mut Session,
    commands: &[Command],
    step: Option<usize>,
) -> Result<(), GuidedFailureKind> {
    for command in commands {
        match command {
            Command::Send { host, .. } => {
                return Err(GuidedFailureKind::Error {
                    step,
                    phase: "act".to_owned(),
                    message: format!(
                        "a local host performs its own sends; it recorded a send to {host}"
                    ),
                    stack: None,
                });
            }
            Command::ServiceReply {
                service,
                call,
                part,
            } => {
                if !session.services.iter().any(|s| s == service) {
                    return Err(GuidedFailureKind::Error {
                        step,
                        phase: "act".to_owned(),
                        message: format!("service {service} is not declared"),
                        stack: None,
                    });
                }
                let part: ReplyPart =
                    serde_json::from_str(part.get()).map_err(|e| GuidedFailureKind::Error {
                        step,
                        phase: "act".to_owned(),
                        message: format!("invalid reply part for {call}: {e}"),
                        stack: None,
                    })?;
                port.service_reply(service, call, &part)
                    .await
                    .map_err(|message| GuidedFailureKind::Error {
                        step,
                        phase: "act".to_owned(),
                        message,
                        stack: None,
                    })?;
            }
            Command::Env { action } => {
                let value: Value =
                    serde_json::from_str(action.get()).map_err(|e| GuidedFailureKind::Error {
                        step,
                        phase: "act".to_owned(),
                        message: format!("invalid environment command: {e}"),
                        stack: None,
                    })?;
                let kind = value.get("kind").and_then(Value::as_str).unwrap_or("");
                if kind != "advance" {
                    return Err(GuidedFailureKind::Error {
                        step,
                        phase: "act".to_owned(),
                        message: format!("a local host supports only env.advance, not env.{kind}"),
                        stack: None,
                    });
                }
                let by_ns = crate::test::advance_delta_ns(&value).ok_or_else(|| {
                    GuidedFailureKind::Error {
                        step,
                        phase: "act".to_owned(),
                        message: "env.advance needs a non-negative 'by' in ms or ns".to_owned(),
                        stack: None,
                    }
                })?;
                let idle =
                    port.advance(by_ns)
                        .await
                        .map_err(|message| GuidedFailureKind::Error {
                            step,
                            phase: "act".to_owned(),
                            message,
                            stack: None,
                        })?;
                session.now_ns = session.now_ns.saturating_add(by_ns);
                if let Some(now) = idle.now_ns {
                    session.now_ns = session.now_ns.max(now);
                }
                if let Some(state) = idle.state {
                    session.state = Some(state);
                }
            }
        }
    }
    Ok(())
}

fn drawable_choices(choices: &[ChoiceWire]) -> Result<Vec<Choice>, String> {
    choices.iter().map(crate::test::drawable_choice).collect()
}
