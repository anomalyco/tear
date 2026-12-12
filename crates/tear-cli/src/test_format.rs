//! Human-readable and JSON reports of `tear test` runs: batches, replays and shrinks.

use crate::output::{badge, badge_with_masked, Outcome, Verdict};
use serde_json::{json, Value};
use tear_mbt_core::guided::{GuidedFailure, GuidedFailureKind, GuidedStep, StepFailure};
use tear_mbt_core::test::action_label;
use tear_run::test::{BatchReport, ReplayReport};

pub const TEST_HELP: &str = "\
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
                      pct:<depth> (systems: every stream, or stream=strategy pairs)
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
  tear test examples/counter --plant-bug --shrink tpbt1_...";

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
                    d.expected, d.observed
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
        } => {
            lines.push(format!("    {phase} error {}: {message}", at(*step)));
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
        for StepFailure {
            name,
            operator,
            message,
        } in &step.failures
        {
            lines.push(format!("       failure: {operator} ({name}): {message}"));
        }
    }
    if is_zero_step_open_error(f) {
        lines.push(
            "  replay: (not applicable — failed during open before any steps ran)".to_owned(),
        );
    } else {
        lines.push(format!("  replay: {command}"));
    }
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
    let verdict = if failed {
        Verdict::Fail
    } else if rep.runs_executed == 0 {
        Verdict::Unknown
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
    let mut lines = vec![format!(
        "{} test {id} ({target}) — {passed}/{} passed, {} failed ({} steps){budget}",
        badge_with_masked(verdict, masked),
        rep.runs_executed,
        rep.failed_runs,
        rep.total_steps
    )];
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
    let json = json!({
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
    let json = json!({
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

fn is_zero_step_open_error(f: &GuidedFailure) -> bool {
    f.steps.is_empty()
        && matches!(
            &f.kind,
            GuidedFailureKind::Error {
                phase,
                step: None,
                ..
            } if phase == "open"
        )
}

#[cfg(test)]
mod tests {
    use super::*;
    use tear_pbt_core::failure_db::FailureOrigin;

    fn sample_failure(kind: GuidedFailureKind, steps: Vec<GuidedStep>) -> GuidedFailure {
        GuidedFailure {
            seed: 1,
            kind,
            origin: FailureOrigin {
                property: "open".to_owned(),
                operator: "error".to_owned(),
                verdict: "error".to_owned(),
            },
            steps,
            replay_token: "tpbt1_dummy".to_owned(),
            unshrunk_steps: 0,
            shrink_trials: 0,
            run_index: 0,
            step: None,
            elapsed_ms: 1,
        }
    }

    #[test]
    fn zero_step_open_error_suppresses_replay_command() {
        let failure = sample_failure(
            GuidedFailureKind::Error {
                step: None,
                phase: "open".to_owned(),
                message: "host error (defect): FOREIGN KEY constraint failed".to_owned(),
            },
            Vec::new(),
        );
        let lines = failure_lines(&failure, "tear test demo.tear.ts --replay tpbt1_dummy");
        assert!(
            !lines.iter().any(|l| l.contains("--replay tpbt1_dummy")),
            "{lines:?}"
        );
        assert!(
            lines
                .iter()
                .any(|l| l.contains("not applicable") && l.contains("open")),
            "{lines:?}"
        );
    }

    #[test]
    fn non_open_or_assert_failure_keeps_replay_command() {
        let failure = sample_failure(
            GuidedFailureKind::Error {
                step: Some(0),
                phase: "act".to_owned(),
                message: "boom".to_owned(),
            },
            Vec::new(),
        );
        let lines = failure_lines(&failure, "tear test demo.tear.ts --replay tpbt1_dummy");
        assert!(
            lines
                .iter()
                .any(|l| l == "  replay: tear test demo.tear.ts --replay tpbt1_dummy"),
            "{lines:?}"
        );
    }
}
