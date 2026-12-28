//! A live, step-at-a-time single-host trial for the tree explorer.

use crate::guided::trial::Session;
use crate::guided::types::{GuidedConfig, GuidedFailureKind, GuidedStep, StepFailure};
use crate::run::{HostError, Need, Port};
use crate::tape::{encode_token, StatefulHeader, StatefulTape, StepFrame, Tape};
use crate::tape_walk::{draw_choice_at, stale_choice, stale_schedule, TraceStep};
use crate::test::{action_tag, failure_info, Choice, TestInfo};
use serde_json::Value;
use std::future::Future;
use std::pin::Pin;
use std::sync::{Arc, Mutex};
use std::task::{Context, Poll, Waker};
use tear_protocol::ChoiceWire;

/// A command to a live [`TestStepper`].
#[derive(Debug)]
pub enum StepCommand {
    /// Draws choice `choice` and runs it. `frame` replays a recorded step instead of drawing a
    /// fresh one.
    Step {
        choice: usize,
        frame: Option<StepFrame>,
    },
    /// Closes the host and ends the session.
    Close,
}

/// What booting a [`TestStepper`] produced.
#[derive(Clone, Debug)]
pub struct BootOutcome {
    /// The test's state after open, as the boot check observed it.
    pub state: Option<Value>,
    /// The host's snapshot at quiet after open.
    pub snapshot: Option<Value>,
    pub now_ns: u64,
    pub choices: Vec<ChoiceWire>,
    pub failure: Option<GuidedFailureKind>,
    /// The token of the empty trial, which replays the boot.
    pub replay_token: String,
}

/// What one live step produced.
#[derive(Clone, Debug)]
pub struct StepOutcome {
    pub step: GuidedStep,
    pub frame: StepFrame,
    pub choices: Vec<ChoiceWire>,
    pub failure: Option<GuidedFailureKind>,
    pub replay_token: String,
}

/// What [`TestStepper::next`] returns.
#[derive(Debug)]
#[allow(clippy::large_enum_variant)]
pub enum StepNext {
    Need(Need),
    Booted(BootOutcome),
    Stepped(StepOutcome),
    Closed,
}

#[derive(Debug)]
#[allow(clippy::large_enum_variant)]
enum CtrlPhase {
    Running,
    Booted(BootOutcome),
    Stepped(StepOutcome),
    WaitingCmd,
    Command(StepCommand),
}

type CtrlExchange = Arc<Mutex<CtrlPhase>>;

struct YieldOutcome {
    ctrl: CtrlExchange,
    outcome: Option<CtrlPhase>,
}

impl Unpin for YieldOutcome {}

impl Future for YieldOutcome {
    type Output = StepCommand;

    fn poll(mut self: Pin<&mut Self>, _: &mut Context<'_>) -> Poll<Self::Output> {
        let this = &mut *self;
        let mut ph = this.ctrl.lock().unwrap_or_else(|e| e.into_inner());
        if let Some(out) = this.outcome.take() {
            *ph = out;
            return Poll::Pending;
        }
        match std::mem::replace(&mut *ph, CtrlPhase::Running) {
            CtrlPhase::Command(cmd) => Poll::Ready(cmd),
            other => {
                *ph = other;
                Poll::Pending
            }
        }
    }
}

/// An interactive, step-at-a-time single-host trial. Keeps the host warm and parked between
/// steps, so exploring a branch takes one step instead of reopening the test.
pub struct TestStepper<'a> {
    need_ex: crate::run::Exchange,
    ctrl_ex: CtrlExchange,
    fut: Pin<Box<dyn Future<Output = ()> + 'a>>,
}

impl<'a> TestStepper<'a> {
    /// Starts a stepper for `cfg`'s test with `seed`.
    pub fn new(cfg: &'a GuidedConfig<'a>, seed: u64) -> Self {
        let (need_ex, port) = crate::run::pair();
        let ctrl_ex: CtrlExchange = Arc::new(Mutex::new(CtrlPhase::Running));
        let ctrl = Arc::clone(&ctrl_ex);
        let fut = Box::pin(async move {
            run_stepper(port, ctrl, cfg, seed).await;
        });
        Self {
            need_ex,
            ctrl_ex,
            fut,
        }
    }

    /// Advances the stepper until it needs a host reply, finishes booting or a step, or closes.
    #[allow(clippy::should_implement_trait)]
    pub fn next(&mut self) -> StepNext {
        if matches!(
            *crate::run::phase(&self.need_ex),
            crate::run::Phase::Waiting
        ) {
            panic!("TestStepper::next: answer the last need with report() first");
        }
        if matches!(
            *self.ctrl_ex.lock().unwrap_or_else(|e| e.into_inner()),
            CtrlPhase::WaitingCmd
        ) {
            panic!("TestStepper::next: send the next command with send() first");
        }
        let mut cx = Context::from_waker(Waker::noop());
        let fut = &mut self.fut;
        match fut.as_mut().poll(&mut cx) {
            Poll::Ready(()) => StepNext::Closed,
            Poll::Pending => {
                {
                    let mut ph = crate::run::phase(&self.need_ex);
                    if matches!(*ph, crate::run::Phase::Asking(_)) {
                        if let crate::run::Phase::Asking(need) =
                            std::mem::replace(&mut *ph, crate::run::Phase::Waiting)
                        {
                            return StepNext::Need(need);
                        }
                    }
                }
                let mut cph = self.ctrl_ex.lock().unwrap_or_else(|e| e.into_inner());
                match std::mem::replace(&mut *cph, CtrlPhase::WaitingCmd) {
                    CtrlPhase::Booted(b) => StepNext::Booted(b),
                    CtrlPhase::Stepped(s) => StepNext::Stepped(s),
                    other => panic!("TestStepper yielded without a need or outcome: {other:?}"),
                }
            }
        }
    }

    /// Answers the [`Need`] returned by [`TestStepper::next`].
    pub fn report(&mut self, reply: crate::run::Reply) {
        let mut ph = crate::run::phase(&self.need_ex);
        if !matches!(*ph, crate::run::Phase::Waiting) {
            panic!("TestStepper::report: there is no pending need");
        }
        *ph = crate::run::Phase::Answered(reply);
    }

    /// Sends the next [`StepCommand`] after [`StepNext::Booted`] or [`StepNext::Stepped`].
    pub fn send(&mut self, cmd: StepCommand) {
        let mut cph = self.ctrl_ex.lock().unwrap_or_else(|e| e.into_inner());
        if !matches!(*cph, CtrlPhase::WaitingCmd) {
            panic!("TestStepper::send: stepper is not waiting for a command");
        }
        *cph = CtrlPhase::Command(cmd);
    }
}

async fn run_stepper(mut port: Port, ctrl: CtrlExchange, cfg: &GuidedConfig<'_>, seed: u64) {
    let header = StatefulHeader::default();
    let mut frames: Vec<StepFrame> = Vec::new();
    let mut index = 0usize;
    let yielded = async |ctrl: &CtrlExchange, outcome: CtrlPhase| -> StepCommand {
        YieldOutcome {
            ctrl: Arc::clone(ctrl),
            outcome: Some(outcome),
        }
        .await
    };

    let described = match port.describe().await {
        Ok(tests) => crate::guided::trial::select_test(&tests, cfg.test.as_deref()),
        Err(e) => Err(GuidedFailureKind::Error {
            step: None,
            phase: "describe".to_owned(),
            message: e.message(),
            stack: e.stack,
        }),
    };
    let info: TestInfo = match described {
        Ok(info) => info,
        Err(failure) => {
            yielded(&ctrl, CtrlPhase::Booted(boot_failure(failure, 0, seed))).await;
            return;
        }
    };
    let concurrency = if cfg.concurrency > 0 {
        cfg.concurrency
    } else {
        info.concurrency.unwrap_or(0) as usize
    };
    let is_command_route = {
        let services = info.services.clone().unwrap_or_default();
        move |route: &str| route == "env" || services.iter().any(|s| s == route)
    };
    let mut masking = crate::guided::trial::Masking::new(cfg.masks);
    let mut session = match Session::open(&mut port, cfg, seed, &info, &mut masking).await {
        Ok(session) => session,
        Err(boot) => {
            yielded(
                &ctrl,
                CtrlPhase::Booted(BootOutcome {
                    state: boot.state,
                    snapshot: boot.snapshot,
                    now_ns: boot.now_ns,
                    choices: Vec::new(),
                    failure: boot.kind,
                    replay_token: boot_token(seed),
                }),
            )
            .await;
            let _ = port.close().await;
            return;
        }
    };
    let boot_state = session.state.clone();
    let boot_snapshot = session.snapshot.clone();
    let choices = match next_choices(&mut port, &mut session).await {
        Ok(choices) => choices,
        Err(e) => {
            let failure = masking.classify("choices", "choices", None, e);
            yielded(
                &ctrl,
                CtrlPhase::Booted(BootOutcome {
                    state: boot_state,
                    snapshot: boot_snapshot,
                    now_ns: session.now_ns,
                    choices: Vec::new(),
                    failure,
                    replay_token: boot_token(seed),
                }),
            )
            .await;
            let _ = port.close().await;
            return;
        }
    };
    let mut wires = choices;
    let mut cmd = yielded(
        &ctrl,
        CtrlPhase::Booted(BootOutcome {
            state: boot_state,
            snapshot: boot_snapshot,
            now_ns: session.now_ns,
            choices: wires.clone(),
            failure: None,
            replay_token: boot_token(seed),
        }),
    )
    .await;

    loop {
        let StepCommand::Step { choice, frame } = cmd else {
            let _ = port.close().await;
            return;
        };
        let drawable = match drawable(&wires) {
            Ok(choices) => choices,
            Err(message) => {
                cmd = yielded(
                    &ctrl,
                    CtrlPhase::Stepped(StepOutcome {
                        step: GuidedStep {
                            index,
                            step: TraceStep::Action(Value::Null),
                            reply: None,
                            state: session.state.clone(),
                            events: Vec::new(),
                            snapshot: None,
                            failures: Vec::new(),
                            schedules: Default::default(),
                            labels: Vec::new(),
                        },
                        frame: frame.unwrap_or_else(empty_frame),
                        choices: Vec::new(),
                        failure: Some(masking.error("choices", Some(index), message)),
                        replay_token: String::new(),
                    }),
                )
                .await;
                continue;
            }
        };
        let stale = frame
            .as_ref()
            .and_then(|frame| stale_choice(frame, &drawable, index));
        let drawn = if stale.is_some() {
            None
        } else {
            match &frame {
                Some(frame) => crate::tape_walk::draw_step_frame(
                    &drawable,
                    concurrency,
                    &is_command_route,
                    crate::tape_walk::DrawCursor::Replaying { frame },
                ),
                None => draw_choice_at(&drawable, choice, seed.wrapping_add(index as u64))
                    .map(|(a, f)| (TraceStep::Action(a), f)),
            }
        };
        let Some((trace_step, mut step_frame)) = drawn else {
            let message = stale.unwrap_or_else(|| "choice is out of range".to_owned());
            cmd = yielded(
                &ctrl,
                CtrlPhase::Stepped(StepOutcome {
                    step: GuidedStep {
                        index,
                        step: TraceStep::Action(Value::Null),
                        reply: None,
                        state: session.state.clone(),
                        events: Vec::new(),
                        snapshot: None,
                        failures: Vec::new(),
                        schedules: Default::default(),
                        labels: Vec::new(),
                    },
                    frame: frame.unwrap_or_else(empty_frame),
                    choices: wires.clone(),
                    failure: Some(masking.error("choices", Some(index), message)),
                    replay_token: String::new(),
                }),
            )
            .await;
            continue;
        };
        session.begin_step();
        let mut events = Vec::new();
        let mut snapshot = None;
        let mut reply = None;
        let mut state = None;
        let mut failure: Option<GuidedFailureKind> = None;
        match &trace_step {
            TraceStep::Round { round } => {
                let schedule = session.next_schedule(index, frame.as_ref());
                match port.round(round, schedule).await {
                    Ok(rounded) => {
                        session.note_log(&mut step_frame, rounded.log);
                        events.extend(rounded.events);
                        state = rounded.state.clone();
                        reply = crate::guided::trial::reply_json(&rounded.results);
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
                            failure = masking.classify(
                                "act",
                                &default,
                                Some(index),
                                HostError::assertion(err),
                            );
                        } else if let Err(kind) = crate::guided::trial::perform_commands(
                            &mut port,
                            &mut session,
                            &rounded.commands,
                            Some(index),
                        )
                        .await
                        {
                            failure = Some(kind);
                        }
                    }
                    Err(mut e) => {
                        state = e.state.clone().or(state);
                        events.extend(e.events.clone());
                        session.note_log(&mut step_frame, e.log.take());
                        failure = masking.classify("act", "act", Some(index), e);
                    }
                }
            }
            TraceStep::Action(action) => {
                let schedule = session.next_schedule(index, frame.as_ref());
                match port.act(action, schedule).await {
                    Ok(acted) => {
                        session.note_log(&mut step_frame, acted.log);
                        events.extend(acted.events);
                        state = acted.state.clone();
                        reply = Some(acted.result);
                        if let Err(kind) = crate::guided::trial::perform_commands(
                            &mut port,
                            &mut session,
                            &acted.commands,
                            Some(index),
                        )
                        .await
                        {
                            failure = Some(kind);
                        }
                    }
                    Err(mut e) => {
                        state = e.state.clone().or(state);
                        events.extend(e.events.clone());
                        session.note_log(&mut step_frame, e.log.take());
                        failure = masking.classify("act", &action_tag(action), Some(index), e);
                    }
                }
            }
        }
        if failure.is_none() && !masking.masked_clean {
            let turn_schedule = session.next_schedule(index, frame.as_ref());
            match session
                .turn(&mut port, turn_schedule, Some(&mut step_frame))
                .await
            {
                Ok(idle) => {
                    events.extend(idle.events.clone());
                    snapshot = idle.snapshot.clone();
                    state = idle.state.clone().or(state).or(session.state.clone());
                }
                Err(mut e) => {
                    state = e.state.clone().or(state);
                    events.extend(e.events.clone());
                    session.note_log(&mut step_frame, e.log.take());
                    failure = masking.classify("turn", "turn", Some(index), e);
                }
            }
        }
        if failure.is_none() && !masking.masked_clean {
            match session.settle(&mut port, Some(&mut step_frame)).await {
                Ok(idle) => {
                    events.extend(idle.events);
                    if idle.snapshot.is_some() {
                        snapshot = idle.snapshot.clone();
                    }
                    state = idle.state.clone().or(state).or(session.state.clone());
                    session.calls.clone_from(&idle.calls);
                }
                Err(mut e) => {
                    state = e.state.clone().or(state);
                    events.extend(e.events.clone());
                    session.note_log(&mut step_frame, e.log.take());
                    failure = masking.classify("settle", "settle", Some(index), e);
                }
            }
        }
        if failure.is_none() && !masking.masked_clean {
            match port.reply(session.now_ns, &session.calls).await {
                Ok(replied) => {
                    session.note_log(&mut step_frame, replied.log);
                    events.extend(replied.events);
                    state = replied.state.clone().or(state);
                    session.calls.clone_from(&replied.calls);
                }
                Err(mut e) => {
                    state = e.state.clone().or(state);
                    events.extend(e.events.clone());
                    session.note_log(&mut step_frame, e.log.take());
                    failure = masking.classify("reply", "reply", Some(index), e);
                }
            }
        }
        let mut step_failures = Vec::new();
        if failure.is_none() && !masking.masked_clean {
            match port.check(session.now_ns, &session.calls).await {
                Ok(checked) => {
                    session.note_log(&mut step_frame, checked.log);
                    events.extend(checked.events);
                    state = checked.state.clone().or(state);
                    if let Some(f) = checked.failures.first() {
                        let kind = masking.classify(
                            "check",
                            "check",
                            Some(index),
                            HostError::assertion(f.clone()),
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
                        failure = kind;
                    }
                }
                Err(mut e) => {
                    state = e.state.clone().or(state);
                    events.extend(e.events.clone());
                    session.note_log(&mut step_frame, e.log.take());
                    failure = masking.classify("check", "check", Some(index), e);
                }
            }
        }
        // Labelled deviations only: index-addressed decisions keep today's semantics.
        if failure.is_none() && !masking.masked_clean {
            if let Some(recorded_frame) = &frame {
                if let Some(message) = stale_schedule(recorded_frame, &session.step_logs(), index) {
                    failure = Some(masking.error("choices", Some(index), message));
                    // Keep the recorded deviations in this step's frame: the applied
                    // log alone would drop the unmatched one, and a token built from
                    // the frames would then pass on replay instead of being stale.
                    step_frame.streams.clone_from(&recorded_frame.streams);
                }
            }
        }
        if let Some(kind) = &failure {
            if step_failures.is_empty() {
                step_failures.push(step_failure(kind));
            }
        }
        let step = GuidedStep {
            index,
            step: trace_step,
            reply,
            state,
            events,
            snapshot,
            failures: step_failures,
            schedules: session.step_logs(),
            labels: Vec::new(),
        };
        frames.push(step_frame.clone());
        index += 1;
        let choice_wires = if failure.is_none() && !masking.masked_clean {
            match next_choices(&mut port, &mut session).await {
                Ok(choices) => choices,
                Err(e) => {
                    failure = masking.classify("choices", "choices", Some(index), e);
                    Vec::new()
                }
            }
        } else {
            Vec::new()
        };
        wires = choice_wires;
        let replay_token = encode_token(
            seed,
            &Tape::Stateful(StatefulTape {
                header,
                steps: frames.clone(),
            }),
        );
        cmd = yielded(
            &ctrl,
            CtrlPhase::Stepped(StepOutcome {
                step,
                frame: step_frame,
                choices: wires.clone(),
                failure,
                replay_token,
            }),
        )
        .await;
    }
}

fn boot_failure(failure: GuidedFailureKind, now_ns: u64, seed: u64) -> BootOutcome {
    BootOutcome {
        state: None,
        snapshot: None,
        now_ns,
        choices: Vec::new(),
        failure: Some(failure),
        replay_token: boot_token(seed),
    }
}

/// The token of a trial with no steps: replaying it reopens and checks the boot.
fn boot_token(seed: u64) -> String {
    encode_token(seed, &Tape::Stateful(StatefulTape::default()))
}

#[allow(clippy::result_large_err)]
async fn next_choices(
    port: &mut Port,
    session: &mut Session,
) -> Result<Vec<ChoiceWire>, HostError> {
    match port.choices(session.now_ns, &session.calls).await {
        Ok(reply) => {
            session.state = reply.state.or(session.state.clone());
            Ok(reply.choices)
        }
        Err(e) => Err(e),
    }
}

fn drawable(wires: &[ChoiceWire]) -> Result<Vec<Choice>, String> {
    wires.iter().map(crate::test::drawable_choice).collect()
}

fn empty_frame() -> StepFrame {
    StepFrame {
        phase: crate::tape::StepPhase::Fuzz,
        action_choice: tear_pbt_core::ChoiceAtom::new(0, 1, 0),
        args_tape: tear_pbt_core::PlainTape::default(),
        sched_tape: Vec::new(),
        streams: Vec::new(),
    }
}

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

#[cfg(test)]
mod tests {
    use super::*;
    use crate::run::{
        Acted, Checked, ChoicesReply, HostAdapter, HostCaps, Idle, Opened, Reply,
        Reply as HostReplyKind,
    };
    use crate::tape::decode_token;
    use serde_json::json;

    #[derive(Default)]
    struct OneStep {
        done: bool,
        break_check: bool,
        known_check: bool,
        mixed_check: bool,
        fail_boot_check: bool,
        bad_boot_choice: bool,
        masked_boot_choice: bool,
        fail_choices_after: bool,
    }

    fn unnamed_failure(message: &str, known_bug: bool) -> crate::test::FailureWire {
        crate::test::FailureWire {
            name: None,
            message: message.to_owned(),
            expected: None,
            observed: None,
            pattern: None,
            known_bug,
            issue: None,
        }
    }

    impl OneStep {
        fn check_fails(&self) -> bool {
            self.fail_boot_check || (self.break_check && self.done)
        }

        fn check_failure(&self) -> crate::test::FailureWire {
            if self.known_check {
                crate::test::FailureWire {
                    name: Some("late".to_owned()),
                    message: "known bug late".to_owned(),
                    expected: None,
                    observed: None,
                    pattern: None,
                    known_bug: true,
                    issue: None,
                }
            } else {
                crate::test::FailureWire {
                    name: Some("done-agrees".to_owned()),
                    message: format!("{} != true", self.done),
                    expected: Some(serde_json::value::to_raw_value(&json!(true)).unwrap()),
                    observed: Some(serde_json::value::to_raw_value(&json!(self.done)).unwrap()),
                    pattern: None,
                    known_bug: false,
                    issue: None,
                }
            }
        }

        fn check_failures(&self) -> Vec<crate::test::FailureWire> {
            let mut failures = vec![self.check_failure()];
            if self.mixed_check {
                failures.push(crate::test::FailureWire {
                    name: Some("ordinary-check".to_owned()),
                    message: "the ordinary check failed".to_owned(),
                    expected: None,
                    observed: None,
                    pattern: None,
                    known_bug: false,
                    issue: None,
                });
            }
            failures
        }
    }

    impl HostAdapter for OneStep {
        fn answer(&mut self, need: Need) -> Reply {
            match need {
                Need::Describe => HostReplyKind::Described(Ok(vec![TestInfo {
                    id: "one".to_owned(),
                    description: None,
                    max_steps: Some(4),
                    bug: None,
                    services: None,
                    hosts: vec!["app".to_owned()],
                    concurrency: None,
                    allow_pending: None,
                    processes: None,
                    cover: None,
                }])),
                Need::Open { .. } => HostReplyKind::Opened(Ok(Opened {
                    caps: HostCaps::default(),
                    state: Some(json!({ "done": false })),
                    ..Opened::default()
                })),
                Need::Choices { .. } => {
                    if self.done && self.fail_choices_after {
                        return HostReplyKind::Choices(Err(HostError::assertion(unnamed_failure(
                            "choices broke",
                            false,
                        ))));
                    }
                    if !self.done && self.masked_boot_choice {
                        return HostReplyKind::Choices(Err(HostError::assertion(unnamed_failure(
                            "late feature",
                            true,
                        ))));
                    }
                    let choices = if self.done {
                        Vec::new()
                    } else if self.bad_boot_choice {
                        vec![ChoiceWire::Generated {
                            weight: None,
                            name: "bad".to_owned(),
                            gen: serde_json::value::to_raw_value(&json!({ "kind": "nope" }))
                                .unwrap(),
                        }]
                    } else {
                        vec![ChoiceWire::Exact {
                            weight: None,
                            action: serde_json::value::to_raw_value(&json!({ "kind": "go" }))
                                .unwrap(),
                        }]
                    };
                    HostReplyKind::Choices(Ok(ChoicesReply {
                        choices,
                        ..ChoicesReply::default()
                    }))
                }
                Need::Act { .. } => {
                    self.done = true;
                    HostReplyKind::Acted(Ok(Acted {
                        result: json!(null),
                        commands: Vec::new(),
                        state: Some(json!({ "done": true })),
                        events: Vec::new(),
                        log: None,
                    }))
                }
                Need::Round { .. } => HostReplyKind::Rounded(Ok(crate::run::RoundReply {
                    results: vec![Ok(json!(null))],
                    commands: Vec::new(),
                    state: None,
                    events: Vec::new(),
                    log: None,
                })),
                Need::ServiceReply { .. } => HostReplyKind::ServiceReplied(Ok(())),
                Need::Advance { .. } => HostReplyKind::Advanced(Ok(Idle::default())),
                Need::Close => HostReplyKind::Done(Ok(())),
                Need::Turn { .. } => HostReplyKind::Turned(Ok(Idle::default())),
                Need::Settle => HostReplyKind::Settled(Ok(Idle {
                    snapshot: Some(json!({ "done": self.done })),
                    state: Some(json!({ "done": self.done })),
                    ..Idle::default()
                })),
                Need::Reply { .. } => HostReplyKind::Replied(Ok(Idle {
                    state: Some(json!({ "done": self.done })),
                    ..Idle::default()
                })),
                Need::Check { .. } => HostReplyKind::Checked(Ok(Checked {
                    failures: if self.check_fails() {
                        self.check_failures()
                    } else {
                        Vec::new()
                    },
                    state: Some(if self.check_fails() {
                        json!({ "done": self.done, "checked": true })
                    } else {
                        json!({ "done": self.done })
                    }),
                    ..Checked::default()
                })),
            }
        }
    }

    fn boot(stepper: &mut TestStepper<'_>, host: &mut OneStep) -> BootOutcome {
        loop {
            match stepper.next() {
                StepNext::Need(need) => stepper.report(host.answer(need)),
                StepNext::Booted(boot) => return boot,
                other => panic!("unexpected {other:?}"),
            }
        }
    }

    fn step(stepper: &mut TestStepper<'_>, host: &mut OneStep) -> StepOutcome {
        stepper.send(StepCommand::Step {
            choice: 0,
            frame: None,
        });
        loop {
            match stepper.next() {
                StepNext::Need(need) => stepper.report(host.answer(need)),
                StepNext::Stepped(step) => return step,
                other => panic!("unexpected {other:?}"),
            }
        }
    }

    #[test]
    fn a_live_stepper_boots_steps_and_closes() {
        let cfg = GuidedConfig::new().with_test("one");
        let mut stepper = TestStepper::new(&cfg, 1);
        let mut host = OneStep::default();
        let booted = boot(&mut stepper, &mut host);
        assert!(booted.failure.is_none());
        assert_eq!(booted.choices.len(), 1);
        assert_eq!(booted.state, Some(json!({ "done": false })));
        assert_eq!(booted.snapshot, Some(json!({ "done": false })));
        let Tape::Stateful(tape) = decode_token(&booted.replay_token).expect("a token").tape else {
            panic!("a stateful token");
        };
        assert!(tape.steps.is_empty(), "the boot token has no steps");

        let stepped = step(&mut stepper, &mut host);
        assert!(stepped.failure.is_none());
        assert_eq!(stepped.step.index, 0);
        assert!(stepped.choices.is_empty());
        assert!(!stepped.replay_token.is_empty());
        stepper.send(StepCommand::Close);
        let closed = loop {
            match stepper.next() {
                StepNext::Need(need) => stepper.report(host.answer(need)),
                StepNext::Closed => break true,
                other => panic!("unexpected {other:?}"),
            }
        };
        assert!(closed);
    }

    #[test]
    fn a_boot_check_that_fails_keeps_the_observation_it_checked() {
        let cfg = GuidedConfig::new().with_test("one");
        let mut stepper = TestStepper::new(&cfg, 1);
        let mut host = OneStep {
            fail_boot_check: true,
            ..OneStep::default()
        };
        let booted = boot(&mut stepper, &mut host);
        let failure = booted.failure.expect("the boot check fails");
        assert_eq!(failure.origin("one").operator, "assert:done-agrees");
        assert_eq!(
            booted.state,
            Some(json!({ "done": false, "checked": true }))
        );
        assert_eq!(booted.snapshot, Some(json!({ "done": false })));
        assert!(booted.choices.is_empty());
        let Tape::Stateful(tape) = decode_token(&booted.replay_token).expect("a token").tape else {
            panic!("a stateful token");
        };
        assert!(tape.steps.is_empty());
    }

    #[test]
    fn a_step_that_fails_its_check_keeps_the_observation_it_checked() {
        let cfg = GuidedConfig::new().with_test("one");
        let mut stepper = TestStepper::new(&cfg, 1);
        let mut host = OneStep {
            break_check: true,
            ..OneStep::default()
        };
        let booted = boot(&mut stepper, &mut host);
        assert!(booted.failure.is_none());

        let stepped = step(&mut stepper, &mut host);
        let failure = stepped.failure.expect("the check fails");
        assert_eq!(failure.origin("one").operator, "assert:done-agrees");
        assert_eq!(
            stepped.step.state,
            Some(json!({ "done": true, "checked": true })),
            "the state the check replied with"
        );
        assert_eq!(
            stepped.step.snapshot,
            Some(json!({ "done": true })),
            "the quiet snapshot the check ran against"
        );
        assert_eq!(stepped.step.failures.len(), 1);
    }

    #[test]
    fn an_invalid_choice_fails_the_choices_phase() {
        let cfg = GuidedConfig::new().with_test("one");
        let mut stepper = TestStepper::new(&cfg, 1);
        let mut host = OneStep {
            bad_boot_choice: true,
            ..OneStep::default()
        };
        let booted = boot(&mut stepper, &mut host);
        assert!(booted.failure.is_none());
        assert_eq!(booted.choices.len(), 1);
        let stepped = step(&mut stepper, &mut host);
        let failure = stepped.failure.expect("the choice can't be drawn");
        match &failure {
            GuidedFailureKind::Error { phase, message, .. } => {
                assert_eq!(phase, "choices");
                assert!(message.contains("generator"), "{message}");
            }
            other => panic!("unexpected {other:?}"),
        }
        assert!(stepped.choices.is_empty());
    }

    #[test]
    fn a_known_bug_in_boot_choices_ends_the_trial_cleanly() {
        let cfg = GuidedConfig::new().with_test("one");
        let mut stepper = TestStepper::new(&cfg, 1);
        let mut host = OneStep {
            masked_boot_choice: true,
            ..OneStep::default()
        };
        let booted = boot(&mut stepper, &mut host);
        assert!(booted.failure.is_none(), "{:?}", booted.failure);
        assert!(booted.choices.is_empty());
    }

    #[test]
    fn a_known_bug_in_a_step_check_labels_the_step_like_its_origin() {
        let cfg = GuidedConfig::new()
            .with_test("one")
            .with_masks(crate::guided::Masks::Run);
        let mut stepper = TestStepper::new(&cfg, 1);
        let mut host = OneStep {
            break_check: true,
            known_check: true,
            ..OneStep::default()
        };
        let booted = boot(&mut stepper, &mut host);
        assert!(booted.failure.is_none(), "{:?}", booted.failure);
        let stepped = step(&mut stepper, &mut host);
        let failure = stepped.failure.expect("the known bug fails under run");
        assert_eq!(failure.origin("one").operator, "known-bug:late");
        assert_eq!(stepped.step.failures.len(), 1, "{:?}", stepped.step);
        assert_eq!(stepped.step.failures[0].name, "known-bug:late");
        assert_eq!(
            stepped.step.failures[0].operator,
            failure.origin("one").operator,
            "the step operator matches the origin"
        );
    }

    #[test]
    fn a_mixed_step_check_keeps_the_ordinary_assertion_after_a_known_bug() {
        let cfg = GuidedConfig::new()
            .with_test("one")
            .with_masks(crate::guided::Masks::Run);
        let mut stepper = TestStepper::new(&cfg, 1);
        let mut host = OneStep {
            break_check: true,
            known_check: true,
            mixed_check: true,
            ..OneStep::default()
        };
        let booted = boot(&mut stepper, &mut host);
        assert!(booted.failure.is_none(), "{:?}", booted.failure);
        let stepped = step(&mut stepper, &mut host);
        let failure = stepped.failure.expect("the known bug fails under run");
        assert_eq!(failure.origin("one").operator, "known-bug:late");
        let operators: Vec<&str> = stepped
            .step
            .failures
            .iter()
            .map(|f| f.operator.as_str())
            .collect();
        assert_eq!(
            operators,
            ["known-bug:late", "assert:ordinary-check"],
            "{:?}",
            stepped.step.failures
        );
        assert_eq!(stepped.step.failures[1].name, "ordinary-check");
    }

    #[test]
    fn a_choices_failure_after_a_step_is_reported() {
        let cfg = GuidedConfig::new().with_test("one");
        let mut stepper = TestStepper::new(&cfg, 1);
        let mut host = OneStep {
            fail_choices_after: true,
            ..OneStep::default()
        };
        let booted = boot(&mut stepper, &mut host);
        assert!(booted.failure.is_none());
        let stepped = step(&mut stepper, &mut host);
        let failure = stepped.failure.expect("choices() failed");
        assert_eq!(failure.origin("one").operator, "assert:choices");
        assert!(stepped.choices.is_empty());
    }
}
