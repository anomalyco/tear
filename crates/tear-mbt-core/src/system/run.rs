//! A system run as a state machine its caller drives, like [`crate::Run`]: the engine asks for
//! one [`SystemNeed`] at a time and the caller answers with the host's or the driver's reply.
//! The engine does no I/O, so it runs anywhere (`wasm32-unknown-unknown` included).

use super::message::{HostReply, Message};
use crate::test::{with_routes, Routes};
use serde::Serialize;
use serde_json::Value;
use std::collections::BTreeMap;
use std::future::Future;
use std::pin::Pin;
use std::sync::{Arc, Mutex};
use std::task::{Context, Poll, Waker};
use tear_protocol::{DriverReply, Schedule, Sent, World};

/// What a turn delivers.
#[derive(Clone, Debug, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub enum TurnItem {
    /// One message.
    Deliver(Box<Message>),
    /// "Your timers are due."
    Timers,
}

/// What a system run needs from its hosts and its driver next.
#[derive(Clone, Debug, PartialEq, Serialize)]
#[serde(tag = "op", rename_all = "camelCase")]
pub enum SystemNeed {
    /// Start a trial on `host` with its static `nodes`.
    #[serde(rename_all = "camelCase")]
    Open {
        host: String,
        seed: u64,
        now_ns: u64,
        nodes: Vec<String>,
        bug: Option<String>,
    },
    /// Run one action on `node`; reply when the node is quiet, with `pending: true` if its
    /// result isn't ready (it comes later as a `done` entry `id`).
    #[serde(rename_all = "camelCase")]
    Act {
        id: u64,
        node: String,
        action: Value,
        now_ns: u64,
        schedules: BTreeMap<String, Schedule>,
    },
    /// Deliver one item to `node`; reply when it is quiet.
    #[serde(rename_all = "camelCase")]
    Turn {
        node: String,
        item: TurnItem,
        now_ns: u64,
        schedules: BTreeMap<String, Schedule>,
    },
    /// Observe `node` (no work): the reply's `result` is its snapshot.
    Settle { node: String, now_ns: u64 },
    /// Drop `node`'s memory, keep its storage.
    Evict { node: String, now_ns: u64 },
    /// Respawn `host`, keeping its data.
    #[serde(rename_all = "camelCase")]
    Restart {
        host: String,
        seed: u64,
        now_ns: u64,
        nodes: Vec<String>,
    },
    /// End the trial on `host`.
    Close { host: String },
    /// Starts the driver's trial.
    DriverOpen { seed: u64, bug: Option<String> },
    /// Asks the test what it offers for the next step.
    DriverChoices { world: World },
    /// Runs the test's act for the step's actions, all in the same tick. Its reply's result is
    /// `{commands}`: the sends, service replies and environment changes the test recorded,
    /// which the engine performs in call order.
    DriverAct { world: World, actions: Vec<Value> },
    /// Delivers one send's reply to the test.
    DriverReply {
        world: World,
        sent: Sent,
        reply: Value,
    },
    /// Runs the test's check.
    DriverCheck { world: World },
    /// Ends the driver's trial.
    DriverClose,
}

/// What [`SystemRun::next`] returns.
#[allow(clippy::large_enum_variant)]
pub enum SystemNext<Out> {
    Need(SystemNeed),
    Done(Out),
}

/// What a need was answered with.
#[derive(Clone, Debug)]
pub enum SystemAnswer {
    Host(HostReply),
    Driver(DriverReply),
}

/// The reply to a need: the host's or driver's reply, or why there is none (the link broke).
pub type SystemReply = Result<SystemAnswer, String>;

pub(crate) enum Phase {
    Running,
    Asking(SystemNeed),
    Waiting,
    Answered(SystemReply),
}

pub(crate) type Exchange = Arc<Mutex<Phase>>;

pub(crate) fn phase(ex: &Exchange) -> std::sync::MutexGuard<'_, Phase> {
    ex.lock().unwrap_or_else(|e| e.into_inner())
}

/// The engine's side of the exchange.
pub(crate) struct SysPort {
    ex: Exchange,
}

impl SysPort {
    pub(crate) fn pair() -> (Exchange, Self) {
        let ex = Arc::new(Mutex::new(Phase::Running));
        (Arc::clone(&ex), Self { ex })
    }

    pub(crate) async fn ask(&self, need: SystemNeed) -> SystemReply {
        Ask {
            ex: &self.ex,
            need: Some(need),
        }
        .await
    }

    /// Asks a host and returns its reply.
    pub(crate) async fn ask_host(&self, need: SystemNeed) -> Result<HostReply, String> {
        match self.ask(need).await? {
            SystemAnswer::Host(reply) => Ok(reply),
            SystemAnswer::Driver(_) => panic!("the driver answered a host need"),
        }
    }

    /// Asks the driver and returns its reply.
    pub(crate) async fn ask_driver(&self, need: SystemNeed) -> Result<DriverReply, String> {
        match self.ask(need).await? {
            SystemAnswer::Driver(reply) => Ok(reply),
            SystemAnswer::Host(_) => panic!("a host answered a driver need"),
        }
    }
}

struct Ask<'a> {
    ex: &'a Exchange,
    need: Option<SystemNeed>,
}

impl Future for Ask<'_> {
    type Output = SystemReply;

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

/// A system run, driven by its caller.
pub struct SystemRun<'a, Out> {
    ex: Exchange,
    fut: Pin<Box<dyn Future<Output = Out> + 'a>>,
    /// The system's routes, for route-qualified action tags while the engine runs.
    routes: Routes,
}

impl<'a, Out: 'a> SystemRun<'a, Out> {
    pub(crate) fn new<F, Fut>(routes: Routes, body: F) -> Self
    where
        F: FnOnce(SysPort) -> Fut,
        Fut: Future<Output = Out> + 'a,
    {
        let ex = Arc::new(Mutex::new(Phase::Running));
        let port = SysPort {
            ex: Arc::clone(&ex),
        };
        Self {
            ex,
            fut: Box::pin(body(port)),
            routes,
        }
    }

    /// What the run needs next, or its result.
    ///
    /// # Panics
    /// If the last need wasn't answered.
    #[allow(clippy::should_implement_trait)]
    pub fn next(&mut self) -> SystemNext<Out> {
        if matches!(*phase(&self.ex), Phase::Waiting) {
            panic!("SystemRun::next: answer the last need with SystemRun::report first");
        }
        let mut cx = Context::from_waker(Waker::noop());
        let fut = &mut self.fut;
        match with_routes(&self.routes, || fut.as_mut().poll(&mut cx)) {
            Poll::Ready(out) => SystemNext::Done(out),
            Poll::Pending => {
                let mut ph = phase(&self.ex);
                match std::mem::replace(&mut *ph, Phase::Waiting) {
                    Phase::Asking(need) => SystemNext::Need(need),
                    _ => panic!("the engine waits only on its needs"),
                }
            }
        }
    }

    /// Answers the need [`SystemRun::next`] returned.
    ///
    /// # Panics
    /// If there's no need to answer.
    pub fn report(&mut self, reply: SystemReply) {
        let mut ph = phase(&self.ex);
        if !matches!(*ph, Phase::Waiting) {
            panic!("SystemRun::report: there's no need to answer (call SystemRun::next first)");
        }
        *ph = Phase::Answered(reply);
    }
}

/// The hosts and driver of a system, answering needs in process (an in-memory system, a test).
pub trait SystemAdapter {
    fn answer(&mut self, need: SystemNeed) -> SystemReply;
}

/// Answers every need of `run` from `adapter` until the run is done.
pub fn drive_system<'a, Out: 'a>(
    mut run: SystemRun<'a, Out>,
    adapter: &mut impl SystemAdapter,
) -> Out {
    loop {
        match run.next() {
            SystemNext::Done(out) => return out,
            SystemNext::Need(need) => {
                let reply = adapter.answer(need);
                run.report(reply);
            }
        }
    }
}
