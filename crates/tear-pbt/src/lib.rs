//! tear-pbt: property-based testing for Rust under `cargo test`.
//!
//! This is [`tear_pbt_core`] (generators, choice tapes, the shrinker, replay tokens), re-exported
//! whole, with the environment a property needs on a real machine: [`StdEnv`] reads the `PBT_*`
//! variables, keeps failures in `.tear-failures/<test-id>.jsonl`
//! ([`FileStore`]), seeds unseeded runs from OS entropy, times trials and prints. [`property`]
//! here builds a property that `check()`s and `run()`s in it, [`property_async`] the same with
//! an async body, and `#[tear_pbt::test]` registers one with `cargo test`. A Rust user adds this
//! one crate.

use std::future::Future;

/// The generator module under a name that is not a keyword: `gen` is reserved in the Rust 2024
/// edition, where this is the module to reach for (`gen` still works in edition 2021, or as
/// `r#gen`).
pub use tear_pbt_core::gen as gens;
pub use tear_pbt_core::*;
pub use tear_pbt_core::{assume, prop_assert, prop_assert_eq, prop_assert_ne};
pub use tear_pbt_macros::{test, Arbitrary};

mod block_on;
mod quiet;
mod std_env;

pub use block_on::block_on;
pub use std_env::{
    now_utc_iso8601, os_entropy_seed, resolve_failure_dir, FileStore, StdEnv,
    PHASE3_BUDGET_PER_RUN_MS,
};

/// Constructs a property over a generator or tuple of generators (§5.1) that runs in
/// [`StdEnv`]: `.check()` saves failures to `.tear-failures/` and honours `PBT_*`.
#[track_caller]
pub fn property<G, F, R>(gen: G, check_fn: F) -> Property<G, F, StdEnv>
where
    G: tear_pbt_core::runner::PropInput,
    F: FnMut(&mut tear_pbt_core::PropCx<'_>, G::Value) -> R,
    R: tear_pbt_core::runner::PropOutput,
{
    tear_pbt_core::property(gen, check_fn).in_env()
}

/// Constructs a property whose body is async (§5.1) that runs in [`StdEnv`]:
/// `|mut cx, value| async move { … }`. The body owns its context, and the run waits for each
/// body before the next trial. `.check()` and `.run()` (from [`BlockOnAsyncProperty`], which
/// [`prelude`] re-exports) block on [`block_on`]; `.check_async().await` and
/// `.run_async().await` run inside an executor you already have.
#[track_caller]
pub fn property_async<G, F, Fut, R>(gen: G, check_fn: F) -> AsyncProperty<G, F, StdEnv>
where
    G: tear_pbt_core::runner::PropInput,
    F: FnMut(tear_pbt_core::PropCx<'static>, G::Value) -> Fut,
    Fut: Future<Output = R>,
    R: tear_pbt_core::runner::PropOutput,
{
    tear_pbt_core::property_async(gen, check_fn).in_env()
}

/// Blocking `check` and `run` for an async property in environment `E`, on [`block_on`].
///
/// It is a trait because `tear-pbt` can't add inherent methods to `tear-pbt-core`'s
/// [`AsyncProperty`]: import it with `property_async` ([`prelude`] re-exports it) to call
/// `.check()` or `.run()`.
///
/// `cargo test`'s thread has no async runtime, so the property is awaited to completion the same
/// way `#[tear_pbt::test]` runs an `async fn`. Inside a runtime, await
/// [`Property::check_async`] or [`Property::run_async`] instead. `check` and `run` need
/// `E: Default`; `check_in` and `run_in` take any [`RunEnv`].
pub trait BlockOnAsyncProperty<E: RunEnv = StdEnv> {
    /// Runs the property and returns its report (§12.4); panics with the failure report.
    fn check(self) -> PropertyReport
    where
        E: Default;

    /// Runs the property without panicking: `Ok(PropertyReport)`, or its failure report.
    fn run(self) -> Result<PropertyReport, Box<FailureReport>>
    where
        E: Default;

    /// [`BlockOnAsyncProperty::check`] in `env`.
    fn check_in(self, env: &mut dyn RunEnv) -> PropertyReport;

    /// [`BlockOnAsyncProperty::run`] in `env`.
    fn run_in(self, env: &mut dyn RunEnv) -> Result<PropertyReport, Box<FailureReport>>;
}

impl<G, F, Fut, R, E> BlockOnAsyncProperty<E> for AsyncProperty<G, F, E>
where
    G: tear_pbt_core::runner::PropInput,
    F: FnMut(tear_pbt_core::PropCx<'static>, G::Value) -> Fut,
    Fut: Future<Output = R>,
    R: tear_pbt_core::runner::PropOutput,
    E: RunEnv,
{
    #[track_caller]
    fn check(self) -> PropertyReport
    where
        E: Default,
    {
        match block_on(self.run_async()) {
            Ok(report) => report,
            Err(report) => panic!("\n{report}"),
        }
    }

    fn run(self) -> Result<PropertyReport, Box<FailureReport>>
    where
        E: Default,
    {
        block_on(self.run_async())
    }

    #[track_caller]
    fn check_in(self, env: &mut dyn RunEnv) -> PropertyReport {
        match block_on(self.run_async_in(env)) {
            Ok(report) => report,
            Err(report) => panic!("\n{report}"),
        }
    }

    fn run_in(self, env: &mut dyn RunEnv) -> Result<PropertyReport, Box<FailureReport>> {
        block_on(self.run_async_in(env))
    }
}

/// The common types, generators and macros, with [`property`] and [`property_async`] running in
/// [`StdEnv`]. Generators are reachable as [`gens`], a name that is not a keyword in the Rust
/// 2024 edition; the prelude re-exports both [`gens`] and, for edition 2021, `gen`.
pub mod prelude {
    pub use crate::{property, property_async, BlockOnAsyncProperty};
    pub use tear_pbt_core::prelude::*;
    pub use tear_pbt_macros::Arbitrary;
}
