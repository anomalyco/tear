//! A plain property whose body is async: `property_async`'s run.
//!
//! The loop is the same one `property` runs ([\`super::drive::run_loop\`]): this driver awaits
//! each body before answering, so trials never overlap (§12.3, async isolation), and the draw,
//! seeds, shrinker, saved failures and report are shared with the sync path. Awaiting the whole
//! run here is `check_async` / `run_async`; `tear-pbt` adds blocking `check` / `run` on top.

use std::collections::BTreeSet;
use std::future::Future;
use std::panic::{catch_unwind, AssertUnwindSafe};
use std::task::Poll;

use super::{
    classify, draw_trial, finish_body, finish_trial, AsyncBody, BodyOutcome, Drawn, PinnedExample,
    PropInput, Property, RunEnv, ShrinkPanicGuard,
};
use crate::failure_db::{FailureDbEntry, FailureOrigin};
use crate::runner::cx::{Events, PropCx, PropOutput, Targets};
use crate::runner::drive::{run_loop, Case, Driver, Trial};
use crate::runner::report::DEFAULT_MAX_VALUE_CHARS;
use crate::runner::{FailureReport, PropertyReport};

impl<G, F, Fut, R, E> Property<G, F, E, AsyncBody>
where
    G: PropInput,
    F: FnMut(PropCx<'static>, G::Value) -> Fut,
    Fut: Future<Output = R>,
    R: PropOutput,
{
    /// Runs the property in a fresh `E` and returns its report (§12.4); panics with the
    /// canonical §12.2 failure report on failure.
    pub async fn check_async(self) -> PropertyReport
    where
        E: RunEnv + Default,
    {
        match self.run_async().await {
            Ok(report) => report,
            Err(report) => panic!("\n{report}"),
        }
    }

    /// Runs the property in a fresh `E` without panicking (see [`Self::run_async_in`]).
    pub async fn run_async(self) -> Result<PropertyReport, Box<FailureReport>>
    where
        E: RunEnv + Default,
    {
        let mut env = E::default();
        // Runs against the concrete E, not behind a trait object: the future stays Send
        // whenever the environment, generator, closure and body are, so a caller can spawn it
        // on a multi-threaded executor (run_async_in remains for environments that aren't).
        self.run_async_with(&mut env).await
    }

    /// Runs the property in `env` and returns its report (§12.4); panics with the canonical §12.2
    /// failure report on failure.
    pub async fn check_async_in(self, env: &mut dyn RunEnv) -> PropertyReport {
        match self.run_async_in(env).await {
            Ok(report) => report,
            Err(report) => panic!("\n{report}"),
        }
    }

    /// Runs the property in `env` without panicking: `Ok(PropertyReport)` on a pass, or the
    /// failure report, whose `property_report` holds the run's report (§12.4).
    pub async fn run_async_in(
        self,
        env: &mut dyn RunEnv,
    ) -> Result<PropertyReport, Box<FailureReport>> {
        self.run_async_with(env).await
    }

    /// [Self::run_async_in] over a concrete environment, which keeps the future's auto traits.
    async fn run_async_with<Env: RunEnv + ?Sized>(
        mut self,
        env: &mut Env,
    ) -> Result<PropertyReport, Box<FailureReport>> {
        self.identify(env);
        let mut max_value_chars = self.max_value_chars.unwrap_or(DEFAULT_MAX_VALUE_CHARS);
        let cfg = self.run_config_or_report(env, &mut max_value_chars)?;
        let store_location = self.store_location(env);
        let mut driver = AsyncDriver {
            gen: &self.gen,
            check_fn: &mut self.check_fn,
            examples: &self.examples,
            env: &mut *env,
            store_location: store_location.as_deref(),
            test_id: &self.test_id,
        };
        let result = run_loop(&cfg, &mut driver).await;
        self.reports(env, result, max_value_chars)
    }
}

/// Runs trials for [`Property::run_async_in`]: draws, then awaits the body before the next trial.
struct AsyncDriver<'a, G: PropInput, F, Env: RunEnv + ?Sized> {
    gen: &'a G,
    check_fn: &'a mut F,
    examples: &'a [PinnedExample<G::Value>],
    env: &'a mut Env,
    store_location: Option<&'a str>,
    test_id: &'a str,
}

impl<G, F, Fut, R, Env> Driver for AsyncDriver<'_, G, F, Env>
where
    G: PropInput,
    F: FnMut(PropCx<'static>, G::Value) -> Fut,
    Fut: Future<Output = R>,
    R: PropOutput,
    Env: RunEnv + ?Sized,
{
    type Value = G::Value;

    async fn trial(&mut self, case: Case) -> Trial<G::Value> {
        let started_ms = self.env.now_ms();
        let (mut trial, value) = match draw_trial(self.gen, self.examples, case) {
            Drawn::Ready(trial, value) => (trial, value),
            Drawn::Aborted(aborted) => {
                return finish_trial(aborted, started_ms, self.env.now_ms());
            }
        };
        let (outcome, events, targets) = eval_body_async(self.check_fn, value.clone()).await;
        finish_body(&mut trial, outcome, events, targets, value);
        finish_trial(trial, started_ms, self.env.now_ms())
    }

    async fn load_failures(&mut self) -> Option<Vec<FailureDbEntry>> {
        let store = self.env.store(self.store_location)?;
        Some(store.load(self.test_id))
    }

    async fn save_failures(&mut self, entries: Vec<FailureDbEntry>) -> Option<String> {
        let store = self.env.store(self.store_location)?;
        store.save(self.test_id, &entries)
    }

    async fn merge_failures(
        &mut self,
        updates: &[FailureDbEntry],
        stale: &BTreeSet<FailureOrigin>,
    ) -> Option<String> {
        let store = self.env.store(self.store_location)?;
        store.merge(self.test_id, updates, stale)
    }

    async fn prune_failures(&mut self, passed_tokens: &BTreeSet<String>) -> bool {
        let Some(store) = self.env.store(self.store_location) else {
            return false;
        };
        store.prune(self.test_id, passed_tokens)
    }

    async fn timestamp(&mut self) -> String {
        self.env.timestamp()
    }

    async fn warn(&mut self, text: String) {
        self.env.warn(&text);
    }

    async fn print(&mut self, text: String) {
        self.env.print(&text);
    }

    fn quiet_shrink_panics(&mut self) -> Option<Box<dyn ShrinkPanicGuard>> {
        self.env.quiet_shrink_panics()
    }
}

/// Awaits the body on ~val~: its verdict, ~collect~ events and ~target~ scores.
async fn eval_body_async<T, F, Fut, R>(check_fn: &mut F, val: T) -> (BodyOutcome, Events, Targets)
where
    F: FnMut(PropCx<'static>, T) -> Fut,
    Fut: Future<Output = R>,
    R: PropOutput,
{
    let (cx, tap) = PropCx::shared();
    // `check_fn(cx, val)` runs in the future's first poll, inside the same `catch_unwind` as every
    // later poll: an `assume!`, `prop_assert!`, `cx` usage error or panic before the body's
    // `async move` block builds its future is a trial verdict, not an unwind out of `run_async`.
    let res = catch_panics(async { check_fn(cx, val).await.into_trial_outcome() }).await;
    let (events, targets) = tap.take();
    (classify(res), events, targets)
}

/// Awaits `fut`, catching a panic in any of its polls, as the sync body's `catch_unwind` does.
async fn catch_panics<F: Future>(fut: F) -> std::thread::Result<F::Output> {
    let mut fut = std::pin::pin!(fut);
    std::future::poll_fn(
        |cx| match catch_unwind(AssertUnwindSafe(|| fut.as_mut().poll(cx))) {
            Ok(Poll::Ready(value)) => Poll::Ready(Ok(value)),
            Ok(Poll::Pending) => Poll::Pending,
            Err(payload) => Poll::Ready(Err(payload)),
        },
    )
    .await
}
