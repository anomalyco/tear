//! The property run loop: Phases 1–5 (§5.1) over whatever runs the trials.
//!
//! The loop never draws a value or calls a property itself. It asks its [`Driver`] for each trial
//! (a pinned example, or a draw from a seed or a tape) and reads back what happened: the
//! effective tape, labels, `collect` events, `target` scores and the verdict. Everything else is
//! decided here: seeds, the failure database merge and prune, statistics, coverage, targeting,
//! health checks, shrinking and tokens. `Property::run_in` drives it with the Rust property and
//! its `RunEnv`; [`PropertyRun`](crate::runner::PropertyRun) lets a binding (the TypeScript
//! library, through WebAssembly) drive it one trial at a time.

use std::collections::{BTreeMap, BTreeSet};

use crate::failure_db::{merge_entries, prune_entries, FailureDbEntry, FailureOrigin};
use crate::prng::{derive_subseed, SplitMix64, TAG_RUN_INDEX};
use crate::runner::coverage::{
    coverage_needs_more_runs, evaluate_coverage, format_coverage_failure, CoverageResult,
    CoverageStatus, COVERAGE_BATCH, COVERAGE_CAP_FACTOR,
};
use crate::runner::env::ShrinkPanicGuard;
use crate::runner::profile::Profile;
use crate::runner::run_report::{StatisticsEntry, TargetBest};
use crate::runner::target::{MutationStep, TargetArchive};
use crate::shrink::{shrink_plain_all_async, CandidateOutcome, RunCandidate, ShrinkConfig};
use crate::stats::{HealthCheck, StatsCollector};
use crate::tape::{DrawAbort, PlainTape};
use crate::token::{decode_token, encode_token_with_identity, PropertyIdentity};

/// What a run is told before it starts. Settings from the environment are already applied.
#[derive(Clone, Debug)]
pub struct RunConfig {
    /// Where its failures are saved, and the name its statistics table shows.
    pub test_id: String,
    /// The test file's relative path, when the host knows it (§7.1.1).
    pub test_file: Option<String>,
    pub profile: Profile,
    /// The master seed.
    pub seed: u64,
    /// A `tpbt2_` (or `tpbt1_`) token: run only that case (`PBT_REPLAY`).
    pub replay: Option<String>,
    /// One entry per pinned example, in order: whether it's an expected failure.
    pub examples: Vec<bool>,
    /// Coverage requirements: label and minimum percentage (§8.4).
    pub coverage: Vec<(String, f64)>,
    pub suppressed: BTreeSet<HealthCheck>,
    /// Print the statistics table after a passing run.
    pub show_stats: bool,
}

/// Where a drawn trial's choices come from.
#[derive(Clone, Debug)]
pub enum Source {
    /// Fresh choices from a SplitMix64 stream seeded with `seed`, with edge bias on.
    Explore { seed: u64 },
    /// The choices on `tape`; past its end, the `fallback` stream, or each atom's simplest value.
    Replay {
        tape: PlainTape,
        fallback: Option<SplitMix64>,
    },
}

/// One trial the run asks its driver for.
#[derive(Clone, Debug)]
pub enum Case {
    /// The pinned example with this index, as given (nothing is drawn).
    Example(usize),
    /// Draw the property's arguments from `Source`, then run the property on them.
    Draw(Source),
}

/// What a trial ended with.
#[derive(Clone, Debug)]
pub enum Outcome<V> {
    /// Drawing the arguments stopped: a filter gave up, or the tape grew too long.
    Aborted(DrawAbort),
    Passed,
    /// `assume(false)` or a filter inside the property.
    Rejected,
    /// The property used the library wrongly (for example `target(NaN)`).
    Usage(String),
    Failed {
        origin: FailureOrigin,
        message: String,
        /// The language's handle on the drawn arguments, kept for the report.
        value: V,
    },
}

/// What a driver reports about one trial.
#[derive(Clone, Debug)]
pub struct Trial<V> {
    pub outcome: Outcome<V>,
    /// The choices the draw used (as far as it got, if it stopped).
    pub tape: PlainTape,
    /// Labels `gen.label` recorded during the draw.
    pub labels: Vec<String>,
    /// `collect(tag, category)` calls during the property, as `(category, tag)`.
    pub events: Vec<(String, String)>,
    /// `target(score, label)` calls during the property, as `(label, score)`.
    pub targets: Vec<(String, f64)>,
    /// The driver's clock when the trial started and ended, in milliseconds (0 without a clock).
    pub started_ms: u64,
    pub ended_ms: u64,
}

impl<V> Trial<V> {
    /// A trial with nothing recorded.
    pub fn new(outcome: Outcome<V>, tape: PlainTape) -> Self {
        Self {
            outcome,
            tape,
            labels: Vec::new(),
            events: Vec::new(),
            targets: Vec::new(),
            started_ms: 0,
            ended_ms: 0,
        }
    }
}

/// How a run failed.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum FailureKind {
    /// The property failed.
    Property,
    /// A health check failed (§8.2).
    Health(HealthCheck),
    /// The property used the library wrongly, or the replay token is unusable.
    Usage,
}

/// A secondary failure found while shrinking, itself shrunk (§6.4).
#[derive(Clone, Debug)]
pub struct SecondaryFailure<V> {
    pub origin: FailureOrigin,
    pub message: String,
    pub value: V,
    pub token: String,
}

/// Why a run failed, with everything its report shows.
#[derive(Clone, Debug)]
pub struct RunFailure<V> {
    pub kind: FailureKind,
    /// The index of the pinned example this failure is about, if any.
    pub example: Option<usize>,
    /// `AssertionFailed`, `Defect`, a health check's name, `UsageError`, `InvalidReplayToken`, ...
    pub label: String,
    pub message: String,
    /// The campaign's master seed, which reproduces the run with `PBT_SEED` (the token's seed
    /// under `PBT_REPLAY`). A token keeps the failing trial's seed instead (§7.1).
    pub seed: u64,
    pub origin: Option<FailureOrigin>,
    /// The minimal counterexample, when the failure has one.
    pub value: Option<V>,
    pub initial_atoms: usize,
    pub minimal_atoms: usize,
    pub shrink_trials: usize,
    pub shrink_elapsed_ms: u64,
    pub token: Option<String>,
    pub secondary: Vec<SecondaryFailure<V>>,
    /// Where the failure was saved, if it was.
    pub saved_to: Option<String>,
    pub stats_table: Option<String>,
}

/// What a run did (§12.4), and why it failed if it did.
#[derive(Clone, Debug)]
pub struct RunResult<V> {
    pub seed: u64,
    pub runs: usize,
    pub rejected: usize,
    pub statistics: Vec<StatisticsEntry>,
    pub targets: Vec<TargetBest>,
    pub coverage: Vec<CoverageResult>,
    pub failure: Option<RunFailure<V>>,
}

/// What runs the trials and keeps the failures: the property's language and its environment.
#[allow(async_fn_in_trait)]
pub(crate) trait Driver {
    type Value: Clone;
    async fn trial(&mut self, case: Case) -> Trial<Self::Value>;
    /// The saved failures for this test, or `None` without a failure store.
    async fn load_failures(&mut self) -> Option<Vec<FailureDbEntry>>;
    /// Replaces the saved failures; returns where they were saved.
    async fn save_failures(&mut self, entries: Vec<FailureDbEntry>) -> Option<String>;
    /// Store-side fused merge (issue #172); `None` falls back to load_failures + merge_entries + save_failures.
    async fn merge_failures(
        &mut self,
        _updates: &[FailureDbEntry],
        _stale: &BTreeSet<FailureOrigin>,
    ) -> Option<String> {
        None
    }
    /// Store-side fused prune; `false` falls back to load_failures + prune_entries + save_failures.
    async fn prune_failures(&mut self, _passed_tokens: &BTreeSet<String>) -> bool {
        false
    }
    /// The current time as UTC ISO-8601, recorded with saved failures.
    async fn timestamp(&mut self) -> String;
    async fn warn(&mut self, text: String);
    async fn print(&mut self, text: String);
    /// Silences panic messages on the shrinking thread (the `cargo test` environment installs a
    /// hook); `None` when there is no panic output to silence.
    fn quiet_shrink_panics(&mut self) -> Option<Box<dyn ShrinkPanicGuard>> {
        None
    }
}

#[derive(Default)]
struct Acc {
    seed: u64,
    runs: usize,
    rejected: usize,
    stats: StatsCollector,
    archive: TargetArchive,
    coverage: Vec<CoverageResult>,
    /// The latest time the driver reported.
    clock: u64,
}

type Failed<V> = Box<RunFailure<V>>;

/// Runs Phases 1–5 for `cfg` with `d` (§5.1).
pub(crate) async fn run_loop<D: Driver>(cfg: &RunConfig, d: &mut D) -> RunResult<D::Value> {
    let mut acc = Acc {
        seed: cfg.seed,
        ..Acc::default()
    };
    let failure = match &cfg.replay {
        Some(token) => replay_only(cfg, d, &mut acc, token).await,
        None => phases(cfg, d, &mut acc).await,
    }
    .err()
    .map(|f| *f);
    let mut statistics = Vec::new();
    for (category, tags) in acc.stats.categories() {
        let mut entries: Vec<_> = tags.iter().collect();
        entries.sort_by(|a, b| b.1.runs_with_tag.cmp(&a.1.runs_with_tag).then(a.0.cmp(b.0)));
        for (tag, stat) in entries {
            statistics.push(StatisticsEntry {
                category: category.clone(),
                tag: tag.clone(),
                runs: stat.runs_with_tag,
                hits: stat.total_hits,
            });
        }
    }
    let targets = acc
        .archive
        .best_entries()
        .iter()
        .map(|(label, entry)| TargetBest {
            label: label.clone(),
            score: entry.score,
        })
        .collect();
    RunResult {
        seed: acc.seed,
        runs: acc.runs,
        rejected: acc.rejected,
        statistics,
        targets,
        coverage: acc.coverage,
        failure,
    }
}

async fn trial<D: Driver>(d: &mut D, acc: &mut Acc, case: Case) -> Trial<D::Value> {
    let t = d.trial(case).await;
    acc.clock = acc.clock.max(t.ended_ms);
    t
}

fn plain<V>(kind: FailureKind, label: &str, message: String, seed: u64) -> Failed<V> {
    Box::new(RunFailure {
        kind,
        example: None,
        label: label.to_owned(),
        message,
        seed,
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
    })
}

fn health<V>(hc: HealthCheck, message: String, seed: u64) -> Failed<V> {
    plain(FailureKind::Health(hc), hc.as_str(), message, seed)
}

fn usage<V>(message: String, seed: u64) -> Failed<V> {
    plain(FailureKind::Usage, "UsageError", message, seed)
}

/// The report's name for a failure verdict.
pub fn verdict_label(verdict: &str) -> String {
    match verdict {
        "assertionFailed" => "AssertionFailed".to_owned(),
        "defect" => "Defect".to_owned(),
        other => other.to_owned(),
    }
}

fn stats_table(cfg: &RunConfig, acc: &Acc) -> Option<String> {
    (!acc.stats.is_empty()).then(|| acc.stats.format_table(&cfg.test_id, acc.runs, acc.rejected))
}

fn record_events(stats: &mut StatsCollector, events: &[(String, String)]) {
    for (category, tag) in events {
        stats.record(category, tag);
    }
}

fn trial_scores(targets: &[(String, f64)]) -> BTreeMap<String, f64> {
    let mut scores = BTreeMap::new();
    for (label, raw) in targets {
        let score = if *raw == 0.0 { 0.0 } else { *raw };
        let slot = scores.entry(label.clone()).or_insert(score);
        if score > *slot {
            *slot = score;
        }
    }
    scores
}

/// The identity a run's tokens carry (§7.1.1).
fn run_identity(cfg: &RunConfig) -> PropertyIdentity {
    PropertyIdentity::new(cfg.test_id.clone(), cfg.test_file.clone())
}

/// The canonical token for a tape this run produced, bound to the run's property.
fn token_for(cfg: &RunConfig, seed: u64, tape: &PlainTape) -> String {
    encode_token_with_identity(seed, tape, &run_identity(cfg))
}

/// The strict shape check for a user-supplied replay (§7.5): each choice must ask for the same
/// width and shrink-toward, and neither side may have choices left over.
fn replay_tape_mismatch(token: &PlainTape, drawn: &PlainTape) -> Option<String> {
    let shared = token.atoms.len().min(drawn.atoms.len());
    for i in 0..shared {
        let (a, b) = (&token.atoms[i], &drawn.atoms[i]);
        if a.width != b.width || a.shrink_toward != b.shrink_toward {
            return Some(format!(
                "this token doesn't match this property: choice {i} is {} wide and shrinks toward {}, but the property drew width {} shrinking toward {} (the generators changed since the token was recorded, or the token belongs to another property)",
                a.width, a.shrink_toward, b.width, b.shrink_toward
            ));
        }
    }
    if drawn.atoms.len() > token.atoms.len() {
        return Some(format!(
            "this token doesn't match this property: the token's tape ends after {} choice(s), but the property drew {}",
            token.atoms.len(),
            drawn.atoms.len()
        ));
    }
    if drawn.atoms.len() < token.atoms.len() {
        return Some(format!(
            "this token doesn't match this property: the property drew {} of the token's {} choice(s)",
            drawn.atoms.len(),
            token.atoms.len()
        ));
    }
    None
}

async fn replay_only<D: Driver>(
    cfg: &RunConfig,
    d: &mut D,
    acc: &mut Acc,
    token: &str,
) -> Result<(), Failed<D::Value>> {
    let dec = decode_token(token).map_err(|e| {
        plain(
            FailureKind::Usage,
            "InvalidReplayToken",
            format!("failed to decode PBT_REPLAY token: {e}"),
            0,
        )
    })?;
    let running = run_identity(cfg);
    match &dec.identity {
        Some(identity) if identity.id != running.id() => {
            return Err(plain(
                FailureKind::Usage,
                "ReplayMismatch",
                format!(
                    "this token belongs to {}, not {}: replay one property at a time; use -t/--filter to run only that property",
                    identity.owner(),
                    running.owner()
                ),
                dec.seed,
            ));
        }
        None => {
            d.warn(format!(
                "warning [tear-pbt]: this PBT_REPLAY token carries no property identity (a tpbt1_ token or one encoded without a property), so it cannot be checked against '{}'; replaying it anyway",
                cfg.test_id
            ))
            .await;
        }
        Some(_) => {}
    }
    acc.seed = dec.seed;
    let source = Source::Replay {
        tape: dec.tape.clone(),
        fallback: None,
    };
    let t = trial(d, acc, Case::Draw(source)).await;
    if let Some(message) = replay_tape_mismatch(&dec.tape, &t.tape) {
        return Err(plain(
            FailureKind::Usage,
            "ReplayMismatch",
            message,
            dec.seed,
        ));
    }
    match t.outcome {
        Outcome::Aborted(abort) => Err(plain(
            FailureKind::Usage,
            "ReplayRejected",
            format!("replay tape aborted during generation: {abort:?}"),
            dec.seed,
        )),
        Outcome::Passed => {
            for label in &t.labels {
                acc.stats.record("events", label);
            }
            record_events(&mut acc.stats, &t.events);
            acc.stats.commit_trial();
            acc.runs = 1;
            if cfg.show_stats && !acc.stats.is_empty() {
                d.print(acc.stats.format_table(&cfg.test_id, 1, 0)).await;
            }
            Ok(())
        }
        Outcome::Rejected => {
            acc.rejected = 1;
            Ok(())
        }
        Outcome::Usage(msg) => Err(usage(msg, dec.seed)),
        Outcome::Failed {
            origin,
            message,
            value,
        } => {
            let atoms = t.tape.atoms.len();
            Err(Box::new(RunFailure {
                kind: FailureKind::Property,
                example: None,
                label: verdict_label(&origin.verdict),
                message,
                seed: dec.seed,
                origin: Some(origin),
                value: Some(value),
                initial_atoms: atoms,
                minimal_atoms: atoms,
                shrink_trials: 0,
                shrink_elapsed_ms: 0,
                token: Some(token_for(cfg, dec.seed, &t.tape)),
                secondary: Vec::new(),
                saved_to: None,
                stats_table: None,
            }))
        }
    }
}

struct InitialFailure<V> {
    /// The campaign's master seed: what the report prints, matching `RunResult::seed` (§12.4).
    master_seed: u64,
    /// The failing trial's seed, kept in the token (§7.1).
    trial_seed: u64,
    tape: PlainTape,
    value: V,
    origin: FailureOrigin,
    message: String,
}

async fn phases<D: Driver>(
    cfg: &RunConfig,
    d: &mut D,
    acc: &mut Acc,
) -> Result<(), Failed<D::Value>> {
    let seed = cfg.seed;

    // Phase 1: pinned examples (§5.1)
    for (i, &xfail) in cfg.examples.iter().enumerate() {
        let t = trial(d, acc, Case::Example(i)).await;
        match t.outcome {
            Outcome::Passed if xfail => {
                let mut f = health(
                    HealthCheck::UnexpectedPass,
                    "xfail_example passed unexpectedly".to_owned(),
                    seed,
                );
                f.example = Some(i);
                return Err(f);
            }
            Outcome::Rejected if xfail => {
                let mut f = usage(format!("assume rejected example #{} (xfail)", i + 1), seed);
                f.example = Some(i);
                return Err(f);
            }
            Outcome::Usage(msg) => return Err(usage(msg, seed)),
            Outcome::Failed {
                origin,
                message,
                value,
            } if !xfail => {
                let mut f = plain(
                    FailureKind::Property,
                    &verdict_label(&origin.verdict),
                    message,
                    seed,
                );
                f.example = Some(i);
                f.origin = Some(origin);
                f.value = Some(value);
                return Err(f);
            }
            _ => {}
        }
    }

    // Phase 2: saved failures (§5.1, §8.1). Entries that pass, or no longer decode or fit the
    // generator, are pruned once the run passes. Their origins, and the origin of an entry that
    // fails again, are stale: a new failure for that origin replaces the entry even when its
    // tape isn't simpler (§8.1.4).
    let mut resolved_tokens = BTreeSet::new();
    let mut stale = BTreeSet::new();
    let mut pending: Option<InitialFailure<D::Value>> = None;
    if let Some(entries) = d.load_failures().await {
        for entry in entries {
            // Distinct test ids can sanitize to one file name, and a store may hand back the whole
            // file: only this test's entries are replayed, made stale or pruned (§8.1.3).
            if entry.test_id != cfg.test_id {
                continue;
            }
            stale.insert(entry.origin.clone());
            let Ok(dec) = decode_token(&entry.token) else {
                resolved_tokens.insert(entry.token);
                continue;
            };
            let source = Source::Replay {
                tape: dec.tape,
                fallback: None,
            };
            let t = trial(d, acc, Case::Draw(source)).await;
            match t.outcome {
                Outcome::Aborted(_) | Outcome::Passed | Outcome::Rejected => {
                    resolved_tokens.insert(entry.token);
                }
                Outcome::Usage(msg) => return Err(usage(msg, seed)),
                Outcome::Failed {
                    origin,
                    message,
                    value,
                } => {
                    pending = Some(InitialFailure {
                        // A saved failure replays from `.tear-failures/`, not `PBT_SEED`, so the
                        // campaign seed (the property report's) is still the run's own; only the
                        // token keeps the stored trial's seed (§7.1, §12.4).
                        master_seed: seed,
                        trial_seed: dec.seed,
                        tape: t.tape,
                        value,
                        origin,
                        message,
                    });
                    break;
                }
            }
        }
    }

    // Phases 3 and 4: exploration and targeting (§5.1, §5.3, §5.4)
    if pending.is_none() {
        pending = explore_and_target(cfg, d, acc).await?;
    }

    // Phase 5: confirmation, shrinking and saving (§5.1, §6)
    if let Some(init) = pending {
        let mut f = confirm_and_shrink(cfg, d, acc, init, &stale).await;
        f.stats_table = stats_table(cfg, acc);
        return Err(f);
    }

    if !cfg.coverage.is_empty() {
        let results = evaluate_coverage(&cfg.coverage, acc.runs, &acc.stats);
        let unmet = results.iter().any(|r| r.status != CoverageStatus::Met);
        let message = format_coverage_failure(&results, acc.runs);
        acc.coverage = results;
        if unmet {
            let mut f = health(HealthCheck::InsufficientCoverage, message, seed);
            f.stats_table = stats_table(cfg, acc);
            return Err(f);
        }
    }

    if !resolved_tokens.is_empty() && !d.prune_failures(&resolved_tokens).await {
        if let Some(existing) = d.load_failures().await {
            let before = existing.len();
            let kept = prune_entries(existing, &cfg.test_id, &resolved_tokens);
            if kept.len() != before {
                d.save_failures(kept).await;
            }
        }
    }
    if cfg.show_stats && !acc.stats.is_empty() {
        let table = acc.stats.format_table(&cfg.test_id, acc.runs, acc.rejected);
        d.print(table).await;
    }
    Ok(())
}

async fn explore_and_target<D: Driver>(
    cfg: &RunConfig,
    d: &mut D,
    acc: &mut Acc,
) -> Result<Option<InitialFailure<D::Value>>, Failed<D::Value>> {
    let seed = cfg.seed;
    let profile = &cfg.profile;
    let checks = |hc: HealthCheck| !cfg.suppressed.contains(&hc);
    let mut phase3_start: Option<u64> = None;
    let mut slow_hits = 0usize;
    // Coverage requirements (§8.4) may extend Phase 3 past max_runs in batches.
    let coverage_cap = profile.max_runs.saturating_mul(COVERAGE_CAP_FACTOR);
    let mut run_target = profile.max_runs;
    let mut next_attempt = 0usize;
    let mut max_attempts;

    loop {
        max_attempts = run_target.saturating_mul(10).max(1);
        while next_attempt < max_attempts && acc.runs < run_target {
            let attempt = next_attempt;
            next_attempt += 1;
            let trial_seed = derive_subseed(seed, attempt as u64, TAG_RUN_INDEX);
            let t = trial(d, acc, Case::Draw(Source::Explore { seed: trial_seed })).await;
            let started = *phase3_start.get_or_insert(t.started_ms);
            match t.outcome {
                Outcome::Aborted(DrawAbort::DataTooLarge) => {
                    if checks(HealthCheck::DataTooLarge) {
                        return Err(health(
                            HealthCheck::DataTooLarge,
                            "trial exceeded the tape atom or span limit (65,536)".to_owned(),
                            seed,
                        ));
                    }
                    acc.rejected += 1;
                }
                Outcome::Aborted(DrawAbort::FilterRejected) | Outcome::Rejected => {
                    acc.rejected += 1;
                }
                Outcome::Usage(msg) => return Err(usage(msg, seed)),
                Outcome::Passed => {
                    acc.runs += 1;
                    for label in &t.labels {
                        acc.stats.record("events", label);
                    }
                    record_events(&mut acc.stats, &t.events);
                    acc.stats.commit_trial();
                    let scores = trial_scores(&t.targets);
                    if !scores.is_empty() {
                        acc.archive.merge_trial_scores(&scores, &t.tape, trial_seed);
                    }
                }
                Outcome::Failed {
                    origin,
                    message,
                    value,
                } => {
                    return Ok(Some(InitialFailure {
                        master_seed: seed,
                        trial_seed,
                        tape: t.tape,
                        value,
                        origin,
                        message,
                    }));
                }
            }

            let attempts_done = attempt + 1;
            if checks(HealthCheck::FilterTooMuch) {
                let starved = attempts_done >= 50 && acc.runs == 0;
                let over_90 = attempts_done >= 100 && acc.rejected * 10 > attempts_done * 9;
                if starved || over_90 {
                    return Err(health(
                        HealthCheck::FilterTooMuch,
                        format!(
                            "rejected {} of {attempts_done} trials ({} valid)",
                            acc.rejected, acc.runs
                        ),
                        seed,
                    ));
                }
            }

            if checks(HealthCheck::TooSlow) {
                if let Some(limit_ms) = profile.slow_case_ms {
                    let trial_ms = t.ended_ms.saturating_sub(t.started_ms);
                    if trial_ms > limit_ms {
                        slow_hits += 1;
                        if slow_hits == 1 {
                            d.warn(format!(
                                "warning [tear-pbt]: slow trial in '{}' took {trial_ms}ms (threshold {limit_ms}ms)",
                                cfg.test_id
                            ))
                            .await;
                        } else if slow_hits >= 3 {
                            return Err(health(
                                HealthCheck::TooSlow,
                                format!("3 trials exceeded slow_case_ms ({limit_ms}ms)"),
                                seed,
                            ));
                        }
                    }
                }
                if let Some(budget_ms) = profile.total_generation_timeout_ms {
                    if t.ended_ms.saturating_sub(started) > budget_ms {
                        return Err(health(
                            HealthCheck::TooSlow,
                            format!(
                                "Phase 3 exploration exceeded its {budget_ms}ms budget \
                                 ({attempts_done} trials, {} valid runs); lower the run count \
                                 (PBT_MAX_RUNS) or raise the time budget \
                                 (total_generation_timeout_ms, or a PBT_PROFILE with a bigger one)",
                                acc.runs
                            ),
                            seed,
                        ));
                    }
                }
            }
        }

        if cfg.coverage.is_empty() || acc.runs < run_target {
            break;
        }
        acc.coverage = evaluate_coverage(&cfg.coverage, acc.runs, &acc.stats);
        if !coverage_needs_more_runs(&acc.coverage) || run_target >= coverage_cap {
            break;
        }
        run_target = (run_target + COVERAGE_BATCH).min(coverage_cap);
    }

    if acc.runs < run_target && checks(HealthCheck::FilterTooMuch) {
        return Err(health(
            HealthCheck::FilterTooMuch,
            format!(
                "only {} of {run_target} valid runs after {max_attempts} attempts ({} rejected)",
                acc.runs, acc.rejected
            ),
            seed,
        ));
    }

    // Phase 4: guided hill-climbing (§5.4)
    if !acc.archive.is_empty() && profile.target_steps > 0 {
        for step in 0..profile.target_steps {
            let (tape, fallback, mut_seed) = match acc.archive.propose_mutation(seed, step) {
                MutationStep::EmptyArchive => break,
                MutationStep::Skipped { .. } => continue,
                MutationStep::Candidate {
                    tape,
                    fallback_rng,
                    mut_seed,
                    ..
                } => (tape, fallback_rng, mut_seed),
            };
            let source = Source::Replay {
                tape,
                fallback: Some(fallback),
            };
            let t = trial(d, acc, Case::Draw(source)).await;
            match t.outcome {
                Outcome::Aborted(_) | Outcome::Rejected => {}
                Outcome::Passed => {
                    let scores = trial_scores(&t.targets);
                    if !scores.is_empty() {
                        acc.archive.merge_trial_scores(&scores, &t.tape, mut_seed);
                    }
                }
                Outcome::Usage(msg) => return Err(usage(msg, seed)),
                Outcome::Failed {
                    origin,
                    message,
                    value,
                } => {
                    return Ok(Some(InitialFailure {
                        master_seed: seed,
                        trial_seed: mut_seed,
                        tape: t.tape,
                        value,
                        origin,
                        message,
                    }));
                }
            }
        }
    }

    Ok(None)
}

fn replay(tape: PlainTape) -> Case {
    Case::Draw(Source::Replay {
        tape,
        fallback: None,
    })
}

/// The shrinker's candidates, replayed by the driver; `clock` is the latest time they ended.
struct Replays<'d, D> {
    d: &'d mut D,
    clock: u64,
}

impl<D: Driver> RunCandidate<(D::Value, String)> for Replays<'_, D> {
    async fn run(&mut self, tape: &PlainTape) -> CandidateOutcome<PlainTape, (D::Value, String)> {
        let t = self.d.trial(replay(tape.clone())).await;
        self.clock = self.clock.max(t.ended_ms);
        match t.outcome {
            Outcome::Failed {
                origin,
                message,
                value,
            } => CandidateOutcome::Failed {
                origin,
                effective_tape: t.tape,
                value: (value, message),
            },
            _ => CandidateOutcome::NonFailing {
                effective_tape: t.tape,
            },
        }
    }
}

async fn confirm_and_shrink<D: Driver>(
    cfg: &RunConfig,
    d: &mut D,
    acc: &mut Acc,
    init: InitialFailure<D::Value>,
    stale: &BTreeSet<FailureOrigin>,
) -> Failed<D::Value> {
    let initial_atoms = init.tape.atoms.len();

    // Confirmation replay (§6.5) and the shrinker below re-run the same failure many times,
    // and each attempt panics. Silencing the panic hook while they run keeps those expected
    // panics from printing one `thread … panicked at …` line per attempt, which buries the
    // report. The guard restores the previous hook when it drops, on an early return and on
    // unwind.
    let quiet = d.quiet_shrink_panics();
    let confirmed = trial(d, acc, replay(init.tape.clone())).await;
    let (conf_value, conf_message) = match confirmed.outcome {
        Outcome::Failed {
            origin,
            message,
            value,
        } if origin == init.origin => (value, message),
        _ => {
            let token = token_for(cfg, init.trial_seed, &init.tape);
            let entry = FailureDbEntry {
                v: 1,
                test_id: cfg.test_id.clone(),
                origin: init.origin.clone(),
                token: token.clone(),
                flaky: true,
                recorded_at: d.timestamp().await,
            };
            let flaky_stale = BTreeSet::from([init.origin.clone()]);
            let saved_to = save(d, &[entry], &flaky_stale).await;
            let mut f = health(
                HealthCheck::FlakyFailure,
                format!(
                    "failure did not reproduce identically on immediate confirmation replay ({})",
                    init.message
                ),
                init.master_seed,
            );
            f.origin = Some(init.origin);
            f.value = Some(init.value);
            f.initial_atoms = initial_atoms;
            f.minimal_atoms = initial_atoms;
            f.token = Some(token);
            f.saved_to = saved_to;
            return f;
        }
    };

    // The shrinker and secondary failures (§6.2–§6.4)
    let confirmed_tape = confirmed.tape.clone();
    let started = acc.clock;
    let mut replays = Replays {
        d,
        clock: acc.clock,
    };
    let (primary, secondary) = shrink_plain_all_async(
        confirmed.tape,
        (conf_value, conf_message),
        &init.origin,
        ShrinkConfig {
            max_trials: cfg.profile.max_shrink_trials,
            max_stalls: cfg.profile.max_shrink_stalls,
        },
        &mut replays,
    )
    .await;
    acc.clock = replays.clock;

    // Every attempt's panic was silenced, the minimal case's included. Run that case once more
    // now that the previous hook is back, so the output keeps the message, location and (with
    // RUST_BACKTRACE set) backtrace of the case the report names. Only an environment that
    // silenced the hook shows it again: a binding that runs the property itself has no hook and
    // must not run the case an extra time.
    let show_final_panic = quiet.is_some();
    drop(quiet);
    if show_final_panic && primary.best_tape != confirmed_tape {
        let shrunk_until = acc.clock;
        let _ = trial(d, acc, replay(primary.best_tape.clone())).await;
        acc.clock = shrunk_until;
    }

    let token = token_for(cfg, init.trial_seed, &primary.best_tape);
    let (min_value, min_message) = primary.best_value;
    let recorded_at = d.timestamp().await;
    let entry = |origin: &FailureOrigin, token: &str| FailureDbEntry {
        v: 1,
        test_id: cfg.test_id.clone(),
        origin: origin.clone(),
        token: token.to_owned(),
        flaky: false,
        recorded_at: recorded_at.clone(),
    };
    let mut updates = vec![entry(&init.origin, &token)];
    let mut secondaries = Vec::with_capacity(secondary.len());
    for bug in secondary {
        let sec_token = token_for(cfg, init.trial_seed, &bug.tape);
        updates.push(entry(&bug.origin, &sec_token));
        let (value, message) = bug.value;
        secondaries.push(SecondaryFailure {
            origin: bug.origin,
            message,
            value,
            token: sec_token,
        });
    }
    let saved_to = save(d, &updates, stale).await;

    Box::new(RunFailure {
        kind: FailureKind::Property,
        example: None,
        label: verdict_label(&init.origin.verdict),
        message: min_message,
        seed: init.master_seed,
        origin: Some(init.origin),
        value: Some(min_value),
        initial_atoms,
        minimal_atoms: primary.best_tape.atoms.len(),
        shrink_trials: primary.trials,
        shrink_elapsed_ms: acc.clock.saturating_sub(started),
        token: Some(token),
        secondary: secondaries,
        saved_to,
        stats_table: None,
    })
}

/// Merges `updates` into the saved failures (§8.1.4), if the run has a store.
async fn save<D: Driver>(
    d: &mut D,
    updates: &[FailureDbEntry],
    stale: &BTreeSet<FailureOrigin>,
) -> Option<String> {
    if let Some(saved) = d.merge_failures(updates, stale).await {
        return Some(saved);
    }
    let existing = d.load_failures().await?;
    d.save_failures(merge_entries(existing, updates, stale))
        .await
}
