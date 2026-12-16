//! A bounded counter with a planted Reset bug, served as a tear test.
//!
//! The counter clamps at its cap and never goes below zero. --plant-bug turns on
//! stale-reset: a reset at two or more forgets to zero the counter, and the test's reply
//! assertion catches the reply it returns.

use serde::{Deserialize, Serialize};
use serde_json::Value;
use tear_host::{
    expect_eq, serve_tests, Choice, Failure, Host, HostCtx, Hosts, Sent, Test, TestInfo, World,
};

/// The bug --plant-bug turns on.
const BUG: &str = "stale-reset";

/// The cap the test opens the counter with.
const CAP: u64 = 4;

/// What the test may do.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub enum CounterAction {
    Increment,
    Decrement,
    Reset,
}

/// The app at rest, as recordings and the viewer show it.
#[derive(Clone, Debug, Default, PartialEq, Eq, Serialize)]
pub struct CounterSnapshot {
    pub count: u64,
    pub cap: u64,
}

/// The oracle: the count the app must show, updated with each action.
#[derive(Clone, Debug, Default, PartialEq, Eq, Serialize)]
pub struct CounterState {
    pub count: u64,
}

/// The counter for one trial.
pub struct Counter {
    cap: u64,
    count: u64,
    stale_reset: bool,
}

impl Counter {
    pub const fn new(cap: u64, stale_reset: bool) -> Self {
        Self {
            cap,
            count: 0,
            stale_reset,
        }
    }

    pub const fn count(&self) -> u64 {
        self.count
    }

    pub const fn cap(&self) -> u64 {
        self.cap
    }

    pub const fn snapshot(&self) -> CounterSnapshot {
        CounterSnapshot {
            count: self.count,
            cap: self.cap,
        }
    }

    /// Applies an action and returns the count the app shows after it.
    fn apply(&mut self, action: CounterAction) -> u64 {
        match action {
            CounterAction::Increment => self.count = (self.count + 1).min(self.cap),
            CounterAction::Decrement => self.count = self.count.saturating_sub(1),
            CounterAction::Reset => {
                // Planted bug when enabled: a reset at two or more forgets to zero the counter.
                if !(self.stale_reset && self.count >= 2) {
                    self.count = 0;
                }
            }
        }
        self.count
    }
}

/// The counter app a test opens.
pub struct CounterHost;

impl Host for CounterHost {
    type App = Counter;
    type Action = CounterAction;
    type Reply = u64;
    type Snap = CounterSnapshot;

    fn open(&self, ctx: &HostCtx) -> Result<Counter, Failure> {
        Ok(Counter::new(CAP, ctx.bug.as_deref() == Some(BUG)))
    }

    fn act(
        &self,
        app: &mut Counter,
        action: CounterAction,
        _ctx: &HostCtx,
    ) -> Result<u64, Failure> {
        Ok(app.apply(action))
    }

    fn observe(&self, app: &Counter, _ctx: &HostCtx) -> Option<CounterSnapshot> {
        Some(app.snapshot())
    }
}

pub struct CounterTest;

impl Test for CounterTest {
    type State = CounterState;
    type Action = CounterAction;

    fn info(&self) -> TestInfo {
        TestInfo {
            id: "counter".to_owned(),
            description: Some(
                "Bounded counter with Increment, Decrement and Reset actions".to_owned(),
            ),
            max_steps: Some(16),
            bug: Some(BUG.to_owned()),
            services: None,
            hosts: vec!["counter".to_owned()],
            concurrency: None,
            allow_pending: None,
            processes: None,
            cover: None,
        }
    }

    fn hosts(&self) -> Hosts {
        Hosts::new().host("counter", CounterHost)
    }

    fn state(&self) -> CounterState {
        CounterState::default()
    }

    fn choices(&self, w: &World<'_, CounterState>) -> Vec<Choice<CounterAction>> {
        let app = w.app::<Counter>("counter");
        let mut choices = vec![
            Choice::exact(CounterAction::Increment).weight(2),
            Choice::exact(CounterAction::Reset),
        ];
        if app.count() > 0 {
            choices.push(Choice::exact(CounterAction::Decrement));
        }
        choices
    }

    fn act(&self, w: &mut World<'_, CounterState>, action: CounterAction) -> Result<(), Failure> {
        match action {
            CounterAction::Increment => w.state.count = (w.state.count + 1).min(CAP),
            CounterAction::Decrement => w.state.count = w.state.count.saturating_sub(1),
            CounterAction::Reset => w.state.count = 0,
        }
        w.send("counter", action);
        Ok(())
    }

    fn reply(
        &self,
        w: &mut World<'_, CounterState>,
        _sent: &Sent,
        reply: Value,
    ) -> Result<(), Failure> {
        let reply: u64 = serde_json::from_value(reply).map_err(|e| {
            Failure::assert("reply", format!("the counter's reply isn't a count: {e}"))
        })?;
        expect_eq!("reply", reply, w.state.count);
        Ok(())
    }

    fn check(&self, w: &World<'_, CounterState>) -> Result<(), Failure> {
        let app = w.app::<Counter>("counter");
        expect_eq!("count", app.count(), w.state.count);
        if app.count() > app.cap() {
            return Err(Failure::assert(
                "within-cap",
                format!("count {} > cap {}", app.count(), app.cap()),
            ));
        }
        Ok(())
    }
}

fn main() {
    let tests: Vec<Box<dyn tear_host::ErasedTest>> = vec![Box::new(CounterTest)];
    if let Err(err) = serve_tests(tests) {
        eprintln!("counter host error: {err}");
        std::process::exit(1);
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn open(bug: Option<&str>) -> Counter {
        CounterHost
            .open(&HostCtx {
                seed: 1,
                bug: bug.map(str::to_owned),
                ..HostCtx::default()
            })
            .unwrap()
    }

    /// A counter at two, made by two increments.
    fn at_two(bug: Option<&str>) -> Counter {
        let mut app = open(bug);
        CounterHost
            .act(&mut app, CounterAction::Increment, &HostCtx::default())
            .unwrap();
        CounterHost
            .act(&mut app, CounterAction::Increment, &HostCtx::default())
            .unwrap();
        app
    }

    #[test]
    fn reset_zeroes_the_fixed_counter() {
        let mut app = at_two(None);
        assert_eq!(
            CounterHost
                .act(&mut app, CounterAction::Reset, &HostCtx::default())
                .unwrap(),
            0
        );
        assert_eq!(app.count(), 0);
    }

    #[test]
    fn the_planted_bug_keeps_the_count_at_two() {
        let mut app = at_two(Some(BUG));
        assert_eq!(
            CounterHost
                .act(&mut app, CounterAction::Reset, &HostCtx::default())
                .unwrap(),
            2
        );
        assert_eq!(app.count(), 2);
    }

    #[test]
    fn observe_reports_the_count_and_cap() {
        let app = at_two(None);
        assert_eq!(
            CounterHost.observe(&app, &HostCtx::default()),
            Some(CounterSnapshot { count: 2, cap: CAP })
        );
    }

    #[test]
    fn the_test_declares_one_host() {
        assert_eq!(CounterTest.hosts().names(), ["counter"]);
    }
}
