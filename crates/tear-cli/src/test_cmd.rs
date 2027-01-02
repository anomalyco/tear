//! `tear test`: runs tests. Each target (a *.tear.ts file, a system or component, a Rust crate,
//! or a host command) is listed once, then its tests run in parallel up to `--jobs`.

use super::rust_host::CrateHost;
use super::system_cmd::{data_dir, max_steps_flag, SystemFile, SystemMode, SystemOpts};
use super::test_format as fmt;
use super::test_targets::{self, Target};
use super::ts_worker::{MbtCliResolver, TsFileWorker};
use crate::output::{
    badge_with_masked, shell_flag_word, shell_flag_word_posix, CliError, CliResult, GlobalFlags,
    Outcome, Verdict,
};
use crate::time_budget::{self, Budget};
use serde_json::{json, Value};
use std::borrow::Cow;
use std::path::{Path, PathBuf};
use std::sync::Arc;
use std::time::{Duration, Instant};
use tear_mbt_core::guided::{ActionWeight, Masks};
use tear_mbt_core::schedule::{ScheduleStrategy, MAX_PCT_DEPTH};
use tear_mbt_core::system::SystemConfig;
use tear_mbt_core::test::TestInfo;
use tear_pbt_core::shrink::ShrinkConfig;
use tear_run::test::{BatchConfig, SingleTest};
use tear_run::HostLink;

/// What a `tear test` invocation does.
#[derive(Clone, Debug, PartialEq, Eq)]
enum Mode {
    Guided,
    Replay(String),
    Shrink(String),
}

/// Which planted bug to run.
#[derive(Clone, Debug, PartialEq, Eq)]
enum BugChoice {
    None,
    /// The test's declared bug.
    Declared,
    Named(String),
}

/// Every flag of `tear test`.
#[derive(Clone, Debug)]
struct Opts {
    mode: Mode,
    runs: usize,
    seed: u64,
    seeds: Option<(u64, u64)>,
    max_steps: usize,
    weights: Vec<ActionWeight>,
    schedule: Option<String>,
    rounds: usize,
    masks: Masks,
    keep_going: bool,
    quiet_runs: usize,
    shrink: bool,
    shrink_config: ShrinkConfig,
    bug: BugChoice,
    twice: bool,
    host_stderr: bool,
    /// `--no-namespaces`: keep Ring 1's shim and ASLR setting, skip only Linux `unshare()`.
    no_namespaces: bool,
    no_build: bool,
    record: Option<PathBuf>,
    jobs: Option<usize>,
    /// `--listen`: a Unix socket path or a loopback TCP address a host dials in on, as typed
    /// (validated by `Opts::parse`, bound by `listen`).
    listen: Option<String>,
    conditions: Vec<String>,
    host: Option<String>,
    /// `--time`: stop starting new trials once this much time has passed.
    time: Option<Duration>,
    /// `--progress`: print progress lines to stderr (also on when stderr is a terminal).
    progress: bool,
    /// Test ids named with `--test`: they filter like a positional id, but can't name a target.
    tests: Vec<String>,
    /// Every flag `SystemOpts::parse` reads, with its value.
    flags: Vec<String>,
    /// The configs of every selected system, so a `--schedule` override naming a node is
    /// validated against the selected systems together, not one run at a time.
    schedule_systems: Vec<SystemConfig>,
}

impl Default for Opts {
    fn default() -> Self {
        Self {
            mode: Mode::Guided,
            runs: 50,
            seed: 1,
            seeds: None,
            max_steps: 0,
            weights: Vec::new(),
            schedule: None,
            rounds: 0,
            masks: Masks::Skip,
            keep_going: false,
            quiet_runs: 0,
            shrink: true,
            shrink_config: ShrinkConfig::default(),
            bug: BugChoice::None,
            twice: false,
            host_stderr: false,
            no_namespaces: false,
            no_build: false,
            record: None,
            jobs: None,
            listen: None,
            conditions: Vec::new(),
            host: None,
            time: None,
            progress: false,
            tests: Vec::new(),
            flags: Vec::new(),
            schedule_systems: Vec::new(),
        }
    }
}

/// A test to run, with the target that serves it.
struct Plan {
    id: String,
    /// The target as a replay command names it (a file, a crate or `--host '<cmd>'`).
    target: String,
    kind: PlanKind,
}

enum PlanKind {
    Ts {
        worker: Arc<TsFileWorker>,
        test: TestInfo,
    },
    Crate {
        host: Arc<CrateHost>,
        bin: PathBuf,
        test: TestInfo,
    },
    Host {
        command: String,
        test: TestInfo,
    },
    System(Box<SystemFile>),
    /// A host that dials in on `--listen` with no target: tear starts nothing, so the only
    /// process count is the host's own (it is already running).
    Listen {
        test: TestInfo,
    },
}

impl Plan {
    /// The processes the plan holds while it runs: a host process plus anything it declares
    /// beside itself (a MySQL host's owned server), or a system's hosts and driver.
    fn processes(&self) -> usize {
        match &self.kind {
            PlanKind::System(sys) => sys.processes(),
            PlanKind::Ts { test, .. }
            | PlanKind::Crate { test, .. }
            | PlanKind::Host { test, .. } => test.process_count(),
            PlanKind::Listen { .. } => 0,
        }
    }

    /// The target for structured JSON reports (`--json`/`--out`) and persisted recordings
    /// (`manifest.json`/`index.html`): always POSIX-quoted when `--host` is formatted as a shell
    /// flag, so persisted artifacts stay identical across operating systems.
    fn posix_target(&self) -> Cow<'_, str> {
        match &self.kind {
            PlanKind::Host { command, .. } => Cow::Owned(shell_flag_word_posix("--host", command)),
            PlanKind::Ts { .. }
            | PlanKind::Crate { .. }
            | PlanKind::System(_)
            | PlanKind::Listen { .. } => Cow::Borrowed(&self.target),
        }
    }
}

pub fn command(args: &[String], flags: &GlobalFlags) -> CliResult<Outcome> {
    if args.iter().any(|a| matches!(a.as_str(), "-h" | "--help")) {
        return Ok(Outcome::Help(fmt::test_help()));
    }
    let (mut opts, positionals) = Opts::parse(args)?;
    opts.progress = time_budget::progress_wanted(opts.progress, flags.json);
    let budget = Budget::new(opts.time, opts.progress);
    let mut selection = test_targets::split_args(&positionals)?;
    selection.tests.extend(opts.tests.iter().cloned());
    let mut targets = selection.targets;
    if let Some(host) = &opts.host {
        targets.push(Target::HostCommand(host.clone()));
    }
    if opts.listen.is_some() && opts.host.is_some() {
        return Err(CliError::new(
            "--listen waits for a host started elsewhere; --host starts one",
        ));
    }
    // `tear test --listen <ADDR>` with nothing else: the host dials in, so there is no target to
    // find and nothing to discover. A dialed-in run is one host and one test, so the flag rules
    // are the targeted single-test ones: refuse them before binding, not silently ignore them.
    if targets.is_empty() && opts.listen.is_some() {
        check_mode_flags(&opts, false)?;
        return run_dialed_in(&selection.tests, &opts, &budget);
    }
    if targets.is_empty() {
        targets = test_targets::discover()?;
    }
    if targets.is_empty() {
        return Err(CliError::new(
            "no tests found; name a *.tear.ts, *.system.ts or *.tear.tsx file, a Rust crate, or --host '<cmd>'",
        ));
    }
    if opts.listen.is_some() && targets.iter().any(Target::is_system) {
        return Err(CliError::new(
            "--listen takes one host; a system's hosts are started by tear",
        ));
    }
    let plans = plans_for(&targets, &selection.tests, &opts)?;
    if plans.is_empty() {
        return Err(CliError::new(format!(
            "no tests matched {}",
            selection.tests.join(", ")
        )));
    }
    if matches!(opts.mode, Mode::Replay(_) | Mode::Shrink(_)) && plans.len() != 1 {
        return Err(CliError::new(
            "--replay and --shrink take one test: name its target and id",
        ));
    }
    if opts.listen.is_some() && plans.len() != 1 {
        return Err(CliError::new("--listen takes one test"));
    }
    let all_systems = plans
        .iter()
        .all(|plan| matches!(plan.kind, PlanKind::System(_)));
    check_mode_flags(&opts, all_systems)?;
    for plan in &plans {
        if let PlanKind::Ts { test, .. }
        | PlanKind::Crate { test, .. }
        | PlanKind::Host { test, .. }
        | PlanKind::Listen { test } = &plan.kind
        {
            check_width(&opts, test)?;
        }
    }
    if opts.record.is_some() && plans.len() != 1 {
        return Err(CliError::new(format!(
            "--record records one trial, but {} tests matched: name one with --test (--runs picks its trials, not the test)",
            plans.len()
        )));
    }
    opts.schedule_systems = plans
        .iter()
        .filter_map(|p| match &p.kind {
            PlanKind::System(sys) => sys.config().ok(),
            _ => None,
        })
        .collect();
    let started = Instant::now();
    if plans.len() == 1 {
        let plan = &plans[0];
        return std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| {
            run_plan(plan, &opts, true, &budget)
        }))
        .map_err(|p| CliError::new(panic_message(&*p)))?;
    }
    let ids: Vec<String> = plans.iter().map(|p| p.id.clone()).collect();
    let jobs = jobs_for(opts.jobs);
    let mut items: Vec<(usize, Job<'_, Outcome>)> = Vec::new();
    let opts_ref = &opts;
    let budget_ref = &budget;
    for plan in &plans {
        let procs = plan.processes();
        let job: Job<'_, Outcome> = Box::new(move || {
            std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| {
                run_plan(plan, opts_ref, false, budget_ref)
            }))
            .map_or_else(
                |p| error_outcome(&plan.id, &panic_message(&*p)),
                |r| r.unwrap_or_else(|e| error_outcome(&plan.id, &e.message)),
            )
        });
        items.push((procs, job));
    }
    let outcomes = run_weighted(jobs, items);
    Ok(combine(&ids, outcomes, started.elapsed().as_millis()))
}

impl Opts {
    fn parse(args: &[String]) -> CliResult<(Self, Vec<String>)> {
        let mut o = Self::default();
        let mut positionals = Vec::new();
        let mut seen_seed = false;
        let mut seen_seeds = false;
        let mut seen_plant = false;
        let mut seen_fixed = false;
        let mut seen_no_shrink = false;
        let mut seen_shrink_budget = false;
        let mut seen_time = false;
        let mut i = 0;
        while i < args.len() {
            let raw = args[i].clone();
            if raw == "--" {
                i += 1;
                continue;
            }
            if !raw.starts_with('-') {
                positionals.push(raw);
                i += 1;
                continue;
            }
            let (flag, inline) = match raw.split_once('=') {
                Some((f, v)) if f.starts_with("--") => (f.to_owned(), Some(v.to_owned())),
                _ => (raw, None),
            };
            if let Some(v) = &inline {
                if !takes_value(&flag) {
                    return Err(CliError::new(format!("{flag} takes no value, got {v:?}")));
                }
            }
            match flag.as_str() {
                "--runs" => {
                    o.runs = number(&value(args, &mut i, &flag, inline)?, &flag)?.max(1) as usize;
                }
                "--seed" => {
                    o.seed = number(&value(args, &mut i, &flag, inline)?, &flag)?;
                    seen_seed = true;
                }
                "--seeds" => {
                    o.seeds = Some(parse_seeds(&value(args, &mut i, &flag, inline)?)?);
                    seen_seeds = true;
                }
                "--max-steps" => {
                    o.max_steps =
                        max_steps_flag(number(&value(args, &mut i, &flag, inline)?, &flag)?)?;
                }
                "--weight" => {
                    let raw = value(args, &mut i, &flag, inline)?;
                    let (key, n) = raw
                        .rsplit_once('=')
                        .filter(|(k, _)| !k.is_empty())
                        .ok_or_else(|| {
                            CliError::new(format!(
                                "--weight expects TAG=N (e.g. Cancel=20), got {raw:?}"
                            ))
                        })?;
                    let n = u32::try_from(number(n, &flag)?).map_err(|_| {
                        CliError::new(format!("{flag} takes at most {}, got {n:?}", u32::MAX))
                    })?;
                    o.weights.retain(|w| w.key != key);
                    o.weights.push(ActionWeight::new(key, n));
                }
                "--schedule" => {
                    o.schedule = Some(value(args, &mut i, &flag, inline)?);
                }
                "--concurrency" => {
                    let mut len = 3u64;
                    if let Some(v) = inline {
                        len = number(&v, &flag)?;
                    } else if let Some(Ok(n)) = args.get(i + 1).map(|s| s.parse::<u64>()) {
                        len = n;
                        i += 1;
                    }
                    // 0 and 1 both mean no rounds to the engine; 1 is the explicit "none".
                    o.rounds = usize::try_from(len).unwrap_or(usize::MAX).max(1);
                }
                "--masks" => {
                    let raw = value(args, &mut i, &flag, inline)?;
                    o.masks = Masks::parse(&raw)
                        .ok_or_else(|| CliError::new("--masks takes skip, stop or run"))?;
                }
                "--keep-going" => o.keep_going = true,
                "--quiet-runs" => {
                    o.quiet_runs = number(&value(args, &mut i, &flag, inline)?, &flag)? as usize;
                }
                "--time" => {
                    o.time = Some(time_budget::parse_duration(&value(
                        args, &mut i, &flag, inline,
                    )?)?);
                    seen_time = true;
                }
                "--progress" => o.progress = true,
                "--no-shrink" => {
                    o.shrink = false;
                    seen_no_shrink = true;
                }
                "--max-trials" => {
                    o.shrink_config.max_trials =
                        number(&value(args, &mut i, &flag, inline)?, &flag)? as usize;
                    seen_shrink_budget = true;
                }
                "--max-stalls" => {
                    o.shrink_config.max_stalls =
                        number(&value(args, &mut i, &flag, inline)?, &flag)? as usize;
                    seen_shrink_budget = true;
                }
                "--plant-bug" => {
                    o.bug = BugChoice::Declared;
                    seen_plant = true;
                }
                "--bug-name" => {
                    let raw = value(args, &mut i, &flag, inline)?;
                    if raw.trim().is_empty() {
                        return Err(CliError::new(format!(
                            "{flag} requires a non-empty bug name"
                        )));
                    }
                    o.bug = BugChoice::Named(raw);
                    seen_plant = true;
                }
                "--fixed" => {
                    o.bug = BugChoice::None;
                    seen_fixed = true;
                }
                "--twice" => o.twice = true,
                "--host-stderr" => o.host_stderr = true,
                "--no-namespaces" => o.no_namespaces = true,
                "--no-build" => o.no_build = true,
                "--record" => {
                    o.record = Some(PathBuf::from(value(args, &mut i, &flag, inline)?));
                }
                "--jobs" => {
                    o.jobs =
                        Some(number(&value(args, &mut i, &flag, inline)?, &flag)?.max(1) as usize);
                }
                "--listen" => {
                    // Parsed here so a bad address fails before any host is built or started.
                    let raw = value(args, &mut i, &flag, inline)?;
                    tear_run::parse_listen_target(&raw).map_err(CliError::new)?;
                    o.listen = Some(raw);
                }
                "--conditions" => {
                    let raw = value(args, &mut i, &flag, inline)?;
                    for c in raw.split(',').map(str::trim).filter(|c| !c.is_empty()) {
                        if !o.conditions.iter().any(|have| have == c) {
                            o.conditions.push(c.to_owned());
                        }
                    }
                }
                "--host" => {
                    o.host = Some(value(args, &mut i, &flag, inline)?);
                }
                "--test" => {
                    let id = value(args, &mut i, &flag, inline)?;
                    if id.is_empty() {
                        return Err(CliError::new("--test takes a test id"));
                    }
                    o.tests.push(id);
                }
                "--replay" => {
                    let token = value(args, &mut i, &flag, inline)?;
                    if !matches!(o.mode, Mode::Guided) {
                        return Err(CliError::new(
                            "choose one of --replay and --shrink for 'tear test'",
                        ));
                    }
                    o.mode = Mode::Replay(token);
                }
                "--shrink" => {
                    let token = value(args, &mut i, &flag, inline)?;
                    if !matches!(o.mode, Mode::Guided) {
                        return Err(CliError::new(
                            "choose one of --replay and --shrink for 'tear test'",
                        ));
                    }
                    o.mode = Mode::Shrink(token);
                }
                other => return Err(reject(other)),
            }
            i += 1;
        }
        if seen_seed && seen_seeds {
            return Err(CliError::new(
                "choose either --seed N or --seeds A..B for 'tear test', not both",
            ));
        }
        if seen_no_shrink && matches!(o.mode, Mode::Shrink(_)) {
            return Err(CliError::new(
                "--shrink cannot be combined with --no-shrink in 'tear test'",
            ));
        }
        if seen_no_shrink && seen_shrink_budget {
            return Err(CliError::new(
                "--max-trials and --max-stalls cannot be combined with --no-shrink in 'tear test'",
            ));
        }
        if seen_plant && seen_fixed {
            return Err(CliError::new(
                "choose either --plant-bug or --fixed for 'tear test', not both",
            ));
        }
        if seen_time && matches!(o.mode, Mode::Replay(_) | Mode::Shrink(_)) {
            return Err(CliError::new(
                "--time is for exploring runs: a --replay or --shrink token already holds its seed and steps",
            ));
        }
        if seen_time && o.twice {
            return Err(CliError::new(
                "--time cannot be combined with --twice, which runs twice and compares",
            ));
        }
        o.flags = shared_flags(args);
        Ok((o, positionals))
    }

    /// Refuses flags a token already holds: a replay or shrink runs one recorded trial.
    fn validate_token_mode(&self) -> CliResult<()> {
        let replay = match self.mode {
            Mode::Guided => return Ok(()),
            Mode::Replay(_) => true,
            Mode::Shrink(_) => false,
        };
        let forbidden: &[&str] = if replay {
            &[
                "--runs",
                "--seed",
                "--seeds",
                "--max-steps",
                "--weight",
                "--schedule",
                "--keep-going",
                "--quiet-runs",
                "--no-shrink",
                "--max-trials",
                "--max-stalls",
            ]
        } else {
            &[
                "--runs",
                "--seed",
                "--seeds",
                "--max-steps",
                "--weight",
                "--schedule",
                "--keep-going",
                "--quiet-runs",
            ]
        };
        for flag in forbidden {
            if self.flags.iter().any(|f| f == flag) {
                return Err(CliError::new(format!(
                    "{flag} is for exploring runs: a --replay or --shrink token already holds its seed and steps"
                )));
            }
        }
        Ok(())
    }

    fn bug_for(&self, test: &TestInfo) -> Option<String> {
        match &self.bug {
            BugChoice::None => None,
            BugChoice::Declared => Some(test.bug.clone().unwrap_or_else(|| "planted".to_owned())),
            BugChoice::Named(name) => Some(name.clone()),
        }
    }

    fn schedule_strategy(&self) -> CliResult<Option<ScheduleStrategy>> {
        match &self.schedule {
            None => Ok(None),
            Some(raw) => ScheduleStrategy::parse(raw).map(Some).ok_or_else(|| {
                CliError::new(format!(
                    "--schedule {raw:?}: a single-host test takes random, pct or pct:<depth> (depth 1..={MAX_PCT_DEPTH})"
                ))
            }),
        }
    }

    fn suffix_with(&self, format_flag: fn(&str, &str) -> String) -> String {
        let mut out = String::new();
        match &self.bug {
            BugChoice::None => {}
            BugChoice::Declared => out.push_str(" --plant-bug"),
            BugChoice::Named(name) => {
                out.push_str(&format!(" {}", format_flag("--bug-name", name)));
            }
        }
        if !self.conditions.is_empty() {
            out.push_str(&format!(
                " {}",
                format_flag("--conditions", &self.conditions.join(","))
            ));
        }
        if self.rounds != 0 {
            out.push_str(&format!(" --concurrency {}", self.rounds));
        }
        if self.masks != Masks::Skip {
            out.push_str(&format!(" --masks {}", self.masks.as_str()));
        }
        out
    }

    /// The bug flags, conditions, rounds and masks a printed replay command repeats.
    fn suffix(&self) -> String {
        self.suffix_with(shell_flag_word)
    }

    /// The bug flags, conditions, rounds and masks a persisted recording's replay command repeats.
    fn suffix_posix(&self) -> String {
        self.suffix_with(shell_flag_word_posix)
    }

    fn batch_config<'a>(
        &'a self,
        test: &TestInfo,
        bug: Option<String>,
        budget: &Budget,
    ) -> CliResult<BatchConfig<'a>> {
        // One run with an explicit seed is that seed, not one derived from it.
        let seeds = self
            .seeds
            .or_else(|| (self.runs == 1).then_some((self.seed, self.seed)));
        Ok(BatchConfig {
            test: Some(test.id.clone()),
            seed: self.seed,
            seeds,
            runs: self.runs,
            max_steps: self.max_steps,
            weights: &self.weights,
            schedule: self.schedule_strategy()?,
            concurrency: self.rounds,
            masks: self.masks,
            keep_going: self.keep_going,
            quiet_runs: self.quiet_runs,
            shrink: self.shrink,
            shrink_config: self.shrink_config,
            bug,
            cover: test.cover.clone().unwrap_or_default(),
            should_stop: budget.should_stop(),
            progress: budget.progress(),
        })
    }
}

fn takes_value(flag: &str) -> bool {
    !matches!(
        flag,
        "--keep-going"
            | "--no-shrink"
            | "--plant-bug"
            | "--fixed"
            | "--twice"
            | "--progress"
            | "--host-stderr"
            | "--no-namespaces"
            | "--no-build"
    )
}

fn value(args: &[String], i: &mut usize, flag: &str, inline: Option<String>) -> CliResult<String> {
    if let Some(v) = inline {
        return Ok(v);
    }
    let v = args
        .get(*i + 1)
        .cloned()
        .ok_or_else(|| CliError::new(format!("missing value after {flag}")))?;
    *i += 1;
    Ok(v)
}

fn number(raw: &str, flag: &str) -> CliResult<u64> {
    raw.parse()
        .map_err(|_| CliError::new(format!("{flag} takes a whole number, got {raw:?}")))
}

fn parse_seeds(raw: &str) -> CliResult<(u64, u64)> {
    let (a, b) = raw
        .split_once("..")
        .ok_or_else(|| CliError::new("--seeds expects an inclusive range A..B (e.g. 1..5)"))?;
    let first: u64 = a
        .parse()
        .map_err(|_| CliError::new(format!("--seeds {raw:?}: A must be a whole number")))?;
    let last: u64 = b
        .parse()
        .map_err(|_| CliError::new(format!("--seeds {raw:?}: B must be a whole number")))?;
    if first > last {
        return Err(CliError::new("--seeds requires first <= last"));
    }
    Ok((first, last))
}

fn reject(flag: &str) -> CliError {
    if flag.starts_with('-') {
        CliError::new(format!(
            "unknown option {flag:?} for 'tear test'; run 'tear test --help'"
        ))
    } else {
        CliError::new(format!("unexpected argument {flag:?} for 'tear test'"))
    }
}

/// The flags `SystemOpts::parse` reads, with their values: everything but the flags only a
/// single-host test or the dispatcher takes.
fn shared_flags(args: &[String]) -> Vec<String> {
    const SKIP: &[&str] = &[
        "--host",
        "--listen",
        "--jobs",
        "--conditions",
        "--test",
        "--replay",
        "--shrink",
    ];
    let mut out = Vec::new();
    let mut i = 0;
    while i < args.len() {
        let raw = &args[i];
        if !raw.starts_with('-') || raw == "--" {
            i += 1;
            continue;
        }
        let (flag, inline) = match raw.split_once('=') {
            Some((f, v)) if f.starts_with("--") => (f.to_owned(), Some(v.to_owned())),
            _ => (raw.clone(), None),
        };
        if SKIP.contains(&flag.as_str()) {
            i += if inline.is_none() { 2 } else { 1 };
            continue;
        }
        if flag == "--concurrency" {
            out.push(flag);
            if let Some(v) = inline {
                out.push(v);
            } else if let Some(n) = args.get(i + 1).filter(|n| n.parse::<u64>().is_ok()) {
                out.push(n.clone());
                i += 1;
            }
            i += 1;
            continue;
        }
        if let Some(v) = inline {
            out.push(flag);
            out.push(v);
            i += 1;
        } else if takes_value(&flag) {
            out.push(flag);
            if let Some(v) = args.get(i + 1) {
                out.push(v.clone());
                i += 1;
            }
            i += 1;
        } else {
            out.push(flag);
            i += 1;
        }
    }
    out
}

/// The tests `filters` picks, or all of them when it is empty.
fn select(tests: &[TestInfo], filters: &[String]) -> Vec<TestInfo> {
    tests
        .iter()
        .filter(|t| filters.is_empty() || filters.iter().any(|f| f == &t.id))
        .cloned()
        .collect()
}

fn plans_for(targets: &[Target], filters: &[String], opts: &Opts) -> CliResult<Vec<Plan>> {
    let mut plans = Vec::new();
    let mut resolver = MbtCliResolver::new(&opts.conditions);
    for target in targets {
        match target {
            Target::TestFile(file) => {
                let worker = Arc::new(TsFileWorker::start(file, &mut resolver)?);
                for test in select(worker.tests(), filters) {
                    plans.push(Plan {
                        id: test.id.clone(),
                        target: file.to_string_lossy().into_owned(),
                        kind: PlanKind::Ts {
                            worker: Arc::clone(&worker),
                            test,
                        },
                    });
                }
            }
            Target::Crate(path) => {
                let mut host = CrateHost::load(path)?;
                let bins = host.build(opts.no_build)?;
                let host = Arc::new(host);
                for bin in bins {
                    let mut single = SingleTest::process(host.command(&bin))
                        .with_no_namespaces(opts.no_namespaces);
                    let described = test_targets::describe(single.host_mut())
                        .map_err(|e| CliError::new(format!("{}: {e}", bin.display())))?;
                    for test in select(&described, filters) {
                        plans.push(Plan {
                            id: test.id.clone(),
                            target: host.display().to_owned(),
                            kind: PlanKind::Crate {
                                host: Arc::clone(&host),
                                bin: bin.clone(),
                                test,
                            },
                        });
                    }
                }
            }
            Target::HostCommand(command) => {
                let mut single = SingleTest::process(test_targets::host_command(command)?)
                    .with_no_namespaces(opts.no_namespaces);
                let described = test_targets::describe(single.host_mut()).map_err(CliError::new)?;
                for test in select(&described, filters) {
                    plans.push(Plan {
                        id: test.id.clone(),
                        target: shell_flag_word("--host", command),
                        kind: PlanKind::Host {
                            command: command.clone(),
                            test,
                        },
                    });
                }
            }
            Target::System(file) => {
                let sys = SystemFile::load(file, &mut resolver)?;
                if filters.is_empty() || filters.iter().any(|f| f == sys.id()) {
                    plans.push(Plan {
                        id: sys.id().to_owned(),
                        target: file.to_string_lossy().into_owned(),
                        kind: PlanKind::System(Box::new(sys)),
                    });
                }
            }
        }
    }
    if !filters.is_empty() {
        for f in filters {
            if !plans.iter().any(|p| &p.id == f) {
                return Err(CliError::new(format!("no test {f:?} found")));
            }
        }
    }
    Ok(plans)
}

/// Flags that only make sense with a mode, refused before a listener binds or a host starts:
/// `--record` records an exploring or a replayed trial (never a shrink), and `--twice` compares a
/// replay or a system run. A dialed-in run is a single test, so it takes the single-test rules.
fn check_mode_flags(opts: &Opts, is_system: bool) -> CliResult<()> {
    if opts.record.is_some() && matches!(opts.mode, Mode::Shrink(_)) {
        return Err(CliError::new(
            "--record records an exploring or replayed trial, not a --shrink",
        ));
    }
    if opts.twice && !matches!(opts.mode, Mode::Replay(_)) && !is_system {
        return Err(CliError::new(
            "--twice compares a replayed trial or a system run; for a single-host test replay the token",
        ));
    }
    Ok(())
}

/// `--concurrency` wider than the test declares is refused once `describe` has said what it
/// declares, before any trial: the host would refuse every such round, and that is not the app
/// failing.
fn check_width(opts: &Opts, test: &TestInfo) -> CliResult<()> {
    if opts.rounds < 2 {
        return Ok(());
    }
    let declared = test.concurrency.map(|n| n as usize);
    if declared.is_some_and(|n| n >= opts.rounds) {
        return Ok(());
    }
    Err(CliError::new(format!(
        "--concurrency {} is wider than test {:?} declares ({})",
        opts.rounds,
        test.id,
        declared.map_or_else(|| "none".to_owned(), |n| n.to_string())
    )))
}

fn run_plan(plan: &Plan, opts: &Opts, one: bool, budget: &Budget) -> CliResult<Outcome> {
    let budget = if one {
        budget.clone()
    } else {
        budget.labelled(plan.id.clone())
    };
    if let Some(raw) = &opts.listen {
        let single = listen(raw)?;
        let test = match &plan.kind {
            PlanKind::Ts { test, .. }
            | PlanKind::Crate { test, .. }
            | PlanKind::Host { test, .. }
            | PlanKind::Listen { test } => test,
            PlanKind::System(_) => {
                return Err(CliError::new(
                    "--listen takes one host; a system's hosts are started by tear",
                ))
            }
        };
        return run_linked(single, plan, test, opts, &budget);
    }
    match &plan.kind {
        PlanKind::Ts { worker, test } => {
            let mut single = worker
                .single_test(&test.id)
                .with_no_namespaces(opts.no_namespaces);
            if opts.host_stderr {
                single
                    .host_mut()
                    .link_mut()
                    .echo_output(Some(format!("[host {}] ", test.id)));
            }
            run_linked(single, plan, test, opts, &budget)
        }
        PlanKind::Crate { host, bin, test } => {
            let mut single =
                SingleTest::process(host.command(bin)).with_no_namespaces(opts.no_namespaces);
            if opts.host_stderr {
                single
                    .host_mut()
                    .link_mut()
                    .echo_output(Some(format!("[host {}] ", test.id)));
            }
            run_linked(single, plan, test, opts, &budget)
        }
        PlanKind::Host { command, test } => {
            let mut single = SingleTest::process(test_targets::host_command(command)?)
                .with_no_namespaces(opts.no_namespaces);
            if opts.host_stderr {
                single
                    .host_mut()
                    .link_mut()
                    .echo_output(Some(format!("[host {}] ", test.id)));
            }
            run_linked(single, plan, test, opts, &budget)
        }
        PlanKind::System(sys) => run_system(sys, opts, one, &budget),
        // run_dialed_in binds the listener before it can describe the host, so it holds the warm
        // SingleTest and calls run_linked itself; nothing else builds this kind.
        PlanKind::Listen { .. } => Err(CliError::new(
            "internal: a dial-in plan is run by --listen alone",
        )),
    }
}

/// Binds what `--listen` names (a Unix socket path or a loopback TCP address) and says where on
/// stderr, so `--listen 127.0.0.1:0` prints the port that was picked and `--json` stdout stays
/// clean.
fn listen(raw: &str) -> CliResult<SingleTest<tear_run::SocketLink>> {
    let single = SingleTest::listen_on(raw).map_err(|e| {
        // parse_listen_target's errors already name the flag and the value.
        if e.contains("--listen") {
            CliError::new(e)
        } else {
            CliError::new(format!("--listen {raw}: {e}"))
        }
    })?;
    let link = single.host().link();
    eprintln!(
        "tear: listening on {} ({}={})",
        link.display_addr(),
        tear_run::TOKEN_ENV,
        link.token()
    );
    Ok(single)
}

/// `tear test --listen <ADDR>` with no target: wait for the host that dials in, list the tests it
/// serves, pick the one the ids name, and run it on that same warm connection.
fn run_dialed_in(filters: &[String], opts: &Opts, budget: &Budget) -> CliResult<Outcome> {
    let raw = opts.listen.clone().unwrap_or_default();
    let mut single = listen(&raw)?;
    let described = test_targets::describe(single.host_mut()).map_err(CliError::new)?;
    let chosen = select(&described, filters);
    let test = match chosen.as_slice() {
        [one] => one.clone(),
        [] => {
            let ids: Vec<&str> = described.iter().map(|t| t.id.as_str()).collect();
            return Err(CliError::new(if ids.is_empty() {
                "--listen: the host that dialed in serves no tests".to_owned()
            } else {
                format!(
                    "--listen: no test matched {}; the host serves {}: name one with --test",
                    filters.join(", "),
                    ids.join(", ")
                )
            }));
        }
        many => {
            let ids: Vec<&str> = many.iter().map(|t| t.id.as_str()).collect();
            return Err(CliError::new(format!(
                "--listen takes one test, but {} matched ({}): name one with --test",
                many.len(),
                ids.join(", ")
            )));
        }
    };
    check_width(opts, &test)?;
    let plan = Plan {
        id: test.id.clone(),
        // The address it bound, not `--listen`'s value: a `127.0.0.1:0` run's report and replay
        // command must name the port that was picked.
        target: format!("--listen {}", single.host().link().display_addr()),
        kind: PlanKind::Listen { test: test.clone() },
    };
    std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| {
        run_linked(single, &plan, &test, opts, budget)
    }))
    .map_err(|p| CliError::new(panic_message(&*p)))?
}

fn run_system(sys: &SystemFile, opts: &Opts, one: bool, budget: &Budget) -> CliResult<Outcome> {
    let mode = match &opts.mode {
        Mode::Guided => SystemMode::Explore,
        Mode::Replay(token) => SystemMode::Replay(token.clone()),
        Mode::Shrink(token) => SystemMode::Shrink(token.clone()),
    };
    let system_opts = SystemOpts::parse(mode, &opts.flags)?
        .with_progress(opts.progress)
        .with_schedule_systems(opts.schedule_systems.clone())
        .with_budget(budget.clone());
    let system_opts = if one {
        system_opts.with_jobs(opts.jobs)
    } else {
        system_opts
    };
    Ok(sys.run(&system_opts))
}

fn run_linked<L: HostLink>(
    mut single: SingleTest<L>,
    plan: &Plan,
    test: &TestInfo,
    opts: &Opts,
    budget: &Budget,
) -> CliResult<Outcome> {
    let data = data_dir().map_err(|e| CliError::new(format!("a data directory: {e}")))?;
    single = single.with_data_dir(data.path());
    opts.validate_token_mode()?;
    let bug = opts.bug_for(test);
    let cfg = opts.batch_config(test, bug.clone(), budget)?;
    let posix_target = plan.posix_target();
    let report_target = fmt::ReportTarget {
        human: &plan.target,
        json: &posix_target,
    };
    match &opts.mode {
        Mode::Guided => {
            let report = single.run(&cfg);
            let mut out = fmt::format_batch(&report, report_target, &opts.suffix(), &json!(bug));
            if let Some(dir) = &opts.record {
                let token = report
                    .failure
                    .as_ref()
                    .map(|f| f.replay_token.clone())
                    .or_else(|| report.last_replay_token.clone())
                    .ok_or_else(|| {
                        CliError::new("--record: the run has no trial to record (it ran none)")
                    })?;
                let prepared = prepared_recording(dir)?;
                single.set_record_dir(Some(&prepared.join(crate::recording::SINGLE_HOST)));
                let replay = single
                    .replay(&cfg, &token, false)
                    .map_err(|e| CliError::new(e.to_string()))?;
                let service_steps = single.service_steps().to_vec();
                // The host flushes its frames as it exits: collect them after it's gone.
                drop(single);
                let rec = record(
                    &prepared,
                    plan,
                    opts,
                    &replay.report,
                    &service_steps,
                    "test",
                    &token,
                    bug.as_deref(),
                )?;
                out = with_recording(out, rec);
            }
            Ok(out)
        }
        Mode::Replay(token) => {
            // Constructing the run validates the token without contacting the host.
            // Reject bad input before prepared_recording clears a previous recording.
            if opts.record.is_some() {
                tear_mbt_core::run::Run::replay(&Default::default(), token)
                    .map_err(|e| CliError::new(e.to_string()))?;
            }
            let prepared = opts.record.as_deref().map(prepared_recording).transpose()?;
            if let Some(dir) = &prepared {
                single.set_record_dir(Some(&dir.join(crate::recording::SINGLE_HOST)));
            }
            let replay = single
                .replay(&cfg, token, opts.twice)
                .map_err(|e| CliError::new(e.to_string()))?;
            let mut out = fmt::format_replay(
                &replay,
                report_target,
                &test.id,
                &opts.suffix(),
                token,
                &json!(bug),
                opts.twice,
            );
            if let Some(dir) = &prepared {
                let service_steps = single.service_steps().to_vec();
                // The host flushes its frames as it exits: collect them after it's gone.
                drop(single);
                let kept = replay
                    .report
                    .failure
                    .as_ref()
                    .map_or_else(|| token.clone(), |f| f.replay_token.clone());
                let rec = record(
                    dir,
                    plan,
                    opts,
                    &replay.report,
                    &service_steps,
                    "replay",
                    &kept,
                    bug.as_deref(),
                )?;
                out = with_recording(out, rec);
            }
            Ok(out)
        }
        Mode::Shrink(token) => {
            let failure = single
                .shrink(&cfg, token)
                .map_err(|e| CliError::new(e.to_string()))?;
            Ok(fmt::format_shrink(
                failure.as_ref(),
                report_target,
                &test.id,
                &opts.suffix(),
                token,
                &json!(bug),
            ))
        }
    }
}

/// Gets the recording directory ready for a single-host test: cleared for its host's files.
fn prepared_recording(dir: &Path) -> CliResult<PathBuf> {
    crate::recording::prepare_dir(dir, &[crate::recording::SINGLE_HOST.to_owned()])
        .map_err(CliError::new)
}

/// Stamps the trial's steps with its frames' clock: the first frame is the epoch, and step i
/// runs from frame i's time to frame i+1's (or the last frame's). A single-host trial reports no
/// clock of its own, so the host's frames are its clock. Returns how many frames the trial kept.
fn stamp_steps(manifest: &mut Value, series: &[(Value, Vec<crate::recording::Frame>)]) -> usize {
    let frames: usize = series.iter().map(|(_, frames)| frames.len()).sum();
    let Some(first_series) = series.first().map(|(_, frames)| frames) else {
        return frames;
    };
    let Some(first) = first_series.first() else {
        return frames;
    };
    manifest["epochNs"] = json!(first.t_ns.to_string());
    manifest["clock"] = json!(true);
    let Some(steps) = manifest["steps"].as_array_mut() else {
        return frames;
    };
    let mut start = first.t_ns;
    for (i, step) in steps.iter_mut().enumerate() {
        let frame = first_series
            .get(i + 1)
            .or_else(|| first_series.last())
            .unwrap_or(first);
        if let Value::Object(obj) = step {
            obj.insert("tStartNs".to_owned(), json!(start.to_string()));
            obj.insert("tEndNs".to_owned(), json!(frame.t_ns.to_string()));
            obj.insert(
                "clockJumpMs".to_owned(),
                json!(frame.t_ns.saturating_sub(start) as f64 / 1e6),
            );
        }
        start = frame.t_ns;
    }
    frames
}

/// The `--test` and flag suffix embedded into a recording's `manifest.json` / `index.html`
/// `replayCommand`: always POSIX-quoted so persisted artifacts do not vary by host OS.
fn record_rerun(plan: &Plan, opts: &Opts) -> String {
    format!(
        " {}{}",
        shell_flag_word_posix("--test", &plan.id),
        opts.suffix_posix()
    )
}

/// Writes the recording of `report` into `dir`, already prepared with `host/`; the manifest
/// is `recording::single_host_manifest`'s, with the host's frames and the step clock added.
#[allow(clippy::too_many_arguments)]
fn record(
    dir: &Path,
    plan: &Plan,
    opts: &Opts,
    report: &tear_mbt_core::guided::GuidedReport,
    service_steps: &[tear_run::ServiceStepRecord],
    operation: &str,
    token: &str,
    bug: Option<&str>,
) -> CliResult<Value> {
    let target = plan.posix_target();
    let rerun = record_rerun(plan, opts);
    let run = crate::recording::TestRun {
        test_id: &plan.id,
        target: &target,
        rerun: &rerun,
        operation,
        token,
        boot_state: report.boot_state.as_ref(),
    };
    let mut manifest =
        crate::recording::single_host_manifest(&run, &json!(bug), report, service_steps);
    manifest["artifacts"] = json!(crate::recording::collect_artifacts(
        dir,
        &[crate::recording::SINGLE_HOST.to_owned()],
    ));
    let series = crate::recording::series(dir, &manifest, None);
    let frames = stamp_steps(&mut manifest, &series);
    crate::recording::write_manifest(dir, &manifest).map_err(CliError::new)?;
    let display_dir = crate::output::strip_verbatim_prefix(dir.to_path_buf());
    Ok(json!({
        "dir": display_dir,
        "manifest": display_dir.join("manifest.json"),
        "index": display_dir.join("index.html"),
        "replayToken": token,
        "steps": manifest["steps"].as_array().map_or(0, Vec::len),
        "frames": frames,
        "artifacts": manifest["artifacts"],
    }))
}

fn with_recording(out: Outcome, rec: Value) -> Outcome {
    match out {
        Outcome::Result {
            verdict,
            mut human,
            mut json,
        } => {
            let dir = rec["dir"].as_str().unwrap_or("").to_owned();
            human.push_str(&format!("\n  recording: {dir}  (view: tear view {dir})"));
            json["recording"] = rec;
            Outcome::Result {
                verdict,
                human,
                json,
            }
        }
        other => other,
    }
}

fn jobs_for(requested: Option<usize>) -> usize {
    requested.unwrap_or_else(|| std::thread::available_parallelism().map_or(4, |n| n.get()))
}

pub(super) type Job<'a, T> = Box<dyn FnOnce() -> T + Send + 'a>;

type Pending<'a, T> = std::sync::Mutex<Option<(usize, Job<'a, T>)>>;

fn slots(processes: usize, jobs: usize) -> usize {
    processes.clamp(1, jobs.max(1))
}

/// Runs `items` (each with the processes it takes) on up to `jobs` at a time, in order.
fn run_weighted<'a, T: Send>(jobs: usize, items: Vec<(usize, Job<'a, T>)>) -> Vec<T> {
    let jobs = jobs.max(1);
    let n = items.len();
    let queue: Vec<Pending<'a, T>> = items
        .into_iter()
        .map(|i| std::sync::Mutex::new(Some(i)))
        .collect();
    let next = std::sync::atomic::AtomicUsize::new(0);
    let free = (std::sync::Mutex::new(jobs), std::sync::Condvar::new());
    let results: std::sync::Mutex<Vec<Option<T>>> =
        std::sync::Mutex::new((0..n).map(|_| None).collect());
    std::thread::scope(|scope| {
        for _ in 0..jobs.min(n) {
            scope.spawn(|| loop {
                let i = next.fetch_add(1, std::sync::atomic::Ordering::Relaxed);
                if i >= n {
                    break;
                }
                let (procs, job) = queue[i]
                    .lock()
                    .unwrap_or_else(|e| e.into_inner())
                    .take()
                    .expect("each job runs once");
                let want = slots(procs, jobs);
                {
                    let mut f = free.0.lock().unwrap_or_else(|e| e.into_inner());
                    while *f < want {
                        f = free.1.wait(f).unwrap_or_else(|e| e.into_inner());
                    }
                    *f -= want;
                }
                let out = job();
                *free.0.lock().unwrap_or_else(|e| e.into_inner()) += want;
                free.1.notify_all();
                results.lock().unwrap_or_else(|e| e.into_inner())[i] = Some(out);
            });
        }
    });
    results
        .into_inner()
        .unwrap_or_else(|e| e.into_inner())
        .into_iter()
        .map(|r| r.expect("every job ran"))
        .collect()
}

fn error_outcome(id: &str, message: &str) -> Outcome {
    Outcome::Result {
        verdict: Verdict::Error,
        human: format!("ERROR test {id}: {message}"),
        json: json!({ "testId": id, "status": "error", "error": message }),
    }
}

fn rank(v: Verdict) -> u8 {
    match v {
        Verdict::Pass => 0,
        Verdict::Unknown => 1,
        Verdict::Fail => 2,
        Verdict::Error => 4,
    }
}

fn combine(ids: &[String], outcomes: Vec<Outcome>, ms: u128) -> Outcome {
    let mut verdict = Verdict::Pass;
    let mut human = Vec::new();
    let mut reports = Vec::new();
    let (mut passed, mut failed) = (0, 0);
    let mut budget_reached = false;
    for (id, outcome) in ids.iter().zip(outcomes) {
        if let Outcome::Result {
            verdict: v,
            human: h,
            json: j,
        } = outcome
        {
            if v == Verdict::Pass {
                passed += 1;
            } else {
                failed += 1;
            }
            if rank(v) > rank(verdict) {
                verdict = v;
            }
            budget_reached |= j["timeBudgetReached"] == json!(true);
            human.push(h);
            reports.push(json!({ "test": id, "status": v.as_str(), "report": j }));
        }
    }
    let masked = reports.iter().any(|r| r["report"]["masked"] == json!(true));
    let budget = if budget_reached {
        " (time budget reached)"
    } else {
        ""
    };
    human.push(format!(
        "{} test: {} tests, {passed} passed, {failed} not ({ms}ms){budget}",
        badge_with_masked(verdict, masked),
        ids.len()
    ));
    Outcome::Result {
        verdict,
        human: human.join("\n\n"),
        json: json!({
            "status": verdict.as_str(),
            "masked": masked,
            "tests": reports,
            "elapsedMs": ms,
            "timeBudgetReached": budget_reached,
        }),
    }
}

fn panic_message(payload: &(dyn std::any::Any + Send)) -> String {
    payload
        .downcast_ref::<String>()
        .cloned()
        .or_else(|| payload.downcast_ref::<&str>().map(|s| (*s).to_owned()))
        .unwrap_or_else(|| "the engine panicked".to_owned())
}

#[cfg(test)]
mod tests {
    use super::*;

    fn s(items: &[&str]) -> Vec<String> {
        items.iter().map(|x| (*x).to_owned()).collect()
    }

    #[test]
    fn positionals_are_what_is_left_after_flags_and_their_values() {
        let (o, positionals) = Opts::parse(&s(&[
            "shop.tear.ts",
            "adds",
            "--runs",
            "7",
            "--concurrency",
            "4",
            "--masks=run",
            "--plant-bug",
            "--host",
            "bun run h.ts",
        ]))
        .unwrap();
        assert_eq!(positionals, ["shop.tear.ts", "adds"]);
        assert_eq!(o.runs, 7);
        assert_eq!(o.rounds, 4);
        assert_eq!(o.masks, Masks::Run);
        assert_eq!(o.bug, BugChoice::Declared);
        assert_eq!(o.host.as_deref(), Some("bun run h.ts"));
        assert_eq!(
            o.flags,
            [
                "--runs",
                "7",
                "--concurrency",
                "4",
                "--masks",
                "run",
                "--plant-bug"
            ]
        );
    }

    #[test]
    fn test_ids_can_be_named_with_the_test_flag() {
        let (o, positionals) =
            Opts::parse(&s(&["shop.tear.ts", "--test", "adds", "--test=12"])).unwrap();
        assert_eq!(positionals, ["shop.tear.ts"]);
        assert_eq!(o.tests, ["adds", "12"]);
        assert!(o.flags.is_empty(), "{:?}", o.flags);
        assert!(Opts::parse(&s(&["--test="])).is_err());
    }

    #[test]
    fn rounds_without_a_value_default_to_three() {
        let (o, _) = Opts::parse(&s(&["--concurrency"])).unwrap();
        assert_eq!(o.rounds, 3);
        let (o, _) = Opts::parse(&s(&["--concurrency", "0"])).unwrap();
        assert_eq!(o.rounds, 1, "0 and 1 both mean no rounds");
        assert_eq!(o.flags, ["--concurrency", "0"]);
    }

    #[test]
    fn max_steps_is_refused_above_the_replay_token_limit() {
        let (o, _) = Opts::parse(&s(&["--max-steps", "16384"])).unwrap();
        assert_eq!(o.max_steps, 16384, "the token limit itself is accepted");
        for args in [&["--max-steps", "16385"][..], &["--max-steps=16385"][..]] {
            let e = Opts::parse(&s(args)).unwrap_err();
            assert_eq!(
                e.message,
                "--max-steps takes at most 16384 (the most steps a replay token holds), got 16385",
                "{args:?}"
            );
        }
    }

    #[test]
    fn weight_above_u32_is_refused_not_wrapped() {
        let (o, _) = Opts::parse(&s(&["--weight", "Inc=4294967295"])).unwrap();
        assert_eq!(o.weights, [ActionWeight::new("Inc", u32::MAX)]);
        for args in [
            &["--weight", "Inc=4294967296"][..],
            &["--weight=Inc=4294967296"][..],
        ] {
            let e = Opts::parse(&s(args)).unwrap_err();
            assert_eq!(
                e.message, "--weight takes at most 4294967295, got \"4294967296\"",
                "{args:?}"
            );
        }
    }

    #[test]
    fn seeds_are_an_inclusive_range_or_a_single_seed() {
        let (o, _) = Opts::parse(&s(&["--seeds", "2..4"])).unwrap();
        assert_eq!(o.seeds, Some((2, 4)));
        assert!(Opts::parse(&s(&["--seeds", "4..2"])).is_err());
        assert!(Opts::parse(&s(&["--seed", "2", "--seeds", "2..4"])).is_err());
    }

    #[test]
    fn boolean_flags_take_no_inline_value() {
        for flag in [
            "--keep-going",
            "--progress",
            "--no-shrink",
            "--plant-bug",
            "--fixed",
            "--twice",
            "--host-stderr",
            "--no-namespaces",
            "--no-build",
        ] {
            assert!(Opts::parse(&s(&[flag])).is_ok(), "{flag} alone");
            for value in ["false", "true", "", "xyz"] {
                let arg = format!("{flag}={value}");
                let e = Opts::parse(&s(&[arg.as_str()])).unwrap_err();
                assert!(e.message.contains(flag), "{arg}: {}", e.message);
                assert!(e.message.contains("takes no value"), "{arg}: {}", e.message);
            }
        }
    }

    #[test]
    fn no_namespaces_is_forwarded_for_explore_replay_and_shrink() {
        for (args, want) in [
            (&["--no-namespaces"][..], SystemMode::Explore),
            (
                &["--no-namespaces", "--replay", "tpbt1_x"][..],
                SystemMode::Replay("tpbt1_x".to_owned()),
            ),
            (
                &["--no-namespaces", "--shrink", "tpbt1_x"][..],
                SystemMode::Shrink("tpbt1_x".to_owned()),
            ),
        ] {
            let (o, _) = Opts::parse(&s(args)).unwrap();
            assert!(o.no_namespaces, "{args:?}");
            assert_eq!(o.flags, ["--no-namespaces"], "{args:?}");
            let system = SystemOpts::parse(want, &o.flags).unwrap();
            assert!(system.no_namespaces, "{args:?}");
        }
    }

    #[test]
    fn flag_conflicts_error_in_space_and_equals_forms() {
        let cases: Vec<(&[&str], &str)> = vec![
            (&["--seed", "2", "--seeds", "2..4"], "choose either --seed"),
            (&["--seeds", "2..4", "--seed", "2"], "choose either --seed"),
            (&["--seed=2", "--seeds=2..4"], "choose either --seed"),
            (&["--seeds=2..4", "--seed=2"], "choose either --seed"),
            (&["--seed=2", "--seeds", "2..4"], "choose either --seed"),
            (&["--seeds", "2..4", "--seed=2"], "choose either --seed"),
            (&["--plant-bug", "--fixed"], "choose either --plant-bug"),
            (&["--fixed", "--plant-bug"], "choose either --plant-bug"),
            (
                &["--bug-name", "late", "--fixed"],
                "choose either --plant-bug",
            ),
            (
                &["--fixed", "--bug-name", "late"],
                "choose either --plant-bug",
            ),
            (&["--bug-name=late", "--fixed"], "choose either --plant-bug"),
            (&["--fixed", "--bug-name=late"], "choose either --plant-bug"),
            (
                &["--shrink", "token", "--no-shrink"],
                "--shrink cannot be combined with --no-shrink",
            ),
            (
                &["--no-shrink", "--shrink=token"],
                "--shrink cannot be combined with --no-shrink",
            ),
            (
                &["--no-shrink", "--max-trials", "5"],
                "--max-trials and --max-stalls cannot be combined with --no-shrink",
            ),
            (
                &["--max-trials", "5", "--no-shrink"],
                "--max-trials and --max-stalls cannot be combined with --no-shrink",
            ),
            (
                &["--no-shrink", "--max-trials=5"],
                "--max-trials and --max-stalls cannot be combined with --no-shrink",
            ),
            (
                &["--max-trials=5", "--no-shrink"],
                "--max-trials and --max-stalls cannot be combined with --no-shrink",
            ),
            (
                &["--no-shrink", "--max-stalls", "5"],
                "--max-trials and --max-stalls cannot be combined with --no-shrink",
            ),
            (
                &["--max-stalls=5", "--no-shrink"],
                "--max-trials and --max-stalls cannot be combined with --no-shrink",
            ),
            (
                &["--time=1s", "--replay", "tpbt1_x"],
                "--time is for exploring runs",
            ),
            (
                &["--replay", "tpbt1_x", "--time=1s"],
                "--time is for exploring runs",
            ),
            (
                &["--time", "1s", "--shrink=tpbt1_x"],
                "--time is for exploring runs",
            ),
            (
                &["--twice", "--time=1s"],
                "--time cannot be combined with --twice",
            ),
            (
                &["--time=1s", "--twice"],
                "--time cannot be combined with --twice",
            ),
        ];
        for (args, want) in cases {
            let e = Opts::parse(&s(args)).unwrap_err();
            assert!(e.message.contains(want), "{args:?}: {}", e.message);
        }
    }

    #[test]
    fn bug_name_rejects_blank_and_stores_the_value_as_given() {
        for args in [
            s(&["--bug-name="]),
            s(&["--bug-name= "]),
            s(&["--bug-name", ""]),
            s(&["--bug-name", " "]),
            s(&["--bug-name", "  \t "]),
        ] {
            let e = Opts::parse(&args).unwrap_err();
            assert!(e.message.contains("--bug-name"), "{args:?}: {}", e.message);
            assert!(e.message.contains("non-empty"), "{args:?}: {}", e.message);
        }
        let (o, _) = Opts::parse(&s(&["--bug-name", "  late  "])).unwrap();
        assert_eq!(o.bug, BugChoice::Named("  late  ".to_owned()));
        assert_eq!(o.flags, ["--bug-name", "  late  "]);
        let (o, _) = Opts::parse(&s(&["--bug-name= late "])).unwrap();
        assert_eq!(o.bug, BugChoice::Named(" late ".to_owned()));
        assert_eq!(o.flags, ["--bug-name", " late "]);
        // The next word is the bug name, not the --fixed flag, so no conflict.
        let (o, _) = Opts::parse(&s(&["--bug-name", "--fixed"])).unwrap();
        assert_eq!(o.bug, BugChoice::Named("--fixed".to_owned()));
        assert_eq!(o.flags, ["--bug-name", "--fixed"]);
    }

    #[test]
    fn a_forwarded_bug_named_seed_does_not_conflict_with_seeds() {
        let (o, _) = Opts::parse(&s(&["--bug-name=--seed", "--seeds=2..4"])).unwrap();
        assert_eq!(o.bug, BugChoice::Named("--seed".to_owned()));
        assert_eq!(o.flags, ["--bug-name", "--seed", "--seeds", "2..4"]);
        SystemOpts::parse(SystemMode::Explore, &o.flags).unwrap();
    }

    #[test]
    fn unknown_and_removed_flags_are_refused() {
        for bad in [
            "--manifest",
            "--bin",
            "--novelty",
            "--subsets",
            "--start",
            "--campaign",
            "--base",
        ] {
            let e = Opts::parse(&s(&[bad])).unwrap_err();
            assert!(e.message.contains("unknown option"), "{bad}: {}", e.message);
        }
        match error_outcome("t", "x") {
            Outcome::Result { json, .. } => assert_eq!(json["status"], "error"),
            _ => panic!("an error is a result"),
        }
    }

    #[test]
    fn a_time_budget_takes_a_duration_and_refuses_tokens() {
        let (o, _) = Opts::parse(&s(&["--time", "5m"])).unwrap();
        assert_eq!(o.time, Some(Duration::from_secs(300)));
        assert!(Opts::parse(&s(&["--time", "3x"])).is_err());
        assert!(Opts::parse(&s(&["--replay", "tpbt1_x", "--time", "1s"])).is_err());
        assert!(Opts::parse(&s(&["--shrink", "tpbt1_x", "--time", "1s"])).is_err());
        assert!(Opts::parse(&s(&["--twice", "--time", "1s"])).is_err());
        let (o, _) = Opts::parse(&s(&["--progress"])).unwrap();
        assert!(o.progress);
    }

    #[test]
    fn a_job_takes_at_most_the_slots_there_are() {
        assert_eq!(slots(3, 8), 3);
        assert_eq!(slots(9, 8), 8);
        assert_eq!(slots(0, 4), 1);
    }

    #[test]
    fn a_plan_that_declares_an_owned_server_counts_its_processes() {
        let plan = Plan {
            id: "bank".to_owned(),
            target: "--host bun run bank.ts".to_owned(),
            kind: PlanKind::Host {
                command: "bun run bank.ts".to_owned(),
                test: TestInfo {
                    id: "bank".to_owned(),
                    hosts: vec!["app".to_owned()],
                    processes: Some(2),
                    ..TestInfo::default()
                },
            },
        };
        assert_eq!(plan.processes(), 2);
        let plain = Plan {
            id: "plain".to_owned(),
            target: "--host bun run plain.ts".to_owned(),
            kind: PlanKind::Host {
                command: "bun run plain.ts".to_owned(),
                test: TestInfo {
                    id: "plain".to_owned(),
                    hosts: vec!["app".to_owned()],
                    ..TestInfo::default()
                },
            },
        };
        assert_eq!(plain.processes(), 1, "an undeclared host is one process");
    }

    #[test]
    fn two_process_plans_run_at_most_half_the_jobs_at_once() {
        use std::sync::atomic::{AtomicUsize, Ordering};

        // Eight MySQL hosts, each with its owned server, on a four-CPU box: at most two plans
        // (four processes) may run together, never all four plans.
        let jobs = 4;
        let running = AtomicUsize::new(0);
        let peak = AtomicUsize::new(0);
        let plans: Vec<Plan> = (0..8)
            .map(|i| Plan {
                id: format!("bank{i}"),
                target: format!("--host bun run bank{i}.ts"),
                kind: PlanKind::Host {
                    command: format!("bun run bank{i}.ts"),
                    test: TestInfo {
                        id: format!("bank{i}"),
                        hosts: vec!["app".to_owned()],
                        processes: Some(2),
                        ..TestInfo::default()
                    },
                },
            })
            .collect();
        let items: Vec<(usize, Job<'_, ()>)> = plans
            .iter()
            .map(|plan| {
                let weight = plan.processes();
                let job: Job<'_, ()> = Box::new(|| {
                    let now = running.fetch_add(1, Ordering::SeqCst) + 1;
                    peak.fetch_max(now, Ordering::SeqCst);
                    std::thread::sleep(Duration::from_millis(40));
                    running.fetch_sub(1, Ordering::SeqCst);
                });
                (weight, job)
            })
            .collect();
        run_weighted(jobs, items);
        assert_eq!(
            peak.load(Ordering::SeqCst),
            2,
            "two two-process plans fill the four slots"
        );
    }

    fn result(verdict: Verdict) -> Outcome {
        Outcome::Result {
            verdict,
            human: format!("{} outcome", verdict.as_str()),
            json: json!({ "status": verdict.as_str() }),
        }
    }

    fn combined_verdict(verdicts: &[Verdict]) -> Verdict {
        let ids: Vec<String> = (0..verdicts.len()).map(|i| format!("t{i}")).collect();
        let outcomes = verdicts.iter().map(|v| result(*v)).collect();
        match combine(&ids, outcomes, 1) {
            Outcome::Result { verdict, .. } => verdict,
            _ => panic!("combine returns a result"),
        }
    }

    #[test]
    fn combining_passes_that_masked_a_known_bug_says_so() {
        let outcomes = vec![
            Outcome::Result {
                verdict: Verdict::Pass,
                human: "PASS a".to_owned(),
                json: json!({ "status": "pass", "masked": true, "maskedBugs": { "late": 1 } }),
            },
            Outcome::Result {
                verdict: Verdict::Pass,
                human: "PASS b".to_owned(),
                json: json!({ "status": "pass", "masked": false }),
            },
        ];
        match combine(&s(&["a", "b"]), outcomes, 3) {
            Outcome::Result {
                verdict,
                human,
                json,
            } => {
                assert_eq!(verdict, Verdict::Pass);
                assert!(human.contains("PASS (masked) test: 2 tests"), "{human}");
                assert_eq!(json["masked"], json!(true));
                assert_eq!(json["tests"].as_array().unwrap().len(), 2);
            }
            _ => panic!("combine returns a result"),
        }
    }

    #[test]
    fn combining_pass_and_unknown_is_unknown() {
        assert_eq!(
            combined_verdict(&[Verdict::Pass, Verdict::Unknown]),
            Verdict::Unknown
        );
        assert_eq!(
            combined_verdict(&[Verdict::Unknown, Verdict::Pass]),
            Verdict::Unknown
        );
    }

    #[test]
    fn combining_fail_and_unknown_stays_fail() {
        assert_eq!(
            combined_verdict(&[Verdict::Fail, Verdict::Unknown]),
            Verdict::Fail
        );
        assert_eq!(
            combined_verdict(&[Verdict::Unknown, Verdict::Fail]),
            Verdict::Fail
        );
    }

    #[test]
    fn combining_error_and_unknown_stays_error() {
        assert_eq!(
            combined_verdict(&[Verdict::Error, Verdict::Unknown]),
            Verdict::Error
        );
        assert_eq!(
            combined_verdict(&[Verdict::Unknown, Verdict::Error]),
            Verdict::Error
        );
    }

    #[test]
    fn combining_all_pass_stays_pass() {
        assert_eq!(
            combined_verdict(&[Verdict::Pass, Verdict::Pass, Verdict::Pass]),
            Verdict::Pass
        );
    }

    #[test]
    fn plan_target_splits_platform_human_from_posix_json_and_recording() {
        for (command, expected_posix, expected_win) in [
            (
                "bun 'host file.ts'",
                "--host 'bun '\\''host file.ts'\\'''",
                "--host 'bun ''host file.ts'''",
            ),
            ("--%", "--host --%", "--host=--%"),
            ("a,b", "--host a,b", "--host 'a,b'"),
            ("@org/host", "--host @org/host", "--host '@org/host'"),
        ] {
            let plan = Plan {
                id: "it's".to_owned(),
                target: shell_flag_word("--host", command),
                kind: PlanKind::Host {
                    command: command.to_owned(),
                    test: TestInfo::default(),
                },
            };
            assert_eq!(plan.posix_target(), expected_posix, "command={command:?}");
            #[cfg(windows)]
            assert_eq!(plan.target, expected_win, "command={command:?}");
            #[cfg(not(windows))]
            {
                let _ = expected_win;
                assert_eq!(plan.target, expected_posix, "command={command:?}");
            }
        }
    }

    #[test]
    fn record_and_report_wiring_keep_terminal_platform_and_persisted_artifacts_posix() {
        // Real parseable host command with paired inner single quotes.
        let host_cmd = "bun 'host file.ts'";
        assert_eq!(
            test_targets::split_shell_words(host_cmd).unwrap(),
            vec!["bun", "host file.ts"]
        );

        let (opts, _) =
            Opts::parse(&s(&["--bug-name", "it's", "--conditions", "dev,fast"])).unwrap();
        assert_eq!(
            opts.suffix_posix(),
            " --bug-name 'it'\\''s' --conditions dev,fast"
        );
        #[cfg(windows)]
        assert_eq!(opts.suffix(), " --bug-name 'it''s' --conditions 'dev,fast'");
        #[cfg(not(windows))]
        assert_eq!(opts.suffix(), opts.suffix_posix());

        let (stop_opts, _) = Opts::parse(&s(&["--bug-name", "--%"])).unwrap();
        assert_eq!(stop_opts.suffix_posix(), " --bug-name --%");
        #[cfg(windows)]
        assert_eq!(stop_opts.suffix(), " --bug-name=--%");
        #[cfg(not(windows))]
        assert_eq!(stop_opts.suffix(), " --bug-name --%");

        let plan = Plan {
            id: "a,b'c".to_owned(),
            target: shell_flag_word("--host", host_cmd),
            kind: PlanKind::Host {
                command: host_cmd.to_owned(),
                test: TestInfo::default(),
            },
        };
        let empty_report = tear_mbt_core::guided::GuidedReport {
            test_id: plan.id.clone(),
            runs_executed: 1,
            total_steps: 0,
            masked_bugs: Default::default(),
            masked_issues: Default::default(),
            masked_step: None,
            failure: None,
            failures: Vec::new(),
            secondary_failures: Vec::new(),
            last_replay_token: Some("tpbt1_T".to_owned()),
            steps: Vec::new(),
            boot_state: None,
            boot_snapshot: None,
            boot_labels: Vec::new(),
            failed_runs: 0,
            occurrences: Vec::new(),
            stopped_early: false,
            stopped_on_failure: false,
            labels: Vec::new(),
            labels_dropped: 0,
            labels_dropped_at_least: false,
            coverage: Vec::new(),
            coverage_verdict: None,
            coverage_message: None,
            coverage_replay_token: None,
            actions: Vec::new(),
            actions_dropped: 0,
            actions_dropped_at_least: false,
            actions_dropped_tags: Default::default(),
        };

        // Call the real `record(...)` production path so any regression back to `&plan.target`
        // or `opts.suffix()` breaks manifest.json and index.html assertions directly.
        let tmp = tempfile::tempdir().unwrap();
        let rec_dir = prepared_recording(&tmp.path().join("rec")).unwrap();
        record(
            &rec_dir,
            &plan,
            &opts,
            &empty_report,
            &[],
            "replay",
            "tpbt1_T",
            Some("it's"),
        )
        .unwrap();

        let expected_system = "--host 'bun '\\''host file.ts'\\'''";
        let expected_replay_cmd = "tear test --host 'bun '\\''host file.ts'\\''' --test 'a,b'\\''c' --bug-name 'it'\\''s' --conditions dev,fast --replay tpbt1_T";

        let manifest: Value =
            serde_json::from_str(&std::fs::read_to_string(rec_dir.join("manifest.json")).unwrap())
                .unwrap();
        assert_eq!(manifest["system"], expected_system);
        assert_eq!(manifest["replayCommand"], expected_replay_cmd);

        let html = std::fs::read_to_string(rec_dir.join("index.html")).unwrap();
        let embedded_line = html
            .lines()
            .find_map(|l| l.strip_prefix("const EMBEDDED = "))
            .and_then(|l| l.strip_suffix(';'))
            .expect("index.html embeds const EMBEDDED = ...;");
        let embedded: Value = serde_json::from_str(embedded_line).unwrap();
        assert_eq!(embedded["manifest"]["system"], expected_system);
        assert_eq!(embedded["manifest"]["replayCommand"], expected_replay_cmd);

        // Reading that exact POSIX recording back via `export --from-record` and `pin --from`
        // must print the same platform-quoted terminal hint as direct `--host`.
        let rec_arg = rec_dir.to_string_lossy().into_owned();
        let direct_export = crate::export_cmd::command(
            &["--host".to_owned(), host_cmd.to_owned()],
            &GlobalFlags::default(),
        )
        .err()
        .expect("direct --host export must be rejected");
        let from_record_export = crate::export_cmd::command(
            &["--from-record".to_owned(), rec_arg.clone()],
            &GlobalFlags::default(),
        )
        .err()
        .expect("--from-record host export must be rejected");
        assert_eq!(from_record_export.message, direct_export.message);

        let direct_pin = crate::pin_cmd::command(
            &["--host".to_owned(), host_cmd.to_owned()],
            &GlobalFlags::default(),
        )
        .err()
        .expect("direct --host pin must be rejected");
        let from_record_pin =
            crate::pin_cmd::command(&["--from".to_owned(), rec_arg], &GlobalFlags::default())
                .err()
                .expect("--from host pin must be rejected");
        assert_eq!(from_record_pin.message, direct_pin.message);
    }
}
