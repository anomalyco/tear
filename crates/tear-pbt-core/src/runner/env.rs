//! What a property run needs from outside the library.
//!
//! tear-pbt-core does no I/O: no files, environment variables, clock, system randomness or
//! printing. A run asks its [`RunEnv`] for those. [`NoEnv`] has none of them (embedded runs: no
//! saved failures, no time limits, seed 0 unless one is given). The `tear-pbt` crate provides
//! the environment for `cargo test`: `PBT_*` variables, failures saved in `.tear-failures/`, OS
//! entropy, the clock and stdout.

use crate::failure_db::{FailureDbEntry, FailureOrigin};
use crate::runner::cargo_target::{CargoReplay, CargoTarget};
use crate::runner::profile::EnvOverrides;
use std::collections::BTreeSet;
use std::panic::Location;

/// Where a run's failures are kept between runs, by test id.
pub trait FailureStore {
    /// The entries saved for `test_id`, in the order they were saved.
    fn load(&mut self, test_id: &str) -> Vec<FailureDbEntry>;
    /// Replaces the entries saved for `test_id` (none: forgets it). Returns where they were
    /// saved, for the failure report.
    fn save(&mut self, test_id: &str, entries: &[FailureDbEntry]) -> Option<String>;
    /// Applies updates under one read-modify-write (issue #172). `None` = not supported; the caller
    /// falls back to load + merge_entries + save.
    fn merge(
        &mut self,
        _test_id: &str,
        _updates: &[FailureDbEntry],
        _stale: &BTreeSet<FailureOrigin>,
    ) -> Option<String> {
        None
    }
    /// Drops passed tokens under one read-modify-write; true when it applied and dropped any.
    /// `false` = not supported or nothing dropped; the caller falls back to load + prune_entries + save.
    fn prune(&mut self, _test_id: &str, _passed_tokens: &BTreeSet<String>) -> bool {
        false
    }
}

/// Silences panic messages while the shrinker re-runs a failure, until it is dropped.
///
/// The shrinker runs a failing property many times to minimize it, and each attempt panics. A
/// run's environment returns one of these from [`RunEnv::quiet_shrink_panics`], so those
/// expected panics don't print a `thread … panicked at …` line each and bury the report.
/// Dropping it restores the panic hook that was in place before, including when the shrink
/// returns early or unwinds.
pub trait ShrinkPanicGuard: Send {}

/// What a property run asks of the world it runs in. Every method has a default that does
/// nothing, so an environment implements only what it has.
pub trait RunEnv {
    /// Settings from outside the code, such as `PBT_SEED` and `PBT_REPLAY`.
    fn overrides(&mut self) -> Result<EnvOverrides, String> {
        Ok(EnvOverrides::default())
    }

    /// The failure store for `location` (`Property::failure_dir` or `PBT_FAILURE_DIR`, if
    /// set), or none.
    fn store(&mut self, location: Option<&str>) -> Option<&mut dyn FailureStore> {
        let _ = location;
        None
    }

    /// A seed for a run that wasn't given one.
    fn entropy(&mut self) -> u64 {
        0
    }

    /// Milliseconds on a monotonic clock, for slow-trial health checks and shrink times.
    /// Without a clock, nothing is slow.
    fn now_ms(&mut self) -> u64 {
        0
    }

    /// The current time as UTC ISO-8601, recorded with saved failures.
    fn timestamp(&mut self) -> String {
        String::new()
    }

    /// Shows a statistics table.
    fn print(&mut self, text: &str) {
        let _ = text;
    }

    /// Shows a warning, such as a slow trial.
    fn warn(&mut self, text: &str) {
        let _ = text;
    }

    /// The test id and replay command for a property that wasn't given an id, made at `caller`.
    /// `None`: `file:line`.
    fn identity(&mut self, caller: &Location<'static>) -> Option<(String, String)> {
        let _ = caller;
        None
    }

    /// The test id and `cargo test` replay of a property made at `caller` that wasn't given an
    /// id, when the environment runs it as a cargo test. Tried before [`RunEnv::identity`].
    fn cargo_identity(&mut self, caller: &Location<'static>) -> Option<(String, CargoReplay)> {
        let _ = caller;
        None
    }

    /// The cargo target that compiles `file` (a test's `file!()`), for the replay command of a
    /// failure report: it's asked only once a property has failed. `None`: no target.
    fn cargo_target(&mut self, file: &str) -> Option<CargoTarget> {
        let _ = file;
        None
    }

    /// Silences panic messages on this thread until the returned guard drops: the confirmation
    /// replay and the shrinker re-run the failing property many times, and each attempt panics.
    /// `None` when there is no panic output to silence (an embedded engine, or a binding whose
    /// caller runs the property).
    fn quiet_shrink_panics(&mut self) -> Option<Box<dyn ShrinkPanicGuard>> {
        None
    }

    /// Claims `PBT_REPLAY` for `test_id` in this process (§7.5): only one property may replay
    /// a process-wide token. The default accepts every claim; an environment that runs many
    /// properties keeps a registry and rejects a second, different one.
    fn claim_replay(&mut self, token: &str, test_id: &str) -> Result<(), String> {
        let _ = (token, test_id);
        Ok(())
    }
}

/// An environment with nothing in it: see the module comment.
#[derive(Clone, Copy, Debug, Default)]
pub struct NoEnv;

impl RunEnv for NoEnv {}
