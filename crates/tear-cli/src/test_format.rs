//! Human-readable and JSON reports of `tear test` runs: batches, replays and shrinks.

use crate::output::{badge, badge_with_masked, Outcome, Verdict};
use serde_json::{json, Value};
use tear_mbt_core::guided::{GuidedFailure, GuidedFailureKind, GuidedStep, StepFailure};
use tear_mbt_core::test::{action_label, Label};
use tear_mbt_core::MAX_PCT_DEPTH;
use tear_mbt_core::{ActionSummary, CoverageOutcome, CoverageVerdict, LabelSummary};
use tear_run::test::{BatchReport, ReplayReport};

/// The JSON for collected labels, with categories omitted when they are `events`.
pub fn labels_json(labels: &[LabelSummary]) -> Value {
    serde_json::to_value(labels).unwrap_or(Value::Null)
}

/// The JSON for declared cover outcomes, in declaration order.
pub fn coverage_json(coverage: &[CoverageOutcome]) -> Value {
    serde_json::to_value(coverage).unwrap_or(Value::Null)
}

/// The JSON for action offered/chosen totals, sorted by tag.
pub fn actions_json(actions: &[ActionSummary]) -> Value {
    serde_json::to_value(actions).unwrap_or(Value::Null)
}

/// Adds explore action totals to a report, with drops only when some tags exceeded the cap.
pub fn insert_action_report_fields(
    out: &mut Value,
    actions: &[ActionSummary],
    dropped: usize,
    dropped_at_least: bool,
) {
    out["actions"] = actions_json(actions);
    if dropped > 0 {
        out["actionsDropped"] = json!(dropped);
        if dropped_at_least {
            out["actionsDroppedAtLeast"] = json!(true);
        }
    }
}

/// The short human line naming offered actions that were never chosen.
pub fn actions_never_chosen_line(actions: &Value) -> Option<String> {
    let actions = actions.as_array()?;
    let never: Vec<String> = actions
        .iter()
        .filter(|a| {
            a["offered"].as_u64().unwrap_or(0) > 0 && a["chosen"].as_u64().unwrap_or(0) == 0
        })
        .map(|a| {
            format!(
                "{} (offered {} steps)",
                a["tag"].as_str().unwrap_or("?"),
                a["offered"].as_u64().unwrap_or(0)
            )
        })
        .collect();
    (!never.is_empty()).then(|| format!("  actions never chosen: {}", never.join(", ")))
}

/// The dropped label count, always a number. When the hashed set filled the count is a lower
/// bound; callers add `labelsDroppedAtLeast: true` alongside it.
pub fn labels_dropped_json(n: usize, _at_least: bool) -> Value {
    json!(n)
}

/// The verdict word of a cover failure, as the JSON reports it.
pub fn coverage_verdict_name(verdict: CoverageVerdict) -> &'static str {
    match verdict {
        CoverageVerdict::Pass => "pass",
        CoverageVerdict::Fail => "insufficientCoverage",
    }
}

/// The `coverageFailure` JSON object, for a failed cover verdict.
pub fn coverage_failure_json(
    verdict: Option<CoverageVerdict>,
    message: Option<&str>,
    token: Option<&str>,
) -> Option<Value> {
    let verdict = match verdict? {
        CoverageVerdict::Pass => return None,
        v @ CoverageVerdict::Fail => v,
    };
    let mut out = serde_json::Map::new();
    out.insert("verdict".to_owned(), json!(coverage_verdict_name(verdict)));
    out.insert("message".to_owned(), json!(message.unwrap_or_default()));
    if let Some(token) = token {
        out.insert("replayToken".to_owned(), json!(token));
    }
    Some(Value::Object(out))
}

/// One report's label and cover fields, as the JSON and human summaries keep them.
pub struct LabelReport<'a> {
    pub labels: &'a [LabelSummary],
    pub dropped: usize,
    pub dropped_at_least: bool,
    pub coverage: &'a [CoverageOutcome],
    pub verdict: Option<CoverageVerdict>,
    pub message: Option<&'a str>,
    pub token: Option<&'a str>,
}

/// Adds the label and cover fields to a report, only when labels were collected or cover was
/// declared. Reports without either stay byte-identical to before the feature.
pub fn insert_label_report_fields(out: &mut Value, report: &LabelReport<'_>) {
    if report.labels.is_empty()
        && report.dropped == 0
        && report.coverage.is_empty()
        && report.verdict.is_none()
    {
        return;
    }
    out["labels"] = labels_json(report.labels);
    if report.dropped > 0 {
        out["labelsDropped"] = labels_dropped_json(report.dropped, report.dropped_at_least);
        if report.dropped_at_least {
            out["labelsDroppedAtLeast"] = json!(true);
        }
    }
    if !report.coverage.is_empty() {
        out["coverage"] = coverage_json(report.coverage);
    }
    if let Some(failure) = coverage_failure_json(report.verdict, report.message, report.token) {
        out["coverageFailure"] = failure;
    }
}

fn display_label(label: &Value) -> String {
    let tag = label["tag"].as_str().unwrap_or("?");
    match label["category"].as_str() {
        Some(category) => format!("{category}/{tag}"),
        None => tag.to_owned(),
    }
}

/// One label's short name: `category/tag`, or just the tag in the default `events` category.
fn display_label_name(tag: &str, category: Option<&str>) -> String {
    match category.filter(|c| *c != "events") {
        Some(category) => format!("{category}/{tag}"),
        None => tag.to_owned(),
    }
}

fn label_names(labels: impl Iterator<Item = (String, Option<String>)>) -> String {
    labels
        .map(|(tag, category)| display_label_name(&tag, category.as_deref()))
        .collect::<Vec<_>>()
        .join(", ")
}

/// One step's labels in short form, or None when the step collected none.
fn step_labels_line(labels: &[Label]) -> Option<String> {
    (!labels.is_empty()).then(|| {
        format!(
            "       labels: {}",
            label_names(labels.iter().map(|l| (l.tag.clone(), l.category.clone())))
        )
    })
}

/// One replay's boot labels in short form, or None when boot collected none.
fn boot_labels_line(labels: &[Label]) -> Option<String> {
    (!labels.is_empty()).then(|| {
        format!(
            "  boot labels: {}",
            label_names(labels.iter().map(|l| (l.tag.clone(), l.category.clone())))
        )
    })
}

/// A JSON label array (a step's or boot's) in short form, or None when it is absent or empty.
pub fn json_label_names(labels: &Value) -> Option<String> {
    let labels = labels.as_array().filter(|a| !a.is_empty())?;
    Some(
        labels
            .iter()
            .map(|label| {
                display_label_name(
                    label["tag"].as_str().unwrap_or("?"),
                    label["category"].as_str(),
                )
            })
            .collect::<Vec<_>>()
            .join(", "),
    )
}

fn display_percent(v: f64) -> String {
    format!("{v:.1}")
}

fn display_min_percent(v: f64) -> String {
    if v.fract() == 0.0 {
        format!("{v:.0}")
    } else {
        format!("{v}")
    }
}

/// The human summary of collected labels: a table of passing-trial counts, steps and the
/// 1-based witness step with its replay command.
pub fn label_summary_lines(
    labels: &Value,
    passing: usize,
    witness_command: impl Fn(&str) -> String,
) -> Vec<String> {
    let Some(labels) = labels.as_array().filter(|a| !a.is_empty()) else {
        return Vec::new();
    };
    let mut lines = vec![format!("  labels ({passing} passing trials):")];
    for label in labels {
        let name = display_label(label);
        let trials = label["trials"].as_u64().unwrap_or(0);
        let percent = label["percent"].as_f64().unwrap_or(0.0);
        let steps = label["steps"].as_u64().unwrap_or(0);
        let mut line = format!(
            "    {name}   {trials} trials ({}%), {steps} steps",
            display_percent(percent)
        );
        if let Some(witness) = label.get("witness").filter(|w| w.is_object()) {
            if let Some(token) = witness["replayToken"].as_str() {
                line.push_str(&format!("   witness: {}", witness_command(token)));
                if let Some(step) = witness.get("step").and_then(Value::as_u64) {
                    line.push_str(&format!(" (step {})", step + 1));
                }
            }
        }
        lines.push(line);
    }
    lines
}

/// The single human summary line for declared cover requirements when a batch stopped early at
/// its first failure without `--keep-going`.
pub fn coverage_not_checked_line(executed: usize, planned: usize) -> String {
    format!("  coverage: not checked (stopped after trial {executed} of {planned})")
}

/// The human summary of declared cover requirements.
pub fn coverage_summary_lines(coverage: &Value) -> Vec<String> {
    let Some(coverage) = coverage.as_array() else {
        return Vec::new();
    };
    if coverage.is_empty() {
        return Vec::new();
    }
    if coverage
        .iter()
        .all(|entry| entry["status"].as_str() == Some("skipped"))
    {
        return vec!["  coverage: skipped (no passing trials)".to_owned()];
    }
    coverage
        .iter()
        .map(|entry| {
            let label = entry["label"].as_str().unwrap_or("?");
            let percent = entry["percent"].as_f64().unwrap_or(0.0);
            let min = entry["minPercent"].as_f64().unwrap_or(0.0);
            let status = entry["status"].as_str().unwrap_or("insufficient");
            if status == "skipped" {
                return format!("  coverage: skipped {label} (no passing trials)");
            }
            if status != "met" && min == 0.0 {
                return format!("  coverage: FAIL {label} never hit (needs at least one)");
            }
            let word = if status == "met" { "PASS" } else { "FAIL" };
            let cmp = if status == "met" { ">=" } else { "<" };
            format!(
                "  coverage: {word} {label} {}% {cmp} {}% ({status})",
                display_percent(percent),
                display_min_percent(min)
            )
        })
        .collect()
}

pub fn test_help() -> String {
    format!(
        "\
tear test — run tests: single-host tests, deterministic systems and components, Rust hosts

USAGE:
  tear test [TARGET...] [TEST...] [OPTIONS]
  tear test <TARGET> --test <TEST> --replay <TOKEN> [OPTIONS]
  tear test <TARGET> --test <TEST> --shrink <TOKEN> [OPTIONS]

TARGET is a *.tear.ts test file, a *.system.ts system, a *.tear.tsx component, a Rust crate
(its Cargo.toml or directory, which must depend on tear-host), or --host '<cmd>' for any host
command. A positional that isn't a target filters test ids; --test names one that could also be
a path. With none named, tear finds the tests, systems and crates around the current directory
(and the repository's examples/).

A *.tear.ts file's host is a Bun process running @tear/mbt's host role; a system or component
runs one process per host plus a driver process for its test; a Rust crate's binary is built
and run as the host.

OPTIONS:
  --runs <N>          Trials in a batch; with --seeds, trials for each seed (default: 50)
  --time <DURATION>   Stop starting new trials once this much time has passed: 30s, 5m, 1h
                      (a trial in progress finishes and shrinking still completes).
                      If the budget ends before a test's first trial, that test
                      executed no trials and is inconclusive (exit 2)
  --progress          Print progress to stderr at most once a second (also on when stderr is
                      a terminal and output isn't --json)
  --seed <N>          64-bit seed (mutually exclusive with --seeds)
  --seeds <A..B>      Every seed in the inclusive range A..B, each with --runs trials
  --max-steps <N>     Maximum steps per trial (default: the test's maxSteps, else 32)
  --weight <KEY=N>    Multiply the weight of choices with this action tag or generated-choice
                      name by N (0: only when nothing else is offered; repeatable)
  --schedule <S>      Orders task and database-statement choice points: random, pct or
                      pct:<depth> with depth 1..={MAX_PCT_DEPTH} (systems: every stream, or
                      stream=strategy pairs)
  --concurrency [LEN]      Concurrent actions per step (default LEN 3; LEN 0 or 1: none)
  --masks <MODE>      Known bugs: skip (default), stop or run
  --keep-going        Continue after a failure to collect distinct failure identities
  --quiet-runs <N>    With --keep-going, stop after N runs in a row with no new identity
                      (single-host tests only; a system takes --keep-going without it)
  --no-shrink         Don't shrink failing runs
  --max-trials <N>    Maximum shrink trials
  --max-stalls <N>    Maximum consecutive non-improving shrink trials
  --plant-bug         Select the test's planted-bug variant
  --bug-name <NAME>   Plant the bug named NAME (the test gets it in open); implies --plant-bug
  --fixed             Select the fixed variant
  --replay <TOKEN>    Replay a tpbt1_ token
  --shrink <TOKEN>    Shrink an unshrunk token
  --twice             Replay (or, for a system, run) twice and compare every exchange
  --test <ID>         Run the test with this id (repeatable; printed replay commands use it)
  --host-stderr       Print the hosts' output (each line behind [host <name>]) as they write it
  --no-namespaces     Keep Ring 1's shim and ASLR setting, but skip Linux user, network and
                      UTS namespaces (unshare()), for a container whose seccomp profile denies
                      it (TEAR_NO_NAMESPACES=1 does the same; Linux-only, ignored elsewhere)
  --no-build          Components and Rust crates: reuse what was built without rebuilding
                      (component cache bypass: TEAR_NO_BUILD_CACHE=1)
  --record <DIR>      Record the trial the run ends on into DIR (manifest.json and a player, see
                      'tear view')
  --jobs <N>          Tests run at once, counted in processes (default: the number of CPUs); a
                      MySQL host is two (its host and its server); one system alone runs its trials
                      on up to N workers
  --listen <ADDR>     Don't start the host: wait for one started elsewhere to dial in. ADDR is a
                      Unix socket path or a loopback TCP address (127.0.0.1:PORT, localhost:PORT,
                      [::1]:PORT; port 0 picks one and is printed); start the host with
                      TEAR_SOCKET=<the printed address> and TEAR_SOCKET_TOKEN=<the printed token>,
                      which its hello must carry. One test: with no target, the one the dialing
                      host serves (--test picks it)
  --conditions <C>    Export conditions for every Bun process of a *.tear.ts, *.system.ts or
                      *.tear.tsx file (comma-separated or repeated)
  --json              Emit structured JSON on stdout
  --out <FILE>        Save the full JSON report to FILE
  -h, --help          Print human-readable help

ENVIRONMENT:
  TEAR_CALL_TIMEOUT_MS  Per-call host reply timeout in milliseconds (default: 10000, max: 86400000)
  TEAR_OPEN_TIMEOUT_MS  Timeout for a fresh host's first open in milliseconds (default: 120000,
                        max: 86400000)

EXIT CODES:
  0  every test passed
  1  a test failed
  2  inconclusive (a shrink of a token that passes, a broken run, a test that executed no trials)
  3  usage, build or infrastructure error

EXAMPLES:
  tear test
  tear test examples/counter
  tear test shop.tear.ts --runs 200 --plant-bug
  tear test app.system.ts --seeds 1..5
  tear test app.system.ts --record ./rec && tear view ./rec
  tear test shop.tear.ts --test adds --replay tpbt1_...
  tear test --host 'bun run my-host.ts' --replay tpbt1_...
  tear test examples/counter --plant-bug --shrink tpbt1_..."
    )
}

/// The replay command for a test as it was found: the target, the test id (named with --test,
/// so an id that is also a path stays an id), and the flags the run used (bug, rounds, masks,
/// conditions).
pub fn replay_command(target: &str, test: &str, suffix: &str, token: &str) -> String {
    format!(
        "tear test {target} --test {}{suffix} --replay {}",
        crate::output::shell_word(test),
        crate::output::shell_word(token)
    )
}

/// One action of a step, as a line prints it.
fn step_action(step: &tear_mbt_core::tape_walk::TraceStep<Value>) -> String {
    match step {
        tear_mbt_core::tape_walk::TraceStep::Action(a) => action_label(a),
        tear_mbt_core::tape_walk::TraceStep::Round { round } => {
            let labels: Vec<String> = round.iter().map(action_label).collect();
            format!("[{}]", labels.join(" | "))
        }
    }
}

fn step_reply(step: &GuidedStep) -> Option<String> {
    let reply = step.reply.as_ref()?;
    let text = match (reply, step.step.actions().len()) {
        (Value::Array(items), n) if n > 1 => {
            format!(
                "[{}]",
                items
                    .iter()
                    .map(Value::to_string)
                    .collect::<Vec<_>>()
                    .join(", ")
            )
        }
        (v, _) => v.to_string(),
    };
    Some(text)
}

/// One masked bug's count, with the issue that tracks it when it has one.
fn masked_part(bug: &str, n: &usize, issue: Option<&str>) -> String {
    match issue {
        Some(issue) => format!("{bug} x{n} ({issue})"),
        None => format!("{bug} x{n}"),
    }
}

fn failure_kind(kind: &GuidedFailureKind) -> &'static str {
    match kind {
        GuidedFailureKind::Assert { .. } => "assert",
        GuidedFailureKind::KnownBug { .. } => "knownBug",
        GuidedFailureKind::NoQuiet { .. } => "noQuiet",
        GuidedFailureKind::Error { .. } => "error",
    }
}

/// One failure's identity, message, differences, steps and replay command.
pub fn failure_lines(f: &GuidedFailure, command: &str) -> Vec<String> {
    let mut lines = vec![format!(
        "  failed: {} ({})",
        f.origin.operator,
        failure_kind(&f.kind)
    )];
    match &f.kind {
        GuidedFailureKind::Assert {
            phase,
            name,
            message,
            expected,
            observed,
            pattern,
            diffs,
            step,
        } => {
            lines.push(format!(
                "    {phase} assertion {name} failed {}: {message}",
                at(*step)
            ));
            if let Some(expected) = expected {
                lines.push(format!("    expected: {expected}"));
            }
            if let Some(observed) = observed {
                lines.push(format!("    observed: {observed}"));
            }
            if let Some(pattern) = pattern {
                lines.push(format!("    pattern:  {pattern}"));
            }
            for d in diffs {
                let path = if d.path.is_empty() { "value" } else { &d.path };
                let variant = d
                    .variant
                    .as_ref()
                    .map(|(a, b)| format!(" (variant {a} -> {b})"))
                    .unwrap_or_default();
                lines.push(format!(
                    "    at {path}: expected {}, observed {}{variant}",
                    d.display_expected(),
                    d.display_observed(),
                ));
            }
        }
        GuidedFailureKind::KnownBug { name, step, issue } => {
            let issue = issue
                .as_ref()
                .map_or_else(String::new, |i| format!(" ({i})"));
            lines.push(format!("    known bug {name} {}{issue}", at(*step)));
        }
        GuidedFailureKind::NoQuiet {
            phase,
            message,
            step,
        } => {
            lines.push(format!(
                "    {phase} didn't go quiet {}: {message}",
                at(*step)
            ));
        }
        GuidedFailureKind::Error {
            phase,
            message,
            step,
            stack,
        } => {
            lines.push(format!("    {phase} error {}: {message}", at(*step)));
            if let Some(stack) = stack {
                lines.extend(stack.lines().map(|l| format!("      {}", l.trim())));
            }
        }
    }
    if f.unshrunk_steps > f.steps.len() {
        lines.push(format!(
            "    shrunk from {} to {} steps in {} trials",
            f.unshrunk_steps,
            f.steps.len(),
            f.shrink_trials
        ));
    }
    lines.push("  steps:".to_owned());
    if f.steps.is_empty() {
        lines.push("    (none)".to_owned());
    }
    for step in &f.steps {
        lines.push(format!(
            "    {}. {}",
            step.index + 1,
            step_action(&step.step)
        ));
        if let Some(reply) = step_reply(step) {
            lines.push(format!("       reply: {reply}"));
        }
        if let Some(state) = &step.state {
            lines.push(format!("       state: {state}"));
        }
        if let Some(labels) = step_labels_line(&step.labels) {
            lines.push(labels);
        }
        for StepFailure {
            name,
            operator,
            message,
        } in &step.failures
        {
            lines.push(format!("       failure: {operator} ({name}): {message}"));
        }
    }
    lines.push(format!("  replay: {command}"));
    lines
}

fn at(step: Option<usize>) -> String {
    step.map_or_else(
        || "at the start".to_owned(),
        |s| format!("at step {}", s + 1),
    )
}

fn seed_line(seed: &tear_run::test::SeedReport) -> String {
    let report = &seed.report;
    let steps = report.total_steps;
    match report.failure.as_ref().map(|f| f.replay_token.as_str()) {
        Some(t) => format!(
            "  seed {}: FAIL ({} runs, {steps} steps) token={t}",
            seed.seed, seed.runs
        ),
        None if seed.runs == 0 => format!(
            "  seed {}: unknown ({} runs, {steps} steps)",
            seed.seed, seed.runs
        ),
        None => format!(
            "  seed {}: pass ({} runs, {steps} steps)",
            seed.seed, seed.runs
        ),
    }
}

/// A guided batch, one or several seeds.
pub fn format_batch(rep: &BatchReport, target: &str, suffix: &str, bug: &Value) -> Outcome {
    let passed = rep.runs_executed.saturating_sub(rep.failed_runs);
    let failed = rep.failure.is_some() || rep.failed_runs > 0;
    let masked = !rep.masked_bugs.is_empty();
    let cover_failed = rep.coverage_verdict == Some(CoverageVerdict::Fail);
    let verdict = if failed {
        Verdict::Fail
    } else if rep.runs_executed == 0 {
        Verdict::Unknown
    } else if cover_failed {
        Verdict::Fail
    } else {
        Verdict::Pass
    };
    let id = if rep.test_id.is_empty() {
        "?"
    } else {
        &rep.test_id
    };
    let budget = if rep.stopped_early {
        " (time budget reached)"
    } else {
        ""
    };
    let early_stop_coverage = (rep.stopped_on_failure
        && !rep.coverage.is_empty()
        && rep.runs_executed > 0
        && rep.runs_executed < rep.runs_planned)
        .then(|| coverage_not_checked_line(rep.runs_executed, rep.runs_planned));
    let mut head = format!(
        "{} test {id} ({target}) — {passed}/{} passed, {} failed ({} steps){budget}",
        badge_with_masked(verdict, masked),
        rep.runs_executed,
        rep.failed_runs,
        rep.total_steps
    );
    if early_stop_coverage.is_none() && rep.coverage_verdict == Some(CoverageVerdict::Fail) {
        if let Some(message) = &rep.coverage_message {
            head.push_str(&format!(" — {message}"));
        }
    }
    let mut lines = vec![head];
    let labels_value = labels_json(&rep.labels);
    let coverage_value = coverage_json(&rep.coverage);
    let actions_value = actions_json(&rep.actions);
    if !rep.labels.is_empty() || !rep.coverage.is_empty() {
        lines.extend(label_summary_lines(&labels_value, passed, |token| {
            replay_command(target, id, suffix, token)
        }));
        if early_stop_coverage.is_none() {
            lines.extend(coverage_summary_lines(&coverage_value));
        }
        if rep.labels_dropped > 0 {
            lines.push(format!(
                "  labels dropped: {}{}",
                if rep.labels_dropped_at_least {
                    "≥"
                } else {
                    ""
                },
                rep.labels_dropped
            ));
        }
    }
    if let Some(line) = actions_never_chosen_line(&actions_value) {
        lines.push(line);
    }
    if rep.seeds.len() > 1 {
        lines.extend(rep.seeds.iter().map(seed_line));
    }
    let mut shown: Vec<&GuidedFailure> = Vec::new();
    if let Some(f) = rep.failures.first().or(rep.failure.as_ref()) {
        shown.push(f);
    }
    for f in rep.failures.iter().skip(1) {
        shown.push(f);
    }
    for f in &rep.secondary_failures {
        shown.push(f);
    }
    for (i, f) in shown.iter().enumerate() {
        if i > 0 {
            lines.push("  also found:".to_owned());
        }
        let command = replay_command(target, id, suffix, &f.replay_token);
        lines.extend(failure_lines(f, &command));
    }
    if let Some(line) = early_stop_coverage {
        lines.push(line);
    }
    if masked {
        let parts: Vec<String> = rep
            .masked_bugs
            .iter()
            .map(|(bug, n)| masked_part(bug, n, rep.masked_issues.get(bug).map(String::as_str)))
            .collect();
        lines.push(format!(
            "  masked: {} (known bugs hit and skipped; --masks run fails on them)",
            parts.join(", ")
        ));
    }
    let mut json = json!({
        "operation": "test",
        "testId": id,
        "target": target,
        "runs": rep.runs_executed,
        "passed": passed,
        "failedRuns": rep.failed_runs,
        "totalSteps": rep.total_steps,
        "masked": masked,
        "maskedBugs": rep.masked_bugs,
        "maskedIssues": rep.masked_issues,
        "failure": rep.failure,
        "failures": rep.failures,
        "secondaryFailures": rep.secondary_failures,
        "occurrences": rep.occurrences,
        "lastReplayToken": rep.last_replay_token,
        "seeds": rep.seeds.iter().map(|s| json!({
            "seed": s.seed,
            "runs": s.runs,
            "passed": s.report.runs_executed.saturating_sub(s.report.failed_runs),
            "failedRuns": s.report.failed_runs,
            "totalSteps": s.report.total_steps,
            "failure": s.report.failure,
            "lastReplayToken": s.report.last_replay_token,
        })).collect::<Vec<_>>(),
        "timeBudgetReached": rep.stopped_early,
        "bug": bug,
        "status": verdict.as_str(),
    });
    insert_label_report_fields(
        &mut json,
        &LabelReport {
            labels: &rep.labels,
            dropped: rep.labels_dropped,
            dropped_at_least: rep.labels_dropped_at_least,
            coverage: &rep.coverage,
            verdict: rep.coverage_verdict,
            message: rep.coverage_message.as_deref(),
            token: rep.coverage_replay_token.as_deref(),
        },
    );
    insert_action_report_fields(
        &mut json,
        &rep.actions,
        rep.actions_dropped,
        rep.actions_dropped_at_least,
    );
    Outcome::Result {
        verdict,
        human: lines.join("\n"),
        json,
    }
}

/// A replay: whether it reproduced the failure, and whether two runs agreed.
pub fn format_replay(
    rep: &ReplayReport,
    target: &str,
    test: &str,
    suffix: &str,
    token: &str,
    bug: &Value,
    twice: bool,
) -> Outcome {
    let report = &rep.report;
    // A failure in either run is the one the replay reproduced: a divergence must not hide it.
    let shown = if report.failure.is_some() {
        report
    } else {
        rep.first
            .as_ref()
            .filter(|run| run.failure.is_some())
            .unwrap_or(report)
    };
    // A token the test's choices no longer fit stops the replay without reproducing anything.
    let stale = shown.failure.as_ref().is_some_and(|f| match &f.kind {
        GuidedFailureKind::Error { phase, message, .. } => {
            tear_mbt_core::is_stale_token(phase, message)
        }
        _ => false,
    });
    let reproduced = shown.failure.is_some() && !stale;
    let identical = rep.identical;
    let masked = !shown.masked_bugs.is_empty();
    let verdict = if reproduced || stale || identical == Some(false) {
        Verdict::Fail
    } else {
        Verdict::Pass
    };
    let status = if identical == Some(false) {
        "diverged across replays"
    } else if stale {
        "stale token: the test's choices changed, so it can't replay; run tear test for a new one"
    } else if reproduced {
        "reproduced the failure"
    } else {
        "passed"
    };
    let mut lines = vec![format!(
        "{} test {test} replay — {status} ({} steps)",
        badge_with_masked(verdict, masked),
        shown.total_steps
    )];
    if let Some(labels) = boot_labels_line(&shown.boot_labels) {
        lines.push(labels);
    }
    if let Some(f) = &shown.failure {
        let command = replay_command(target, test, suffix, &f.replay_token);
        lines.extend(failure_lines(f, &command));
    } else if !shown.steps.is_empty() {
        lines.push("  steps:".to_owned());
        for step in &shown.steps {
            lines.push(format!(
                "    {}. {}",
                step.index + 1,
                step_action(&step.step)
            ));
            if let Some(reply) = step_reply(step) {
                lines.push(format!("       reply: {reply}"));
            }
            if let Some(labels) = step_labels_line(&step.labels) {
                lines.push(labels);
            }
        }
    }
    if let Some(divergence) = &rep.divergence {
        lines.push(format!("  diverged at {}", divergence.describe()));
    }
    if masked {
        let parts: Vec<String> = shown
            .masked_bugs
            .iter()
            .map(|(bug, n)| masked_part(bug, n, shown.masked_issues.get(bug).map(String::as_str)))
            .collect();
        lines.push(format!(
            "  masked: {} (known bugs hit and skipped; --masks run fails on them)",
            parts.join(", ")
        ));
    }
    let mut json = json!({
        "operation": "replay",
        "testId": test,
        "target": target,
        "token": token,
        "replays": if twice { 2 } else { 1 },
        "identical": identical,
        "reproducedFailure": reproduced,
        "staleToken": stale,
        "totalSteps": shown.total_steps,
        "masked": masked,
        "maskedBugs": shown.masked_bugs,
        "maskedIssues": shown.masked_issues,
        "failure": shown.failure,
        "steps": shown.steps,
        "divergence": rep.divergence,
        "bug": bug,
        "status": verdict.as_str(),
    });
    if !shown.boot_labels.is_empty() {
        json["bootLabels"] = serde_json::to_value(&shown.boot_labels).unwrap_or(Value::Null);
    }
    Outcome::Result {
        verdict,
        human: lines.join("\n"),
        json,
    }
}

/// A shrink: the failure it found, or that the token passed.
pub fn format_shrink(
    failure: Option<&GuidedFailure>,
    target: &str,
    test: &str,
    suffix: &str,
    token: &str,
    bug: &Value,
) -> Outcome {
    let verdict = if failure.is_some() {
        Verdict::Fail
    } else {
        Verdict::Unknown
    };
    let mut lines = match failure {
        Some(f) => vec![format!(
            "{} test {test} shrink — shrunk {} -> {} steps in {} trials",
            badge(verdict),
            f.unshrunk_steps,
            f.steps.len(),
            f.shrink_trials
        )],
        None => vec![format!(
            "{} test {test} shrink — the token passes; nothing to shrink",
            badge(verdict)
        )],
    };
    if let Some(f) = failure {
        let command = replay_command(target, test, suffix, &f.replay_token);
        lines.extend(failure_lines(f, &command));
    }
    let json = json!({
        "operation": "shrink",
        "testId": test,
        "target": target,
        "token": token,
        "status": if failure.is_some() { "shrunk" } else { "passed" },
        "unshrunkSteps": failure.map(|f| f.unshrunk_steps),
        "shrunkSteps": failure.map(|f| f.steps.len()),
        "shrinkTrials": failure.map(|f| f.shrink_trials),
        "failure": failure,
        "bug": bug,
    });
    Outcome::Result {
        verdict,
        human: lines.join("\n"),
        json,
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use tear_mbt_core::guided::GuidedFailureKind;
    use tear_mbt_core::FieldDiff;
    use tear_pbt_core::FailureOrigin;

    #[test]
    fn dropped_labels_report_an_exact_count_or_a_lower_bound() {
        assert_eq!(labels_dropped_json(0, false), json!(0));
        assert_eq!(labels_dropped_json(44, false), json!(44));
        assert_eq!(labels_dropped_json(4096, true), json!(4096));
        let mut out = json!({});
        insert_label_report_fields(
            &mut out,
            &LabelReport {
                labels: &[],
                dropped: 44,
                dropped_at_least: false,
                coverage: &[],
                verdict: None,
                message: None,
                token: None,
            },
        );
        assert_eq!(out["labels"], json!([]));
        assert_eq!(out["labelsDropped"], 44);
        assert!(out.get("labelsDroppedAtLeast").is_none());
        assert!(out.get("coverage").is_none());
        let mut lower = json!({});
        insert_label_report_fields(
            &mut lower,
            &LabelReport {
                labels: &[],
                dropped: 4096,
                dropped_at_least: true,
                coverage: &[],
                verdict: None,
                message: None,
                token: None,
            },
        );
        assert_eq!(lower["labelsDropped"], 4096);
        assert_eq!(lower["labelsDroppedAtLeast"], true);
        let mut plain = json!({});
        insert_label_report_fields(
            &mut plain,
            &LabelReport {
                labels: &[],
                dropped: 0,
                dropped_at_least: false,
                coverage: &[],
                verdict: None,
                message: None,
                token: None,
            },
        );
        assert_eq!(plain, json!({}));
    }

    #[test]
    fn coverage_summary_for_min_zero_never_hit_says_needs_at_least_one() {
        let coverage = json!([
            { "label": "never", "minPercent": 0.0, "trials": 0, "percent": 0.0, "status": "insufficient" },
            { "label": "rare", "minPercent": 99.0, "trials": 0, "percent": 0.0, "status": "insufficient" }
        ]);
        assert_eq!(
            coverage_summary_lines(&coverage),
            vec![
                "  coverage: FAIL never never hit (needs at least one)",
                "  coverage: FAIL rare 0.0% < 99% (insufficient)",
            ]
        );
    }

    #[test]
    fn coverage_summary_lines_reports_single_skipped_line_when_all_skipped() {
        let one = json!([
            { "label": "never", "minPercent": 0.0, "trials": 0, "percent": 0.0, "status": "skipped" }
        ]);
        let two = json!([
            { "label": "never", "minPercent": 0.0, "trials": 0, "percent": 0.0, "status": "skipped" },
            { "label": "rare", "minPercent": 50.0, "trials": 0, "percent": 0.0, "status": "skipped" }
        ]);
        for cov in [&one, &two] {
            let lines = coverage_summary_lines(cov);
            assert_eq!(lines, vec!["  coverage: skipped (no passing trials)"]);
            let joined = lines.join("\n");
            assert!(!joined.contains("FAIL"), "{joined}");
            assert!(!joined.contains("insufficient"), "{joined}");
            assert!(!joined.contains("never hit"), "{joined}");
        }

        let mixed = json!([
            { "label": "hit", "minPercent": 50.0, "trials": 1, "percent": 100.0, "status": "met" },
            { "label": "other", "minPercent": 0.0, "trials": 0, "percent": 0.0, "status": "skipped" }
        ]);
        assert_eq!(
            coverage_summary_lines(&mixed),
            vec![
                "  coverage: PASS hit 100.0% >= 50% (met)",
                "  coverage: skipped other (no passing trials)",
            ]
        );
    }

    #[test]
    fn replay_label_shorthand_shows_categories_when_not_events() {
        let labels = vec![
            Label::event("interrupt-after-rewrite"),
            Label::in_category("phase", "p"),
        ];
        assert_eq!(
            step_labels_line(&labels).unwrap(),
            "       labels: interrupt-after-rewrite, phase/p"
        );
        assert_eq!(
            boot_labels_line(&labels).unwrap(),
            "  boot labels: interrupt-after-rewrite, phase/p"
        );
        assert!(step_labels_line(&[]).is_none());
        assert!(boot_labels_line(&[]).is_none());
        let json_labels = json!([{ "tag": "a" }, { "tag": "b", "category": "phase" }]);
        assert_eq!(json_label_names(&json_labels).unwrap(), "a, phase/b");
        assert!(json_label_names(&json!([])).is_none());
    }

    #[test]
    fn failure_lines_renders_absent_diff_sides_as_missing() {
        let failure = GuidedFailure {
            seed: 1,
            kind: GuidedFailureKind::Assert {
                step: Some(0),
                phase: "check".to_owned(),
                name: "reply".to_owned(),
                message: "mismatch".to_owned(),
                expected: None,
                observed: None,
                pattern: None,
                diffs: vec![
                    FieldDiff {
                        path: "/a".to_owned(),
                        expected: Some(Value::Null),
                        observed: None,
                        variant: None,
                    },
                    FieldDiff {
                        path: "/b".to_owned(),
                        expected: None,
                        observed: Some(Value::Null),
                        variant: None,
                    },
                ],
            },
            origin: FailureOrigin {
                property: "t".to_owned(),
                operator: "assert:reply@/a".to_owned(),
                verdict: "assert".to_owned(),
            },
            steps: Vec::new(),
            replay_token: "tpbt1_demo".to_owned(),
            unshrunk_steps: 1,
            shrink_trials: 0,
            run_index: 0,
            step: Some(0),
            elapsed_ms: 0,
        };
        let lines = failure_lines(&failure, "tear test t --replay tpbt1_demo");
        assert!(
            lines.contains(&"    at /a: expected null, observed (missing)".to_owned()),
            "{lines:?}"
        );
        assert!(
            lines.contains(&"    at /b: expected (missing), observed null".to_owned()),
            "{lines:?}"
        );
    }

    #[test]
    fn failure_lines_prints_error_stack_when_present() {
        let make = |stack: Option<&str>| GuidedFailure {
            seed: 1,
            kind: GuidedFailureKind::Error {
                step: Some(0),
                phase: "act".to_owned(),
                message: "boom".to_owned(),
                stack: stack.map(str::to_owned),
            },
            origin: FailureOrigin {
                property: "t".to_owned(),
                operator: "error:act".to_owned(),
                verdict: "error".to_owned(),
            },
            steps: Vec::new(),
            replay_token: "tpbt1_demo".to_owned(),
            unshrunk_steps: 0,
            shrink_trials: 0,
            run_index: 0,
            step: Some(0),
            elapsed_ms: 0,
        };
        let with_stack = failure_lines(
            &make(Some(
                "  at boom (app/test.ts:4:7)\n  at run (app/test.ts:9:3)",
            )),
            "tear test t --replay tpbt1_demo",
        );
        assert_eq!(
            with_stack[..4],
            vec![
                "  failed: error:act (error)".to_owned(),
                "    act error at step 1: boom".to_owned(),
                "      at boom (app/test.ts:4:7)".to_owned(),
                "      at run (app/test.ts:9:3)".to_owned(),
            ]
        );
        let without_stack = failure_lines(&make(None), "tear test t --replay tpbt1_demo");
        assert_eq!(
            without_stack[..3],
            vec![
                "  failed: error:act (error)".to_owned(),
                "    act error at step 1: boom".to_owned(),
                "  steps:".to_owned(),
            ]
        );
    }

    fn sample_failure() -> GuidedFailure {
        GuidedFailure {
            seed: 1,
            kind: GuidedFailureKind::Assert {
                step: Some(0),
                phase: "check".to_owned(),
                name: "boom".to_owned(),
                message: "boom".to_owned(),
                expected: None,
                observed: None,
                pattern: None,
                diffs: Vec::new(),
            },
            origin: FailureOrigin {
                property: "t".to_owned(),
                operator: "assert:boom".to_owned(),
                verdict: "assert".to_owned(),
            },
            steps: Vec::new(),
            replay_token: "tpbt1_demo".to_owned(),
            unshrunk_steps: 1,
            shrink_trials: 0,
            run_index: 2,
            step: Some(0),
            elapsed_ms: 0,
        }
    }

    fn sample_batch(
        runs_executed: usize,
        runs_planned: usize,
        failed_runs: usize,
        stopped_on_failure: bool,
        coverage: Vec<CoverageOutcome>,
        coverage_verdict: Option<CoverageVerdict>,
        coverage_message: Option<&str>,
    ) -> BatchReport {
        let failure = (failed_runs > 0).then(sample_failure);
        let failures = failure.iter().cloned().collect();
        BatchReport {
            test_id: "t".to_owned(),
            seeds: Vec::new(),
            runs_executed,
            runs_planned,
            failed_runs,
            total_steps: runs_executed * 2,
            masked_bugs: std::collections::BTreeMap::new(),
            masked_issues: std::collections::BTreeMap::new(),
            failure,
            failures,
            secondary_failures: Vec::new(),
            occurrences: Vec::new(),
            last_replay_token: Some("tpbt1_demo".to_owned()),
            boot_state: None,
            boot_snapshot: None,
            stopped_early: false,
            stopped_on_failure,
            labels: Vec::new(),
            labels_dropped: 0,
            labels_dropped_at_least: false,
            coverage,
            coverage_verdict,
            coverage_message: coverage_message.map(str::to_owned),
            coverage_replay_token: None,
            actions: Vec::new(),
            actions_dropped: 0,
            actions_dropped_at_least: false,
            actions_dropped_tags: std::collections::BTreeSet::new(),
        }
    }

    #[test]
    fn format_batch_early_stop_failure_prints_not_checked_after_failed_block() {
        use tear_mbt_core::CoverageStatus;

        let skipped_cov = vec![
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
        ];

        // Stopped at trial 3 of 100 without --keep-going: print failed block, then one
        // `coverage: not checked (stopped after trial 3 of 100)` line.
        let early = sample_batch(3, 100, 1, true, skipped_cov.clone(), None, None);
        let Outcome::Result {
            verdict,
            human,
            json,
        } = format_batch(&early, "t.tear.ts", "", &Value::Null)
        else {
            panic!("expected Result");
        };
        assert_eq!(verdict, Verdict::Fail);
        let failed_pos = human.find("  failed: assert:boom").expect(&human);
        let replay_pos = human.find("  replay: tear test").expect(&human);
        let cov_line = "  coverage: not checked (stopped after trial 3 of 100)";
        let cov_pos = human.find(cov_line).expect(&human);
        assert!(
            failed_pos < replay_pos && replay_pos < cov_pos,
            "coverage line must follow the failed block:\n{human}"
        );
        assert!(!human.contains("coverage: FAIL"), "{human}");
        assert!(!human.contains("coverage: PASS"), "{human}");
        assert!(!human.contains("coverage: skipped"), "{human}");
        assert!(!human.contains("coverage not met"), "{human}");
        assert_eq!(json["status"], "fail");
        assert!(json.get("coverageFailure").is_none(), "{json}");
        assert_eq!(json["coverage"][0]["status"], "skipped", "{json}");
        assert_eq!(json["coverage"][1]["status"], "skipped", "{json}");

        // Without cover rules, an early-stop failure prints no coverage line at all.
        let no_cover = sample_batch(3, 100, 1, true, Vec::new(), None, None);
        let Outcome::Result { human, json, .. } =
            format_batch(&no_cover, "t.tear.ts", "", &Value::Null)
        else {
            panic!("expected Result");
        };
        assert!(!human.contains("coverage:"), "{human}");
        assert!(json.get("coverage").is_none(), "{json}");

        // With --keep-going or when every trial ran (stopped_on_failure == false), per-rule
        // coverage still prints as before.
        let full_cov = vec![
            CoverageOutcome {
                label: "hit".to_owned(),
                min_percent: 50.0,
                trials: 2,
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
        ];
        let full = sample_batch(
            3,
            3,
            1,
            false,
            full_cov,
            Some(CoverageVerdict::Fail),
            Some(
                "coverage not met after 2 passing trials: rare in 0.0% of trials, needs 50% (never hit)",
            ),
        );
        let Outcome::Result { human, json, .. } =
            format_batch(&full, "t.tear.ts", "", &Value::Null)
        else {
            panic!("expected Result");
        };
        assert!(human.contains("coverage: PASS hit"), "{human}");
        assert!(human.contains("coverage: FAIL rare"), "{human}");
        assert!(
            human.contains("coverage not met after 2 passing trials:"),
            "{human}"
        );
        assert!(!human.contains("coverage: not checked"), "{human}");
        assert_eq!(
            json["coverageFailure"]["verdict"], "insufficientCoverage",
            "{json}"
        );

        // When every trial ran (1 of 1) with 0 passing trials, #486's `skipped (no passing
        // trials)` line stays intact.
        let zero_pass = sample_batch(1, 1, 1, false, skipped_cov, None, None);
        let Outcome::Result { human, .. } = format_batch(&zero_pass, "t.tear.ts", "", &Value::Null)
        else {
            panic!("expected Result");
        };
        assert!(
            human.contains("coverage: skipped (no passing trials)"),
            "{human}"
        );
        assert!(!human.contains("coverage: not checked"), "{human}");
    }
}
