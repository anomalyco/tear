//! A property run its caller drives one trial at a time (§5.1).
//!
//! A language binding that keeps generators and the property in its own language uses this:
//! [`PropertyRun::next`] says what the run needs (a trial, the saved failures, ...), the binding
//! does it, awaiting whatever it likes, and hands the answer to [`PropertyRun::report`]. The run
//! decides everything else (see [`crate::runner::drive`]).
//!
//! ```
//! use tear_pbt_core::runner::{Case, Need, Next, Outcome, PropertyRun, Reply, RunConfig, Trial};
//! use tear_pbt_core::{PlainTape, Profile};
//!
//! let cfg = RunConfig {
//!     test_id: "always-passes".into(),
//!     test_file: None,
//!     profile: Profile::pr_plain(),
//!     seed: 7,
//!     replay: None,
//!     examples: Vec::new(),
//!     coverage: Vec::new(),
//!     suppressed: Default::default(),
//!     show_stats: false,
//! };
//! let mut run = PropertyRun::<u32>::new(cfg);
//! let result = loop {
//!     let reply = match run.next() {
//!         Next::Done(result) => break result,
//!         Next::Need(Need::Trial(Case::Draw(_))) => {
//!             Reply::Trial(Box::new(Trial::new(Outcome::Passed, PlainTape::default())))
//!         }
//!         Next::Need(Need::LoadFailures) => Reply::Failures(None),
//!         Next::Need(_) => Reply::Done,
//!     };
//!     run.report(reply);
//! };
//! assert!(result.failure.is_none());
//! assert_eq!(result.runs, 100);
//! ```

use crate::driven::{Driven, Port, Step};
use crate::failure_db::FailureDbEntry;
use crate::runner::drive::{run_loop, Case, Driver, RunConfig, RunResult, Trial};

/// What a run needs from its caller next. Each has one [`Reply`] (named per variant).
#[derive(Clone, Debug)]
pub enum Need {
    /// Run this trial. `Reply::Trial`.
    Trial(Case),
    /// The saved failures for the run's test. `Reply::Failures` (`None`: no failure store).
    LoadFailures,
    /// Replace the saved failures with these. `Reply::Saved` (where, if saved).
    SaveFailures(Vec<FailureDbEntry>),
    /// The current time as UTC ISO-8601. `Reply::Timestamp`.
    Timestamp,
    /// Show a warning, such as a slow trial. `Reply::Done`.
    Warn(String),
    /// Show the statistics table. `Reply::Done`.
    Print(String),
}

/// The answer to a [`Need`].
#[derive(Clone, Debug)]
pub enum Reply<V> {
    Trial(Box<Trial<V>>),
    Failures(Option<Vec<FailureDbEntry>>),
    Saved(Option<String>),
    Timestamp(String),
    Done,
}

/// What [`PropertyRun::next`] returns: a need, or the run's result.
pub enum Next<V> {
    Need(Need),
    Done(Box<RunResult<V>>),
}

/// A property run driven by its caller. It is `Send`: a caller may drive it from any thread. `V` is the caller's handle on a trial's arguments: the
/// run keeps the handles of failing trials and returns the minimal ones in its result.
pub struct PropertyRun<V> {
    inner: Driven<Need, Reply<V>, RunResult<V>>,
}

#[allow(dead_code)]
fn property_run_is_send<V: Send>() {
    fn send<T: Send>() {}
    send::<PropertyRun<V>>();
}

impl<V: Clone + Send + Sync + 'static> PropertyRun<V> {
    pub fn new(cfg: RunConfig) -> Self {
        Self {
            inner: Driven::new(move |port| async move {
                let mut driver = PortDriver { port };
                run_loop(&cfg, &mut driver).await
            }),
        }
    }

    /// Runs until the run needs something or finishes.
    ///
    /// # Panics
    /// If the last need wasn't answered, or the run already finished.
    #[allow(clippy::should_implement_trait)]
    pub fn next(&mut self) -> Next<V> {
        match self.inner.next() {
            Step::Need(need) => Next::Need(need),
            Step::Done(result) => Next::Done(Box::new(result)),
        }
    }

    /// Answers the need the last [`PropertyRun::next`] returned.
    ///
    /// # Panics
    /// If no need is waiting, or (on the next step) the reply is the wrong kind.
    pub fn report(&mut self, reply: Reply<V>) {
        self.inner.report(reply);
    }
}

struct PortDriver<V> {
    port: Port<Need, Reply<V>>,
}

fn wrong(need: &str) -> ! {
    panic!("the caller answered {need} with the wrong kind of reply")
}

impl<V: Clone + Send + Sync> Driver for PortDriver<V> {
    type Value = V;

    async fn trial(&mut self, case: Case) -> Trial<V> {
        match self.port.ask(Need::Trial(case)).await {
            Reply::Trial(t) => *t,
            _ => wrong("Trial"),
        }
    }

    async fn load_failures(&mut self) -> Option<Vec<FailureDbEntry>> {
        match self.port.ask(Need::LoadFailures).await {
            Reply::Failures(f) => f,
            _ => wrong("LoadFailures"),
        }
    }

    async fn save_failures(&mut self, entries: Vec<FailureDbEntry>) -> Option<String> {
        match self.port.ask(Need::SaveFailures(entries)).await {
            Reply::Saved(at) => at,
            _ => wrong("SaveFailures"),
        }
    }

    async fn timestamp(&mut self) -> String {
        match self.port.ask(Need::Timestamp).await {
            Reply::Timestamp(t) => t,
            _ => wrong("Timestamp"),
        }
    }

    async fn warn(&mut self, text: String) {
        self.port.ask(Need::Warn(text)).await;
    }

    async fn print(&mut self, text: String) {
        self.port.ask(Need::Print(text)).await;
    }
}
