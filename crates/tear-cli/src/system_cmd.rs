//! `*.system.ts` systems and `*.tear.tsx` components for `tear test`: one process per host
//! plus one driver process for the test.
//!
//! `@tear/mbt/cli describe` reads a file's declaration: its test, hosts, nodes, links, services
//! and clock. Each host then runs in a process of its own (`TEAR_ROLE=host`, `TEAR_HOST=<name>`,
//! speaking the system protocol) and the test in a driver process (`describe`, `open`,
//! `choices`, `act`, `reply`, `check`, `close`); the engine drives them all: explore, `--replay`,
//! `--shrink`, each with `--twice` comparing every exchange of two runs. An exploring run with
//! `--jobs N` runs its trials on up to N workers, each with its own driver and hosts, and takes
//! them back in trial order (see [`Trials`]): the report is the one a single worker makes.
//!
//! With `--record <DIR>`, the trial a run ends on (the replayed one, the shrunk failure, or an
//! exploring batch's last trial) is replayed once more with every host given `<DIR>/<host>` as
//! its `recordDir`, and `<DIR>` gets the trial's `manifest.json` and a player (`tear view`).

use super::component_build::{build_component, ComponentRef};
use super::ts_worker::{bun, condition_args, display_path, node, MbtCliResolver};
use crate::output::{
    badge, badge_with_masked, shell_flag_word, shell_word, stack_lines,
    strip_verbatim_file_and_parent_if_equivalent, strip_verbatim_if_equivalent,
    strip_verbatim_prefix, CliError, CliResult, Outcome, Verdict,
};
use crate::recording;
use crate::time_budget::{self, Budget};
use serde::Deserialize;
use serde_json::{json, Value};
use std::collections::{BTreeMap, VecDeque};
use std::panic::{self, AssertUnwindSafe};
use std::path::{Path, PathBuf};
use std::process::{Command, Stdio};
use std::sync::{Condvar, Mutex};
use std::time::{Duration, Instant};
use tear_mbt_core::guided::{ActionWeight, BatchProgress, Masks, ProgressCallback};
use tear_mbt_core::schedule::ScheduleSpec;
use tear_mbt_core::system::{
    explore_system, explore_system_trial, finish_system_batch, replay_system, replay_system_traced,
    shrink_system, BatchPoints, BatchTrial, Links, SystemBatch, SystemConfig, SystemFailure,
    SystemReport, SystemRunConfig, SystemStep, SystemTrialReport, UNKNOWN_ROUTE_HINT,
};
use tear_mbt_core::test::{glob_match, CoverRequirement, TestInfo};
use tear_mbt_core::{
    coverage_status, evaluate_coverage, format_coverage_failure, merge_action_summaries,
    merge_label_summaries, ActionMergePart, CoverageOutcome, CoverageStatus, CoverageVerdict,
    LabelAggregate, LabelSummary,
};
use tear_pbt_core::shrink::ShrinkConfig;
use tear_run::system::{drive, DriverProcess, SystemHostSpec, SystemHosts, Transcript};
use tear_run::HostCommand;

/// The JavaScript engine a host process runs on (`js({ engine })`).
#[derive(Clone, Copy, Debug, Default, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "lowercase")]
enum HostEngine {
    #[default]
    Bun,
    Node,
}

#[derive(Clone, Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct HostRef {
    name: String,
    #[serde(default)]
    engine: HostEngine,
    /// `@tear/host/node-loader`, for a Node host: its first `--import`.
    #[serde(default)]
    node_loader: Option<PathBuf>,
    nodes: Vec<String>,
    #[serde(default)]
    dynamic: Vec<String>,
    #[serde(default)]
    preload: Vec<PathBuf>,
    /// Trials one process serves before a fresh one starts (a whole number >= 1).
    #[serde(default)]
    max_trials: Option<u64>,
    /// Whether this host retains its module cache across trials (forbidden with `--jobs > 1`).
    #[serde(default)]
    keep_modules: bool,
    /// Whether this host stays on Ring-2-only determinism even under `TEAR_DET=1`.
    #[serde(default)]
    ring2_only: bool,
}

#[derive(Clone, Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct Declaration {
    test: TestInfo,
    hosts: Vec<HostRef>,
    #[serde(default)]
    services: Vec<String>,
    #[serde(default)]
    links: BTreeMap<String, Vec<String>>,
    /// Single-file component test (`*.tear.tsx` / `*.tear.jsx`) build metadata.
    #[serde(default)]
    component: Option<ComponentRef>,
    horizon_ms: u64,
    epoch_ns: String,
}

/// Output of `tear export --prepare-component <FILE>`: canonical build cache location and
/// metadata consumed by `@tear/host/dst` (`component-cache.ts`).
#[derive(Clone, Debug)]
pub(crate) struct PreparedComponent {
    pub out_dir: PathBuf,
    pub host_entry: PathBuf,
    pub hash: String,
    pub node: String,
    pub services: Vec<String>,
    pub horizon_ms: u64,
    pub epoch_ns: String,
    pub cached: bool,
}

/// Parameters for `SystemFile::replay_for_export`.
#[derive(Clone, Debug)]
pub(crate) struct SystemExportReplayRequest<'a> {
    pub token: &'a str,
    pub plant_bug: bool,
    pub bug_name: Option<&'a str>,
    pub masks: Masks,
    pub no_build: bool,
}

/// Full replay data captured by `SystemFile::replay_for_export` for static test codegen.
#[derive(Clone, Debug)]
pub(crate) struct SystemExportData {
    pub resolved_bug: Option<String>,
    pub report: SystemTrialReport,
}

/// A `*.system.ts` file or `*.tear.tsx` component, its declaration read.
pub struct SystemFile {
    file: PathBuf,
    dir: PathBuf,
    cli: PathBuf,
    decl: Declaration,
    /// Export conditions every Bun process gets (`--conditions`).
    conditions: Vec<String>,
}

impl SystemFile {
    /// Reads `file`'s declaration (`@tear/mbt/cli describe`), with Bun's export `conditions`.
    pub(super) fn load(file: &Path, resolver: &mut MbtCliResolver<'_>) -> CliResult<Self> {
        let file = std::fs::canonicalize(file)
            .map(strip_verbatim_file_and_parent_if_equivalent)
            .map_err(|e| CliError::new(format!("{}: {e}", file.display())))?;
        let display_file = strip_verbatim_prefix(file.clone());
        let dir = file.parent().unwrap_or(Path::new(".")).to_path_buf();
        let (cli, described) = resolver.describe(&file)?;
        let decl = decode_declaration(described).map_err(|e| {
            CliError::new(format!(
                "bad system declaration from {}: {e}",
                display_file.display()
            ))
        })?;
        if decl.hosts.is_empty() {
            return Err(CliError::new(format!(
                "{}: no hosts",
                display_file.display()
            )));
        }
        if decl.hosts.iter().any(|h| h.engine == HostEngine::Node) {
            check_node().map_err(|e| CliError::new(format!("{}: {e}", display_file.display())))?;
        }
        Ok(Self {
            file,
            dir,
            cli,
            decl,
            conditions: resolver.conditions().to_vec(),
        })
    }

    /// The test's metadata.
    pub fn test_info(&self) -> &TestInfo {
        &self.decl.test
    }

    /// The test's id.
    pub fn id(&self) -> &str {
        &self.decl.test.id
    }

    /// Processes it runs: one per host, and the driver's.
    pub fn processes(&self) -> usize {
        self.decl.hosts.len() + 1
    }

    pub fn describe(&self) -> String {
        let fname = self
            .file
            .file_name()
            .and_then(|n| n.to_str())
            .unwrap_or("?");
        if self.decl.component.is_some() {
            let nodes: Vec<&str> = self
                .decl
                .hosts
                .iter()
                .flat_map(|h| h.nodes.iter().map(String::as_str))
                .collect();
            return format!("component {fname} (node {})", nodes.join(", "));
        }
        let hosts: Vec<&str> = self.decl.hosts.iter().map(|h| h.name.as_str()).collect();
        format!("system {fname} (hosts {})", hosts.join(", "))
    }

    pub(crate) fn file(&self) -> &Path {
        &self.file
    }

    pub(crate) fn is_component(&self) -> bool {
        self.decl.component.is_some()
    }

    pub(crate) fn component_node(&self) -> Option<&str> {
        self.decl.component.as_ref()?;
        self.decl
            .hosts
            .first()
            .and_then(|h| h.nodes.first())
            .map(String::as_str)
    }

    /// Builds (or resolves from cache) a single-file component test and returns its canonical
    /// build directory, `host-entry.ts` path, cache hash, and system metadata.
    pub(crate) fn prepare_component(&self, no_build: bool) -> CliResult<PreparedComponent> {
        let comp = self.decl.component.as_ref().ok_or_else(|| {
            CliError::new(format!(
                "{}: --prepare-component requires a *.tear.tsx / *.tear.jsx component file",
                self.file.display()
            ))
        })?;
        let built = build_component(&self.file, comp, no_build)?;
        let hash = built
            .out_dir
            .file_name()
            .and_then(|n| n.to_str())
            .unwrap_or("")
            .to_owned();
        let node = self.component_node().unwrap_or("ui").to_owned();
        let host_entry = if !comp.host_entry.as_os_str().is_empty() {
            comp.host_entry.clone()
        } else {
            comp.mount_entry
                .parent()
                .map(|p| p.join("host-entry.ts"))
                .unwrap_or_default()
        };
        Ok(PreparedComponent {
            out_dir: built.out_dir,
            host_entry,
            hash,
            node,
            services: self.decl.services.clone(),
            horizon_ms: self.decl.horizon_ms,
            epoch_ns: self.decl.epoch_ns.clone(),
            cached: built.cached,
        })
    }

    /// Replays a `tpbt1_` token against this system or component, capturing full
    /// `SystemExportStep` metadata for `tear export`.
    pub(crate) fn replay_for_export(
        &self,
        req: &SystemExportReplayRequest<'_>,
    ) -> CliResult<SystemExportData> {
        let component_out = match &self.decl.component {
            Some(c) => Some(build_component(&self.file, c, req.no_build)?.out_dir),
            None => None,
        };
        let sys = self.config()?;
        let info = self.test_info();
        let resolved_bug = if let Some(b) = req.bug_name {
            Some(b.to_owned())
        } else if req.plant_bug {
            Some(info.bug.clone().unwrap_or_else(|| "planted".to_owned()))
        } else {
            None
        };
        let rc = SystemRunConfig {
            runs: 1,
            seed: 0,
            max_steps: info.max_steps.map_or(12, |n| n as usize),
            schedule: ScheduleSpec::default(),
            shrink: ShrinkConfig::default(),
            bug: resolved_bug.clone(),
            action_weights: &[],
            masks: req.masks,
            keep_going: false,
            allow_pending: info.allow_pending.unwrap_or(false),
            test_id: self.id().to_owned(),
            should_stop: None,
            progress: None,
            cover: info.cover.clone().unwrap_or_default(),
        };
        let data = data_dir().map_err(|e| CliError::new(format!("a data directory: {e}")))?;
        let names = self.names(&sys);
        let mut hosts = self.hosts_without_record(&names, data.path(), component_out.as_deref());
        let run = replay_system(&sys, &rc, req.token).map_err(|e| CliError::new(e.to_string()))?;
        let report = drive(run, &mut hosts).map_err(|d| CliError::new(d.describe()))?;
        Ok(SystemExportData {
            resolved_bug,
            report,
        })
    }

    /// Deterministic environment/engine fingerprint recorded in report metadata.
    fn runtime_fingerprint(&self) -> Value {
        let mut engines = serde_json::Map::new();
        engines.insert(
            "bun".to_owned(),
            json!(cached_engine_version(HostEngine::Bun)),
        );
        if self.decl.hosts.iter().any(|h| h.engine == HostEngine::Node) {
            engines.insert(
                "node".to_owned(),
                json!(cached_engine_version(HostEngine::Node)),
            );
        }
        json!({
            "os": std::env::consts::OS,
            "arch": std::env::consts::ARCH,
            "engines": engines,
        })
    }

    pub(crate) fn host_names(&self) -> Vec<String> {
        self.decl.hosts.iter().map(|h| h.name.clone()).collect()
    }

    pub(crate) fn build_component_out(&self) -> CliResult<Option<PathBuf>> {
        match &self.decl.component {
            Some(c) => Ok(Some(build_component(&self.file, c, false)?.out_dir)),
            None => Ok(None),
        }
    }

    pub(crate) fn config(&self) -> CliResult<SystemConfig> {
        let mut sys = SystemConfig::new(
            self.decl
                .hosts
                .iter()
                .map(|h| (h.name.clone(), h.nodes.clone())),
            self.decl.services.iter().cloned(),
        )
        .links(Links(
            self.decl
                .links
                .iter()
                .map(|(f, t)| (f.clone(), t.clone()))
                .collect(),
        ))
        .horizon_ms(self.decl.horizon_ms);
        sys.epoch_ns = self.decl.epoch_ns.parse().map_err(|_| {
            CliError::new(format!("{}: epochNs must be a u64", self.file.display()))
        })?;
        for h in &self.decl.hosts {
            for p in &h.dynamic {
                sys = sys.dynamic(h.name.clone(), p.clone());
            }
        }
        sys.validate()
            .map_err(|e| CliError::new(format!("{}: {e}", self.file.display())))?;
        Ok(sys)
    }

    /// The node and service names the switch knows.
    fn names(&self, sys: &SystemConfig) -> Vec<String> {
        sys.static_nodes()
            .map(str::to_owned)
            .chain(sys.services.iter().cloned())
            .collect()
    }

    pub(crate) fn host_specs(&self, component_out: Option<&Path>) -> Vec<SystemHostSpec> {
        self.decl
            .hosts
            .iter()
            .map(|h| {
                let mut cmd = match h.engine {
                    HostEngine::Bun => {
                        let mut cmd = HostCommand::new(bun());
                        for c in condition_args(&self.conditions) {
                            cmd = cmd.arg(c);
                        }
                        for p in &h.preload {
                            cmd = cmd.arg("--preload").arg(p.to_string_lossy());
                        }
                        cmd
                    }
                    HostEngine::Node => node_host_command(h, &self.conditions),
                };
                if h.ring2_only {
                    cmd = cmd.ring2_only();
                }
                if let Some(out) = component_out {
                    cmd = cmd.env("TEAR_COMPONENT_OUT", out.to_string_lossy());
                }
                SystemHostSpec {
                    name: h.name.clone(),
                    nodes: h.nodes.clone(),
                    command: cmd
                        .arg(self.cli.to_string_lossy())
                        .arg("system-host")
                        .arg(self.file.to_string_lossy())
                        .arg(&h.name)
                        .cwd(&self.dir),
                    max_trials: h
                        .max_trials
                        .map(|n| usize::try_from(n).unwrap_or(usize::MAX)),
                }
            })
            .collect()
    }

    /// The driver process serving this system's test.
    pub(crate) fn driver_command(&self) -> HostCommand {
        let mut cmd = HostCommand::new(bun());
        for c in condition_args(&self.conditions) {
            cmd = cmd.arg(c);
        }
        cmd.arg(self.cli.to_string_lossy())
            .arg("driver")
            .arg(self.file.to_string_lossy())
            .cwd(&self.dir)
    }

    /// The system's hosts and driver, keeping their data under `data_root`.
    fn hosts(
        &self,
        opts: &SystemOpts,
        names: &[String],
        data_root: &Path,
        record_root: Option<&Path>,
        component_out: Option<&Path>,
    ) -> SystemHosts {
        let mut hosts = SystemHosts::new(
            self.host_specs(component_out),
            names.iter().map(String::as_str),
            data_root,
        )
        .with_driver(DriverProcess::new(self.driver_command()))
        .with_host_stderr(opts.host_stderr)
        .with_no_namespaces(opts.no_namespaces);
        if let Some(root) = record_root {
            // `tear-run`'s `SystemHosts` forwards `record_root` verbatim to child hosts
            // (`ctx.recordDir`), so simplify equivalent Windows verbatim prefixes here while
            // keeping trailing-dot / extended-only roots verbatim.
            hosts = hosts.with_record_dir(strip_verbatim_if_equivalent(root.to_path_buf()));
        }
        hosts
    }

    fn hosts_without_record(
        &self,
        names: &[String],
        data_root: &Path,
        component_out: Option<&Path>,
    ) -> SystemHosts {
        SystemHosts::new(
            self.host_specs(component_out),
            names.iter().map(String::as_str),
            data_root,
        )
        .with_driver(DriverProcess::new(self.driver_command()))
    }

    /// Runs `opts` on this system.
    pub fn run(&self, opts: &SystemOpts) -> Outcome {
        let started = Instant::now();
        let result = panic::catch_unwind(AssertUnwindSafe(|| self.try_run(opts)))
            .unwrap_or_else(|p| Err(CliError::new(panic_message(&*p))));
        match result {
            Ok((verdict, mut report)) => {
                report["elapsedMs"] = json!(started.elapsed().as_millis());
                let human = human(self, opts, &report, verdict);
                Outcome::Result {
                    verdict,
                    human,
                    json: report,
                }
            }
            Err(e) => Outcome::Result {
                verdict: Verdict::Error,
                human: format!(
                    "{} test {}: {}",
                    badge(Verdict::Error),
                    self.id(),
                    e.message
                ),
                json: json!({
                    "testId": self.id(),
                    "target": self.file,
                    "status": "error",
                    "error": e.message,
                }),
            },
        }
    }

    fn try_run(&self, opts: &SystemOpts) -> CliResult<(Verdict, Value)> {
        if opts.trial_workers() > 1 {
            if let Some(h) = self.decl.hosts.iter().find(|h| h.keep_modules) {
                return Err(CliError::new(format!(
                    "host {:?} sets keepModules: true, which is forbidden with --jobs > 1 (use --jobs 1 or disable keepModules for deterministic parallel trials)",
                    h.name
                )));
            }
        }
        let component_out = match &self.decl.component {
            Some(c) => Some(build_component(&self.file, c, opts.no_build)?.out_dir),
            None => None,
        };
        let sys = self.config()?;
        let mut peers: Vec<&SystemConfig> = opts.schedule_systems.iter().collect();
        if !peers.contains(&&sys) {
            peers.push(&sys);
        }
        validate_schedule_nodes(&opts.schedule, &peers).map_err(|e| {
            CliError::new(match &opts.schedule_text {
                Some(text) => format!("--schedule {text:?}: {e}"),
                None => format!("--schedule: {e}"),
            })
        })?;
        let info = self.test_info();
        let bug = opts.bug.resolve(info);
        let max_steps = opts
            .max_steps
            .unwrap_or(info.max_steps.map_or(12, |n| n as usize));
        let rc = opts.run_config(self, bug.clone(), max_steps);
        let data = data_dir().map_err(|e| CliError::new(format!("a data directory: {e}")))?;
        let names = self.names(&sys);
        let host_names = self.host_names();
        let reported_seed = match &opts.mode {
            SystemMode::Replay(token) | SystemMode::Shrink(token) => {
                tear_mbt_core::tape::decode_token(token)
                    .map(|t| t.seed)
                    .unwrap_or(opts.seed)
            }
            SystemMode::Explore => opts.seed,
        };
        let base = json!({
            "testId": self.id(),
            "target": self.file,
            "hosts": host_names,
            "schedule": opts.schedule_text,
            "bug": bug,
            "seed": reported_seed,
            "fingerprint": self.runtime_fingerprint(),
        });
        let workers = opts.trial_workers();
        let (mut report, twice) = match &opts.mode {
            SystemMode::Explore if opts.seeds.is_some() => {
                if opts.twice {
                    return Err(CliError::new(
                        "--twice takes one trial: use --seed with --twice, not --seeds",
                    ));
                }
                let (first, last) = opts.seeds.expect("checked");
                let total = usize::try_from(last.saturating_sub(first).saturating_add(1))
                    .unwrap_or(usize::MAX)
                    .saturating_mul(rc.runs.max(1));
                let mut hosts =
                    self.hosts(opts, &names, data.path(), None, component_out.as_deref());
                let mut seeds = Vec::new();
                let mut seed_reports: Vec<SystemReport> = Vec::new();
                let mut failure: Option<Value> = None;
                let mut budget_reached = false;
                let (mut runs_so_far, mut failures_so_far) = (0usize, 0usize);
                for seed in first..=last {
                    if rc.should_stop.as_ref().is_some_and(|stop| stop.reached()) {
                        budget_reached = true;
                        break;
                    }
                    let progress = rc.progress.clone().map(|progress| {
                        ProgressCallback::new(move |p| {
                            progress.report(BatchProgress {
                                runs: runs_so_far + p.runs,
                                total,
                                failures: failures_so_far + p.failures,
                            });
                        })
                    });
                    let one = SystemRunConfig {
                        runs: rc.runs.max(1),
                        seed,
                        max_steps: rc.max_steps,
                        schedule: rc.schedule.clone(),
                        shrink: rc.shrink,
                        bug: rc.bug.clone(),
                        action_weights: rc.action_weights,
                        masks: rc.masks,
                        keep_going: rc.keep_going,
                        allow_pending: rc.allow_pending,
                        test_id: rc.test_id.clone(),
                        should_stop: rc.should_stop.clone(),
                        progress,
                        cover: rc.cover.clone(),
                    };
                    let rep = drive(explore_system(&sys, &one), &mut hosts)
                        .map_err(|d| CliError::new(d.describe()))?;
                    runs_so_far += rep.runs_executed;
                    failures_so_far += rep.failed_runs;
                    let mut seed_json = explore_json(&rep, opts.keep_going);
                    seed_json["seed"] = json!(seed);
                    if failure.is_none() && !seed_json["failure"].is_null() {
                        failure = Some(seed_json["failure"].clone());
                    }
                    let seed_stopped = rep.stopped_early;
                    budget_reached |= seed_stopped;
                    seeds.push(seed_json);
                    seed_reports.push(rep);
                    if seed_stopped {
                        break;
                    }
                }
                let masked_bugs = merged_masked(&seeds);
                let masked_issues = merged_issues(&seeds);
                let mut out = json!({
                    "operation": "test",
                    "runs": seeds.iter().filter_map(|s| s["runs"].as_u64()).sum::<u64>(),
                    "failedRuns": seed_reports.iter().map(|r| r.failed_runs).sum::<usize>(),
                    "totalSteps": seeds.iter().filter_map(|s| s["totalSteps"].as_u64()).sum::<u64>(),
                    "masked": masked_bugs.as_object().is_some_and(|m| !m.is_empty()),
                    "maskedBugs": masked_bugs,
                    "maskedIssues": masked_issues,
                    "failure": failure,
                    "timeBudgetReached": budget_reached,
                    "seeds": seeds,
                });
                out["jobs"] = json!(1);
                if seed_reports
                    .iter()
                    .any(|r| !r.labels.is_empty() || !r.coverage.is_empty())
                    || (seed_reports.is_empty() && !rc.cover.is_empty())
                {
                    let stopped_on_failure = seed_reports.iter().any(|r| r.stopped_on_failure);
                    let merged = if seed_reports.is_empty() {
                        empty_system_label_report(&rc.cover)
                    } else {
                        merge_system_label_reports(&seed_reports, stopped_on_failure)
                    };
                    crate::test_format::insert_label_report_fields(
                        &mut out,
                        &crate::test_format::LabelReport {
                            labels: &merged.labels,
                            dropped: merged.dropped,
                            dropped_at_least: merged.dropped_at_least,
                            coverage: &merged.coverage,
                            verdict: merged.verdict,
                            message: merged.message.as_deref(),
                            token: merged.token.as_deref(),
                        },
                    );
                }
                let action_parts: Vec<ActionMergePart> = seed_reports
                    .iter()
                    .map(|r| ActionMergePart {
                        actions: r.actions.clone(),
                        dropped_tags: r.actions_dropped_tags.clone(),
                        dropped_at_least: r.actions_dropped_at_least,
                    })
                    .collect();
                let merged_actions = merge_action_summaries(&action_parts);
                crate::test_format::insert_action_report_fields(
                    &mut out,
                    &merged_actions.actions,
                    merged_actions.dropped(),
                    merged_actions.dropped_at_least,
                );
                (out, None)
            }
            SystemMode::Explore if workers > 1 => {
                let trials = Trials {
                    file: self,
                    opts,
                    sys: &sys,
                    rc: &rc,
                    names: &names,
                    component_out: component_out.as_deref(),
                };
                let (batch, trials_twice) = trials.run(workers, SystemBatch::new(&rc))?;
                let (mut report, finish_twice) = self.twice_run(
                    opts,
                    &sys,
                    &rc,
                    &names,
                    data.path(),
                    component_out.as_deref(),
                    &|h| {
                        h.set_next_trial(batch.taken() + 1);
                        let rep = drive(finish_system_batch(&sys, &rc, &batch), h)
                            .map_err(|d| CliError::new(d.describe()))?;
                        Ok(explore_json(&rep, opts.keep_going))
                    },
                )?;
                report["jobs"] = json!(workers);
                (report, both_twice(trials_twice, finish_twice))
            }
            SystemMode::Explore => {
                let (mut report, twice) = self.twice_run(
                    opts,
                    &sys,
                    &rc,
                    &names,
                    data.path(),
                    component_out.as_deref(),
                    &|h| {
                        let rep = drive(explore_system(&sys, &rc), h)
                            .map_err(|d| CliError::new(d.describe()))?;
                        Ok(explore_json(&rep, opts.keep_going))
                    },
                )?;
                report["jobs"] = json!(1);
                (report, twice)
            }
            SystemMode::Replay(token) => {
                replay_system(&sys, &rc, token).map_err(|e| CliError::new(e.to_string()))?;
                self.twice_run(
                    opts,
                    &sys,
                    &rc,
                    &names,
                    data.path(),
                    component_out.as_deref(),
                    &|h| {
                        let run = replay_system(&sys, &rc, token).expect("decoded above");
                        let rep = drive(run, h).map_err(|d| CliError::new(d.describe()))?;
                        Ok(replay_json(&rep))
                    },
                )?
            }
            SystemMode::Shrink(token) => {
                shrink_system(&sys, &rc, token).map_err(|e| CliError::new(e.to_string()))?;
                self.twice_run(
                    opts,
                    &sys,
                    &rc,
                    &names,
                    data.path(),
                    component_out.as_deref(),
                    &|h| {
                        let run = shrink_system(&sys, &rc, token).expect("decoded above");
                        let f = drive(run, h).map_err(|d| CliError::new(d.describe()))?;
                        Ok(json!({
                            "operation": "shrink",
                            "failure": f.as_ref().map(failure_json),
                        }))
                    },
                )?
            }
        };
        let same = twice.as_ref().is_none_or(|t| t["same"] == json!(true));
        if let Some(t) = twice {
            report["twice"] = t;
        }
        if let (Value::Object(r), Value::Object(b)) = (&mut report, base) {
            for (k, v) in b {
                r.entry(k).or_insert(v);
            }
        }
        let mut verdict = system_verdict(&opts.mode, &report, same);
        if let Some(dir) = &opts.record {
            let rec = self.record(
                dir,
                opts,
                &sys,
                &rc,
                &report,
                verdict,
                reported_seed,
                data.path(),
                &names,
                component_out.as_deref(),
            )?;
            if rec["twice"]["same"] == json!(false) {
                verdict = Verdict::Fail;
            }
            report["recording"] = rec;
        }
        let tear_root = tear_install_root(&self.cli);
        normalize_report(&mut report, data.path(), &self.dir, tear_root.as_deref());
        report["status"] = json!(verdict.as_str());
        Ok((verdict, report))
    }

    /// Runs `go` once, or with `--twice` twice on fresh hosts, comparing every exchange.
    #[allow(clippy::too_many_arguments)]
    fn twice_run(
        &self,
        opts: &SystemOpts,
        _sys: &SystemConfig,
        _rc: &SystemRunConfig<'_>,
        names: &[String],
        data_root: &Path,
        component_out: Option<&Path>,
        go: &dyn Fn(&mut SystemHosts) -> CliResult<Value>,
    ) -> CliResult<(Value, Option<Value>)> {
        let mut first = self.hosts(opts, names, data_root, None, component_out);
        if opts.twice {
            first = first.with_transcript(Transcript::Record(Vec::new()));
        }
        let out = go(&mut first)?;
        if !opts.twice {
            return Ok((out, None));
        }
        let exchanges = first.take_transcript().into_exchanges();
        let n = exchanges.len();
        drop(first);
        let mut second = self
            .hosts(opts, names, data_root, None, component_out)
            .with_transcript(Transcript::compare(exchanges));
        let twice = match go(&mut second) {
            Ok(again) if again == out => json!({ "same": true, "exchanges": n }),
            Ok(_) => json!({
                "same": false,
                "reason": "the two runs reported differently",
            }),
            Err(d) => json!({
                "same": false,
                "reason": "the two runs diverged",
                "divergence": d.message,
            }),
        };
        Ok((out, Some(twice)))
    }

    /// Records the trial `report` ends on into `dir`: replays it with every host recording
    /// (twice, compared exchange by exchange, with `--twice`), then writes `manifest.json` and
    /// the player.
    #[allow(clippy::too_many_arguments, clippy::type_complexity)]
    fn record(
        &self,
        dir: &Path,
        opts: &SystemOpts,
        sys: &SystemConfig,
        rc: &SystemRunConfig<'_>,
        report: &Value,
        verdict: Verdict,
        reported_seed: u64,
        data_root: &Path,
        names: &[String],
        component_out: Option<&Path>,
    ) -> CliResult<Value> {
        let token = kept_token(&opts.mode, report).ok_or_else(|| {
            CliError::new("--record: the run has no trial to record (it ran none)")
        })?;
        // Preparing the destination clears the old recording. Do it only once we have
        // a trial to record, after token validation and the exploration budget check.
        let hosts = self.host_names();
        let dir = &recording::prepare_dir(dir, &hosts).map_err(CliError::new)?;
        let replay = |token: &str, h: &mut SystemHosts| {
            let run =
                replay_system_traced(sys, rc, token).map_err(|e| CliError::new(e.to_string()))?;
            drive(run, h).map_err(|d| CliError::new(d.describe()))
        };
        let mut first = self.hosts(opts, names, data_root, Some(dir), component_out);
        if opts.twice {
            first = first.with_transcript(Transcript::Record(Vec::new()));
        }
        let trial = replay(&token, &mut first)?;
        let mut twice = Value::Null;
        if opts.twice {
            let exchanges = first.take_transcript().into_exchanges();
            let n = exchanges.len();
            drop(first);
            let mut second = self
                .hosts(opts, names, data_root, Some(dir), component_out)
                .with_transcript(Transcript::compare(exchanges));
            twice = match replay(&token, &mut second) {
                Ok(again) if again.token == trial.token => json!({ "same": true, "exchanges": n }),
                Ok(_) => json!({
                    "same": false,
                    "reason": "the recorded trial ran differently the second time",
                }),
                Err(d) => json!({
                    "same": false,
                    "reason": "the second run diverged",
                    "divergence": d.message,
                }),
            };
            drop(second);
        } else {
            drop(first);
        }
        let verdict = if twice["same"] == json!(false) {
            Verdict::Fail
        } else {
            verdict
        };
        let artifacts = recording::collect_artifacts(dir, &hosts);
        let mut steps: Vec<Value> = trial.steps.iter().map(recording::manifest_step).collect();
        let mut boot = recording::add_backend(&mut steps, &trial.trace);
        if let Some(state) = &trial.boot_state {
            if !boot.is_object() {
                boot = json!({});
            }
            if let Value::Object(b) = &mut boot {
                b.insert("state".to_owned(), state.clone());
            }
        }
        if !trial.boot_labels.is_empty() {
            if !boot.is_object() {
                boot = json!({});
            }
            if let Value::Object(b) = &mut boot {
                b.insert(
                    "labels".to_owned(),
                    serde_json::to_value(&trial.boot_labels).unwrap_or(Value::Null),
                );
            }
        }
        let services = sys.services.clone();
        let mut manifest = json!({
            "version": recording::MANIFEST_VERSION,
            "system": display_path(&self.file),
            "testId": self.id(),
            "operation": report["operation"],
            "status": verdict.as_str(),
            "verdict": if trial.failure.is_some() { "fail" } else { "pass" },
            "seed": reported_seed,
            "schedule": opts.schedule_text,
            "bug": report["bug"],
            "replayToken": token,
            "epochNs": self.decl.epoch_ns,
            "hosts": hosts,
            "failure": manifest_failure(&trial, report, verdict, &twice),
            "steps": steps,
            "artifacts": artifacts,
            "pacing": recording::pacing(),
        });
        if !services.is_empty() {
            manifest["services"] = json!(services);
        }
        if boot.as_object().is_some_and(|b| !b.is_empty()) {
            manifest["boot"] = boot;
        }
        if opts.masks != Masks::Skip {
            manifest["masks"] = json!(opts.masks.as_str());
        }
        if !self.conditions.is_empty() {
            manifest["conditions"] = json!(self.conditions);
        }
        let tear_root = tear_install_root(&self.cli);
        normalize_report(&mut manifest, data_root, &self.dir, tear_root.as_deref());
        recording::write_manifest(dir, &manifest).map_err(CliError::new)?;
        let frames: u64 = artifacts
            .iter()
            .filter_map(|a| a["meta"]["frames"].as_u64())
            .sum();
        let display_dir = strip_verbatim_prefix(dir.to_path_buf());
        let mut out = json!({
            "dir": display_dir,
            "manifest": display_dir.join("manifest.json"),
            "index": display_dir.join("index.html"),
            "replayToken": token,
            "steps": trial.steps.len(),
            "frames": frames,
            "artifacts": artifacts,
        });
        if !twice.is_null() {
            out["twice"] = twice;
        }
        Ok(out)
    }
}

/// The verdict for a system run. Failure (or a `--twice` divergence) always fails first. An
/// exploring run that executed no runs is bounded rather than passed, as is a shrink whose
/// token produced no failure. The exploring check needs both the typed mode and a present
/// `runs` of zero: replay reports carry no `runs`, so they stay pass untouched.
fn system_verdict(mode: &SystemMode, report: &Value, same: bool) -> Verdict {
    if !same || !report["failure"].is_null() {
        Verdict::Fail
    } else if (matches!(mode, SystemMode::Explore) && report["runs"].as_u64() == Some(0))
        || matches!(mode, SystemMode::Shrink(_))
    {
        Verdict::Unknown
    } else if matches!(mode, SystemMode::Explore) {
        match report["coverageFailure"]["verdict"].as_str() {
            Some("insufficientCoverage") => Verdict::Fail,
            _ => Verdict::Pass,
        }
    } else {
        Verdict::Pass
    }
}

/// A declaration as `@tear/mbt/cli describe` wrote it, its hosts' names checked.
fn decode_declaration(v: Value) -> Result<Declaration, String> {
    let decl: Declaration = serde_json::from_value(v).map_err(|e| e.to_string())?;
    tear_run::system::check_host_dirs(decl.hosts.iter().map(|h| h.name.as_str()))?;
    if let Some(h) = decl.hosts.iter().find(|h| h.max_trials == Some(0)) {
        return Err(format!(
            "host {:?}: maxTrials must be a whole number >= 1, got 0",
            h.name
        ));
    }
    if let Some(h) = decl
        .hosts
        .iter()
        .find(|h| h.engine == HostEngine::Node && h.node_loader.is_none())
    {
        return Err(format!(
            "host {:?}: engine \"node\" needs @tear/host/node-loader, and it doesn't resolve",
            h.name
        ));
    }
    Ok(decl)
}

/// A Node host's command, before `@tear/mbt/cli system-host`: the node loader first, then the
/// export conditions and the host's preloads, in order (Node's `--import` for Bun's `--preload`).
fn node_host_command(h: &HostRef, conditions: &[String]) -> HostCommand {
    let mut cmd = HostCommand::new(node()).arg("--no-warnings=ExperimentalWarning");
    if let Some(loader) = &h.node_loader {
        cmd = cmd.arg("--import").arg(file_url(loader));
    }
    for c in condition_args(conditions) {
        cmd = cmd.arg(c);
    }
    for p in &h.preload {
        cmd = cmd.arg("--import").arg(file_url(p));
    }
    cmd
}

/// `path` as a `file:` URL: Node reads an `--import` as a URL, where `#`, `%` and `?` mean
/// something.
fn file_url(path: &Path) -> String {
    let raw = path.to_string_lossy();
    let normalized = if cfg!(windows) {
        let s = raw.strip_prefix(r"\\?\").unwrap_or(&raw).replace('\\', "/");
        if s.starts_with('/') {
            s
        } else {
            format!("/{s}")
        }
    } else {
        raw.into_owned()
    };
    let mut url = String::from("file://");
    let bytes = normalized.as_bytes();
    for (i, &b) in bytes.iter().enumerate() {
        let is_drive_colon = cfg!(windows)
            && i == 2
            && b == b':'
            && bytes[0] == b'/'
            && bytes[1].is_ascii_alphabetic();
        if b.is_ascii_alphanumeric() || b"-._~/".contains(&b) || is_drive_colon {
            url.push(char::from(b));
        } else {
            url.push_str(&format!("%{b:02X}"));
        }
    }
    url
}

/// That `node` runs, for a system with a Node host: a missing one says how to point tear at one.
fn check_node() -> Result<(), String> {
    let program = node();
    match Command::new(&program)
        .arg("--version")
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::null())
        .status()
    {
        Ok(s) if s.success() => Ok(()),
        Ok(s) => Err(format!("a js({{ engine: \"node\" }}) host needs node, and `{program} --version` failed ({s}); install Node.js or set TEAR_NODE")),
        Err(e) => Err(format!("a js({{ engine: \"node\" }}) host needs node, and {program:?} can't run ({e}); install Node.js or set TEAR_NODE to its path")),
    }
}

/// An exploring run's report; with `--keep-going`, every distinct failure (`failure` is the
/// first), the failing trials counted and each listed.
fn explore_json(rep: &SystemReport, keep_going: bool) -> Value {
    let mut out = json!({
        "operation": "test",
        "runs": rep.runs_executed,
        "totalSteps": rep.total_steps,
        "totalTurns": rep.total_turns,
        "masked": !rep.masked.is_empty(),
        "maskedBugs": rep.masked,
        "maskedIssues": rep.masked_issues,
        "failure": rep.failure.as_ref().map(failure_json),
        "lastToken": (!rep.last_token.is_empty()).then_some(&rep.last_token),
        "timeBudgetReached": rep.stopped_early,
    });
    if keep_going {
        out["keepGoing"] = json!(true);
        out["failures"] = rep
            .failures
            .iter()
            .map(failure_json)
            .collect::<Vec<_>>()
            .into();
        out["failedRuns"] = json!(rep.failed_runs);
        out["occurrences"] = rep
            .occurrences
            .iter()
            .map(|o| {
                json!({
                    "origin": origin_json(&o.origin),
                    "runIndex": o.run_index,
                    "seed": o.seed,
                    "step": o.step,
                    "replayToken": o.replay_token,
                })
            })
            .collect::<Vec<_>>()
            .into();
    }
    crate::test_format::insert_label_report_fields(
        &mut out,
        &crate::test_format::LabelReport {
            labels: &rep.labels,
            dropped: rep.labels_dropped,
            dropped_at_least: rep.labels_dropped_at_least,
            coverage: &rep.coverage,
            verdict: rep.coverage_verdict,
            message: rep.coverage_message.as_deref(),
            token: rep.coverage_replay_token.as_deref(),
        },
    );
    crate::test_format::insert_action_report_fields(
        &mut out,
        &rep.actions,
        rep.actions_dropped,
        rep.actions_dropped_at_least,
    );
    out
}

/// One system run's labels merged over several seeds, in seed order.
struct MergedLabels {
    labels: Vec<LabelSummary>,
    dropped: usize,
    dropped_at_least: bool,
    coverage: Vec<CoverageOutcome>,
    verdict: Option<CoverageVerdict>,
    message: Option<String>,
    token: Option<String>,
}

/// A zero-trial seed sweep's label report: declared cover labels with zero trials and cover
/// evaluated on zero passing trials, matching a single system run that executed none.
fn empty_system_label_report(cover: &[CoverRequirement]) -> MergedLabels {
    let mut aggregate = LabelAggregate::new();
    aggregate.pre_register(cover);
    MergedLabels {
        labels: aggregate.summaries(),
        dropped: aggregate.labels_dropped(),
        dropped_at_least: aggregate.labels_dropped_at_least(),
        coverage: evaluate_coverage(cover, &aggregate),
        verdict: None,
        message: None,
        token: None,
    }
}

fn merge_system_label_reports(reports: &[SystemReport], stopped_on_failure: bool) -> MergedLabels {
    let passing: Vec<usize> = reports
        .iter()
        .map(|r| r.runs_executed.saturating_sub(r.failed_runs))
        .collect();
    let total: usize = passing.iter().sum();
    let parts: Vec<(usize, Vec<LabelSummary>)> = passing
        .iter()
        .zip(reports)
        .map(|(passing, r)| (*passing, r.labels.clone()))
        .collect();
    let labels = merge_label_summaries(&parts);
    let dropped = reports.iter().map(|r| r.labels_dropped).sum();
    let dropped_at_least = reports.iter().any(|r| r.labels_dropped_at_least);
    let Some(first) = reports
        .iter()
        .find_map(|r| (!r.coverage.is_empty()).then_some(&r.coverage))
    else {
        return MergedLabels {
            labels,
            dropped,
            dropped_at_least,
            coverage: Vec::new(),
            verdict: None,
            message: None,
            token: None,
        };
    };
    let coverage: Vec<CoverageOutcome> = first
        .iter()
        .map(|req| {
            let trials: usize = reports
                .iter()
                .map(|r| {
                    r.coverage
                        .iter()
                        .find(|c| c.label == req.label && c.min_percent == req.min_percent)
                        .map_or(0, |c| c.trials)
                })
                .sum();
            let percent = if total == 0 {
                0.0
            } else {
                trials as f64 / total as f64 * 100.0
            };
            let status = if stopped_on_failure {
                CoverageStatus::Skipped
            } else {
                coverage_status(total, trials, req.min_percent)
            };
            CoverageOutcome {
                label: req.label.clone(),
                min_percent: req.min_percent,
                trials,
                percent,
                status,
            }
        })
        .collect();
    if stopped_on_failure || total == 0 {
        return MergedLabels {
            labels,
            dropped,
            dropped_at_least,
            coverage,
            verdict: None,
            message: None,
            token: None,
        };
    }
    let all_met = coverage.iter().all(|r| r.status == CoverageStatus::Met);
    let verdict = if all_met {
        Some(CoverageVerdict::Pass)
    } else {
        Some(CoverageVerdict::Fail)
    };
    let (message, token) = match verdict {
        Some(CoverageVerdict::Fail) => {
            let message = format_coverage_failure(&coverage, total);
            let first_unmet = coverage.iter().find(|r| r.status != CoverageStatus::Met);
            let token = first_unmet.and_then(|r| {
                labels
                    .iter()
                    .find(|l| l.category.is_none() && l.tag == r.label)
                    .and_then(|l| l.witness.as_ref())
                    .map(|w| w.replay_token.clone())
            });
            (Some(message), token)
        }
        _ => (None, None),
    };
    MergedLabels {
        labels,
        dropped,
        dropped_at_least,
        coverage,
        verdict,
        message,
        token,
    }
}

fn replay_json(rep: &SystemTrialReport) -> Value {
    // A token the test's choices no longer fit stops the replay without reproducing anything.
    let stale = matches!(
        &rep.failure,
        Some((_, tear_mbt_core::system::SystemFailureKind::Error { phase, message, .. })) if tear_mbt_core::is_stale_token(phase, message)
    );
    let mut out = json!({
        "operation": "replay",
        "token": rep.token,
        "reproducedFailure": rep.failure.is_some() && !stale,
        "staleToken": stale,
        "totalTurns": rep.turns,
        "masked": !rep.masked.is_empty(),
        "maskedBugs": rep.masked,
        "maskedIssues": rep.masked_issues,
        "failure": rep.failure.as_ref().map(|(o, k)| json!({
            "origin": origin_json(o), "kind": k, "replayToken": rep.token,
        })),
        "steps": rep.steps.iter().map(step_json).collect::<Vec<_>>(),
    });
    if !rep.boot_labels.is_empty() {
        out["bootLabels"] = serde_json::to_value(&rep.boot_labels).unwrap_or(Value::Null);
    }
    out
}

fn merged_masked(seeds: &[Value]) -> Value {
    let mut out = serde_json::Map::new();
    for s in seeds {
        if let Some(map) = s["maskedBugs"].as_object() {
            for (k, v) in map {
                let entry = out.entry(k.clone()).or_insert_with(|| json!(0));
                let n = entry.as_u64().unwrap_or(0) + v.as_u64().unwrap_or(0);
                *entry = json!(n);
            }
        }
    }
    Value::Object(out)
}

/// The issues the seeds' masked bugs carry, by name.
fn merged_issues(seeds: &[Value]) -> Value {
    let mut out = serde_json::Map::new();
    for s in seeds {
        if let Some(map) = s["maskedIssues"].as_object() {
            for (k, v) in map {
                out.entry(k.clone()).or_insert_with(|| v.clone());
            }
        }
    }
    Value::Object(out)
}

/// `--twice` over the trials, each run twice by its worker, and over the batch's end (its
/// shrinking): the same only if both are.
fn both_twice(trials: Option<Value>, finish: Option<Value>) -> Option<Value> {
    let (trials, finish) = (trials?, finish?);
    for t in [&trials, &finish] {
        if t["same"] != json!(true) {
            return Some(t.clone());
        }
    }
    let n = trials["exchanges"].as_u64().unwrap_or(0) + finish["exchanges"].as_u64().unwrap_or(0);
    Some(json!({ "same": true, "exchanges": n }))
}

/// An exploring batch's trials on several workers.
struct Trials<'a> {
    file: &'a SystemFile,
    opts: &'a SystemOpts,
    sys: &'a SystemConfig,
    rc: &'a SystemRunConfig<'a>,
    names: &'a [String],
    component_out: Option<&'a Path>,
}

/// One run of trial `run` on a worker, from `carried`: the trial, or what broke its hosts;
/// with `--twice`, the exchanges its second run compared equal, or how it differed.
struct Attempt {
    run: usize,
    carried: BatchPoints,
    trial: Ran,
    twice: Twice,
}

type Ran = Result<BatchTrial, CliError>;

type Twice = Option<Result<usize, Value>>;

/// What the workers share: the batch, the attempts run but not yet taken, and the trials to run
/// again (run ahead from points the batch didn't end up with). An attempt counts (its trial, its
/// `--twice` exchanges, its error) only when the batch takes it, in trial order.
struct Pool {
    batch: SystemBatch,
    done: BTreeMap<usize, Attempt>,
    again: VecDeque<usize>,
    next_for_worker: Vec<usize>,
    total_workers: usize,
    error: Option<CliError>,
    exchanges: usize,
    diverged: Option<Value>,
    workers: usize,
}

impl Pool {
    fn new(batch: SystemBatch, workers: usize) -> Self {
        let total_workers = workers.max(1);
        Self {
            batch,
            done: BTreeMap::new(),
            again: VecDeque::new(),
            next_for_worker: (0..total_workers).collect(),
            total_workers,
            error: None,
            exchanges: 0,
            diverged: None,
            workers: total_workers,
        }
    }

    /// The next trial assigned to `worker_id` and the points it starts from. `Err` to wait;
    /// `Ok(None)` when the batch needs no more.
    fn pick(&mut self, worker_id: usize) -> Result<Option<(usize, BatchPoints)>, ()> {
        if self.error.is_some() || self.batch.next_run().is_none() || self.batch.should_stop() {
            return Ok(None);
        }
        if let Some(pos) = self
            .again
            .iter()
            .position(|&r| r % self.total_workers == worker_id)
        {
            let run = self.again.remove(pos).expect("positioned");
            return Ok(Some((run, self.batch.points())));
        }
        let keep_going = self.batch.keeps_going();
        let stop = self
            .done
            .values()
            .find(|a| a.trial.as_ref().map_or(true, |t| !keep_going && t.failed()))
            .map(|a| a.run);
        let next = self.next_for_worker[worker_id];
        if next < self.batch.runs() && stop.is_none_or(|s| next < s) {
            self.next_for_worker[worker_id] = next + self.total_workers;
            return Ok(Some((next, self.batch.points())));
        }
        Err(())
    }

    fn put(&mut self, attempt: Attempt) {
        self.done.insert(attempt.run, attempt);
        while let Some(next) = self.batch.next_run() {
            let Some(a) = self.done.remove(&next) else {
                break;
            };
            if !self.batch.takes_run(a.run, &a.carried) {
                self.again.push_back(next);
                break;
            }
            match a.trial {
                Err(e) => {
                    self.error = Some(e);
                    break;
                }
                Ok(t) => {
                    match a.twice {
                        Some(Ok(n)) => self.exchanges += n,
                        Some(Err(d)) => {
                            self.diverged.get_or_insert(d);
                        }
                        None => {}
                    }
                    self.batch.commit(t);
                }
            }
        }
        if self.error.is_some() || self.batch.next_run().is_none() {
            self.done.clear();
        }
    }

    fn leave(&mut self, why: CliError) {
        self.workers = self.workers.saturating_sub(1);
        if self.batch.next_run().is_some() {
            self.error.get_or_insert(why);
        }
    }
}

/// Why a worker's hosts stopped serving trials.
enum Served {
    Done,
    Broke,
}

impl Trials<'_> {
    /// Runs `batch`'s trials on `workers` workers until it needs no more. With `--twice`, each
    /// worker runs every trial twice, on two sets of hosts, comparing every exchange.
    fn run(&self, workers: usize, batch: SystemBatch) -> CliResult<(SystemBatch, Option<Value>)> {
        let pool = Mutex::new(Pool::new(batch, workers));
        let wake = Condvar::new();
        let (pool_ref, wake_ref) = (&pool, &wake);
        std::thread::scope(|scope| {
            for worker_id in 0..workers {
                scope.spawn(move || self.work(worker_id, pool_ref, wake_ref));
            }
        });
        let pool = pool.into_inner().unwrap_or_else(|e| e.into_inner());
        if let Some(e) = pool.error {
            return Err(e);
        }
        let twice = self.opts.twice.then(|| {
            pool.diverged
                .unwrap_or_else(|| json!({ "same": true, "exchanges": pool.exchanges }))
        });
        Ok((pool.batch, twice))
    }

    fn work(&self, worker_id: usize, pool: &Mutex<Pool>, wake: &Condvar) {
        let lock = || pool.lock().unwrap_or_else(|e| e.into_inner());
        loop {
            let served =
                panic::catch_unwind(AssertUnwindSafe(|| self.serve(worker_id, pool, wake)))
                    .unwrap_or_else(|p| Err(CliError::new(panic_message(&*p))));
            match served {
                Ok(Served::Done) => break,
                Ok(Served::Broke) => {}
                Err(e) => {
                    lock().leave(e);
                    break;
                }
            }
        }
        wake.notify_all();
    }

    fn serve(&self, worker_id: usize, pool: &Mutex<Pool>, wake: &Condvar) -> CliResult<Served> {
        let lock = || pool.lock().unwrap_or_else(|e| e.into_inner());
        let data = data_dir().map_err(|e| CliError::new(format!("a data directory: {e}")))?;
        let mut twin = if self.opts.twice {
            Some(Twin::new(data.path())?)
        } else {
            None
        };
        let mut first =
            self.file
                .hosts(self.opts, self.names, data.path(), None, self.component_out);
        let mut second = twin.as_ref().map(|_| {
            self.file
                .hosts(self.opts, self.names, data.path(), None, self.component_out)
        });
        loop {
            let job = {
                let mut p = lock();
                loop {
                    match p.pick(worker_id) {
                        Ok(job) => break job,
                        Err(()) => p = wake.wait(p).unwrap_or_else(|e| e.into_inner()),
                    }
                }
            };
            let Some((run, carried)) = job else {
                return Ok(Served::Done);
            };
            let ran = panic::catch_unwind(AssertUnwindSafe(|| {
                let second = second.as_mut().zip(twin.as_mut());
                self.attempt(&mut first, second, run, &carried)
            }));
            let (trial, twice, broke) = match ran {
                Ok((trial, twice)) => {
                    if matches!(&twice, Some(Err(d)) if !d["divergence"].is_null()) {
                        if let Some(s) = second.as_mut() {
                            *s = self.file.hosts(
                                self.opts,
                                self.names,
                                data.path(),
                                None,
                                self.component_out,
                            );
                        }
                    }
                    let broke = trial.is_err();
                    (trial, twice, broke)
                }
                Err(p) => (Err(CliError::new(panic_message(&*p))), None, true),
            };
            lock().put(Attempt {
                run,
                carried,
                trial,
                twice,
            });
            wake.notify_all();
            if broke {
                return Ok(Served::Broke);
            }
        }
    }

    fn attempt(
        &self,
        first: &mut SystemHosts,
        second: Option<(&mut SystemHosts, &mut Twin)>,
        run: usize,
        carried: &BatchPoints,
    ) -> (Ran, Twice) {
        let trial = |hosts: &mut SystemHosts| {
            hosts.set_next_trial(run + 1);
            drive(
                explore_system_trial(self.sys, self.rc, run, carried.clone()),
                hosts,
            )
        };
        let Some((second, twin)) = second else {
            return (trial(first).map_err(|d| CliError::new(d.describe())), None);
        };
        if let Err(e) = twin.hold(false) {
            return (Err(e), None);
        }
        first.set_transcript(Transcript::Record(Vec::new()));
        let t = match trial(first) {
            Ok(t) => t,
            Err(d) => return (Err(CliError::new(d.describe())), None),
        };
        let exchanges = first.take_transcript().into_exchanges();
        let n = exchanges.len();
        if let Err(e) = twin.hold(true) {
            return (Err(e), None);
        }
        second.set_transcript(Transcript::compare(exchanges));
        let twice = match trial(second) {
            Ok(b) if b.token() == t.token() && b.failed() == t.failed() => Ok(n),
            Ok(_) => Err(json!({
                "same": false,
                "reason": format!("trial {} ran differently the second time", run + 1),
            })),
            Err(d) => Err(json!({ "same": false, "divergence": d, "reason": d.describe() })),
        };
        second.set_transcript(Transcript::Off);
        (Ok(t), Some(twice))
    }
}

/// With `--twice` on a worker, the second hosts' data directory: kept aside while the first hosts
/// run, and swapped in at the first hosts' path for the second's.
struct Twin {
    at: PathBuf,
    aside: tempfile::TempDir,
    second_in: bool,
}

impl Twin {
    fn new(at: &Path) -> CliResult<Self> {
        Ok(Self {
            at: at.to_owned(),
            aside: data_dir().map_err(|e| CliError::new(format!("a data directory: {e}")))?,
            second_in: false,
        })
    }

    fn hold(&mut self, second: bool) -> CliResult<()> {
        if self.second_in == second {
            return Ok(());
        }
        let mut swap = self.at.clone().into_os_string();
        swap.push(".swap");
        let swap = PathBuf::from(swap);
        let aside = self.aside.path();
        rename_with_retry(&self.at, &swap)
            .and_then(|()| rename_with_retry(aside, &self.at))
            .and_then(|()| rename_with_retry(&swap, aside))
            .map_err(|e| {
                CliError::new(format!(
                    "--twice: swapping data directories at {}: {e}",
                    self.at.display()
                ))
            })?;
        self.second_in = second;
        Ok(())
    }
}

fn rename_with_retry(from: &Path, to: &Path) -> std::io::Result<()> {
    let mut last_err = None;
    for attempt in 0..20 {
        match std::fs::rename(from, to) {
            Ok(()) => return Ok(()),
            Err(e)
                if cfg!(windows)
                    && e.kind() == std::io::ErrorKind::PermissionDenied
                    && attempt < 19 =>
            {
                last_err = Some(e);
                std::thread::sleep(std::time::Duration::from_millis(25));
            }
            Err(e) => return Err(e),
        }
    }
    Err(last_err.unwrap())
}

/// Cached engine version string (plus ICU version when available) for report fingerprints.
fn cached_engine_version(engine: HostEngine) -> Value {
    use std::sync::OnceLock;
    static BUN_FP: OnceLock<Value> = OnceLock::new();
    static NODE_FP: OnceLock<Value> = OnceLock::new();
    match engine {
        HostEngine::Bun => BUN_FP
            .get_or_init(|| probe_engine_fingerprint(&bun(), false))
            .clone(),
        HostEngine::Node => NODE_FP
            .get_or_init(|| probe_engine_fingerprint(&node(), true))
            .clone(),
    }
}

fn probe_engine_fingerprint(bin: &str, is_node: bool) -> Value {
    let script = if is_node {
        "console.log(JSON.stringify({version:process.version,icu:process.versions.icu||null}))"
    } else {
        "console.log(JSON.stringify({version:Bun.version,icu:process.versions?.icu||null}))"
    };
    let out = Command::new(bin)
        .args(["-e", script])
        .stdin(Stdio::null())
        .stderr(Stdio::null())
        .output();
    if let Ok(o) = out {
        if o.status.success() {
            if let Ok(v) = serde_json::from_slice::<Value>(&o.stdout) {
                return v;
            }
        }
    }
    json!({ "version": "unknown", "icu": Value::Null })
}

/// Derives the root covering both `@tear/mbt` and `@tear/host` from the CLI path.
fn tear_install_root(cli: &Path) -> Option<PathBuf> {
    let mut cur = cli.parent();
    while let Some(p) = cur {
        if matches!(
            p.file_name().and_then(|n| n.to_str()),
            Some("@tear" | "@anomaly")
        ) {
            return Some(p.to_path_buf());
        }
        if p.join("hosts/typescript").is_dir() && p.join("mbt/typescript").is_dir() {
            return Some(p.to_path_buf());
        }
        cur = p.parent();
    }
    cli.parent().and_then(Path::parent).map(Path::to_path_buf)
}

fn normalize_report(
    report: &mut Value,
    data_root: &Path,
    project_root: &Path,
    tear_root: Option<&Path>,
) {
    let mut replacements: Vec<(String, &'static str)> = Vec::new();
    let mut add = |key: String, placeholder: &'static str| {
        if !key.is_empty() && !replacements.iter().any(|(k, _)| k == &key) {
            replacements.push((key, placeholder));
        }
    };
    let mut push_path = |p: &Path, placeholder: &'static str| {
        let mut register = |path: &Path| {
            let s = path.to_string_lossy().into_owned();
            if !s.is_empty() {
                add(file_url(path), placeholder);
                add(format!("file://{s}"), placeholder);
                add(s.replace('\\', "/"), placeholder);
                add(s, placeholder);
            }
        };
        register(p);
        if let Ok(canon) = std::fs::canonicalize(p) {
            register(&canon);
            let stripped = strip_verbatim_prefix(canon);
            register(&stripped);
        }
    };
    push_path(data_root, "<dataRoot>");
    push_path(project_root, "<projectRoot>");
    if let Some(tr) = tear_root {
        push_path(tr, "<tearRoot>");
    }
    replacements.sort_by_key(|a| std::cmp::Reverse(a.0.len()));
    let Some(obj) = report.as_object_mut() else {
        return;
    };
    for key in [
        "steps",
        "failure",
        "failures",
        "occurrences",
        "twice",
        "error",
    ] {
        if let Some(v) = obj.get_mut(key) {
            normalize_value(v, &replacements);
        }
    }
    if let Some(rec_twice) = obj
        .get_mut("recording")
        .and_then(Value::as_object_mut)
        .and_then(|rec| rec.get_mut("twice"))
    {
        normalize_value(rec_twice, &replacements);
    }
}

fn normalize_value(v: &mut Value, replacements: &[(String, &str)]) {
    match v {
        Value::String(s) => {
            for (from, to) in replacements {
                if s.contains(from.as_str()) {
                    *s = s.replace(from.as_str(), to);
                }
            }
        }
        Value::Array(items) => {
            for item in items {
                normalize_value(item, replacements);
            }
        }
        Value::Object(map) => {
            for val in map.values_mut() {
                normalize_value(val, replacements);
            }
        }
        _ => {}
    }
}

/// Why the recording failed, for its player: the recorded trial's failure, else (it passed) what
/// failed the run: `--twice` finding two runs, or two recordings, different.
fn manifest_failure(
    trial: &SystemTrialReport,
    report: &Value,
    verdict: Verdict,
    recorded_twice: &Value,
) -> Value {
    if let Some((o, k)) = &trial.failure {
        return json!({ "origin": origin_json(o), "kind": k });
    }
    if verdict != Verdict::Fail {
        return Value::Null;
    }
    let f = &report["failure"];
    if !f.is_null() {
        return json!({
            "origin": f["origin"],
            "kind": f["kind"],
            "scope": "batch",
            "note": "the run failed as a batch; the recorded trial (its last) passed",
        });
    }
    for t in [&report["twice"], recorded_twice] {
        if t["same"] == json!(false) {
            return json!({
                "kind": { "kind": "notDeterministic" },
                "reason": t["reason"],
                "divergence": t["divergence"],
                "scope": "twice",
            });
        }
    }
    json!({ "kind": { "kind": "failed" }, "reason": "the run failed" })
}

/// The token of the trial a run ends on: the one replayed, the shrunk failure, or an exploring
/// batch's last trial.
fn kept_token(mode: &SystemMode, report: &Value) -> Option<String> {
    let s = |v: &Value| v.as_str().filter(|t| !t.is_empty()).map(str::to_owned);
    match mode {
        SystemMode::Replay(t) => s(&report["token"]).or_else(|| Some(t.clone())),
        SystemMode::Shrink(t) => s(&report["failure"]["replayToken"]).or_else(|| Some(t.clone())),
        SystemMode::Explore => {
            s(&report["failure"]["replayToken"]).or_else(|| s(&report["lastToken"]))
        }
    }
}

fn origin_json(o: &tear_pbt_core::FailureOrigin) -> Value {
    json!({ "property": o.property, "operator": o.operator, "verdict": o.verdict })
}

fn step_json(s: &SystemStep) -> Value {
    serde_json::to_value(s).unwrap_or(Value::Null)
}

fn failure_json(f: &SystemFailure) -> Value {
    json!({
        "origin": origin_json(&f.origin),
        "kind": f.kind,
        "runIndex": f.run_index,
        "seed": f.seed,
        "replayToken": (!f.replay_token.is_empty()).then_some(&f.replay_token),
        "unshrunkToken": (!f.unshrunk_token.is_empty()).then_some(&f.unshrunk_token),
        "unshrunkSteps": f.unshrunk_steps,
        "shrinkTrials": f.shrink_trials,
        "deviations": f.deviations(),
        "steps": f.steps.iter().map(step_json).collect::<Vec<_>>(),
    })
}

/// When an exploring system run without `--keep-going` stopped early at a failure before every
/// planned trial ran, returns the single `coverage: not checked (...)` summary line to print
/// after the `failed:` block instead of the per-rule list.
fn early_stop_coverage_line(opts: &SystemOpts, r: &Value) -> Option<String> {
    if opts.mode != SystemMode::Explore || opts.keep_going {
        return None;
    }
    let has_cover = r
        .get("coverage")
        .and_then(Value::as_array)
        .is_some_and(|a| !a.is_empty());
    if !has_cover {
        return None;
    }
    let runs_per_seed = opts.runs.max(1);
    let planned = match opts.seeds {
        Some((first, last)) => usize::try_from(last.saturating_sub(first).saturating_add(1))
            .unwrap_or(usize::MAX)
            .saturating_mul(runs_per_seed),
        None => runs_per_seed,
    };
    let executed = usize::try_from(r["runs"].as_u64()?).ok()?;
    if executed == 0 || executed >= planned {
        return None;
    }
    let stopped_on_failure = match r["seeds"].as_array() {
        Some(seeds) => seeds.iter().any(|s| {
            !s["failure"].is_null()
                && s["runs"]
                    .as_u64()
                    .and_then(|n| usize::try_from(n).ok())
                    .is_some_and(|n| n > 0 && n < runs_per_seed)
        }),
        None => !r["failure"].is_null(),
    };
    stopped_on_failure.then(|| crate::test_format::coverage_not_checked_line(executed, planned))
}

fn system_seed_failures(seed: &Value) -> Vec<&Value> {
    if let Some(arr) = seed["failures"].as_array().filter(|a| !a.is_empty()) {
        return arr.iter().collect();
    }
    if !seed["failure"].is_null() {
        return vec![&seed["failure"]];
    }
    Vec::new()
}

fn human(sys: &SystemFile, opts: &SystemOpts, r: &Value, verdict: Verdict) -> String {
    let mut lines = Vec::new();
    let early_stop_coverage = early_stop_coverage_line(opts, r);
    let what = match r["operation"].as_str() {
        Some("replay") => "replay",
        Some("shrink") => "shrink",
        _ => "test",
    };
    let masked = r["maskedBugs"].as_object().is_some_and(|m| !m.is_empty());
    let mut head = format!(
        "{} {what} {} ({})",
        badge_with_masked(verdict, masked),
        sys.id(),
        sys.describe()
    );
    if let Some(n) = r["runs"].as_u64() {
        head.push_str(&format!(": {n} runs, {} steps", r["totalSteps"]));
    }
    if r["timeBudgetReached"] == json!(true) {
        head.push_str(" (time budget reached)");
    }
    if r["staleToken"] == json!(true) {
        head.push_str(
            " — stale token: the test's choices changed, so it can't replay; run tear test for a new one",
        );
    }
    if early_stop_coverage.is_none() {
        if let Some(message) = r["coverageFailure"]["message"].as_str() {
            head.push_str(&format!(" — {message}"));
        }
    }
    lines.push(head);
    if let Some(names) = crate::test_format::json_label_names(&r["bootLabels"]) {
        lines.push(format!("  boot labels: {names}"));
    }
    if let Some(labels) = r.get("labels").filter(|v| !v.is_null()) {
        let passing = passing_trials(r);
        let witness_command = |token: &str| {
            replay_command(
                &display_path(&sys.file),
                sys.id(),
                &sys.conditions,
                opts,
                token,
            )
        };
        lines.extend(crate::test_format::label_summary_lines(
            labels,
            passing,
            witness_command,
        ));
        if early_stop_coverage.is_none() {
            if let Some(coverage) = r.get("coverage") {
                lines.extend(crate::test_format::coverage_summary_lines(coverage));
            }
        }
        if let Some(dropped) = r.get("labelsDropped").filter(|v| !v.is_null()) {
            let at_least = r["labelsDroppedAtLeast"] == json!(true);
            lines.push(format!(
                "  labels dropped: {}{}",
                if at_least { "≥" } else { "" },
                dropped
                    .as_u64()
                    .map_or_else(|| dropped.to_string(), |n| n.to_string())
            ));
        }
    }
    if let Some(actions) = r.get("actions") {
        if let Some(line) = crate::test_format::actions_never_chosen_line(actions) {
            lines.push(line);
        }
    }
    let grouped_seeds = r["seeds"]
        .as_array()
        .filter(|seeds| seeds.len() > 1)
        .map(|seeds| {
            let grouped = crate::test_format::group_seed_failures_by(
                seeds,
                |s| s["seed"].as_u64(),
                |s| s["runs"].as_u64().unwrap_or(1),
                system_seed_failures,
                |f| f["steps"].as_array().map_or(usize::MAX, Vec::len),
                |a, b| {
                    let oa = &a["origin"];
                    let ob = &b["origin"];
                    !oa.is_null() && !ob.is_null() && oa == ob
                },
            );
            (seeds.len(), grouped)
        })
        .filter(|(_, grouped)| !grouped.groups.is_empty());

    if let Some((total_seeds, grouped)) = grouped_seeds {
        for (i, group) in grouped.groups.iter().enumerate() {
            if i > 0 {
                lines.push("  also found:".to_owned());
            }
            let mut block = failure_lines(sys, opts, group.shortest, None);
            block[0].push_str(&format!(
                " \u{2014} {}",
                crate::test_format::format_seed_hits(&group.seeds, total_seeds)
            ));
            lines.extend(block);
        }
        if !grouped.passed_seeds.is_empty() {
            lines.push(format!(
                "  passed: {}",
                crate::test_format::format_seed_hits(&grouped.passed_seeds, total_seeds)
            ));
        }
        if !grouped.unknown_seeds.is_empty() {
            lines.push(format!(
                "  unknown: {}",
                crate::test_format::format_seed_hits(&grouped.unknown_seeds, total_seeds)
            ));
        }
    } else {
        let f = &r["failure"];
        let failures = r["failures"].as_array().map_or(&[][..], Vec::as_slice);
        if r["keepGoing"] == json!(true) && !failures.is_empty() {
            let failed = r["failedRuns"].as_u64().unwrap_or(0);
            let distinct = format!(
                "{} distinct {}",
                failures.len(),
                if failures.len() == 1 {
                    "failure"
                } else {
                    "failures"
                }
            );
            lines.push(format!(
                "  {distinct} in {failed} failing trials (--keep-going):"
            ));
            let occurrences = r["occurrences"].as_array().map_or(&[][..], Vec::as_slice);
            for (i, f) in failures.iter().enumerate() {
                let n = occurrences
                    .iter()
                    .filter(|o| o["origin"] == f["origin"])
                    .count();
                lines.push(format!("  [{}/{}] in {n} trials:", i + 1, failures.len()));
                lines.extend(failure_lines(sys, opts, f, None));
            }
        } else if !f.is_null() {
            lines.extend(failure_lines(sys, opts, f, r["steps"].as_array()));
        } else if what == "shrink" && verdict == Verdict::Unknown {
            lines.push("  the token passes; nothing to shrink".to_owned());
        } else if let Some(steps) = r["steps"].as_array() {
            lines.push(format!("  replayed {} steps; no failure", steps.len()));
            // Steps are only listed on a passing replay when one collected labels, so output
            // without labels stays as short as before.
            if steps
                .iter()
                .any(|s| crate::test_format::json_label_names(&s["labels"]).is_some())
            {
                lines.push("  steps:".to_owned());
                for s in steps {
                    lines.extend(system_step_lines(s));
                }
            }
        }
        if let Some(seeds) = r["seeds"].as_array() {
            for seed in seeds {
                lines.push(format!(
                    "  seed {}: {} ({} runs, {} steps)",
                    seed["seed"],
                    if !seed["failure"].is_null() {
                        "FAIL"
                    } else if seed["runs"].as_u64() == Some(0) {
                        "unknown"
                    } else {
                        "pass"
                    },
                    seed["runs"],
                    seed["totalSteps"]
                ));
            }
        }
    }
    if let Some(line) = early_stop_coverage {
        lines.push(line);
    }
    if let Some(masked) = r["maskedBugs"].as_object().filter(|m| !m.is_empty()) {
        let issues = r["maskedIssues"].as_object();
        let parts: Vec<String> = masked
            .iter()
            .map(
                |(bug, n)| match issues.and_then(|i| i.get(bug)).and_then(Value::as_str) {
                    Some(issue) => format!("{bug} x{n} ({issue})"),
                    None => format!("{bug} x{n}"),
                },
            )
            .collect();
        let what = if opts.masks == Masks::Stop {
            "known bugs hit and skipped, and the batch stopped there; --masks run fails on them"
        } else {
            "known bugs hit and skipped; --masks run fails on them"
        };
        lines.push(format!("  masked: {} ({what})", parts.join(", ")));
    }
    if let Some(dir) = r["recording"]["dir"].as_str() {
        let dir = shell_word(dir);
        lines.push(format!(
            "  recording: {dir}  (view: tear view {dir}  |  video: tear view {dir} --video out.mp4)"
        ));
        if r["recording"]["frames"] == json!(0) {
            lines.push(
                "    no frames: no host recorded any (see @anomaly/tear/host/record's recorders)"
                    .to_owned(),
            );
        }
        if r["recording"]["twice"]["same"] == json!(false) {
            lines.push(format!(
                "    --twice: recording the trial again ran differently: {}",
                r["recording"]["twice"]["reason"]
                    .as_str()
                    .unwrap_or("the runs differ")
            ));
        }
    }
    match &r["twice"] {
        Value::Null => {}
        t if t["same"] == json!(true) => lines.push(format!(
            "  --twice: both runs made the same {} exchanges",
            t["exchanges"]
        )),
        t => lines.push(format!(
            "  --twice: not deterministic: {}",
            t["reason"].as_str().unwrap_or("the runs differ")
        )),
    }
    lines.join("\n")
}

/// The passing trials a system report's human summary counts labels over.
fn passing_trials(report: &Value) -> usize {
    let Some(runs) = report["runs"].as_u64() else {
        return 0;
    };
    let failed = report["failedRuns"].as_u64().unwrap_or_else(|| {
        if report["failure"].is_null() {
            0
        } else {
            1
        }
    });
    runs.saturating_sub(failed) as usize
}

/// One failure: its head, its steps (`steps` when it has none of its own: a replay's) and the
/// command that replays it.
fn failure_lines(
    sys: &SystemFile,
    opts: &SystemOpts,
    f: &Value,
    steps: Option<&Vec<Value>>,
) -> Vec<String> {
    let mut lines = failure_head(f);
    let steps = f["steps"].as_array().or(steps);
    for s in steps.into_iter().flatten() {
        lines.extend(system_step_lines(s));
    }
    if let Some(t) = f["replayToken"].as_str() {
        lines.push(format!(
            "  replay: {}",
            replay_command(&display_path(&sys.file), sys.id(), &sys.conditions, opts, t)
        ));
    }
    lines
}

/// One system step: its tag and action, then its reply, state, unanswered events and labels when present.
fn system_step_lines(s: &Value) -> Vec<String> {
    let devs: Vec<String> = s["streams"]
        .as_array()
        .into_iter()
        .flatten()
        .map(|st| {
            format!(
                "{} {}",
                st["stream"].as_str().unwrap_or("?"),
                st["decisions"].as_array().map_or(0, Vec::len)
            )
        })
        .collect();
    let devs = if devs.is_empty() {
        String::new()
    } else {
        format!("   [{}]", devs.join(", "))
    };
    let mut lines = vec![format!(
        "    {} {}{devs}",
        s["tag"].as_str().unwrap_or("?"),
        s["action"]
    )];
    if let Some(reply) = s.get("reply").filter(|r| !r.is_null()) {
        lines.push(format!("       reply: {reply}"));
    }
    if let Some(state) = s.get("state").filter(|r| !r.is_null()) {
        lines.push(format!("       state: {state}"));
    }
    // `<what>.unanswered` is how a host says a peer was left waiting, often why an action never
    // replied. It's under its own step, not called the cause: the answer may still come later.
    for e in s["events"].as_array().into_iter().flatten() {
        let name = e["name"].as_str().unwrap_or("");
        if name.ends_with(".unanswered") {
            let node = e["node"].as_str().unwrap_or("?");
            let data = match &e["data"] {
                Value::Null => String::new(),
                data => format!(": {data}"),
            };
            lines.push(format!("       event: {name} on {node}{data}"));
        }
    }
    if let Some(names) = crate::test_format::json_label_names(&s["labels"]) {
        lines.push(format!("       labels: {names}"));
    }
    lines
}

/// Unix nanoseconds as JavaScript's `toISOString()` prints them: `2026-01-01T00:00:00.250Z`.
fn iso_ms(ns: u64) -> String {
    let ms = ns / 1_000_000;
    let (days, ms) = (ms / 86_400_000, ms % 86_400_000);
    // Days to a date with Howard Hinnant's `civil_from_days`, which counts years from March so that a
    // leap day ends one: https://howardhinnant.github.io/date_algorithms.html#civil_from_days
    let z = days + 719_468;
    let (era, doe) = (z / 146_097, z % 146_097);
    let yoe = (doe - doe / 1_460 + doe / 36_524 - doe / 146_096) / 365;
    let doy = doe - (365 * yoe + yoe / 4 - yoe / 100);
    let mp = (5 * doy + 2) / 153;
    let (day, month) = (doy - (153 * mp + 2) / 5 + 1, (mp + 2) % 12 + 1);
    let year = yoe + era * 400 + u64::from(month <= 2);
    let (h, m, s) = (ms / 3_600_000, ms / 60_000 % 60, ms / 1_000 % 60);
    format!(
        "{year:04}-{month:02}-{day:02}T{h:02}:{m:02}:{s:02}.{:03}Z",
        ms % 1_000
    )
}

/// The failure's identity and kind, then what the kind says about it.
fn failure_head(f: &Value) -> Vec<String> {
    let k = &f["kind"];
    let kind = k["kind"].as_str().unwrap_or("?");
    let verdict = f["origin"]["verdict"].as_str().unwrap_or("");
    let kind = if verdict.is_empty() || verdict == kind {
        kind.to_owned()
    } else {
        format!("{kind}: {verdict}")
    };
    let mut lines = vec![format!(
        "  failed: {} ({kind})",
        f["origin"]["operator"].as_str().unwrap_or("?")
    )];
    match k["kind"].as_str() {
        Some("assert") => {
            if let Some(message) = k["message"].as_str().filter(|m| !m.is_empty()) {
                lines.push(format!(
                    "    {}: {message}",
                    k["phase"].as_str().unwrap_or("assertion")
                ));
            }
            for key in ["expected", "observed", "pattern"] {
                if let Some(v) = k.get(key).filter(|v| !v.is_null()) {
                    lines.push(format!("    {key}: {v}"));
                }
            }
            for d in k["diffs"].as_array().into_iter().flatten() {
                let path = d["path"].as_str().unwrap_or("");
                let path = if path.is_empty() { "value" } else { path };
                let variant = d["variant"]
                    .as_array()
                    .filter(|v| v.len() == 2)
                    .map(|v| format!(" (variant {} -> {})", v[0], v[1]))
                    .unwrap_or_default();
                let shown = |key: &str| {
                    d.get(key)
                        .map_or_else(|| "(missing)".to_owned(), |v| v.to_string())
                };
                lines.push(format!(
                    "    at {path}: expected {}, observed {}{variant}",
                    shown("expected"),
                    shown("observed"),
                ));
            }
        }
        Some("knownBug") => {
            if let Some(name) = k["name"].as_str() {
                match k["issue"].as_str() {
                    Some(issue) => lines.push(format!("    known bug {name} ({issue})")),
                    None => lines.push(format!("    known bug {name}")),
                }
            }
        }
        Some("error") => {
            let message = k["message"].as_str().unwrap_or("");
            if !message.is_empty() {
                lines.push(format!("    {message}"));
            }
            let stack = stack_lines(message, k["stack"].as_str());
            lines.extend(stack.iter().map(|l| format!("      {l}")));
        }
        Some("unhookedTraffic") => {
            lines.push(format!(
                "    {} -> {}: {}",
                k["from"].as_str().unwrap_or("?"),
                k["to"].as_str().unwrap_or("?"),
                k["reason"].as_str().unwrap_or("")
            ));
        }
        Some("noQuiet") => {
            let last: Vec<&str> = k["last"]
                .as_array()
                .into_iter()
                .flatten()
                .map(|l| l.as_str().unwrap_or("?"))
                .collect();
            // A host that reports this itself gives its message, not a list of turns.
            if last.len() > 1 {
                let turns = k["turns"].as_u64().unwrap_or(0);
                lines.push(format!(
                    "    still busy after {turns} turns; the last {}:",
                    last.len()
                ));
            }
            let stuck = k["stuck"].as_array().map_or(&[][..], Vec::as_slice);
            // An app stuck in a loop repeats itself: one line per run of equal turns.
            for same in last.chunk_by(|a, b| a == b) {
                let times = match same.len() {
                    1 => String::new(),
                    n => format!(" ×{n}"),
                };
                lines.push(format!("    {}{times}", same[0]));
            }
            for t in stuck {
                let node = t["node"].as_str().unwrap_or("?");
                let what = if node.starts_with("do:") {
                    "its alarm"
                } else {
                    "a timer"
                };
                lines.push(format!(
                    "    {node} keeps setting {what} for {}, which has already passed",
                    iso_ms(t["due_ns"].as_u64().unwrap_or(0))
                ));
            }
        }
        Some("timerStorm") => {
            lines.push(format!(
                "    timer storm: fired {} timers (limit {}) advancing to {}ns",
                k["firings"].as_u64().unwrap_or(0),
                k["limit"].as_u64().unwrap_or(0),
                k["target_ns"].as_u64().unwrap_or(0)
            ));
        }
        Some("nodeFailed") => {
            let node = k["node"].as_str().unwrap_or("?");
            let error = k["error"].as_str().unwrap_or("");
            let mut said = error.lines();
            lines.push(format!("    {node}: {}", said.next().unwrap_or("")));
            lines.extend(said.map(|l| format!("      {l}")));
            let stack = stack_lines(error, k["stack"].as_str());
            lines.extend(stack.iter().map(|l| format!("      {l}")));
        }
        Some("pendingAct") => {
            lines.push(format!(
                "    {} on {} at step {}",
                k["tag"].as_str().unwrap_or("?"),
                k["host"].as_str().unwrap_or("?"),
                k["step"].as_u64().unwrap_or(0) + 1
            ));
        }
        Some("unhookedTime" | "webgpuRefused" | "settleDidWork") => {
            if let Some(node) = k["node"].as_str() {
                lines.push(format!("    {node}"));
            }
            if let Some(reason) = k["reason"].as_str().filter(|r| !r.is_empty()) {
                lines.push(format!("    {reason}"));
            }
        }
        Some("unknownRoute") => {
            if let Some(action) = k["action"].as_str() {
                lines.push(format!("    {action}"));
            }
            lines.push(format!("    {UNKNOWN_ROUTE_HINT}"));
        }
        _ => {}
    }
    lines
}

/// The command that replays `token` as it was found: the same export conditions, planted bug and
/// masks.
fn replay_command(
    file: &str,
    test: &str,
    conditions: &[String],
    opts: &SystemOpts,
    token: &str,
) -> String {
    let masks = if opts.masks == Masks::Skip {
        String::new()
    } else {
        format!(" --masks {}", opts.masks.as_str())
    };
    let conditions = if conditions.is_empty() {
        String::new()
    } else {
        format!(
            " {}",
            shell_flag_word("--conditions", &conditions.join(","))
        )
    };
    format!(
        "tear test {} {}{conditions}{}{masks} {}",
        shell_word(file),
        shell_flag_word("--test", test),
        opts.bug.flag(),
        shell_flag_word("--replay", token),
    )
}

fn panic_message(payload: &(dyn std::any::Any + Send)) -> String {
    payload
        .downcast_ref::<String>()
        .cloned()
        .or_else(|| payload.downcast_ref::<&str>().map(|s| (*s).to_owned()))
        .unwrap_or_else(|| "the engine panicked".to_owned())
}

/// What a system run does.
#[derive(Clone, Debug, PartialEq, Eq)]
pub enum SystemMode {
    Explore,
    Replay(String),
    Shrink(String),
}

#[derive(Clone, Debug, PartialEq, Eq)]
enum BugChoice {
    None,
    /// The test's declared bug.
    Declared,
    Named(String),
}

impl BugChoice {
    fn resolve(&self, info: &TestInfo) -> Option<String> {
        match self {
            Self::None => None,
            Self::Declared => Some(info.bug.clone().unwrap_or_else(|| "planted".to_owned())),
            Self::Named(name) => Some(name.clone()),
        }
    }

    /// The flag that plants the same bug again (for the printed replay command).
    fn flag(&self) -> String {
        match self {
            Self::None => String::new(),
            Self::Declared => " --plant-bug".to_owned(),
            Self::Named(name) => format!(" {}", shell_flag_word("--bug-name", name)),
        }
    }
}

/// `--max-steps N`, refused above the most steps a replay token can hold: a trial that long
/// would run, then fail to encode its token.
pub(crate) fn max_steps_flag(n: u64) -> CliResult<usize> {
    let max = tear_mbt_core::tape::MAX_STEPS;
    if n > max as u64 {
        return Err(CliError::new(format!(
            "--max-steps takes at most {max} (the most steps a replay token holds), got {n}"
        )));
    }
    Ok(n as usize)
}

/// `tear test`'s flags for systems.
#[derive(Clone, Debug)]
pub struct SystemOpts {
    pub mode: SystemMode,
    runs: usize,
    seed: u64,
    seeds: Option<(u64, u64)>,
    max_steps: Option<usize>,
    schedule: ScheduleSpec,
    schedule_text: Option<String>,
    /// The configs of every system this invocation selected, so an exact-stream schedule
    /// override is validated against them together (in a multi-system run a node one system
    /// has is enough). Empty when only this system was selected.
    schedule_systems: Vec<SystemConfig>,
    bug: BugChoice,
    twice: bool,
    host_stderr: bool,
    /// `--no-namespaces`: keep Ring 1's shim and ASLR setting, skip only Linux `unshare()`.
    pub no_namespaces: bool,
    shrink: ShrinkConfig,
    weights: Vec<ActionWeight>,
    masks: Masks,
    /// `--record <DIR>`: where the trial the run ends on is recorded.
    record: Option<PathBuf>,
    /// `--jobs`, when given for this one system: its trial workers.
    jobs: Option<usize>,
    /// `--keep-going`: an exploring run runs every trial and reports each distinct failure.
    keep_going: bool,
    /// `--no-build`: reuse the cached component build instead of rebuilding.
    no_build: bool,
    /// `--time`: stop starting new trials once this much time has passed.
    time: Option<Duration>,
    /// `--progress`: print progress lines to stderr.
    progress: bool,
    /// The dispatcher's one budget for the whole `tear test` command, when it has one.
    budget: Option<Budget>,
}

/// An exact-stream schedule override (`platform:<node>`, `runtime:<node>` or `db:<node>`) must
/// name one concrete node one of the selected systems has: a static node, or a node matching a
/// declared dynamic pattern. A class override (`platform=pct`) names no node. A pattern
/// override (`platform:do:Inventory/*=pct`) is refused too: streams match overrides by exact
/// name, so a pattern would silently never apply. Anything else naming no known node is refused
/// naming the stream.
fn validate_schedule_nodes(
    schedule: &ScheduleSpec,
    systems: &[&SystemConfig],
) -> Result<(), String> {
    fn joined(items: Vec<&str>) -> String {
        if items.is_empty() {
            "none".to_owned()
        } else {
            items.join(", ")
        }
    }
    for (stream, _) in &schedule.overrides {
        let Some((class, node)) = stream.split_once(':') else {
            continue;
        };
        if !matches!(class, "platform" | "runtime" | "db") {
            continue;
        }
        if node.contains('*') || node.contains('|') {
            return Err(format!(
                "stream {stream:?} is a pattern, not one node: exact-stream overrides name a single concrete node (a node matching a dynamic pattern works), or use the {class} class override"
            ));
        }
        let known = !node.is_empty()
            && systems.iter().any(|sys| {
                sys.static_nodes().any(|n| n == node)
                    || sys.dynamic.iter().any(|(_, p)| glob_match(p, node))
            });
        if !known {
            let mut statics: Vec<&str> = Vec::new();
            let mut dynamics: Vec<&str> = Vec::new();
            for sys in systems {
                for n in sys.static_nodes() {
                    if !statics.contains(&n) {
                        statics.push(n);
                    }
                }
                for (_, p) in &sys.dynamic {
                    if !dynamics.contains(&p.as_str()) {
                        dynamics.push(p.as_str());
                    }
                }
            }
            return Err(format!(
                "stream {stream:?} names node {node:?}, which none of the selected systems has (static nodes: {}; dynamic patterns: {})",
                joined(statics),
                joined(dynamics),
            ));
        }
    }
    Ok(())
}

impl SystemOpts {
    /// Runs an exploring batch's trials on up to `jobs` workers (`--jobs` given for one system).
    #[must_use]
    pub const fn with_jobs(mut self, jobs: Option<usize>) -> Self {
        self.jobs = jobs;
        self
    }

    /// Whether progress prints (the dispatcher knows the --json and terminal rules).
    #[must_use]
    pub const fn with_progress(mut self, progress: bool) -> Self {
        self.progress = progress;
        self
    }

    /// The configs of every system this invocation selected, for validating `--schedule` nodes.
    #[must_use]
    pub fn with_schedule_systems(mut self, systems: Vec<SystemConfig>) -> Self {
        self.schedule_systems = systems;
        self
    }

    /// Uses the dispatcher's budget, shared with the other tests of the same command.
    #[must_use]
    pub fn with_budget(mut self, budget: Budget) -> Self {
        self.budget = Some(budget);
        self
    }

    /// The workers an exploring run's trials take: `--jobs`, at most one per trial, and one
    /// without `--jobs` (a host may be heavy: a browser) or when replaying or shrinking.
    fn trial_workers(&self) -> usize {
        match (&self.mode, self.jobs) {
            (SystemMode::Explore, Some(n)) => n.clamp(1, self.runs.max(1)),
            _ => 1,
        }
    }

    fn run_config<'a>(
        &'a self,
        file: &'a SystemFile,
        bug: Option<String>,
        max_steps: usize,
    ) -> SystemRunConfig<'a> {
        let budget = self
            .budget
            .clone()
            .unwrap_or_else(|| Budget::new(self.time, self.progress));
        SystemRunConfig {
            runs: self.runs,
            seed: self.seed,
            max_steps,
            schedule: self.schedule.clone(),
            shrink: self.shrink,
            bug,
            action_weights: &self.weights,
            masks: self.masks,
            keep_going: self.keep_going,
            allow_pending: file.test_info().allow_pending.unwrap_or(false),
            test_id: file.id().to_owned(),
            should_stop: budget.should_stop(),
            progress: budget.progress(),
            cover: file.test_info().cover.clone().unwrap_or_default(),
        }
    }

    /// Parses the flags `tear test <file.system.ts>` takes.
    pub fn parse(mode: SystemMode, flags: &[String]) -> CliResult<Self> {
        let mut o = Self {
            mode,
            runs: 50,
            seed: 0,
            seeds: None,
            max_steps: None,
            schedule: ScheduleSpec::default(),
            schedule_text: None,
            schedule_systems: Vec::new(),
            bug: BugChoice::None,
            twice: false,
            host_stderr: false,
            no_namespaces: false,
            shrink: ShrinkConfig::default(),
            weights: Vec::new(),
            masks: Masks::Skip,
            record: None,
            jobs: None,
            keep_going: false,
            no_build: false,
            time: None,
            progress: false,
            budget: None,
        };
        let mut seen_seed = false;
        let mut i = 0;
        while i < flags.len() {
            let flag = flags[i].as_str();
            let value = || {
                flags
                    .get(i + 1)
                    .map(String::as_str)
                    .ok_or_else(|| CliError::new(format!("missing value after {flag}")))
            };
            let number = |what: &str| -> CliResult<u64> {
                value()?
                    .parse()
                    .map_err(|_| CliError::new(format!("{flag} takes {what}")))
            };
            let explore_only = |flag: &str| -> CliResult<()> {
                if o.mode != SystemMode::Explore {
                    return Err(CliError::new(format!(
                        "{flag} is for exploring runs: a --replay or --shrink token already holds its seed, steps and schedule"
                    )));
                }
                Ok(())
            };
            match flag {
                "--runs" => {
                    explore_only(flag)?;
                    o.runs = number("a number of runs")?.max(1) as usize;
                }
                "--seed" => {
                    explore_only(flag)?;
                    o.seed = number("a u64 seed")?;
                    seen_seed = true;
                }
                "--seeds" => {
                    explore_only(flag)?;
                    let raw = value()?;
                    let (a, b) = raw.split_once("..").ok_or_else(|| {
                        CliError::new("--seeds expects an inclusive range A..B (e.g. 1..5)")
                    })?;
                    let first: u64 = a.parse().map_err(|_| {
                        CliError::new(format!("--seeds {raw:?}: A must be a whole number"))
                    })?;
                    let last: u64 = b.parse().map_err(|_| {
                        CliError::new(format!("--seeds {raw:?}: B must be a whole number"))
                    })?;
                    if first > last {
                        return Err(CliError::new("--seeds requires first <= last"));
                    }
                    o.seeds = Some((first, last));
                }
                "--max-steps" => {
                    explore_only(flag)?;
                    // 0 means the test's own maxSteps, as for a single-host test.
                    o.max_steps =
                        Some(max_steps_flag(number("a number of steps")?)?).filter(|&n| n > 0);
                }
                "--max-trials" => {
                    o.shrink.max_trials = number("a number of shrink trials")? as usize;
                }
                "--max-stalls" => {
                    o.shrink.max_stalls = number("a number of shrink trials")? as usize;
                }
                "--time" => {
                    if matches!(o.mode, SystemMode::Replay(_) | SystemMode::Shrink(_)) {
                        return Err(CliError::new(
                            "--time is for exploring runs: a --replay or --shrink token already holds its seed and steps",
                        ));
                    }
                    o.time = Some(time_budget::parse_duration(value()?)?);
                }
                "--progress" => {
                    o.progress = true;
                    i += 1;
                    continue;
                }
                "--weight" => {
                    explore_only(flag)?;
                    let raw = value()?;
                    let (key, n) = raw
                        .rsplit_once('=')
                        .filter(|(k, _)| !k.is_empty())
                        .ok_or_else(|| {
                            CliError::new(format!(
                                "--weight expects TAG=N (e.g. tui/esc=0), got {raw:?}"
                            ))
                        })?;
                    let n: u32 = n.parse().map_err(|_| {
                        CliError::new(format!("--weight {raw:?}: N must be a whole number"))
                    })?;
                    o.weights.retain(|w| w.key != key);
                    o.weights.push(ActionWeight::new(key, n));
                }
                "--schedule" => {
                    explore_only(flag)?;
                    let text = value()?;
                    o.schedule = ScheduleSpec::parse(text).map_err(|e| {
                        CliError::new(format!(
                            "--schedule {text:?}: {e} (a strategy for every stream, or stream=strategy pairs: --schedule switch=pct,runtime=default,platform=none)"
                        ))
                    })?;
                    o.schedule_text = Some(text.to_owned());
                }
                "--masks" => {
                    o.masks = Masks::parse(value()?)
                        .ok_or_else(|| CliError::new("--masks takes skip, stop or run"))?;
                }
                "--bug-name" => o.bug = BugChoice::Named(value()?.to_owned()),
                "--record" => {
                    let dir = PathBuf::from(value()?);
                    if dir.is_file() {
                        return Err(CliError::new(format!(
                            "--record {}: that's a file; a system's recording is a directory (created if it's missing)",
                            dir.display()
                        )));
                    }
                    o.record = Some(dir);
                }
                "--plant-bug" => {
                    if o.bug == BugChoice::None {
                        o.bug = BugChoice::Declared;
                    }
                    i += 1;
                    continue;
                }
                "--fixed" => {
                    o.bug = BugChoice::None;
                    i += 1;
                    continue;
                }
                "--twice" => {
                    o.twice = true;
                    i += 1;
                    continue;
                }
                "--keep-going" => {
                    if o.mode != SystemMode::Explore {
                        return Err(CliError::new(
                            "--keep-going is for exploring runs: a --replay or --shrink token is one trial",
                        ));
                    }
                    o.keep_going = true;
                    i += 1;
                    continue;
                }
                "--host-stderr" => {
                    o.host_stderr = true;
                    i += 1;
                    continue;
                }
                "--no-namespaces" => {
                    o.no_namespaces = true;
                    i += 1;
                    continue;
                }
                "--no-build" => {
                    o.no_build = true;
                    i += 1;
                    continue;
                }
                "--no-shrink" => {
                    o.shrink = ShrinkConfig {
                        max_trials: 0,
                        max_stalls: 0,
                    };
                    i += 1;
                    continue;
                }
                other => {
                    return Err(CliError::new(format!(
                        "'tear test' doesn't take {other} for a system; it takes --runs, --time, --progress, --seed, --seeds, --max-steps, --schedule, --weight, --masks, --plant-bug, --bug-name, --fixed, --twice, --keep-going, --host-stderr, --no-namespaces, --record, --no-build, --no-shrink, --max-trials, --max-stalls, --replay and --shrink"
                    )))
                }
            }
            i += 2;
        }
        if o.seeds.is_some() && seen_seed {
            return Err(CliError::new("choose either --seed N or --seeds A..B"));
        }
        if o.time.is_some() && o.twice {
            return Err(CliError::new(
                "--time cannot be combined with --twice, which runs twice and compares",
            ));
        }
        if o.record.is_some() && matches!(o.mode, SystemMode::Shrink(_)) {
            return Err(CliError::new(
                "--record records an exploring or replayed trial, not a --shrink",
            ));
        }
        if o.record.is_some() && o.seeds.is_some() {
            return Err(CliError::new(
                "--record records one trial: use --seed N, not --seeds",
            ));
        }
        Ok(o)
    }
}

pub(crate) fn data_dir() -> std::io::Result<tempfile::TempDir> {
    remove_stale_data_dirs(&std::env::temp_dir());
    tempfile::Builder::new()
        .prefix(&format!("{DATA_PREFIX}{}-", std::process::id()))
        .tempdir()
}

const DATA_PREFIX: &str = "tear-test-";

#[cfg(unix)]
fn remove_stale_data_dirs(tmp: &Path) {
    let Ok(entries) = std::fs::read_dir(tmp) else {
        return;
    };
    // SAFETY: geteuid can't fail.
    let me = unsafe { libc::geteuid() };
    for e in entries.flatten() {
        let name = e.file_name();
        let pid = name
            .to_str()
            .and_then(|n| n.strip_prefix(DATA_PREFIX))
            .and_then(|rest| rest.split_once('-'))
            .map(|(pid, _)| pid)
            .filter(|pid| !pid.is_empty() && pid.bytes().all(|b| b.is_ascii_digit()))
            .and_then(|pid| pid.parse::<libc::pid_t>().ok());
        if !pid.is_some_and(|p| p > 0 && !process_alive(p)) {
            continue;
        }
        let ours = std::fs::symlink_metadata(e.path()).is_ok_and(|m| {
            use std::os::unix::fs::MetadataExt;
            m.file_type().is_dir() && m.uid() == me
        });
        if ours {
            let _ = std::fs::remove_dir_all(e.path());
        }
    }
}

#[cfg(unix)]
fn process_alive(pid: libc::pid_t) -> bool {
    // SAFETY: signal 0 sends nothing; it only checks that the process exists.
    let r = unsafe { libc::kill(pid, 0) };
    r == 0 || std::io::Error::last_os_error().raw_os_error() != Some(libc::ESRCH)
}

#[cfg(not(unix))]
fn remove_stale_data_dirs(_tmp: &Path) {}

#[cfg(test)]
mod tests {
    use super::*;
    use tear_mbt_core::schedule::MAX_PCT_DEPTH;

    fn s(items: &[&str]) -> Vec<String> {
        items.iter().map(|x| (*x).to_owned()).collect()
    }

    fn decl(hosts: Vec<Value>) -> Result<Declaration, String> {
        decode_declaration(json!({
            "test": { "id": "t", "hosts": ["app"] },
            "hosts": hosts,
            "horizonMs": 250,
            "epochNs": "0",
        }))
    }

    #[test]
    fn a_hosts_max_trials_is_a_whole_number_of_at_least_one() {
        let host = |max: Value| {
            let mut h = json!({ "name": "app", "nodes": ["app"] });
            if !max.is_null() {
                h["maxTrials"] = max;
            }
            decl(vec![h])
        };
        assert_eq!(host(Value::Null).unwrap().hosts[0].max_trials, None);
        assert_eq!(host(json!(1)).unwrap().hosts[0].max_trials, Some(1));
        assert_eq!(
            host(json!(0)).unwrap_err(),
            "host \"app\": maxTrials must be a whole number >= 1, got 0"
        );
        for bad in [json!(-1), json!(1.5), json!("2")] {
            assert!(host(bad.clone()).is_err(), "{bad}");
        }
    }

    #[test]
    fn a_hosts_engine_is_bun_by_default_and_a_node_host_needs_the_node_loader() {
        let host = |engine: Value| {
            let mut h = json!({ "name": "app", "nodes": ["app"] });
            if engine == json!("node-with-loader") {
                h["engine"] = json!("node");
                h["nodeLoader"] = json!("/p/node-loader.mjs");
            } else if !engine.is_null() {
                h["engine"] = engine;
            }
            decl(vec![h])
        };
        assert_eq!(host(Value::Null).unwrap().hosts[0].engine, HostEngine::Bun);
        assert_eq!(host(json!("bun")).unwrap().hosts[0].engine, HostEngine::Bun);
        let node = host(json!("node-with-loader")).unwrap();
        assert_eq!(node.hosts[0].engine, HostEngine::Node);
        assert_eq!(
            host(json!("node")).unwrap_err(),
            "host \"app\": engine \"node\" needs @tear/host/node-loader, and it doesn't resolve"
        );
        for bad in [json!("deno"), json!(1)] {
            assert!(host(bad.clone()).is_err(), "{bad}");
        }
    }

    #[test]
    fn a_node_host_imports_the_node_loader_then_its_preloads_in_order() {
        let decl: Declaration = serde_json::from_value(json!({
            "test": { "id": "t", "hosts": ["app"] },
            "hosts": [{
                "name": "app",
                "engine": "node",
                "nodeLoader": "/p/node-loader.mjs",
                "nodes": ["app"],
                "preload": ["/u/my #1 50%.ts", "/p/preload.ts", "/p/js/index.ts"],
            }],
            "horizonMs": 250,
            "epochNs": "0",
        }))
        .unwrap();
        let cmd = node_host_command(&decl.hosts[0], &s(&["dev"]));
        assert_eq!(cmd.program, PathBuf::from(node()));
        assert_eq!(
            cmd.args,
            s(&[
                "--no-warnings=ExperimentalWarning",
                "--import",
                "file:///p/node-loader.mjs",
                "--conditions=dev",
                "--import",
                "file:///u/my%20%231%2050%25.ts",
                "--import",
                "file:///p/preload.ts",
                "--import",
                "file:///p/js/index.ts",
            ])
        );
    }

    #[test]
    fn no_host_takes_the_shared_directorys_name() {
        let e = decl(vec![
            json!({ "name": "app", "nodes": ["app"] }),
            json!({ "name": "shared", "nodes": ["s"] }),
        ])
        .unwrap_err();
        assert_eq!(
            e,
            "host \"shared\": the name is taken: every host's sharedDir is <trial>/shared"
        );
    }

    /// The declaration tear reads, whatever `@tear/mbt` wrote it, is refused as an error (not a
    /// panic in `SystemHosts::new`) when two hosts would keep their files in one directory.
    #[test]
    fn hosts_that_would_share_a_directory_are_a_bad_declaration() {
        let hosts = |a: &str, b: &str| {
            decl(vec![
                json!({ "name": a, "nodes": [a] }),
                json!({ "name": b, "nodes": [b] }),
            ])
        };
        assert_eq!(
            hosts("api.v1", "api_v1").unwrap_err(),
            "hosts \"api.v1\" and \"api_v1\" would share the directory <trial>/api_v1: a host's \
             directory is its name with every character but ASCII letters, digits, '-' and '_' \
             replaced by '_'; rename one"
        );
        assert!(
            hosts("Api", "api")
                .unwrap_err()
                .contains("case-insensitive"),
            "Api and api"
        );
        assert!(
            hosts("", "a")
                .unwrap_err()
                .starts_with("host \"\": a host needs a name"),
            "an empty name"
        );
        for (a, b) in [("alpha", "beta"), ("a", "a_b"), ("a-b", "a_b")] {
            assert!(hosts(a, b).is_ok(), "{a:?} and {b:?} were refused");
        }
    }

    #[test]
    fn an_unknown_route_failure_names_the_shapes_a_system_choice_takes() {
        let f = json!({
            "origin": { "operator": "unknown-route", "verdict": "unknownRoute" },
            "kind": { "kind": "unknownRoute", "step": 0, "action": "client/submit" },
        });
        let said = failure_head(&f).join("\n");
        assert!(said.contains("node name"), "{said}");
        assert!(said.contains("usually the host key"), "{said}");
        assert!(said.contains("{ <node>: action }"), "{said}");
        assert!(said.contains("service(...)"), "{said}");
        assert!(said.contains("env.*"), "{said}");
        assert!(said.contains("custom act doesn't change routing"), "{said}");
    }

    #[test]
    fn a_pending_act_failure_prints_the_action_and_its_host() {
        let f = json!({
            "origin": { "operator": "pending-act:client:pay", "verdict": "pendingAct" },
            "kind": tear_mbt_core::system::SystemFailureKind::PendingAct {
                step: 0,
                host: "client".into(),
                tag: "pay".into(),
            },
        });
        assert_eq!(
            failure_head(&f),
            s(&[
                "  failed: pending-act:client:pay (pendingAct)",
                "    pay on client at step 1",
            ])
        );
    }

    #[test]
    fn a_webgpu_refused_failure_prints_the_node_and_reason() {
        let f = json!({
            "origin": { "operator": "webgpu-refused:web", "verdict": "webgpuRefused" },
            "kind": {
                "kind": "webgpuRefused",
                "step": 0,
                "node": "web",
                "reason": "the page used WebGPU (navigator.gpu), which webgpu: \"refuse\" refuses",
            },
        });
        assert_eq!(
            failure_head(&f),
            s(&[
                "  failed: webgpu-refused:web (webgpuRefused)",
                "    web",
                "    the page used WebGPU (navigator.gpu), which webgpu: \"refuse\" refuses",
            ])
        );
    }

    #[test]
    fn a_failure_prints_a_stack_header_that_repeats_its_message_once() {
        let stack = "Error: one\r\ntwo\r\n\r\n    at boom (app/main.ts:3:9)\r\n";
        let error = json!({
            "origin": { "operator": "error:act", "verdict": "error" },
            "kind": { "kind": "error", "step": 0, "phase": "act", "message": "one\ntwo", "stack": stack },
        });
        assert_eq!(
            failure_head(&error)[1..],
            s(&["    one\ntwo", "      at boom (app/main.ts:3:9)"])
        );
        let node = json!({
            "origin": { "operator": "node:web", "verdict": "nodeFailed" },
            "kind": { "kind": "nodeFailed", "step": 0, "node": "web", "error": "defect: one\ntwo", "stack": stack },
        });
        assert_eq!(
            failure_head(&node)[1..],
            s(&[
                "    web: defect: one",
                "      two",
                "      at boom (app/main.ts:3:9)",
            ])
        );
    }

    #[test]
    fn an_error_failure_prints_its_stack_when_present() {
        let with_stack = json!({
            "origin": { "operator": "error:act", "verdict": "error" },
            "kind": {
                "kind": "error",
                "step": 0,
                "phase": "act",
                "message": "boom",
                "stack": "  at boom (app/main.ts:3:9)\n  at run (app/main.ts:10:5)",
            },
        });
        assert_eq!(
            failure_head(&with_stack),
            s(&[
                "  failed: error:act (error)",
                "    boom",
                "      at boom (app/main.ts:3:9)",
                "      at run (app/main.ts:10:5)",
            ])
        );

        let without_stack = json!({
            "origin": { "operator": "error:act", "verdict": "error" },
            "kind": {
                "kind": "error",
                "step": 0,
                "phase": "act",
                "message": "boom",
            },
        });
        assert_eq!(
            failure_head(&without_stack),
            s(&["  failed: error:act (error)", "    boom"])
        );
    }

    #[test]
    fn an_assert_diff_with_an_omitted_side_prints_missing() {
        let f = json!({
            "origin": { "operator": "assert:reply@/a", "verdict": "assert" },
            "kind": {
                "kind": "assert",
                "phase": "check",
                "diffs": [
                    { "path": "/a", "expected": null },
                    { "path": "/b", "observed": null },
                ],
            },
        });
        assert_eq!(
            failure_head(&f),
            s(&[
                "  failed: assert:reply@/a (assert)",
                "    at /a: expected null, observed (missing)",
                "    at /b: expected (missing), observed null",
            ])
        );
    }

    #[test]
    fn no_namespaces_is_accepted_by_explore_replay_and_shrink() {
        for mode in [
            SystemMode::Explore,
            SystemMode::Replay("tpbt1_demo".into()),
            SystemMode::Shrink("tpbt1_demo".into()),
        ] {
            let o = SystemOpts::parse(mode.clone(), &s(&["--no-namespaces"]))
                .unwrap_or_else(|e| panic!("{mode:?}: {}", e.message));
            assert!(o.no_namespaces, "{mode:?}");
        }
        let o = SystemOpts::parse(SystemMode::Explore, &s(&[])).unwrap();
        assert!(!o.no_namespaces);
    }

    #[test]
    fn t52_replay_and_shrink_reject_exploring_flags() {
        for mode in [
            SystemMode::Replay("tpbt1_demo".into()),
            SystemMode::Shrink("tpbt1_demo".into()),
        ] {
            for bad in [
                vec!["--seed", "7"],
                vec!["--runs", "10"],
                vec!["--max-steps", "5"],
                vec!["--weight", "a=2"],
                vec!["--schedule", "pct"],
                vec!["--seeds", "1..2"],
                vec!["--time", "1s"],
            ] {
                let err = SystemOpts::parse(mode.clone(), &s(&bad))
                    .expect_err("exploring flag must be rejected with replay/shrink");
                assert!(
                    err.message.contains("exploring runs"),
                    "unexpected error for {bad:?}: {}",
                    err.message
                );
            }
        }
    }

    #[test]
    fn max_steps_is_refused_above_the_replay_token_limit() {
        let o = SystemOpts::parse(SystemMode::Explore, &s(&["--max-steps", "16384"])).unwrap();
        assert_eq!(
            o.max_steps,
            Some(16384),
            "the token limit itself is accepted"
        );
        let e = SystemOpts::parse(SystemMode::Explore, &s(&["--max-steps", "16385"])).unwrap_err();
        assert_eq!(
            e.message,
            "--max-steps takes at most 16384 (the most steps a replay token holds), got 16385"
        );
    }

    #[test]
    fn max_steps_zero_means_the_test_default_as_for_a_single_host_test() {
        let o = SystemOpts::parse(SystemMode::Explore, &s(&["--max-steps", "0"])).unwrap();
        assert_eq!(o.max_steps, None);
        let o = SystemOpts::parse(SystemMode::Explore, &s(&["--max-steps", "1"])).unwrap();
        assert_eq!(o.max_steps, Some(1));
    }

    #[test]
    fn per_stream_schedules_parse_and_bad_ones_are_refused() {
        let o = SystemOpts::parse(
            SystemMode::Explore,
            &s(&["--schedule", "switch=pct,runtime=default,platform=none"]),
        )
        .unwrap();
        assert_eq!(
            o.schedule,
            ScheduleSpec::parse("switch=pct,runtime=default,platform=none").unwrap()
        );
        for bad in ["switch=sometimes", "fibers=pct", "pct:x"] {
            let e = SystemOpts::parse(SystemMode::Explore, &s(&["--schedule", bad])).unwrap_err();
            assert!(e.message.contains("--schedule"), "{}", e.message);
        }
        let max = format!("pct:{MAX_PCT_DEPTH}");
        let o = SystemOpts::parse(SystemMode::Explore, &s(&["--schedule", &max])).unwrap();
        assert_eq!(o.schedule, ScheduleSpec::parse(&max).unwrap());
        for bad in [
            format!("pct:{}", MAX_PCT_DEPTH + 1),
            "pct:4294967295".to_owned(),
            format!("switch=pct:{}", MAX_PCT_DEPTH + 1),
        ] {
            let e = SystemOpts::parse(SystemMode::Explore, &s(&["--schedule", &bad])).unwrap_err();
            assert!(e.message.contains("--schedule"), "{bad}: {}", e.message);
            assert!(e.message.contains("pct:<depth>"), "{bad}: {}", e.message);
            assert!(
                e.message.contains(&MAX_PCT_DEPTH.to_string()),
                "{bad}: {}",
                e.message
            );
        }
        assert!(SystemOpts::parse(SystemMode::Explore, &s(&["--novelty"])).is_err());
    }

    #[test]
    fn exact_stream_schedule_overrides_must_name_known_nodes() {
        let sys = SystemConfig::new(
            [("edge", vec!["edge"]), ("worker", vec!["worker"])],
            ["llm"],
        )
        .dynamic("edge", "do:Inventory/*");
        for good in [
            "platform=pct",
            "switch=pct",
            "platform:edge=pct",
            "runtime:worker=default",
            "db:edge=none",
            "platform:do:Inventory/concert-42=pct",
        ] {
            let spec = ScheduleSpec::parse(good).unwrap();
            assert!(validate_schedule_nodes(&spec, &[&sys]).is_ok(), "{good}");
        }
        for bad in [
            "platform:nope=pct",
            "runtime:nope=default",
            "db:nope=none",
            "platform:=pct",
            "platform:do:Inventory/*=pct",
            "platform:do:*=pct",
            "db:edge|worker=none",
        ] {
            let spec = ScheduleSpec::parse(bad).unwrap();
            let e = validate_schedule_nodes(&spec, &[&sys]).unwrap_err();
            let stream = bad.split('=').next().unwrap();
            assert!(e.contains(stream), "{bad}: {e}");
        }
        // Selected together, a node only the second system has is known; alone it is not.
        let other = SystemConfig::new([("vault", vec!["vault"])], ["llm"]);
        let spec = ScheduleSpec::parse("platform:vault=pct").unwrap();
        assert!(validate_schedule_nodes(&spec, &[&sys, &other]).is_ok());
        assert!(validate_schedule_nodes(&spec, &[&sys]).is_err());
    }

    #[test]
    fn trials_take_one_worker_unless_jobs_are_given_when_exploring() {
        let parse = |mode: SystemMode, flags: &[&str], jobs: Option<usize>| {
            SystemOpts::parse(mode, &s(flags))
                .unwrap()
                .with_jobs(jobs)
                .trial_workers()
        };
        assert_eq!(parse(SystemMode::Explore, &["--runs", "20"], None), 1);
        assert_eq!(parse(SystemMode::Explore, &["--runs", "20"], Some(4)), 4);
        assert_eq!(parse(SystemMode::Explore, &["--runs", "3"], Some(8)), 3);
        assert_eq!(parse(SystemMode::Explore, &["--runs", "1"], Some(8)), 1);
        assert_eq!(parse(SystemMode::Replay("t".into()), &[], Some(8)), 1);
        assert_eq!(parse(SystemMode::Shrink("t".into()), &[], Some(8)), 1);
    }

    #[test]
    fn masks_parse_like_a_single_test() {
        let o = SystemOpts::parse(SystemMode::Explore, &[]).unwrap();
        assert_eq!(o.masks, Masks::Skip);
        for (v, m) in [
            ("skip", Masks::Skip),
            ("stop", Masks::Stop),
            ("run", Masks::Run),
        ] {
            let o = SystemOpts::parse(SystemMode::Explore, &s(&["--masks", v])).unwrap();
            assert_eq!(o.masks, m);
        }
        let e = SystemOpts::parse(SystemMode::Explore, &s(&["--masks", "apply"])).unwrap_err();
        assert_eq!(e.message, "--masks takes skip, stop or run");
    }

    #[cfg(unix)]
    #[test]
    fn data_dirs_of_runs_that_are_gone_are_removed() {
        let tmp = tempfile::tempdir().unwrap();
        let mine = tmp
            .path()
            .join(format!("{DATA_PREFIX}{}-abc", std::process::id()));
        let gone = tmp.path().join(format!("{DATA_PREFIX}99999999-abc"));
        let other = tmp.path().join(format!("{DATA_PREFIX}xyz"));
        for d in [&mine, &gone, &other] {
            std::fs::create_dir_all(d.join("host")).unwrap();
        }
        remove_stale_data_dirs(tmp.path());
        assert!(mine.exists() && other.exists());
        assert!(!gone.exists());
    }

    #[test]
    fn a_bug_named_seed_is_not_a_seed_option() {
        // Shared flags expand --bug-name=--seed to this flat pair, so the
        // value "--seed" must not count as the --seed option beside --seeds.
        let o = SystemOpts::parse(
            SystemMode::Explore,
            &s(&["--bug-name", "--seed", "--seeds", "2..4"]),
        )
        .unwrap();
        assert_eq!(o.bug, BugChoice::Named("--seed".to_owned()));
        assert_eq!(o.seeds, Some((2, 4)));
        for flags in [
            &["--seed", "2", "--seeds", "2..4"][..],
            &["--seeds", "2..4", "--seed", "2"][..],
        ] {
            let e = SystemOpts::parse(SystemMode::Explore, &s(flags)).unwrap_err();
            assert!(
                e.message.contains("choose either --seed"),
                "{flags:?}: {}",
                e.message
            );
        }
    }

    #[test]
    fn the_replay_command_keeps_non_default_masks() {
        let opts = |flags: &[&str]| SystemOpts::parse(SystemMode::Explore, &s(flags)).unwrap();
        assert_eq!(
            replay_command("a.system.ts", "chat", &[], &opts(&[]), "T"),
            "tear test a.system.ts --test chat --replay T"
        );
        assert_eq!(
            replay_command(
                "a.system.ts",
                "chat",
                &[],
                &opts(&["--masks", "run", "--plant-bug"]),
                "T"
            ),
            "tear test a.system.ts --test chat --plant-bug --masks run --replay T"
        );
        let expected_condition = if cfg!(windows) {
            "'@org/source'"
        } else {
            "@org/source"
        };
        assert_eq!(
            replay_command(
                "a.system.ts",
                "chat",
                &["@org/source".to_owned()],
                &opts(&["--plant-bug"]),
                "T"
            ),
            format!(
                "tear test a.system.ts --test chat --conditions {expected_condition} --plant-bug --replay T"
            )
        );
    }

    #[test]
    fn t49_t57_normalize_report_replaces_data_project_and_tear_roots() {
        let data = Path::new("/tmp/tear-test-12345-AbCdEf");
        let proj = Path::new("/home/dev/work/checkout-a");
        let tear = Path::new("/opt/tear/node_modules/@tear");
        let mut rep = json!({
            "steps": [{
                "snapshot": {
                    "app": {
                        "dataDir": "/tmp/tear-test-12345-AbCdEf/app",
                        "moduleUrl": "file:///home/dev/work/checkout-a/app/main.ts"
                    }
                }
            }],
            "failure": {
                "kind": {
                    "kind": "nodeFailed",
                    "node": "app",
                    "error": "boom in /tmp/tear-test-12345-AbCdEf/app",
                    "stack": "at foo (/home/dev/work/checkout-a/app/main.ts:12:3)\nat bar (/opt/tear/node_modules/@tear/host/src/x.ts:4:1)"
                }
            }
        });
        normalize_report(&mut rep, data, proj, Some(tear));
        assert_eq!(
            rep["steps"][0]["snapshot"]["app"]["dataDir"],
            "<dataRoot>/app"
        );
        assert_eq!(
            rep["steps"][0]["snapshot"]["app"]["moduleUrl"],
            "<projectRoot>/app/main.ts"
        );
        let stack = rep["failure"]["kind"]["stack"].as_str().unwrap();
        assert!(stack.contains("<projectRoot>/app/main.ts:12:3"), "{stack}");
        assert!(stack.contains("<tearRoot>/host/src/x.ts:4:1"), "{stack}");
        assert!(!stack.contains("checkout-a"), "{stack}");
    }

    #[test]
    fn normalize_report_replaces_both_native_verbatim_and_stripped_paths() {
        let proj = Path::new(env!("CARGO_MANIFEST_DIR"));
        let native = std::fs::canonicalize(proj).unwrap();
        let stripped = strip_verbatim_prefix(native.clone());
        let native_str = native.to_string_lossy().into_owned();
        let stripped_str = stripped.to_string_lossy().into_owned();
        let mut rep = json!({
            "error": format!("native={native_str} stripped={stripped_str}")
        });
        normalize_report(&mut rep, Path::new("/unused-data"), &stripped, None);
        assert_eq!(rep["error"], "native=<projectRoot> stripped=<projectRoot>");
    }

    #[test]
    fn system_hosts_record_dir_strips_ordinary_verbatim_and_keeps_trailing_dot_verbatim() {
        let target_dir = std::env::current_exe()
            .expect("current test exe")
            .parent()
            .expect("target dir")
            .to_path_buf();
        let base = tempfile::tempdir_in(target_dir).unwrap();
        let base_canon = std::fs::canonicalize(base.path()).unwrap();

        let sys_file = SystemFile {
            file: base_canon.join("app.system.ts"),
            dir: base_canon.clone(),
            cli: base_canon.join("cli.ts"),
            decl: Declaration {
                test: serde_json::from_value(json!({ "id": "demo", "hosts": [] })).unwrap(),
                hosts: vec![HostRef {
                    name: "tui".to_owned(),
                    engine: HostEngine::Bun,
                    node_loader: None,
                    nodes: vec!["tui".to_owned()],
                    dynamic: vec![],
                    preload: vec![],
                    max_trials: None,
                    keep_modules: false,
                    ring2_only: false,
                }],
                services: vec![],
                links: BTreeMap::new(),
                component: None,
                horizon_ms: 1_000,
                epoch_ns: "0".to_owned(),
            },
            conditions: vec![],
        };
        let opts = SystemOpts::parse(SystemMode::Explore, &[]).unwrap();
        let names = vec!["tui".to_owned()];

        let plain_rec = base_canon.join("demo").join("rec");
        let prepared_plain = recording::prepare_dir(&plain_rec, &names).unwrap();
        let hosts_plain = sys_file.hosts(&opts, &names, base.path(), Some(&prepared_plain), None);
        let got_plain = hosts_plain.record_dir("tui").unwrap();
        assert_eq!(
            got_plain,
            strip_verbatim_prefix(prepared_plain.clone()).join("tui"),
            "ordinary recording root should strip Windows verbatim prefix before reaching ctx.recordDir"
        );
        assert!(
            !got_plain.to_string_lossy().starts_with(r"\\?\"),
            "ctx.recordDir leaked verbatim prefix: {}",
            got_plain.display()
        );

        #[cfg(windows)]
        {
            let dotted_dir = base_canon.join("demo.");
            struct DottedCleanup(PathBuf);
            impl Drop for DottedCleanup {
                fn drop(&mut self) {
                    let _ = std::fs::remove_dir_all(&self.0);
                }
            }
            let _cleanup = DottedCleanup(dotted_dir.clone());
            let dotted_rec = dotted_dir.join("rec");
            let prepared_dotted = recording::prepare_dir(&dotted_rec, &names).unwrap();
            assert_ne!(
                prepared_dotted, prepared_plain,
                "trailing-dot recording root must stay physically distinct from plain root"
            );
            assert!(
                prepared_dotted.to_string_lossy().contains(r"\demo.\"),
                "prepared_dotted should keep its native demo. root: {}",
                prepared_dotted.display()
            );
            let hosts_dotted =
                sys_file.hosts(&opts, &names, base.path(), Some(&prepared_dotted), None);
            let got_dotted = hosts_dotted.record_dir("tui").unwrap();
            assert_eq!(
                got_dotted,
                prepared_dotted.join("tui"),
                "trailing-dot recording root must stay verbatim rather than aliasing demo"
            );
            assert_ne!(got_dotted, got_plain);
        }
    }

    fn summary(
        tag: &str,
        trials: usize,
        steps: usize,
        seed: u64,
        prefix_len: usize,
    ) -> LabelSummary {
        LabelSummary {
            tag: tag.to_owned(),
            category: None,
            trials,
            steps,
            percent: 100.0,
            witness: Some(tear_mbt_core::LabelWitness {
                replay_token: format!("tpbt1_{seed}_{prefix_len}"),
                step: Some(0),
                seed,
                run_index: 0,
                prefix_len,
                seed_rank: 0,
            }),
        }
    }

    fn system_report(
        labels: Vec<LabelSummary>,
        coverage: Vec<CoverageOutcome>,
        verdict: Option<CoverageVerdict>,
        message: Option<&str>,
        token: Option<&str>,
    ) -> SystemReport {
        SystemReport {
            runs_executed: 4,
            total_steps: 8,
            total_turns: 4,
            failure: None,
            failures: Vec::new(),
            failed_runs: 0,
            occurrences: Vec::new(),
            masked: BTreeMap::new(),
            masked_issues: BTreeMap::new(),
            last_token: String::new(),
            stopped_early: false,
            stopped_on_failure: false,
            labels,
            labels_dropped: 0,
            labels_dropped_at_least: false,
            coverage,
            coverage_verdict: verdict,
            coverage_message: message.map(str::to_owned),
            coverage_replay_token: token.map(str::to_owned),
            actions: Vec::new(),
            actions_dropped: 0,
            actions_dropped_at_least: false,
            actions_dropped_tags: Default::default(),
        }
    }

    #[test]
    fn explore_and_replay_json_carry_labels_and_cover_without_changing_plain_reports() {
        use tear_protocol::Label;

        let plain = explore_json(
            &system_report(Vec::new(), Vec::new(), None, None, None),
            false,
        );
        for field in ["labels", "labelsDropped", "coverage", "coverageFailure"] {
            assert!(plain.get(field).is_none(), "{field}: {plain}");
        }

        let coverage = vec![CoverageOutcome {
            label: "rare".to_owned(),
            min_percent: 50.0,
            trials: 1,
            percent: 25.0,
            status: CoverageStatus::Insufficient,
        }];
        let failed = explore_json(
            &system_report(
                vec![summary("rare", 1, 2, 7, 1)],
                coverage,
                Some(CoverageVerdict::Fail),
                Some("coverage not met after 4 passing trials: rare in 25.0% of trials, needs 50%"),
                Some("tpbt1_7_1"),
            ),
            false,
        );
        assert_eq!(failed["labels"][0]["tag"], "rare", "{failed}");
        assert_eq!(failed["labels"][0]["witness"]["replayToken"], "tpbt1_7_1");
        assert!(failed.get("labelsDropped").is_none(), "{failed}");
        assert_eq!(failed["coverage"][0]["status"], "insufficient", "{failed}");
        assert_eq!(
            failed["coverageFailure"]["verdict"], "insufficientCoverage",
            "{failed}"
        );
        assert_eq!(failed["coverageFailure"]["replayToken"], "tpbt1_7_1");
        assert!(failed["coverageFailure"]["message"]
            .as_str()
            .unwrap()
            .starts_with("coverage not met after 4 passing trials:"));

        let step = SystemStep {
            index: 0,
            action: json!({ "app": { "kind": "go" } }),
            tag: "app/go".to_owned(),
            route: "app".to_owned(),
            reply: None,
            state: None,
            snapshot: None,
            events: Vec::new(),
            failures: Vec::new(),
            streams: Vec::new(),
            fallbacks: 0,
            turns: 1,
            start_ns: 0,
            now_ns: 1,
            labels: vec![Label::event("step"), Label::in_category("phase", "p")],
        };
        let replay = replay_json(&SystemTrialReport {
            failure: None,
            steps: vec![step],
            export_steps: Vec::new(),
            boot_state: None,
            boot_labels: vec![Label::event("boot")],
            token: "tpbt1_x".to_owned(),
            trace: Vec::new(),
            masked: BTreeMap::new(),
            masked_issues: BTreeMap::new(),
            masked_step: None,
            turns: 1,
        });
        assert!(replay.get("labels").is_none(), "{replay}");
        assert!(replay.get("coverage").is_none(), "{replay}");
        assert_eq!(
            replay["steps"][0]["labels"],
            json!([{ "tag": "step" }, { "tag": "p", "category": "phase" }]),
            "{replay}"
        );
        assert_eq!(replay["bootLabels"], json!([{ "tag": "boot" }]), "{replay}");
    }

    #[test]
    fn merged_system_seeds_keep_seed_order_trials_and_shortest_witness() {
        let first = system_report(
            vec![summary("a", 2, 4, 1, 2)],
            vec![CoverageOutcome {
                label: "a".to_owned(),
                min_percent: 50.0,
                trials: 2,
                percent: 50.0,
                status: CoverageStatus::Met,
            }],
            Some(CoverageVerdict::Pass),
            None,
            None,
        );
        let mut second = system_report(
            vec![summary("a", 1, 1, 2, 1)],
            vec![CoverageOutcome {
                label: "a".to_owned(),
                min_percent: 50.0,
                trials: 1,
                percent: 50.0,
                status: CoverageStatus::Met,
            }],
            Some(CoverageVerdict::Pass),
            None,
            None,
        );
        second.runs_executed = 2;
        second.failed_runs = 0;
        let merged = merge_system_label_reports(&[first, second], false);
        assert_eq!(merged.labels.len(), 1, "{:?}", merged.labels);
        let a = &merged.labels[0];
        assert_eq!((a.trials, a.steps), (3, 5));
        assert_eq!(a.percent, 50.0);
        assert_eq!(
            a.witness.as_ref().unwrap().seed,
            2,
            "the shorter prefix wins regardless of seed"
        );
        assert_eq!(merged.coverage[0].trials, 3);
        assert_eq!(merged.coverage[0].percent, 50.0);
        assert_eq!(merged.verdict, Some(CoverageVerdict::Pass));
    }

    #[test]
    fn zero_seed_sweep_reports_cover_like_a_zero_trial_run() {
        let cover = vec![
            CoverRequirement {
                label: "rare".to_owned(),
                min_percent: 50.0,
            },
            CoverRequirement {
                label: "once".to_owned(),
                min_percent: 0.0,
            },
        ];
        let merged = empty_system_label_report(&cover);
        assert_eq!(merged.labels.len(), 2, "{:?}", merged.labels);
        assert_eq!(merged.labels[0].tag, "once");
        assert_eq!(merged.labels[0].trials, 0);
        assert_eq!(merged.labels[0].percent, 0.0);
        assert_eq!(merged.coverage.len(), 2);
        assert_eq!(merged.coverage[0].label, "rare");
        assert_eq!(merged.coverage[0].trials, 0);
        assert_eq!(merged.coverage[0].status, CoverageStatus::Skipped);
        assert_eq!(merged.coverage[1].label, "once");
        assert_eq!(merged.coverage[1].trials, 0);
        assert_eq!(merged.coverage[1].status, CoverageStatus::Skipped);
        assert_eq!(merged.verdict, None);
        assert_eq!(merged.message, None);
        assert_eq!(merged.token, None);
        let mut out = json!({});
        crate::test_format::insert_label_report_fields(
            &mut out,
            &crate::test_format::LabelReport {
                labels: &merged.labels,
                dropped: merged.dropped,
                dropped_at_least: merged.dropped_at_least,
                coverage: &merged.coverage,
                verdict: merged.verdict,
                message: merged.message.as_deref(),
                token: merged.token.as_deref(),
            },
        );
        assert_eq!(out["labels"][0]["trials"], 0, "{out}");
        assert_eq!(out["coverage"][0]["status"], "skipped", "{out}");
        assert_eq!(out["coverage"][1]["status"], "skipped", "{out}");
        assert!(out.get("coverageFailure").is_none(), "{out}");
    }

    #[test]
    fn merged_system_seeds_all_failing_skip_coverage_and_keep_original_failure() {
        let make_failed_seed = || {
            let mut rep = system_report(
                Vec::new(),
                vec![
                    CoverageOutcome {
                        label: "never".to_owned(),
                        min_percent: 0.0,
                        trials: 0,
                        percent: 0.0,
                        status: CoverageStatus::Skipped,
                    },
                    CoverageOutcome {
                        label: "rare".to_owned(),
                        min_percent: 50.0,
                        trials: 0,
                        percent: 0.0,
                        status: CoverageStatus::Skipped,
                    },
                ],
                None,
                None,
                None,
            );
            rep.runs_executed = 1;
            rep.failed_runs = 1;
            rep
        };
        let merged = merge_system_label_reports(&[make_failed_seed(), make_failed_seed()], false);
        assert_eq!(merged.coverage.len(), 2);
        assert!(merged
            .coverage
            .iter()
            .all(|c| c.status == CoverageStatus::Skipped && c.trials == 0));
        assert_eq!(merged.verdict, None);
        assert_eq!(merged.message, None);
        assert_eq!(merged.token, None);

        let mut out = json!({
            "operation": "test",
            "runs": 2,
            "failedRuns": 2,
            "failure": { "origin": { "verdict": "assert" } },
        });
        crate::test_format::insert_label_report_fields(
            &mut out,
            &crate::test_format::LabelReport {
                labels: &merged.labels,
                dropped: merged.dropped,
                dropped_at_least: merged.dropped_at_least,
                coverage: &merged.coverage,
                verdict: merged.verdict,
                message: merged.message.as_deref(),
                token: merged.token.as_deref(),
            },
        );
        assert_eq!(out["coverage"][0]["status"], "skipped", "{out}");
        assert_eq!(out["coverage"][1]["status"], "skipped", "{out}");
        assert!(out.get("coverageFailure").is_none(), "{out}");
        assert_eq!(
            system_verdict(&SystemMode::Explore, &out, true),
            Verdict::Fail
        );
    }

    #[test]
    fn system_human_early_stop_failure_prints_not_checked_after_failed_block() {
        let sys = SystemFile {
            file: PathBuf::from("app.system.ts"),
            dir: PathBuf::from("."),
            cli: PathBuf::from("cli.ts"),
            decl: decl(vec![json!({ "name": "app", "nodes": ["app"] })]).unwrap(),
            conditions: Vec::new(),
        };
        let failure = json!({
            "origin": { "property": "t", "operator": "assert:boom", "verdict": "assert" },
            "kind": { "kind": "assert", "phase": "check", "message": "boom" },
            "replayToken": "tpbt1_demo",
            "steps": [],
        });
        let early_report = json!({
            "operation": "test",
            "runs": 3,
            "failedRuns": 1,
            "totalSteps": 6,
            "failure": failure,
            "labels": [
                { "tag": "hit", "trials": 2, "steps": 2, "percent": 100.0 },
                { "tag": "rare", "trials": 0, "steps": 0, "percent": 0.0 },
            ],
            "coverage": [
                { "label": "hit", "minPercent": 50.0, "trials": 2, "percent": 100.0, "status": "skipped" },
                { "label": "rare", "minPercent": 50.0, "trials": 0, "percent": 0.0, "status": "skipped" },
            ],
        });

        // Early stop at trial 3 of 100 without --keep-going prints the failed block, then one
        // `coverage: not checked (stopped after trial 3 of 100)` line instead of per-rule lines.
        let early_opts = SystemOpts::parse(SystemMode::Explore, &s(&["--runs", "100"])).unwrap();
        let text = human(&sys, &early_opts, &early_report, Verdict::Fail);
        let failed_pos = text.find("  failed: assert:boom").expect(&text);
        let replay_pos = text.find("  replay: tear test").expect(&text);
        let cov_line = "  coverage: not checked (stopped after trial 3 of 100)";
        let cov_pos = text.find(cov_line).expect(&text);
        assert!(
            failed_pos < replay_pos && replay_pos < cov_pos,
            "coverage line must follow the failed block:\n{text}"
        );
        assert!(!text.contains("coverage: FAIL"), "{text}");
        assert!(!text.contains("coverage: PASS"), "{text}");
        assert!(!text.contains("coverage: skipped"), "{text}");
        assert!(!text.contains("coverage not met"), "{text}");
        assert_eq!(
            system_verdict(&SystemMode::Explore, &early_report, true),
            Verdict::Fail
        );

        // With --keep-going, per-rule coverage still prints as before.
        let full_fail_report = json!({
            "operation": "test",
            "runs": 3,
            "failedRuns": 1,
            "totalSteps": 6,
            "failure": early_report["failure"],
            "labels": early_report["labels"],
            "coverage": [
                { "label": "hit", "minPercent": 50.0, "trials": 2, "percent": 100.0, "status": "met" },
                { "label": "rare", "minPercent": 50.0, "trials": 0, "percent": 0.0, "status": "insufficient" },
            ],
            "coverageFailure": {
                "verdict": "insufficientCoverage",
                "message": "coverage not met after 2 passing trials: rare in 0.0% of trials, needs 50% (never hit)",
            },
        });
        let keep_opts =
            SystemOpts::parse(SystemMode::Explore, &s(&["--runs", "100", "--keep-going"])).unwrap();
        let kept = human(&sys, &keep_opts, &full_fail_report, Verdict::Fail);
        assert!(kept.contains("coverage: PASS hit"), "{kept}");
        assert!(kept.contains("coverage: FAIL rare"), "{kept}");
        assert!(!kept.contains("coverage: not checked"), "{kept}");

        // When every trial ran (3 of 3), coverage works as before.
        let full_opts = SystemOpts::parse(SystemMode::Explore, &s(&["--runs", "3"])).unwrap();
        let full = human(&sys, &full_opts, &full_fail_report, Verdict::Fail);
        assert!(full.contains("coverage: PASS hit"), "{full}");
        assert!(full.contains("coverage: FAIL rare"), "{full}");
        assert!(!full.contains("coverage: not checked"), "{full}");

        // When --runs 1 fails on trial 1 of 1 (0 passing trials, every trial ran), #486's
        // `coverage: skipped (no passing trials)` stays intact.
        let one_fail_report = json!({
            "operation": "test",
            "runs": 1,
            "failedRuns": 1,
            "totalSteps": 1,
            "failure": early_report["failure"],
            "labels": [{ "tag": "rare", "trials": 0, "steps": 0, "percent": 0.0 }],
            "coverage": [
                { "label": "rare", "minPercent": 50.0, "trials": 0, "percent": 0.0, "status": "skipped" },
            ],
        });
        let one_opts = SystemOpts::parse(SystemMode::Explore, &s(&["--runs", "1"])).unwrap();
        let one = human(&sys, &one_opts, &one_fail_report, Verdict::Fail);
        assert!(
            one.contains("coverage: skipped (no passing trials)"),
            "{one}"
        );
        assert!(!one.contains("coverage: not checked"), "{one}");

        // Time-budget early stop without failure still shows per-rule coverage.
        let time_report = json!({
            "operation": "test",
            "runs": 3,
            "failedRuns": 0,
            "totalSteps": 6,
            "failure": null,
            "timeBudgetReached": true,
            "labels": early_report["labels"],
            "coverage": full_fail_report["coverage"],
            "coverageFailure": full_fail_report["coverageFailure"],
        });
        let time_text = human(&sys, &early_opts, &time_report, Verdict::Fail);
        assert!(time_text.contains("coverage: FAIL rare"), "{time_text}");
        assert!(!time_text.contains("coverage: not checked"), "{time_text}");

        // Multi-seed sweep where seed 1 stopped early on failure (3 of 10) and seed 2 ran all 10:
        // total 13 of 20.
        let multi_opts = SystemOpts::parse(
            SystemMode::Explore,
            &s(&["--seeds", "1..2", "--runs", "10"]),
        )
        .unwrap();
        let multi_report = json!({
            "operation": "test",
            "runs": 13,
            "failedRuns": 1,
            "totalSteps": 26,
            "failure": early_report["failure"],
            "seeds": [
                { "seed": 1, "runs": 3, "totalSteps": 6, "failure": early_report["failure"] },
                { "seed": 2, "runs": 10, "totalSteps": 20, "failure": null },
            ],
            "labels": early_report["labels"],
            "coverage": early_report["coverage"],
        });
        let multi = human(&sys, &multi_opts, &multi_report, Verdict::Fail);
        let multi_failed = multi.find("  failed: assert:boom").expect(&multi);
        let multi_cov = multi
            .find("  coverage: not checked (stopped after trial 13 of 20)")
            .expect(&multi);
        assert!(multi_failed < multi_cov, "{multi}");
        assert!(!multi.contains("coverage: FAIL"), "{multi}");
        assert!(!multi.contains("coverage: skipped"), "{multi}");

        // Multi-seed sweep where seed 1 ran all 10 of 10 (failing on trial 10) and seed 2 hit
        // time budget without failing: NOT a failure early-stop, so per-rule coverage prints.
        let multi_time_report = json!({
            "operation": "test",
            "runs": 13,
            "failedRuns": 1,
            "totalSteps": 26,
            "failure": early_report["failure"],
            "timeBudgetReached": true,
            "seeds": [
                { "seed": 1, "runs": 10, "totalSteps": 20, "failure": early_report["failure"] },
                { "seed": 2, "runs": 3, "totalSteps": 6, "failure": null, "timeBudgetReached": true },
            ],
            "labels": early_report["labels"],
            "coverage": full_fail_report["coverage"],
            "coverageFailure": full_fail_report["coverageFailure"],
        });
        let multi_time = human(&sys, &multi_opts, &multi_time_report, Verdict::Fail);
        assert!(multi_time.contains("coverage: FAIL rare"), "{multi_time}");
        assert!(
            !multi_time.contains("coverage: not checked"),
            "{multi_time}"
        );

        // Merging system seeds with stopped_on_failure=true marks all cover outcomes skipped and
        // leaves verdict/message unset even when passing trials exist.
        let mut s1 = system_report(
            vec![summary("hit", 2, 2, 1, 1)],
            vec![
                CoverageOutcome {
                    label: "hit".to_owned(),
                    min_percent: 50.0,
                    trials: 2,
                    percent: 100.0,
                    status: CoverageStatus::Skipped,
                },
                CoverageOutcome {
                    label: "rare".to_owned(),
                    min_percent: 50.0,
                    trials: 0,
                    percent: 0.0,
                    status: CoverageStatus::Skipped,
                },
            ],
            None,
            None,
            None,
        );
        s1.runs_executed = 3;
        s1.failed_runs = 1;
        s1.stopped_on_failure = true;
        let mut s2 = system_report(
            vec![summary("hit", 10, 10, 2, 1)],
            vec![
                CoverageOutcome {
                    label: "hit".to_owned(),
                    min_percent: 50.0,
                    trials: 10,
                    percent: 100.0,
                    status: CoverageStatus::Met,
                },
                CoverageOutcome {
                    label: "rare".to_owned(),
                    min_percent: 50.0,
                    trials: 0,
                    percent: 0.0,
                    status: CoverageStatus::Insufficient,
                },
            ],
            Some(CoverageVerdict::Fail),
            Some("coverage not met"),
            None,
        );
        s2.runs_executed = 10;
        let merged_early = merge_system_label_reports(&[s1, s2], true);
        assert!(merged_early
            .coverage
            .iter()
            .all(|c| c.status == CoverageStatus::Skipped));
        assert_eq!(merged_early.coverage[0].trials, 12);
        assert_eq!(merged_early.verdict, None);
        assert!(merged_early.message.is_none());
        assert!(merged_early.token.is_none());
    }

    #[test]
    fn system_step_lines_shows_each_unanswered_event_under_its_step() {
        let step = json!({
            "tag": "client/go",
            "action": { "client": "go" },
            "events": [
                { "node": "do:Room/a", "name": "instantiated", "tNs": "1" },
                { "node": "do:Room/a", "name": "webSocketClose.unanswered", "tNs": "1", "data": "client#1 waits" },
                { "node": "do:Room/b", "name": "webSocketClose.unanswered", "tNs": "1", "data": "client#2 waits" },
                { "node": "app", "name": "job.unanswered", "tNs": "1", "data": null },
            ],
        });
        assert_eq!(
            system_step_lines(&step)[1..],
            s(&[
                "       event: webSocketClose.unanswered on do:Room/a: \"client#1 waits\"",
                "       event: webSocketClose.unanswered on do:Room/b: \"client#2 waits\"",
                "       event: job.unanswered on app",
            ])
        );
    }

    #[test]
    fn system_step_lines_shows_labels_under_their_step() {
        let step = json!({
            "tag": "app/go",
            "action": { "app": { "kind": "go" } },
            "labels": [{ "tag": "step" }, { "tag": "p", "category": "phase" }],
        });
        let lines = system_step_lines(&step);
        assert_eq!(
            lines,
            s(&[
                "    app/go {\"app\":{\"kind\":\"go\"}}",
                "       labels: step, phase/p",
            ])
        );
        let plain = json!({ "tag": "app/go", "action": { "app": { "kind": "go" } } });
        assert_eq!(system_step_lines(&plain).len(), 1);
    }

    #[test]
    fn a_no_quiet_failure_says_how_long_it_ran_what_repeated_and_what_is_stuck() {
        let head = |last: Value, stuck: Value| {
            let kind = json!({ "kind": "noQuiet", "step": 0, "turns": 10_001, "last": last, "stuck": stuck });
            failure_head(&json!({ "identity": "no-quiet", "kind": kind }))[1..].to_vec()
        };
        let twenty = json!(vec!["timers@do:Subscription/ann"; 20]);
        let due =
            json!([{ "node": "do:Subscription/ann", "due_ns": 1_767_225_600_100_000_000u64 }]);
        let shown = [
            "    still busy after 10001 turns; the last 20:",
            "    timers@do:Subscription/ann ×20",
            "    do:Subscription/ann keeps setting its alarm for 2026-01-01T00:00:00.100Z, which has already passed",
        ];
        assert_eq!(head(twenty.clone(), due), shown);
        // An alarm that moves forward isn't stuck, so nothing is said about it.
        assert_eq!(head(twenty, Value::Null), shown[..2]);
        // Several nodes keeping each other busy: each turn, in order.
        assert_eq!(
            head(
                json!(["timers@a", "timers@a", "a>b", "timers@a"]),
                Value::Null
            ),
            [
                "    still busy after 10001 turns; the last 4:",
                "    timers@a ×2",
                "    a>b",
                "    timers@a",
            ]
        );
    }

    #[test]
    fn a_no_quiet_failure_a_host_reports_shows_only_its_message() {
        let kind = json!({ "kind": "noQuiet", "step": 0, "turns": 3, "last": ["app: didn't go quiet within 1000 rounds"] });
        assert_eq!(
            failure_head(&json!({ "identity": "no-quiet", "kind": kind }))[1..],
            ["    app: didn't go quiet within 1000 rounds"]
        );
    }

    #[test]
    fn iso_ms_prints_what_to_iso_string_does() {
        for (ms, iso) in [
            (0, "1970-01-01T00:00:00.000Z"),
            (951_782_400_000, "2000-02-29T00:00:00.000Z"),
            (1_767_225_599_999, "2025-12-31T23:59:59.999Z"),
            (1_767_225_600_100, "2026-01-01T00:00:00.100Z"),
            (4_107_542_400_000, "2100-03-01T00:00:00.000Z"),
        ] {
            assert_eq!(iso_ms(ms * 1_000_000), iso);
        }
    }

    #[test]
    fn system_verdict_fails_on_cover_and_bounds_zero_run_explores() {
        let failed = json!({
            "operation": "test", "runs": 5, "failure": null,
            "coverageFailure": { "verdict": "insufficientCoverage" },
        });
        assert_eq!(
            system_verdict(&SystemMode::Explore, &failed, true),
            Verdict::Fail
        );
        // A zero-run explore stays bounded even when cover was declared.
        let zero = json!({
            "operation": "test", "runs": 0, "failure": null,
            "coverage": [{ "status": "skipped" }],
        });
        assert_eq!(
            system_verdict(&SystemMode::Explore, &zero, true),
            Verdict::Unknown
        );
        // A trial failure wins over cover; replay stays pass.
        let mut both = failed.clone();
        both["failure"] = json!({ "kind": { "kind": "assert" } });
        assert_eq!(
            system_verdict(&SystemMode::Explore, &both, true),
            Verdict::Fail
        );
        let replay = json!({
            "operation": "replay",
            "coverageFailure": { "verdict": "insufficientCoverage" },
        });
        assert_eq!(
            system_verdict(&SystemMode::Replay("t".into()), &replay, true),
            Verdict::Pass
        );
    }

    #[test]
    fn system_verdict_fails_first_then_bounds_zero_run_explores_and_passing_shrinks() {
        let explore_zero = json!({ "operation": "test", "runs": 0, "failure": null });
        assert_eq!(
            system_verdict(&SystemMode::Explore, &explore_zero, true),
            Verdict::Unknown
        );
        // A boot-only trial executed a run (with no steps), so it still passes.
        let explore_boot_only = json!({
            "operation": "test", "runs": 1, "totalSteps": 0, "failure": null,
        });
        assert_eq!(
            system_verdict(&SystemMode::Explore, &explore_boot_only, true),
            Verdict::Pass
        );
        let explore_some = json!({ "operation": "test", "runs": 3, "failure": null });
        assert_eq!(
            system_verdict(&SystemMode::Explore, &explore_some, true),
            Verdict::Pass
        );
        // No runs field at all: the exploring check needs a present runs value.
        let explore_without_runs = json!({ "operation": "test", "failure": null });
        assert_eq!(
            system_verdict(&SystemMode::Explore, &explore_without_runs, true),
            Verdict::Pass
        );

        let shrink_passing = json!({ "operation": "shrink", "failure": null });
        assert_eq!(
            system_verdict(&SystemMode::Shrink("t".into()), &shrink_passing, true),
            Verdict::Unknown
        );
        // A shrunk failure is a failure first, never bounded.
        let shrink_failure = json!({ "operation": "shrink", "failure": { "kind": "x" } });
        assert_eq!(
            system_verdict(&SystemMode::Shrink("t".into()), &shrink_failure, true),
            Verdict::Fail
        );

        // Replay reports carry no runs field and stay pass untouched; the typed
        // mode, not a stray runs value, gates the exploring check.
        let replay_passing = json!({ "operation": "replay", "failure": null });
        assert_eq!(
            system_verdict(&SystemMode::Replay("t".into()), &replay_passing, true),
            Verdict::Pass
        );
        let replay_with_zero_runs = json!({ "operation": "replay", "runs": 0, "failure": null });
        assert_eq!(
            system_verdict(
                &SystemMode::Replay("t".into()),
                &replay_with_zero_runs,
                true
            ),
            Verdict::Pass
        );
        let replay_failure = json!({ "operation": "replay", "failure": { "kind": "x" } });
        assert_eq!(
            system_verdict(&SystemMode::Replay("t".into()), &replay_failure, true),
            Verdict::Fail
        );

        // Fail takes precedence over bounded in every mode.
        let explore_zero_failure = json!({ "runs": 0, "failure": { "kind": "x" } });
        assert_eq!(
            system_verdict(&SystemMode::Explore, &explore_zero_failure, true),
            Verdict::Fail
        );
        assert_eq!(
            system_verdict(&SystemMode::Explore, &explore_some, false),
            Verdict::Fail
        );
        assert_eq!(
            system_verdict(&SystemMode::Shrink("t".into()), &shrink_passing, false),
            Verdict::Fail
        );
    }

    fn dummy_system_file() -> SystemFile {
        SystemFile {
            file: PathBuf::from("chat.system.ts"),
            dir: PathBuf::from("."),
            cli: PathBuf::from("cli.ts"),
            decl: Declaration {
                test: TestInfo {
                    id: "chat".to_owned(),
                    hosts: vec!["a".to_owned(), "b".to_owned()],
                    ..TestInfo::default()
                },
                hosts: Vec::new(),
                services: Vec::new(),
                links: BTreeMap::new(),
                component: None,
                horizon_ms: 1000,
                epoch_ns: "0".to_owned(),
            },
            conditions: Vec::new(),
        }
    }

    fn sys_failure(seed: u64, operator: &str, steps: usize, token: &str) -> Value {
        let step_values: Vec<Value> = (0..steps)
            .map(|i| json!({ "tag": "a/send", "action": { "a": { "n": i } } }))
            .collect();
        json!({
            "origin": { "property": "chat", "operator": operator, "verdict": "assert" },
            "kind": { "kind": "assert", "phase": "check", "message": format!("boom {operator}") },
            "runIndex": 0,
            "seed": seed,
            "replayToken": token,
            "unshrunkSteps": steps,
            "shrinkTrials": 0,
            "steps": step_values,
        })
    }

    #[test]
    fn human_groups_identical_system_failures_across_seeds_showing_shortest_repro() {
        let sys = dummy_system_file();
        let opts = SystemOpts::parse(SystemMode::Explore, &s(&["--seeds", "1..5"])).unwrap();
        let f1 = sys_failure(1, "assert:order", 4, "tpbt1_s1");
        let f2 = sys_failure(2, "assert:order", 3, "tpbt1_s2");
        let f3 = sys_failure(3, "assert:order", 1, "tpbt1_s3");
        let f4 = sys_failure(4, "assert:order", 1, "tpbt1_s4");
        let f5 = sys_failure(5, "assert:order", 2, "tpbt1_s5");
        let report = json!({
            "operation": "test",
            "runs": 5,
            "failedRuns": 5,
            "totalSteps": 11,
            "masked": false,
            "maskedBugs": {},
            "maskedIssues": {},
            "failure": f1,
            "seeds": [
                { "seed": 1, "runs": 1, "totalSteps": 4, "failure": f1 },
                { "seed": 2, "runs": 1, "totalSteps": 3, "failure": f2 },
                { "seed": 3, "runs": 1, "totalSteps": 1, "failure": f3 },
                { "seed": 4, "runs": 1, "totalSteps": 1, "failure": f4 },
                { "seed": 5, "runs": 1, "totalSteps": 2, "failure": f5 },
            ],
        });

        let out = human(&sys, &opts, &report, Verdict::Fail);
        assert!(
            out.contains("failed: assert:order (assert) — seeds 1–5 (5 of 5)"),
            "{out}"
        );
        assert_eq!(out.matches("  failed: ").count(), 1, "{out}");
        assert_eq!(out.matches("  replay: ").count(), 1, "{out}");
        assert!(out.contains("--replay tpbt1_s3"), "{out}");
        assert!(!out.contains("tpbt1_s1"), "{out}");
        assert!(!out.contains("tpbt1_s4"), "{out}");
        assert!(!out.contains("seed 1: FAIL"), "{out}");
        assert_eq!(out.matches("    a/send ").count(), 1, "{out}");
        assert_eq!(report["seeds"].as_array().unwrap().len(), 5);
    }

    #[test]
    fn human_keeps_distinct_system_failure_identities_separate_and_notes_passing_seeds() {
        let sys = dummy_system_file();
        let opts = SystemOpts::parse(SystemMode::Explore, &s(&["--seeds", "1..5"])).unwrap();
        let f1 = sys_failure(1, "assert:order", 3, "tpbt1_a1");
        let f2 = sys_failure(2, "assert:order", 1, "tpbt1_a2");
        let f4 = sys_failure(4, "assert:dup", 2, "tpbt1_b4");
        let report = json!({
            "operation": "test",
            "runs": 7,
            "failedRuns": 3,
            "totalSteps": 18,
            "masked": false,
            "maskedBugs": {},
            "maskedIssues": {},
            "failure": f1,
            "seeds": [
                { "seed": 1, "runs": 1, "totalSteps": 3, "failure": f1 },
                { "seed": 2, "runs": 1, "totalSteps": 1, "failure": f2 },
                { "seed": 3, "runs": 2, "totalSteps": 6, "failure": null },
                { "seed": 4, "runs": 1, "totalSteps": 2, "failure": f4 },
                { "seed": 5, "runs": 2, "totalSteps": 6, "failure": null },
            ],
        });

        let out = human(&sys, &opts, &report, Verdict::Fail);
        let pos_a = out
            .find("failed: assert:order (assert) — seeds 1–2 (2 of 5)")
            .unwrap_or_else(|| panic!("missing group A:\n{out}"));
        let pos_b = out
            .find("failed: assert:dup (assert) — seed 4 (1 of 5)")
            .unwrap_or_else(|| panic!("missing group B:\n{out}"));
        assert!(pos_a < pos_b, "{out}");
        assert_eq!(out.matches("  replay: ").count(), 2, "{out}");
        assert!(out.contains("--replay tpbt1_a2"), "{out}");
        assert!(!out.contains("tpbt1_a1"), "{out}");
        assert!(out.contains("--replay tpbt1_b4"), "{out}");
        assert!(out.contains("  passed: seeds 3, 5 (2 of 5)"), "{out}");
        assert!(!out.contains("seed 1: FAIL"), "{out}");
        assert!(!out.contains("seed 3: pass"), "{out}");
    }

    #[test]
    fn human_groups_system_keep_going_failures_across_seeds() {
        let sys = dummy_system_file();
        let opts = SystemOpts::parse(
            SystemMode::Explore,
            &s(&["--seeds", "1..3", "--keep-going"]),
        )
        .unwrap();
        let f1a = sys_failure(1, "assert:order", 3, "tpbt1_a1");
        let f1b = sys_failure(1, "assert:dup", 2, "tpbt1_b1");
        let f2a = sys_failure(2, "assert:order", 1, "tpbt1_a2");
        let f3b = sys_failure(3, "assert:dup", 1, "tpbt1_b3");
        let report = json!({
            "operation": "test",
            "runs": 6,
            "failedRuns": 4,
            "totalSteps": 10,
            "masked": false,
            "maskedBugs": {},
            "maskedIssues": {},
            "failure": f1a,
            "seeds": [
                { "seed": 1, "runs": 2, "totalSteps": 5, "keepGoing": true, "failure": f1a, "failures": [f1a, f1b] },
                { "seed": 2, "runs": 2, "totalSteps": 2, "keepGoing": true, "failure": f2a, "failures": [f2a] },
                { "seed": 3, "runs": 2, "totalSteps": 3, "keepGoing": true, "failure": f3b, "failures": [f3b] },
            ],
        });

        let out = human(&sys, &opts, &report, Verdict::Fail);
        assert!(
            out.contains("failed: assert:order (assert) — seeds 1–2 (2 of 3)"),
            "{out}"
        );
        assert!(
            out.contains("failed: assert:dup (assert) — seeds 1, 3 (2 of 3)"),
            "{out}"
        );
        assert!(out.contains("--replay tpbt1_a2"), "{out}");
        assert!(out.contains("--replay tpbt1_b3"), "{out}");
        assert_eq!(out.matches("  replay: ").count(), 2, "{out}");
    }

    #[test]
    fn human_keeps_per_seed_lines_when_all_system_seeds_pass() {
        let sys = dummy_system_file();
        let opts = SystemOpts::parse(SystemMode::Explore, &s(&["--seeds", "1..2"])).unwrap();
        let report = json!({
            "operation": "test",
            "runs": 4,
            "failedRuns": 0,
            "totalSteps": 12,
            "masked": false,
            "maskedBugs": {},
            "maskedIssues": {},
            "failure": null,
            "seeds": [
                { "seed": 1, "runs": 2, "totalSteps": 6, "failure": null },
                { "seed": 2, "runs": 2, "totalSteps": 6, "failure": null },
            ],
        });

        let out = human(&sys, &opts, &report, Verdict::Pass);
        assert!(out.contains("  seed 1: pass (2 runs, 6 steps)"), "{out}");
        assert!(out.contains("  seed 2: pass (2 runs, 6 steps)"), "{out}");
    }

    #[test]
    fn human_does_not_merge_system_failures_without_origin() {
        let sys = dummy_system_file();
        let opts = SystemOpts::parse(SystemMode::Explore, &s(&["--seeds", "1..2"])).unwrap();
        let f1 = json!({
            "origin": null,
            "kind": { "kind": "assert", "phase": "check", "message": "first failure" },
            "replayToken": "tpbt1_first",
            "steps": [{ "tag": "a/send", "action": { "a": 1 } }],
        });
        let f2 = json!({
            "origin": null,
            "kind": { "kind": "assert", "phase": "reply", "message": "second failure" },
            "replayToken": "tpbt1_second",
            "steps": [{ "tag": "a/send", "action": { "a": 2 } }],
        });
        let report = json!({
            "operation": "test",
            "runs": 2,
            "failedRuns": 2,
            "totalSteps": 2,
            "masked": false,
            "maskedBugs": {},
            "maskedIssues": {},
            "failure": f1,
            "seeds": [
                { "seed": 1, "runs": 1, "totalSteps": 1, "failure": f1 },
                { "seed": 2, "runs": 1, "totalSteps": 1, "failure": f2 },
            ],
        });

        let out = human(&sys, &opts, &report, Verdict::Fail);
        assert_eq!(out.matches("  failed: ").count(), 2, "{out}");
        assert_eq!(out.matches("  replay: ").count(), 2, "{out}");
        assert!(out.contains("seed 1 (1 of 2)"), "{out}");
        assert!(out.contains("seed 2 (1 of 2)"), "{out}");
        assert!(out.contains("--replay tpbt1_first"), "{out}");
        assert!(out.contains("--replay tpbt1_second"), "{out}");
        assert!(out.contains("first failure"), "{out}");
        assert!(out.contains("second failure"), "{out}");
    }

    #[test]
    fn human_grouped_system_seeds_and_early_stop_coverage_prints_not_checked_after_grouped_failures(
    ) {
        let sys = dummy_system_file();
        let opts = SystemOpts::parse(
            SystemMode::Explore,
            &s(&["--seeds", "1..3", "--runs", "10"]),
        )
        .unwrap();
        let f1 = sys_failure(1, "assert:order", 4, "tpbt1_s1");
        let f2 = sys_failure(2, "assert:order", 1, "tpbt1_s2");
        let report = json!({
            "operation": "test",
            "runs": 15,
            "failedRuns": 2,
            "totalSteps": 30,
            "masked": false,
            "maskedBugs": {},
            "maskedIssues": {},
            "failure": f1,
            "seeds": [
                { "seed": 1, "runs": 3, "totalSteps": 6, "failure": f1 },
                { "seed": 2, "runs": 2, "totalSteps": 4, "failure": f2 },
                { "seed": 3, "runs": 10, "totalSteps": 20, "failure": null },
            ],
            "labels": [
                { "tag": "hit", "trials": 13, "steps": 13, "percent": 100.0 },
                { "tag": "rare", "trials": 0, "steps": 0, "percent": 0.0 },
            ],
            "coverage": [
                { "label": "hit", "minPercent": 50.0, "trials": 13, "percent": 100.0, "status": "skipped" },
                { "label": "rare", "minPercent": 50.0, "trials": 0, "percent": 0.0, "status": "skipped" },
            ],
        });

        let out = human(&sys, &opts, &report, Verdict::Fail);
        let failed_pos = out
            .find("  failed: assert:order (assert) \u{2014} seeds 1\u{2013}2 (2 of 3)")
            .expect(&out);
        let replay_pos = out.find("  replay: tear test").expect(&out);
        let passed_pos = out.find("  passed: seed 3 (1 of 3)").expect(&out);
        let cov_pos = out
            .find("  coverage: not checked (stopped after trial 15 of 30)")
            .expect(&out);
        assert!(
            failed_pos < replay_pos && replay_pos < passed_pos && passed_pos < cov_pos,
            "coverage line must follow grouped failure blocks:\n{out}"
        );
        assert!(out.contains("--replay tpbt1_s2"), "{out}");
        assert!(!out.contains("tpbt1_s1"), "{out}");
        assert!(!out.contains("coverage: FAIL"), "{out}");
        assert!(!out.contains("coverage: skipped"), "{out}");
        assert!(!out.contains("seed 1: FAIL"), "{out}");
        // --json keeps per-seed entries unchanged.
        let json_seeds = report["seeds"].as_array().expect("seeds array");
        assert_eq!(json_seeds.len(), 3);
        assert_eq!(json_seeds[0]["failure"]["replayToken"], "tpbt1_s1");
        assert_eq!(json_seeds[1]["failure"]["replayToken"], "tpbt1_s2");
        assert!(json_seeds[2]["failure"].is_null());
    }
}
