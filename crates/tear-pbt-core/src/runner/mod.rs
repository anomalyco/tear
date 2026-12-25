//! Plain property builder and 5-phase execution engine (§5, §8, §12).

pub mod async_run;
pub mod cargo_target;
pub mod coverage;
pub mod cx;
pub mod drive;
pub mod env;
pub mod profile;
pub mod report;
pub mod run;
pub mod run_report;
pub mod target;

pub use cargo_target::{
    resolve_cargo_target, CargoReplay, CargoTarget, DeclaredTarget, TargetKind,
};
pub use coverage::{
    coverage_status, wilson, CoverageResult, CoverageStatus, COVERAGE_BATCH, COVERAGE_CAP_FACTOR,
    COVERAGE_TOLERANCE, COVERAGE_Z,
};
pub use cx::{AssumeRejected, PropCx, PropInput, PropOutput};
pub use drive::{
    verdict_label, Case, FailureKind, Outcome, RunConfig, RunFailure, RunResult, SecondaryFailure,
    Source, Trial,
};
pub use env::{FailureStore, NoEnv, RunEnv, ShrinkPanicGuard};
pub use profile::{
    current_attr_defaults, derive_test_id, lookup_profile, register_profile, with_attr_defaults,
    AttrDefaults, EnvOverrides, Profile,
};
pub use report::{FailureReport, SecondaryFailureSummary};
pub use run::{Need, Next, PropertyRun, Reply};
pub use run_report::{FailureSummary, PropertyReport, ReportStatus, StatisticsEntry, TargetBest};
use std::collections::BTreeSet;
use std::panic::{catch_unwind, AssertUnwindSafe};
pub use target::{ArchiveEntry, MutationStep, TargetArchive};

use crate::failure_db::{FailureDbEntry, FailureOrigin};
use crate::prng::SplitMix64;
use crate::runner::cx::{
    AssumeRejectedMarker, Events, OriginFailureMarker, Targets, TrialBodyAbort, UsageErrorMarker,
};
use crate::runner::drive::{run_loop, Driver};
use crate::source::ChoiceSource;
use crate::stats::HealthCheck;
use crate::tape::{DrawAbort, PlainTape};

#[derive(Clone)]
pub(crate) struct PinnedExample<T> {
    value: T,
    xfail: bool,
}

/// Constructs a plain property over a generator or tuple of generators (§5.1).
#[track_caller]
pub fn property<G, F, R>(gen: G, check_fn: F) -> Property<G, F>
where
    G: PropInput,
    F: FnMut(&mut PropCx<'_>, G::Value) -> R,
    R: PropOutput,
{
    base_property(gen, check_fn)
}

/// Constructs a property whose body is async (§5.1): `|mut cx, value| async move { … }`.
///
/// The body owns its context (the future it returns holds it), so it is `mut cx` there, and its
/// `collect` and `target` calls reach the run when the future settles. Everything else — the
/// builder, the five phases, shrinking and the report — is [`property`]'s: the run waits for
/// each body before starting the next trial (§12.3, async isolation).
#[track_caller]
pub fn property_async<G, F, Fut, R>(gen: G, check_fn: F) -> Property<G, F, NoEnv, AsyncBody>
where
    G: PropInput,
    F: FnMut(PropCx<'static>, G::Value) -> Fut,
    Fut: std::future::Future<Output = R>,
    R: PropOutput,
{
    base_property(gen, check_fn)
}

/// A plain property's body kind: synchronous, [`property`].
pub struct SyncBody;
/// A plain property's body kind: async, [`property_async`].
pub struct AsyncBody;

/// A plain property over an async body: `property_async`'s builder, with `check_async` and
/// `run_async`, and (in `tear-pbt`) blocking `check` and `run`.
pub type AsyncProperty<G, F, E = NoEnv> = Property<G, F, E, AsyncBody>;

#[track_caller]
fn base_property<G, F, K>(gen: G, check_fn: F) -> Property<G, F, NoEnv, K>
where
    G: PropInput,
{
    let caller = std::panic::Location::caller();
    let (test_id, replay_cmd, cargo_replay, named) = match profile::attr_identity() {
        Some((id, replay)) => (id, replay.command(None), Some(replay), true),
        None => {
            let id = format!("{}:{}", caller.file(), caller.line());
            let cmd = format!("cargo test {id}");
            (id, cmd, None, false)
        }
    };
    let mut prop = Property {
        test_id,
        test_file: None,
        named,
        caller,
        replay_cmd: Some(replay_cmd),
        replay_cmd_explicit: false,
        cargo_replay,
        property_id: "default".to_owned(),
        title: String::new(),
        profile: Profile::pr_plain(),
        profile_name: None,
        profile_overrides: ProfileOverrides::default(),
        max_value_chars: None,
        seed: None,
        failure_dir_override: None,
        show_stats: false,
        suppressed_checks: BTreeSet::new(),
        coverage: Vec::new(),
        examples: Vec::new(),
        gen,
        check_fn,
        env: std::marker::PhantomData,
        kind: std::marker::PhantomData,
    };
    if let Some(defs) = current_attr_defaults() {
        if let Some(file) = &defs.test_file {
            prop = prop.file(file.as_str());
        }
        if let Some(pname) = &defs.profile {
            prop = prop.profile_name(pname);
        }
        if let Some(r) = defs.runs {
            prop = prop.runs(r);
        }
        if let Some(s) = defs.seed {
            prop = prop.seed(s);
        }
        if let Some(dir) = &defs.failure_dir {
            prop = prop.failure_dir(dir.as_str());
        }
        if let Some(enabled) = defs.show_stats {
            prop = prop.show_stats(enabled);
        }
        if let Some(steps) = defs.target_steps {
            prop = prop.target_steps(steps);
        }
        if let Some(trials) = defs.max_shrink_trials {
            prop = prop.max_shrink_trials(trials);
        }
    }
    prop
}

/// The per-property budgets set by the builder methods, applied after a named profile resolves
/// (§5.2) so `.profile_name("custom").runs(n)` keeps both.
#[derive(Clone, Copy, Debug, Default)]
struct ProfileOverrides {
    max_runs: Option<usize>,
    target_steps: Option<usize>,
    max_shrink_trials: Option<usize>,
    max_shrink_stalls: Option<usize>,
    slow_case_ms: Option<Option<u64>>,
    total_generation_timeout_ms: Option<Option<u64>>,
}

impl ProfileOverrides {
    fn apply(self, profile: &mut Profile) {
        if let Some(v) = self.max_runs {
            profile.max_runs = v;
        }
        if let Some(v) = self.target_steps {
            profile.target_steps = v;
        }
        if let Some(v) = self.max_shrink_trials {
            profile.max_shrink_trials = v;
        }
        if let Some(v) = self.max_shrink_stalls {
            profile.max_shrink_stalls = v;
        }
        if let Some(v) = self.slow_case_ms {
            profile.slow_case_ms = v;
        }
        if let Some(v) = self.total_generation_timeout_ms {
            profile.total_generation_timeout_ms = v;
        }
    }
}

/// Configurable plain property runner implementing Phases 1–5 (§5.1).
///
/// `E` is the environment `check()` and `run()` use: [`NoEnv`] here, the `cargo test`
/// environment in the `tear-pbt` crate. `check_in` and `run_in` take any environment.
///
/// `K` is the body kind: [`SyncBody`] for [`property`], [`AsyncBody`] for
/// [`property_async`] ([`AsyncProperty`]). The builder is the same for both.
pub struct Property<G: PropInput, F, E = NoEnv, K = SyncBody> {
    test_id: String,
    /// The test file's relative path, when the host knows it (§7.1.1).
    test_file: Option<String>,
    /// Whether `test_id` was given (`id`, `#[tear_pbt::test]`) rather than made from `caller`.
    named: bool,
    caller: &'static std::panic::Location<'static>,
    pub(crate) replay_cmd: Option<String>,
    /// Whether `replay_command(...)` set `replay_cmd` explicitly.
    replay_cmd_explicit: bool,
    /// How `#[tear_pbt::test]` or a plain `#[test]` replays this test, once the environment
    /// names its target.
    cargo_replay: Option<CargoReplay>,
    property_id: String,
    title: String,
    profile: Profile,
    /// A name whose lookup failed when the builder ran; `run_config` reports it as a usage error.
    profile_name: Option<String>,
    /// Per-property budgets, applied on top of a profile resolved later by name (§5.2).
    profile_overrides: ProfileOverrides,
    /// Characters printed per counterexample value (§12.2); `PBT_MAX_VALUE_CHARS` overrides it.
    max_value_chars: Option<usize>,
    seed: Option<u64>,
    failure_dir_override: Option<String>,
    show_stats: bool,
    suppressed_checks: BTreeSet<HealthCheck>,
    pub(crate) coverage: Vec<(String, f64)>,
    examples: Vec<PinnedExample<G::Value>>,
    gen: G,
    check_fn: F,
    env: std::marker::PhantomData<fn() -> E>,
    kind: std::marker::PhantomData<K>,
}

impl<G, F, E, K> Property<G, F, E, K>
where
    G: PropInput,
{
    pub fn id(mut self, test_id: impl Into<String>) -> Self {
        self.test_id = test_id.into();
        self.named = true;
        self
    }

    pub fn replay_command(mut self, cmd: impl Into<String>) -> Self {
        self.replay_cmd = Some(cmd.into());
        self.replay_cmd_explicit = true;
        self.cargo_replay = None;
        self
    }

    /// The test file this property lives in, used in the replay token's identity (§7.1.1).
    pub fn file(mut self, file: impl Into<String>) -> Self {
        self.test_file = Some(crate::token::normalize_identity_file(&file.into()));
        self
    }

    pub fn property_id(mut self, prop_id: impl Into<String>) -> Self {
        self.property_id = prop_id.into();
        self
    }

    pub fn title(mut self, title: impl Into<String>) -> Self {
        self.title = title.into();
        self
    }

    pub fn profile(mut self, profile: Profile) -> Self {
        self.profile = profile;
        self.profile_name = None;
        self.profile_overrides = ProfileOverrides::default();
        self
    }

    /// Uses the profile named `name`: `pr`, `nightly`, `replay`, or a profile registered with
    /// [`register_profile`]. An unknown name is reported by `check()` / `run()` as a usage error,
    /// like `PBT_PROFILE`.
    pub fn profile_name(mut self, name: &str) -> Self {
        match Profile::from_name_plain(name) {
            Ok(profile) => {
                self.profile = profile;
                self.profile_name = None;
                self.profile_overrides = ProfileOverrides::default();
            }
            Err(_) => {
                self.profile_name = Some(name.trim().to_owned());
                // The name resolves later, so it takes over from any budget set before it: a
                // builder chain reads the same whichever order its calls are made in.
                self.profile_overrides = ProfileOverrides::default();
            }
        }
        self
    }

    pub fn runs(mut self, max_runs: usize) -> Self {
        self.profile.max_runs = max_runs;
        self.profile_overrides.max_runs = Some(max_runs);
        self
    }

    pub fn target_steps(mut self, target_steps: usize) -> Self {
        self.profile.target_steps = target_steps;
        self.profile_overrides.target_steps = Some(target_steps);
        self
    }

    pub fn max_shrink_trials(mut self, max_shrink_trials: usize) -> Self {
        self.profile.max_shrink_trials = max_shrink_trials;
        self.profile_overrides.max_shrink_trials = Some(max_shrink_trials);
        self
    }

    pub fn max_shrink_stalls(mut self, max_shrink_stalls: usize) -> Self {
        self.profile.max_shrink_stalls = max_shrink_stalls;
        self.profile_overrides.max_shrink_stalls = Some(max_shrink_stalls);
        self
    }

    /// No case may take longer than `ms`; the third slow case is `TooSlow`. `None` disables it.
    pub fn slow_case_ms(mut self, slow_case_ms: Option<u64>) -> Self {
        self.profile.slow_case_ms = slow_case_ms;
        self.profile_overrides.slow_case_ms = Some(slow_case_ms);
        self
    }

    /// Phase 3 may take at most `ms` in all before `TooSlow`. `None` disables it.
    pub fn total_generation_timeout_ms(mut self, total_generation_timeout_ms: Option<u64>) -> Self {
        self.profile.total_generation_timeout_ms = total_generation_timeout_ms;
        self.profile_overrides.total_generation_timeout_ms = Some(total_generation_timeout_ms);
        self
    }

    pub fn seed(mut self, seed: u64) -> Self {
        self.seed = Some(seed);
        self
    }

    pub fn failure_dir(mut self, dir: impl Into<String>) -> Self {
        self.failure_dir_override = Some(dir.into());
        self
    }

    pub fn show_stats(mut self, enabled: bool) -> Self {
        self.show_stats = enabled;
        self
    }

    /// Characters printed per counterexample value before `… (N more characters)`; `0` means no
    /// limit. `PBT_MAX_VALUE_CHARS` overrides it.
    pub fn max_value_chars(mut self, max_value_chars: usize) -> Self {
        self.max_value_chars = Some(max_value_chars);
        self
    }

    pub fn suppress_health_check(mut self, hc: HealthCheck) -> Self {
        assert!(
            hc.is_suppressible(),
            "HealthCheck::{hc:?} cannot be suppressed"
        );
        self.suppressed_checks.insert(hc);
        self
    }

    /// Requires `label` (from `gen::label` or `cx.collect`) in at least `min_percent`% of valid runs
    /// (§8.4); `0.0` means "at least once". Phase 3 runs longer while the result is uncertain, and
    /// the property fails with `InsufficientCoverage` unless every requirement is met. Declaring a
    /// label again replaces its requirement.
    ///
    /// # Panics
    /// If `min_percent` is not in `[0, 100]`.
    pub fn cover(mut self, label: impl Into<String>, min_percent: f64) -> Self {
        assert!(
            min_percent.is_finite() && (0.0..=100.0).contains(&min_percent),
            "cover() needs a percentage in [0, 100], got {min_percent}"
        );
        let label = label.into();
        match self.coverage.iter_mut().find(|(l, _)| *l == label) {
            Some(entry) => entry.1 = min_percent,
            None => self.coverage.push((label, min_percent)),
        }
        self
    }

    /// Registers an explicit pinned example executed in Phase 1 before random generation (§5.1).
    pub fn example(mut self, value: G::Value) -> Self {
        self.examples.push(PinnedExample {
            value,
            xfail: false,
        });
        self
    }

    /// Registers an expected-failure regression example (§5.1, §8.2 UnexpectedPass).
    pub fn xfail_example(mut self, value: G::Value) -> Self {
        self.examples.push(PinnedExample { value, xfail: true });
        self
    }

    /// The same property, run by `check()` and `run()` in `E2`.
    pub fn in_env<E2>(self) -> Property<G, F, E2, K> {
        Property {
            test_id: self.test_id,
            test_file: self.test_file,
            named: self.named,
            caller: self.caller,
            replay_cmd: self.replay_cmd,
            replay_cmd_explicit: self.replay_cmd_explicit,
            cargo_replay: self.cargo_replay,
            property_id: self.property_id,
            title: self.title,
            profile: self.profile,
            profile_name: self.profile_name,
            profile_overrides: self.profile_overrides,
            max_value_chars: self.max_value_chars,
            seed: self.seed,
            failure_dir_override: self.failure_dir_override,
            show_stats: self.show_stats,
            suppressed_checks: self.suppressed_checks,
            coverage: self.coverage,
            examples: self.examples,
            gen: self.gen,
            check_fn: self.check_fn,
            env: std::marker::PhantomData,
            kind: std::marker::PhantomData,
        }
    }
}

impl<G, F, R, E> Property<G, F, E, SyncBody>
where
    G: PropInput,
    F: FnMut(&mut PropCx<'_>, G::Value) -> R,
    R: PropOutput,
{
    /// Runs the property in a fresh `E` and returns its report (§12.4); panics with the
    /// canonical §12.2 failure report on failure, located at the caller.
    #[track_caller]
    pub fn check(self) -> PropertyReport
    where
        E: RunEnv + Default,
    {
        self.check_in(&mut E::default())
    }

    /// Runs the property in a fresh `E` without panicking (see [`Property::run_in`]).
    pub fn run(self) -> Result<PropertyReport, Box<FailureReport>>
    where
        E: RunEnv + Default,
    {
        self.run_in(&mut E::default())
    }

    /// Runs the property in `env` and returns its report (§12.4); panics with the canonical §12.2
    /// failure report on failure, located at the caller.
    #[track_caller]
    pub fn check_in(self, env: &mut dyn RunEnv) -> PropertyReport {
        match self.run_in(env) {
            Ok(report) => report,
            Err(report) => panic!("\n{report}"),
        }
    }

    /// Runs the property in `env` without panicking: `Ok(PropertyReport)` on a pass, or the
    /// failure report, whose `property_report` holds the run's report (§12.4).
    pub fn run_in(mut self, env: &mut dyn RunEnv) -> Result<PropertyReport, Box<FailureReport>> {
        self.identify(env);
        let mut max_value_chars = self
            .max_value_chars
            .unwrap_or(report::DEFAULT_MAX_VALUE_CHARS);
        let cfg = self.run_config_or_report(env, &mut max_value_chars)?;
        let store_location = self.store_location(env);
        let mut driver = SyncDriver {
            gen: &self.gen,
            check_fn: &mut self.check_fn,
            examples: &self.examples,
            env: &mut *env,
            store_location: store_location.as_deref(),
            test_id: &self.test_id,
        };
        // The property runs synchronously, so the loop never waits: one poll finishes it.
        let result = crate::shrink::ready(run_loop(&cfg, &mut driver));
        self.reports(env, result, max_value_chars)
    }
}

impl<G, F, E, K> Property<G, F, E, K>
where
    G: PropInput,
{
    /// Gives the property its test id and replay command, when it has neither: the environment's
    /// name for this call site, or the `file:line` id it was built with. A `cargo test` replay
    /// gets its target later, and only for a failure ([`Self::report_replay_command`]).
    fn identify<Env: RunEnv + ?Sized>(&mut self, env: &mut Env) {
        if self.named {
            // A named property keeps its id and any explicit replay command, but a plain
            // `#[test]` named with `.id()` still needs cargo identity for a runnable command.
            if self.cargo_replay.is_none() && !self.replay_cmd_explicit {
                if let Some((_, replay)) = env.cargo_identity(self.caller) {
                    self.replay_cmd = Some(replay.command(None));
                    self.cargo_replay = Some(replay);
                }
            }
            return;
        }
        if let Some((id, replay)) = env.cargo_identity(self.caller) {
            self.test_id = id;
            self.replay_cmd = Some(replay.command(None));
            self.cargo_replay = Some(replay);
        } else if let Some((id, cmd)) = env.identity(self.caller) {
            self.test_id = id;
            self.replay_cmd = Some(cmd);
        }
    }

    /// The failure report's replay command: a `cargo test` replay names the target the
    /// environment finds for its file. Asked only for a failure, so a passing property never
    /// reads the manifest.
    fn report_replay_command<Env: RunEnv + ?Sized>(&self, env: &mut Env) -> Option<String> {
        let Some(replay) = &self.cargo_replay else {
            return self.replay_cmd.clone();
        };
        let target = replay
            .file
            .as_deref()
            .and_then(|file| env.cargo_target(file));
        Some(replay.command(target.as_ref()))
    }

    /// Where this run's failures are saved: the environment's override, then the property's.
    fn store_location<Env: RunEnv + ?Sized>(&self, env: &mut Env) -> Option<String> {
        env.overrides()
            .ok()
            .and_then(|o| o.failure_dir)
            .or_else(|| self.failure_dir_override.clone())
    }

    /// The run's settings, or the report of a run whose settings are unusable.
    fn run_config_or_report<Env: RunEnv + ?Sized>(
        &self,
        env: &mut Env,
        max_value_chars: &mut usize,
    ) -> Result<RunConfig, Box<FailureReport>> {
        let (label, message) = match self.run_config(env, max_value_chars) {
            Ok(cfg) => return Ok(cfg),
            Err(problem) => problem,
        };
        let failure = RunFailure {
            kind: FailureKind::Usage,
            example: None,
            label: label.to_owned(),
            message,
            seed: 0,
            origin: None,
            value: None,
            initial_atoms: 0,
            minimal_atoms: 0,
            shrink_trials: 0,
            shrink_elapsed_ms: 0,
            token: None,
            secondary: Vec::new(),
            saved_to: None,
            stats_table: None,
        };
        let result = RunResult {
            seed: 0,
            runs: 0,
            rejected: 0,
            statistics: Vec::new(),
            targets: Vec::new(),
            coverage: Vec::new(),
            failure: Some(failure),
        };
        match self.reports(env, result, *max_value_chars) {
            Ok(_) => unreachable!("a usage error always has a failure report"),
            Err(report) => Err(report),
        }
    }

    /// The run's settings: this property's, with the environment's applied (§5.2, §12.1).
    fn run_config<Env: RunEnv + ?Sized>(
        &self,
        env: &mut Env,
        max_value_chars: &mut usize,
    ) -> Result<RunConfig, (&'static str, String)> {
        let env_cfg = env.overrides().map_err(|msg| ("InvalidEnvConfig", msg))?;
        if let Some(n) = env_cfg.max_value_chars {
            *max_value_chars = n;
        }
        let mut profile = if env_cfg.replay_token.is_some() {
            // PBT_REPLAY runs only the token: the replay profile, whatever PBT_PROFILE names
            // (§5.1). An unknown name there must not turn the replay into a usage error.
            Profile::replay()
        } else {
            match &env_cfg.profile_name {
                // PBT_PROFILE outranks the property's own budgets (§5.2).
                Some(name) => {
                    Profile::from_name_plain(name).map_err(|msg| ("InvalidProfile", msg))?
                }
                None => {
                    let mut base = match &self.profile_name {
                        Some(name) => {
                            Profile::from_name_plain(name).map_err(|msg| ("InvalidProfile", msg))?
                        }
                        None => self.profile.clone(),
                    };
                    // A name that only resolves now (registered after the builder ran) takes the
                    // property's own budgets on top of it.
                    self.profile_overrides.apply(&mut base);
                    base
                }
            }
        };
        if let Some(runs) = env_cfg.max_runs {
            profile.max_runs = runs;
        }
        // An environment may size the default Phase 3 budget by the run count (§8.2). Only the
        // `pr` profile's own budget is replaced: one chosen by the property, or by another
        // profile (`nightly` has none, a custom or `PBT_PROFILE` one has its own), stands.
        if let Some(per_run_ms) = env_cfg.phase3_budget_per_run_ms {
            if profile.name == "pr" && self.profile_overrides.total_generation_timeout_ms.is_none()
            {
                let runs = u64::try_from(profile.max_runs).unwrap_or(u64::MAX);
                let floor = Profile::pr_plain().total_generation_timeout_ms.unwrap_or(0);
                profile.total_generation_timeout_ms =
                    Some(per_run_ms.saturating_mul(runs).max(floor));
            }
        }
        if env_cfg.replay_token.is_none() && profile.name == "replay" {
            return Err((
                "MissingReplayToken",
                "profile 'replay' requires PBT_REPLAY=tpbt2_... to be set".to_owned(),
            ));
        }
        if let Some(token) = &env_cfg.replay_token {
            env.claim_replay(token, &self.test_id)
                .map_err(|message| ("ReplayMismatch", message))?;
        }
        let seed = match (&env_cfg.replay_token, env_cfg.seed.or(self.seed)) {
            (Some(_), _) => 0,
            (None, Some(seed)) => seed,
            (None, None) => env.entropy(),
        };
        Ok(RunConfig {
            test_id: self.test_id.clone(),
            test_file: self.test_file.clone(),
            profile,
            seed,
            replay: env_cfg.replay_token,
            examples: self.examples.iter().map(|ex| ex.xfail).collect(),
            coverage: self.coverage.clone(),
            suppressed: self.suppressed_checks.clone(),
            show_stats: self.show_stats || env_cfg.show_stats,
        })
    }

    /// The run's report, or its failure report with the run's report attached.
    fn reports<Env: RunEnv + ?Sized>(
        &self,
        env: &mut Env,
        result: RunResult<G::Value>,
        max_value_chars: usize,
    ) -> Result<PropertyReport, Box<FailureReport>> {
        let show = |v: &G::Value| format!("{v:?}");
        let mut report = PropertyReport {
            status: ReportStatus::Passed,
            seed: result.seed,
            runs: result.runs,
            rejected: result.rejected,
            statistics: result.statistics,
            targets: result.targets,
            never_hit: result
                .coverage
                .iter()
                .filter(|c| c.runs == 0)
                .map(|c| c.label.clone())
                .collect(),
            coverage: result.coverage,
            failure: None,
        };
        let Some(f) = result.failure else {
            return Ok(report);
        };
        let property_id = match &f.origin {
            Some(origin) if f.example.is_none() && origin.property != "default" => {
                origin.property.clone()
            }
            _ => self.property_id.clone(),
        };
        let counterexample = match (&f.value, f.example) {
            (Some(v), _) => Some(show(v)),
            (None, Some(i)) => Some(show(&self.examples[i].value)),
            (None, None) => None,
        };
        let mut failure = FailureReport {
            test_id: self.test_id.clone(),
            property_id,
            title: self.title.clone(),
            outcome_label: f.label,
            health_check: match f.kind {
                FailureKind::Health(hc) => Some(hc),
                _ => None,
            },
            message: f.message,
            master_seed: f.seed,
            initial_atoms: f.initial_atoms,
            minimal_atoms: f.minimal_atoms,
            shrink_trials: f.shrink_trials,
            shrink_elapsed_secs: f.shrink_elapsed_ms as f64 / 1000.0,
            minimal_counterexample: counterexample,
            token: f.token,
            secondary_failures: f
                .secondary
                .iter()
                .map(|sec| SecondaryFailureSummary {
                    origin: sec.origin.clone(),
                    minimal_debug: show(&sec.value),
                    token: sec.token.clone(),
                })
                .collect(),
            saved_to: f.saved_to,
            max_value_chars,
            stats_table: f.stats_table,
            replay_cmd: self.report_replay_command(env),
            property_report: None,
        };
        report.status = ReportStatus::Failed;
        report.failure = Some(FailureSummary {
            verdict: failure.outcome_label.clone(),
            message: failure.message.clone(),
            counterexample: failure.minimal_counterexample.clone(),
            token: failure.token.clone(),
        });
        failure.property_report = Some(report);
        Err(Box::new(failure))
    }
}

/// Runs trials for [`Property::run_in`]: draws with the Rust generators and calls the closure.
struct SyncDriver<'a, G: PropInput, F> {
    gen: &'a G,
    check_fn: &'a mut F,
    examples: &'a [PinnedExample<G::Value>],
    env: &'a mut dyn RunEnv,
    store_location: Option<&'a str>,
    test_id: &'a str,
}

impl<G, F, R> Driver for SyncDriver<'_, G, F>
where
    G: PropInput,
    F: FnMut(&mut PropCx<'_>, G::Value) -> R,
    R: PropOutput,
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
        let (outcome, events, targets) = eval_body(self.check_fn, value.clone());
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

/// A trial's draw: its arguments with the trial so far, or the trial a stopped draw leaves.
pub(crate) enum Drawn<G: PropInput> {
    Ready(Trial<G::Value>, G::Value),
    Aborted(Trial<G::Value>),
}

/// Draws a trial's arguments, or takes its pinned example.
fn draw_trial<G: PropInput>(gen: &G, examples: &[PinnedExample<G::Value>], case: Case) -> Drawn<G> {
    match case {
        Case::Example(i) => Drawn::Ready(
            Trial::new(Outcome::Passed, PlainTape::default()),
            examples[i].value.clone(),
        ),
        Case::Draw(source) => {
            let mut src = match source {
                Source::Explore { seed } => ChoiceSource::exploring(SplitMix64::new(seed), true),
                Source::Replay {
                    tape,
                    fallback: Some(rng),
                } => ChoiceSource::replaying_with_fallback(tape, rng),
                Source::Replay {
                    tape,
                    fallback: None,
                } => ChoiceSource::replaying(tape),
            };
            let drawn = gen.draw_args(&mut src);
            // Overflow wins over success and over an error: a draw that crossed the span cap is
            // too large even if its filter then rejected the value.
            if src.spans_overflowed() {
                return Drawn::Aborted(Trial::new(
                    Outcome::Aborted(DrawAbort::DataTooLarge),
                    src.finish(),
                ));
            }
            match drawn {
                Ok(value) => {
                    let labels = src.labels().to_vec();
                    let mut trial = Trial::new(Outcome::Passed, src.finish());
                    trial.labels = labels;
                    Drawn::Ready(trial, value)
                }
                Err(abort) => Drawn::Aborted(Trial::new(Outcome::Aborted(abort), src.finish())),
            }
        }
    }
}

/// Records the body's verdict and what it collected on the trial.
pub(crate) fn finish_body<T>(
    trial: &mut Trial<T>,
    outcome: BodyOutcome,
    events: Events,
    targets: Targets,
    value: T,
) {
    trial.outcome = match outcome {
        BodyOutcome::Passed => Outcome::Passed,
        BodyOutcome::Rejected => Outcome::Rejected,
        BodyOutcome::UsageError(msg) => Outcome::Usage(msg),
        BodyOutcome::Failed { origin, message } => Outcome::Failed {
            origin,
            message,
            value,
        },
    };
    trial.events = events;
    trial.targets = targets;
}

/// Stamps the trial's clock.
pub(crate) fn finish_trial<T>(mut trial: Trial<T>, started_ms: u64, ended_ms: u64) -> Trial<T> {
    trial.started_ms = started_ms;
    trial.ended_ms = ended_ms;
    trial
}

pub(crate) enum BodyOutcome {
    Passed,
    Rejected,
    UsageError(String),
    Failed {
        origin: FailureOrigin,
        message: String,
    },
}

/// Calls the property on ~val~: its verdict, ~collect~ events and ~target~ scores.
pub(crate) fn eval_body<T, F, R>(check_fn: &mut F, val: T) -> (BodyOutcome, Events, Targets)
where
    F: FnMut(&mut PropCx<'_>, T) -> R,
    R: PropOutput,
{
    let mut cx = PropCx::new();
    let res = catch_unwind(AssertUnwindSafe(|| {
        check_fn(&mut cx, val).into_trial_outcome()
    }));
    let (events, targets) = cx.into_parts();
    (classify(res), events, targets)
}

/// Turns a body's return (or panic) into its verdict.
pub(crate) fn classify(res: std::thread::Result<Result<(), TrialBodyAbort>>) -> BodyOutcome {
    match res {
        Ok(Ok(())) => BodyOutcome::Passed,
        Ok(Err(TrialBodyAbort::Rejected)) => BodyOutcome::Rejected,
        Ok(Err(TrialBodyAbort::Failed { origin, message })) => {
            BodyOutcome::Failed { origin, message }
        }
        Err(payload) => {
            if payload.downcast_ref::<AssumeRejectedMarker>().is_some() {
                BodyOutcome::Rejected
            } else if let Some(UsageErrorMarker(msg)) = payload.downcast_ref::<UsageErrorMarker>() {
                BodyOutcome::UsageError(msg.clone())
            } else if let Some(ofm) = payload.downcast_ref::<OriginFailureMarker>() {
                BodyOutcome::Failed {
                    origin: ofm.origin.clone(),
                    message: ofm.message.clone(),
                }
            } else {
                let message = if let Some(s) = payload.downcast_ref::<&str>() {
                    (*s).to_owned()
                } else if let Some(s) = payload.downcast_ref::<String>() {
                    s.clone()
                } else {
                    "property panicked".to_owned()
                };
                BodyOutcome::Failed {
                    origin: FailureOrigin::plain_assertion(),
                    message,
                }
            }
        }
    }
}

#[cfg(test)]
mod attr_defaults_tests {
    use super::*;

    #[test]
    fn attr_defaults_set_failure_dir_show_stats_and_limits() {
        let prop = with_attr_defaults(
            AttrDefaults {
                failure_dir: Some("none".to_owned()),
                show_stats: Some(true),
                target_steps: Some(3),
                max_shrink_trials: Some(7),
                ..AttrDefaults::default()
            },
            || property(crate::gen::constant(()), |_cx, _| {}),
        );
        assert_eq!(prop.failure_dir_override.as_deref(), Some("none"));
        assert!(prop.show_stats);
        assert_eq!(prop.profile.target_steps, 3);
        assert_eq!(prop.profile.max_shrink_trials, 7);
    }

    #[test]
    fn the_test_filter_names_a_raw_identifier_as_libtest_does() {
        assert_eq!(derive_test_id("it_one", "r#match"), "r#match");
        assert_eq!(derive_test_id("app::tests", "r#match"), "tests::r#match");
        assert_eq!(derive_test_id("app::r#async", "inner"), "r#async::inner");
        assert_eq!(
            derive_test_id("app::tests", "round_trip"),
            "tests::round_trip"
        );
    }
}

#[cfg(test)]
mod profile_budget_tests {
    use super::*;

    struct TestEnv(EnvOverrides);

    impl RunEnv for TestEnv {
        fn overrides(&mut self) -> Result<EnvOverrides, String> {
            Ok(self.0.clone())
        }
    }

    fn env(overrides: EnvOverrides) -> TestEnv {
        TestEnv(overrides)
    }

    fn register(name: &str, max_runs: usize, max_shrink_stalls: usize) {
        let mut profile = Profile::pr_plain();
        profile.name = name.to_owned();
        profile.max_runs = max_runs;
        profile.max_shrink_stalls = max_shrink_stalls;
        register_profile(profile);
    }

    #[test]
    fn a_replay_token_runs_under_an_unknown_pbt_profile() {
        let token = crate::encode_token(9, &crate::PlainTape::default());
        let mut e = env(EnvOverrides {
            profile_name: Some("no-such-profile".to_owned()),
            replay_token: Some(token),
            ..EnvOverrides::default()
        });
        let report = property(crate::gen::constant(1u8), |_cx, _| {})
            .id("replay-unknown-profile")
            .run_in(&mut e)
            .expect("PBT_REPLAY must not resolve PBT_PROFILE");
        assert_eq!(report.runs, 1);
        assert_eq!(report.seed, 9, "a replay reports the token's seed");
    }

    #[test]
    fn budgets_survive_a_profile_name_that_resolves_after_the_builder() {
        let prop = property(crate::gen::constant(1u8), |_cx, _| {})
            .id("deferred-budget")
            .seed(1)
            .profile_name("deferred-budget-profile")
            .runs(7)
            .max_shrink_stalls(9);
        // The name only resolves now, the way a custom profile registered in another module would.
        register("deferred-budget-profile", 3, 200);
        let report = prop
            .run_in(&mut env(EnvOverrides::default()))
            .expect("the registered profile runs");
        assert_eq!(
            report.runs, 7,
            "the property's run budget applies on top of the deferred profile"
        );
    }

    #[test]
    fn a_profile_named_after_the_builder_clears_earlier_budgets() {
        let prop = property(crate::gen::constant(1u8), |_cx, _| {})
            .id("deferred-clears-budget")
            .seed(1)
            .runs(7)
            .max_shrink_stalls(9)
            .profile_name("deferred-clears-profile");
        register("deferred-clears-profile", 3, 200);
        let report = prop
            .run_in(&mut env(EnvOverrides::default()))
            .expect("the registered profile runs");
        assert_eq!(
            report.runs, 3,
            "a profile named after the builder takes over the earlier run budget"
        );
    }

    #[test]
    fn pbt_profile_budgets_outrank_the_properties_own() {
        register("env-profile-budget", 4, 200);
        let report = property(crate::gen::constant(1u8), |_cx, _| {})
            .id("env-profile-budget-prop")
            .seed(1)
            .runs(7)
            .run_in(&mut env(EnvOverrides {
                profile_name: Some("env-profile-budget".to_owned()),
                ..EnvOverrides::default()
            }))
            .expect("the env profile runs");
        assert_eq!(report.runs, 4, "PBT_PROFILE outranks per-property runs");
    }

    #[test]
    fn an_env_per_run_allowance_grows_the_pr_budget_with_the_runs() {
        let prop = property(crate::gen::constant(1u8), |_cx, _| {})
            .id("per-run-budget-500")
            .seed(1)
            .runs(500);
        let mut max_value_chars = 0;
        let cfg = prop
            .run_config(
                &mut env(EnvOverrides {
                    phase3_budget_per_run_ms: Some(300),
                    ..EnvOverrides::default()
                }),
                &mut max_value_chars,
            )
            .expect("settings resolve");
        assert_eq!(cfg.profile.total_generation_timeout_ms, Some(150_000));
    }

    #[test]
    fn an_env_per_run_allowance_never_shrinks_the_pr_budget() {
        let prop = property(crate::gen::constant(1u8), |_cx, _| {})
            .id("per-run-budget-floor")
            .seed(1)
            .runs(10);
        let mut max_value_chars = 0;
        let cfg = prop
            .run_config(
                &mut env(EnvOverrides {
                    phase3_budget_per_run_ms: Some(300),
                    ..EnvOverrides::default()
                }),
                &mut max_value_chars,
            )
            .expect("settings resolve");
        assert_eq!(
            cfg.profile.total_generation_timeout_ms,
            Some(30_000),
            "below the pr profile's own 100 runs, the 30s floor stands"
        );
    }

    #[test]
    fn an_env_per_run_allowance_leaves_a_chosen_budget_alone() {
        let prop = property(crate::gen::constant(1u8), |_cx, _| {})
            .id("per-run-budget-chosen")
            .seed(1)
            .runs(500)
            .total_generation_timeout_ms(Some(5_000));
        let mut max_value_chars = 0;
        let cfg = prop
            .run_config(
                &mut env(EnvOverrides {
                    phase3_budget_per_run_ms: Some(300),
                    ..EnvOverrides::default()
                }),
                &mut max_value_chars,
            )
            .expect("settings resolve");
        assert_eq!(cfg.profile.total_generation_timeout_ms, Some(5_000));
    }

    #[test]
    fn an_env_per_run_allowance_leaves_another_profile_alone() {
        let prop = property(crate::gen::constant(1u8), |_cx, _| {})
            .id("per-run-budget-nightly")
            .seed(1)
            .runs(500)
            .profile_name("nightly");
        let mut max_value_chars = 0;
        let cfg = prop
            .run_config(
                &mut env(EnvOverrides {
                    phase3_budget_per_run_ms: Some(300),
                    ..EnvOverrides::default()
                }),
                &mut max_value_chars,
            )
            .expect("settings resolve");
        assert_eq!(
            cfg.profile.total_generation_timeout_ms, None,
            "nightly has no Phase 3 budget; another profile's choice stands"
        );
    }

    #[test]
    fn pbt_max_runs_drives_the_env_per_run_allowance() {
        let prop = property(crate::gen::constant(1u8), |_cx, _| {})
            .id("per-run-budget-env-runs")
            .seed(1)
            .runs(7);
        let mut max_value_chars = 0;
        let cfg = prop
            .run_config(
                &mut env(EnvOverrides {
                    max_runs: Some(1_000),
                    phase3_budget_per_run_ms: Some(300),
                    ..EnvOverrides::default()
                }),
                &mut max_value_chars,
            )
            .expect("settings resolve");
        assert_eq!(cfg.profile.total_generation_timeout_ms, Some(300_000));
    }

    #[test]
    fn pbt_max_runs_outranks_the_properties_own() {
        let report = property(crate::gen::constant(1u8), |_cx, _| {})
            .id("max-runs-budget-prop")
            .seed(1)
            .runs(7)
            .run_in(&mut env(EnvOverrides {
                max_runs: Some(11),
                ..EnvOverrides::default()
            }))
            .expect("the env run budget applies");
        assert_eq!(report.runs, 11, "PBT_MAX_RUNS outranks per-property runs");
    }
}

#[cfg(test)]
mod replay_target_tests {
    use super::*;

    /// Runs every property as a cargo test of `my-pkg`'s `it-one`, and counts how often the
    /// replay target is looked up.
    #[derive(Default)]
    struct CountingEnv {
        lookups: usize,
    }

    impl RunEnv for CountingEnv {
        fn cargo_identity(
            &mut self,
            caller: &std::panic::Location<'static>,
        ) -> Option<(String, CargoReplay)> {
            let replay = CargoReplay {
                package: Some("my-pkg".to_owned()),
                name: "plain_prop".to_owned(),
                file: Some(caller.file().to_owned()),
            };
            Some(("plain_prop".to_owned(), replay))
        }

        fn cargo_target(&mut self, _file: &str) -> Option<CargoTarget> {
            self.lookups += 1;
            Some(CargoTarget {
                kind: TargetKind::Test,
                name: "it-one".to_owned(),
            })
        }
    }

    fn attr() -> AttrDefaults {
        AttrDefaults {
            test_id: Some("attr_prop".to_owned()),
            test_filter: Some("attr_prop".to_owned()),
            test_file: Some("tests/it-one.rs".to_owned()),
            package: Some("my-pkg".to_owned()),
            failure_dir: Some("none".to_owned()),
            ..AttrDefaults::default()
        }
    }

    #[test]
    fn a_passing_property_never_looks_up_its_replay_target() {
        let mut env = CountingEnv::default();
        property(crate::gen::i32_range(0..=100), |_cx, _x| {})
            .failure_dir("none")
            .run_in(&mut env)
            .expect("the property passes");
        with_attr_defaults(attr(), || {
            property(crate::gen::i32_range(0..=100), |_cx, _x| {})
                .run_in(&mut env)
                .expect("the property passes")
        });
        assert_eq!(
            env.lookups, 0,
            "a pass must not read the manifest or list the package"
        );
    }

    #[test]
    fn a_failure_report_names_the_target_it_looked_up_once() {
        let mut env = CountingEnv::default();
        let plain = property(crate::gen::i32_range(0..=100), |_cx, x| {
            crate::prop_assert!(x < 10);
        })
        .failure_dir("none")
        .run_in(&mut env)
        .expect_err("the planted bug fails");
        assert_eq!(
            plain.replay_cmd.as_deref(),
            Some("cargo test -p my-pkg --test it-one plain_prop -- --exact")
        );
        let attributed = with_attr_defaults(attr(), || {
            property(crate::gen::i32_range(0..=100), |_cx, x| {
                crate::prop_assert!(x < 10);
            })
            .run_in(&mut env)
            .expect_err("the planted bug fails")
        });
        assert_eq!(
            attributed.replay_cmd.as_deref(),
            Some("cargo test -p my-pkg --test it-one attr_prop -- --exact")
        );
        assert_eq!(env.lookups, 2, "one lookup per failure report");
    }

    #[test]
    fn a_named_plain_property_keeps_its_id_and_resolves_the_cargo_target() {
        let mut env = CountingEnv::default();
        property(crate::gen::i32_range(0..=100), |_cx, _x| {})
            .id("custom_passing")
            .failure_dir("none")
            .run_in(&mut env)
            .expect("the property passes");
        assert_eq!(
            env.lookups, 0,
            "a passing named property must not look up its replay target"
        );

        let failed = property(crate::gen::i32_range(0..=100), |_cx, x| {
            crate::prop_assert!(x < 10);
        })
        .id("custom_plain_id")
        .failure_dir("none")
        .run_in(&mut env)
        .expect_err("the planted bug fails");
        assert_eq!(failed.test_id, "custom_plain_id");
        assert_eq!(
            failed.replay_cmd.as_deref(),
            Some("cargo test -p my-pkg --test it-one plain_prop -- --exact"),
            "a named plain property still resolves its cargo target and test filter"
        );
        assert_eq!(env.lookups, 1, "one lookup for the failure report");
    }
}
