//! The engine as a state machine its caller drives.
//!
//! Every guided run, replay and shrink is a [`Run`]: the caller asks it what it needs next
//! ([`Run::next`]) and reports the answer ([`Run::report`]), until it's done. A [`Need`] is one
//! thing only the host side can do: open a trial, list its choices, apply an action, settle,
//! read its stand-in services, or close.
//!
//! Actions, replies, snapshots and state are raw JSON: the engine knows nothing of a test's
//! types. The engine never calls out, never blocks, never reads a clock and never touches a
//! process, socket or file, so it embeds anywhere (a WebAssembly module, a language binding, a
//! test runner's event loop) without callbacks into async code.
//!
//! [`drive`] answers needs from a [`HostAdapter`], for Rust hosts and in-memory tests:
//!
//! ```ignore
//! let mut run = Run::guided(&cfg);
//! let report = drive(run, &mut host);
//! ```

use crate::schedule::ScheduleLog;
use crate::test::ReplyPart;
use serde_json::Value;
use std::future::Future;
use std::pin::Pin;
use std::sync::{Arc, Mutex};
use std::task::{Context, Poll, Waker};
use tear_protocol::{
    ChoiceWire, Command, ErrorKind, Event, FailureWire, OpenCall, StepSchedules, TestInfo,
};

/// What a run needs from the host side next. Each has exactly one [`Reply`] kind.
pub enum Need {
    /// Lists the tests the host serves. Allowed before `open`.
    Describe,
    /// Starts a trial of `test` with this seed, planting `bug` when set and starting stand-ins
    /// for `services`.
    Open {
        test: String,
        seed: u64,
        bug: Option<String>,
        services: Vec<String>,
    },
    /// What the test offers for the next step, given the calls its services hold open.
    Choices { now_ns: u64, calls: Vec<OpenCall> },
    /// Runs one action; `schedules` picks a host's own task and database-statement order when it
    /// schedules them. Its reply carries the commands the action recorded, for the engine to
    /// perform before it settles.
    Act {
        action: Value,
        schedules: StepSchedules,
    },
    /// Runs overlapping actions as a concurrent round, all in the same tick. Its reply carries
    /// the commands the round recorded, in action order.
    Round {
        actions: Vec<Value>,
        schedules: StepSchedules,
    },
    /// Answers (or ends) the open stand-in call `call` with `part`.
    ServiceReply {
        service: String,
        call: String,
        part: ReplyPart,
    },
    /// Moves a local host's virtual clock forward by `by_ns`.
    Advance { by_ns: u64 },
    /// Delivers the host's due timers and runs it until quiet, then reports its events and
    /// state (the observation itself comes with [`Need::Settle`]).
    Turn { schedules: StepSchedules },
    /// Observes the host: its snapshot, events and the calls its services hold open.
    Settle,
    /// Runs the test's `check`, given its open calls.
    Check { now_ns: u64, calls: Vec<OpenCall> },
    /// Delivers the replies the last act's sends received to the test's `reply`, given its
    /// open calls.
    Reply { now_ns: u64, calls: Vec<OpenCall> },
    /// Ends the trial.
    Close,
}

impl std::fmt::Debug for Need {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        match self {
            Self::Describe => f.write_str("Describe"),
            Self::Open {
                test, seed, bug, ..
            } => f
                .debug_struct("Open")
                .field("test", test)
                .field("seed", seed)
                .field("bug", bug)
                .finish_non_exhaustive(),
            Self::Choices { now_ns, calls } => f
                .debug_struct("Choices")
                .field("now_ns", now_ns)
                .field("calls", &calls.len())
                .finish(),
            Self::Act { action, schedules } => f
                .debug_struct("Act")
                .field("action", action)
                .field("schedules", schedules)
                .finish(),
            Self::Round { actions, schedules } => f
                .debug_struct("Round")
                .field("actions", actions)
                .field("schedules", schedules)
                .finish(),
            Self::ServiceReply {
                service,
                call,
                part,
            } => f
                .debug_struct("ServiceReply")
                .field("service", service)
                .field("call", call)
                .field("part", part)
                .finish(),
            Self::Advance { by_ns } => f.debug_struct("Advance").field("by_ns", by_ns).finish(),
            Self::Turn { schedules } => f
                .debug_struct("Turn")
                .field("schedules", schedules)
                .finish(),
            Self::Settle => f.write_str("Settle"),
            Self::Check { now_ns, calls } => f
                .debug_struct("Check")
                .field("now_ns", now_ns)
                .field("calls", &calls.len())
                .finish(),
            Self::Reply { now_ns, calls } => f
                .debug_struct("Reply")
                .field("now_ns", now_ns)
                .field("calls", &calls.len())
                .finish(),
            Self::Close => f.write_str("Close"),
        }
    }
}

/// The decisions a host made during one request, by stream: its runtime stream and its database
/// stream. A stream with no decisions is `None`.
#[derive(Clone, Debug, Default)]
pub struct StreamLogs {
    pub runtime: Option<ScheduleLog>,
    pub db: Option<ScheduleLog>,
}

/// Why a host refused a need: an assertion it reported, or a transport, protocol or runtime
/// problem. A failed reply may still carry the test's state and its events.
#[derive(Clone, Debug, Default)]
pub struct HostError {
    pub failure: Option<FailureWire>,
    /// The host protocol's error kind, when the host said why: a no-quiet error keeps its own
    /// identity instead of becoming an `error:<phase>`.
    pub kind: Option<ErrorKind>,
    pub message: String,
    /// Where the host threw: a few stack frames, one per line, when the host sent them.
    pub stack: Option<String>,
    pub state: Option<Value>,
    pub events: Vec<Event>,
    pub log: Option<StreamLogs>,
    /// The hook that failed, when it isn't the op that reports it: state, or check inside boot.
    pub phase: Option<String>,
}

impl HostError {
    /// A problem outside the test's assertions.
    pub fn other(message: impl Into<String>) -> Self {
        Self {
            message: message.into(),
            ..Self::default()
        }
    }

    /// An assertion failure the host reported.
    pub fn assertion(failure: FailureWire) -> Self {
        Self {
            message: failure.message.clone(),
            failure: Some(failure),
            ..Self::default()
        }
    }

    pub fn message(&self) -> String {
        self.message.clone()
    }

    #[must_use]
    pub fn with_kind(mut self, kind: Option<ErrorKind>) -> Self {
        self.kind = kind;
        self
    }

    #[must_use]
    pub fn with_state(mut self, state: Option<Value>) -> Self {
        self.state = state;
        self
    }

    #[must_use]
    pub fn with_events(mut self, events: Vec<Event>) -> Self {
        self.events = events;
        self
    }

    #[must_use]
    pub fn with_log(mut self, log: Option<StreamLogs>) -> Self {
        self.log = log;
        self
    }

    #[must_use]
    pub fn with_phase(mut self, phase: Option<String>) -> Self {
        self.phase = phase;
        self
    }

    #[must_use]
    pub fn with_stack(mut self, stack: Option<String>) -> Self {
        self.stack = stack;
        self
    }

    /// The assertion failure, when the host reported one.
    pub fn failure(&self) -> Option<&FailureWire> {
        self.failure.as_ref()
    }
}

impl From<String> for HostError {
    fn from(message: String) -> Self {
        Self::other(message)
    }
}

/// What the host can do for this trial, answered by `open`.
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
pub struct HostCaps {
    /// It schedules its own tasks: steps carry a `Schedule` and replies a log.
    pub schedules: bool,
}

/// What `open` reported.
#[derive(Clone, Debug, Default)]
pub struct Opened {
    pub caps: HostCaps,
    pub state: Option<Value>,
    pub events: Vec<Event>,
    pub log: Option<StreamLogs>,
    /// The host's clock once open, when it runs ahead of the request's.
    pub now_ns: Option<u64>,
    /// Labels the host's boot check collected inside `open`.
    pub labels: Vec<tear_protocol::Label>,
}

/// What `choices` offered.
#[derive(Clone, Debug, Default)]
pub struct ChoicesReply {
    pub choices: Vec<ChoiceWire>,
    pub state: Option<Value>,
    pub events: Vec<Event>,
    pub log: Option<StreamLogs>,
}

/// What one action did.
#[derive(Clone, Debug)]
pub struct Acted {
    pub result: Value,
    /// The service replies and environment changes the action recorded, for the engine to
    /// perform before settling.
    pub commands: Vec<Command>,
    pub state: Option<Value>,
    pub events: Vec<Event>,
    pub log: Option<StreamLogs>,
}

/// What a concurrent round did: each action's result, in action order.
#[derive(Clone, Debug)]
pub struct RoundReply {
    pub results: Vec<Result<Value, FailureWire>>,
    /// Every action's commands, in action order.
    pub commands: Vec<Command>,
    pub state: Option<Value>,
    pub events: Vec<Event>,
    pub log: Option<StreamLogs>,
}

/// What a turn or a settle reported.
#[derive(Clone, Debug, Default)]
pub struct Idle {
    pub events: Vec<Event>,
    /// The node's snapshot (a settle's).
    pub snapshot: Option<Value>,
    pub state: Option<Value>,
    /// The calls the stand-in services hold open.
    pub calls: Vec<OpenCall>,
    pub log: Option<StreamLogs>,
    /// The host's clock once quiet, when it ran ahead of the request's.
    pub now_ns: Option<u64>,
}

/// What a `check` reported.
#[derive(Clone, Debug, Default)]
pub struct Checked {
    pub failures: Vec<FailureWire>,
    pub state: Option<Value>,
    pub events: Vec<Event>,
    pub log: Option<StreamLogs>,
    pub labels: Vec<tear_protocol::Label>,
}

/// The answer to a [`Need`].
pub enum Reply {
    Described(Result<Vec<TestInfo>, HostError>),
    Opened(Result<Opened, HostError>),
    Choices(Result<ChoicesReply, HostError>),
    Acted(Result<Acted, HostError>),
    Rounded(Result<RoundReply, HostError>),
    ServiceReplied(Result<(), String>),
    Advanced(Result<Idle, String>),
    Turned(Result<Idle, HostError>),
    Settled(Result<Idle, HostError>),
    Replied(Result<Idle, HostError>),
    Checked(Result<Checked, HostError>),
    Done(Result<(), String>),
}

/// What [`Run::next`] returns: a need, or the run's result.
pub enum Next<Out> {
    Need(Need),
    Done(Out),
}

/// Answers a run's needs. `tear-run` does it over the host protocol and stand-in services;
/// an in-memory test answers it directly.
pub trait HostAdapter {
    fn answer(&mut self, need: Need) -> Reply;
}

#[allow(clippy::large_enum_variant)]
pub(crate) enum Phase {
    Running,
    Asking(Need),
    Waiting,
    Answered(Reply),
}

/// The exchange's storage. A mutex, not a `RefCell`, so a binding that moves a run between
/// threads can share it.
pub(crate) type Exchange = Arc<Mutex<Phase>>;

pub(crate) fn phase(ex: &Exchange) -> std::sync::MutexGuard<'_, Phase> {
    ex.lock().unwrap_or_else(|e| e.into_inner())
}

/// The engine's side of the exchange: how engine code asks for a [`Need`] and awaits its reply.
pub(crate) struct Port {
    ex: Exchange,
}

/// A port and its exchange, for a stepper that drives a run a step at a time.
pub(crate) fn pair() -> (Exchange, Port) {
    let ex = Arc::new(Mutex::new(Phase::Running));
    (Arc::clone(&ex), Port { ex })
}

struct Ask<'a> {
    ex: &'a Exchange,
    need: Option<Need>,
}

impl Future for Ask<'_> {
    type Output = Reply;

    fn poll(mut self: Pin<&mut Self>, _: &mut Context<'_>) -> Poll<Self::Output> {
        let mut ph = phase(self.ex);
        if let Some(need) = self.need.take() {
            *ph = Phase::Asking(need);
            return Poll::Pending;
        }
        match std::mem::replace(&mut *ph, Phase::Running) {
            Phase::Answered(reply) => Poll::Ready(reply),
            other => {
                *ph = other;
                Poll::Pending
            }
        }
    }
}

impl Unpin for Ask<'_> {}

fn unexpected(need: &str) -> ! {
    panic!("the driver answered {need} with the wrong kind of reply")
}

#[allow(clippy::result_large_err)]
impl Port {
    async fn ask(&self, need: Need) -> Reply {
        Ask {
            ex: &self.ex,
            need: Some(need),
        }
        .await
    }

    pub(crate) async fn describe(&mut self) -> Result<Vec<TestInfo>, HostError> {
        match self.ask(Need::Describe).await {
            Reply::Described(r) => r,
            _ => unexpected("Describe"),
        }
    }

    pub(crate) async fn open(
        &mut self,
        test: &str,
        seed: u64,
        bug: Option<&str>,
        services: &[String],
    ) -> Result<Opened, HostError> {
        let need = Need::Open {
            test: test.to_owned(),
            seed,
            bug: bug.map(str::to_owned),
            services: services.to_vec(),
        };
        match self.ask(need).await {
            Reply::Opened(r) => r,
            _ => unexpected("Open"),
        }
    }

    pub(crate) async fn choices(
        &mut self,
        now_ns: u64,
        calls: &[OpenCall],
    ) -> Result<ChoicesReply, HostError> {
        let need = Need::Choices {
            now_ns,
            calls: calls.to_vec(),
        };
        match self.ask(need).await {
            Reply::Choices(r) => r,
            _ => unexpected("Choices"),
        }
    }

    pub(crate) async fn act(
        &mut self,
        action: &Value,
        schedules: StepSchedules,
    ) -> Result<Acted, HostError> {
        let need = Need::Act {
            action: action.clone(),
            schedules,
        };
        match self.ask(need).await {
            Reply::Acted(r) => r,
            _ => unexpected("Act"),
        }
    }

    pub(crate) async fn round(
        &mut self,
        actions: &[Value],
        schedules: StepSchedules,
    ) -> Result<RoundReply, HostError> {
        let need = Need::Round {
            actions: actions.to_vec(),
            schedules,
        };
        match self.ask(need).await {
            Reply::Rounded(r) => r,
            _ => unexpected("Round"),
        }
    }

    pub(crate) async fn service_reply(
        &mut self,
        service: &str,
        call: &str,
        part: &ReplyPart,
    ) -> Result<(), String> {
        let need = Need::ServiceReply {
            service: service.to_owned(),
            call: call.to_owned(),
            part: part.clone(),
        };
        match self.ask(need).await {
            Reply::ServiceReplied(r) => r,
            _ => unexpected("ServiceReply"),
        }
    }

    pub(crate) async fn advance(&mut self, by_ns: u64) -> Result<Idle, String> {
        match self.ask(Need::Advance { by_ns }).await {
            Reply::Advanced(r) => r,
            _ => unexpected("Advance"),
        }
    }

    pub(crate) async fn turn(&mut self, schedules: StepSchedules) -> Result<Idle, HostError> {
        match self.ask(Need::Turn { schedules }).await {
            Reply::Turned(r) => r,
            _ => unexpected("Turn"),
        }
    }

    pub(crate) async fn settle(&mut self) -> Result<Idle, HostError> {
        match self.ask(Need::Settle).await {
            Reply::Settled(r) => r,
            _ => unexpected("Settle"),
        }
    }

    pub(crate) async fn check(
        &mut self,
        now_ns: u64,
        calls: &[OpenCall],
    ) -> Result<Checked, HostError> {
        let need = Need::Check {
            now_ns,
            calls: calls.to_vec(),
        };
        match self.ask(need).await {
            Reply::Checked(r) => r,
            _ => unexpected("Check"),
        }
    }

    pub(crate) async fn reply(
        &mut self,
        now_ns: u64,
        calls: &[OpenCall],
    ) -> Result<Idle, HostError> {
        let need = Need::Reply {
            now_ns,
            calls: calls.to_vec(),
        };
        match self.ask(need).await {
            Reply::Replied(r) => r,
            _ => unexpected("Reply"),
        }
    }

    pub(crate) async fn close(&mut self) -> Result<(), String> {
        match self.ask(Need::Close).await {
            Reply::Done(r) => r,
            _ => unexpected("Close"),
        }
    }
}

/// A run of the engine, driven by its caller (see the module comment).
pub struct Run<'a, Out> {
    ex: Exchange,
    fut: Pin<Box<dyn Future<Output = Out> + 'a>>,
}

impl<'a, Out: 'a> Run<'a, Out> {
    /// A run of the engine code `body` builds from its [`Port`].
    pub(crate) fn new<F, Fut>(body: F) -> Self
    where
        F: FnOnce(Port) -> Fut,
        Fut: Future<Output = Out> + 'a,
    {
        let ex = Arc::new(Mutex::new(Phase::Running));
        let port = Port {
            ex: Arc::clone(&ex),
        };
        Self {
            ex,
            fut: Box::pin(body(port)),
        }
    }

    /// What the run needs next, or its result. Answer a need with [`Run::report`] before asking
    /// again.
    ///
    /// # Panics
    /// If the last need wasn't answered.
    // A run isn't an iterator: each need must be answered before the next one.
    #[allow(clippy::should_implement_trait)]
    pub fn next(&mut self) -> Next<Out> {
        if matches!(*phase(&self.ex), Phase::Waiting) {
            panic!("Run::next: answer the last need with Run::report first");
        }
        let mut cx = Context::from_waker(Waker::noop());
        match self.fut.as_mut().poll(&mut cx) {
            Poll::Ready(out) => Next::Done(out),
            Poll::Pending => {
                let mut ph = phase(&self.ex);
                match std::mem::replace(&mut *ph, Phase::Waiting) {
                    Phase::Asking(need) => Next::Need(need),
                    _ => panic!("the engine waits only on its needs"),
                }
            }
        }
    }

    /// Answers the need [`Run::next`] returned.
    ///
    /// # Panics
    /// If there's no need to answer.
    pub fn report(&mut self, reply: Reply) {
        let mut ph = phase(&self.ex);
        if !matches!(*ph, Phase::Waiting) {
            panic!("Run::report: there's no need to answer (call Run::next first)");
        }
        *ph = Phase::Answered(reply);
    }
}

/// Answers every need of `run` from `host` until the run is done: the loop for Rust hosts.
pub fn drive<'a, Out: 'a>(mut run: Run<'a, Out>, host: &mut (impl HostAdapter + ?Sized)) -> Out {
    loop {
        match run.next() {
            Next::Done(out) => return out,
            Next::Need(need) => run.report(host.answer(need)),
        }
    }
}
