//! `tear test` against single-host tests, Rust crate hosts and hosts started elsewhere: planted
//! bugs are found, shrunk and replayed; masks, concurrency and keep-going shape the report.

mod support;

use serde_json::{json, Value};
#[cfg(unix)]
use std::io::{BufRead, BufReader, Read};
use std::path::Path;
#[cfg(unix)]
use std::process::Stdio;
use std::process::{Child, Command, Output};
#[cfg(unix)]
use std::time::{Duration, Instant};
use support::{
    fixture, fixtures, json, printed_replay, repo_root, rust_host_bin, rust_host_manifest, said,
    tear_bin, Project,
};

fn run_tear(cwd: &Path, args: &[&str]) -> Output {
    Command::new(tear_bin())
        .arg("--json")
        .args(args)
        .current_dir(cwd)
        .output()
        .unwrap()
}

fn run_tear_env(cwd: &Path, args: &[&str], env: &[(&str, &str)]) -> Output {
    let mut command = Command::new(tear_bin());
    command.arg("--json").args(args).current_dir(cwd);
    for (k, v) in env {
        command.env(k, v);
    }
    command.output().unwrap()
}

fn run_tear_human_env(cwd: &Path, args: &[&str], env: &[(&str, &str)]) -> Output {
    let mut command = Command::new(tear_bin());
    command.args(args).current_dir(cwd);
    for (k, v) in env {
        command.env(k, v);
    }
    command.output().unwrap()
}

const LABEL_TESTS: &[(&str, &str)] = &[("RUST_LABEL_TESTS", "1")];

#[cfg(unix)]
#[test]
fn discovery_resolves_the_bun_cli_once_per_directory() {
    use std::os::unix::fs::PermissionsExt;

    let project = Project::new();
    project.install("first/counter.tear.ts", fixtures::COUNTER);
    project.install("first/pair.system.ts", fixtures::SYSTEM);
    project.install("second/counter.tear.ts", fixtures::COUNTER);
    project.install(
        "second/node_modules/@anomaly/tear/package.json",
        r#"{"name":"@anomaly/tear","exports":{"./mbt/cli":{"tear-discovery":"./alternate.ts"}}}"#,
    );
    project.install(
        "second/node_modules/@anomaly/tear/alternate.ts",
        r#"import { runCli } from "@tear/mbt/cli";
runCli(process.argv.slice(2));"#,
    );

    let wrapper = project.install(
        "bun-wrapper",
        r#"#!/bin/sh
if [ "$1" = "--conditions=tear-discovery" ]; then
    case "$2" in
        -e) printf '%s resolve\n' "${PWD##*/}" >> "$TEAR_TEST_BUN_LOG" ;;
        *)  printf '%s %s %s\n' "${PWD##*/}" "$3" "${2##*/}" >> "$TEAR_TEST_BUN_LOG" ;;
    esac
fi
exec "$TEAR_TEST_REAL_BUN" "$@"
"#,
    );
    std::fs::set_permissions(&wrapper, std::fs::Permissions::from_mode(0o755)).unwrap();
    let log = project.path().join("bun-launches");
    // A missing id stops the command after all targets have been described.
    let out = project.tear_env(
        &[
            "test",
            "first/counter.tear.ts",
            "first/pair.system.ts",
            "second/counter.tear.ts",
            "--conditions=tear-discovery",
            "--test=missing",
        ],
        &[
            ("TEAR_BUN", wrapper.to_str().unwrap()),
            ("TEAR_TEST_BUN_LOG", log.to_str().unwrap()),
            ("TEAR_TEST_REAL_BUN", &support::bun()),
        ],
    );
    assert!(
        said(&out).contains(r#"no test "missing" found"#),
        "{}",
        said(&out)
    );
    assert_eq!(
        std::fs::read_to_string(log)
            .unwrap()
            .lines()
            .collect::<Vec<_>>(),
        [
            "first resolve",
            "first describe cli.ts",
            "first describe cli.ts",
            "second resolve",
            "second describe alternate.ts",
        ]
    );
}

fn operator(rep: &Value) -> &str {
    rep["failure"]["origin"]["operator"].as_str().unwrap_or("")
}

#[test]
fn a_token_the_choices_no_longer_fit_reports_a_stale_token_not_a_reproduction() {
    let project = Project::new();
    project.install("counter.tear.ts", fixtures::COUNTER);
    let found = json(
        &project.tear(&["test", "counter.tear.ts", "--plant-bug"]),
        1,
    );
    let token = found["failure"]["replayToken"].as_str().unwrap().to_owned();

    // The token's Dec is the second choice; a test that no longer offers it can't replay it.
    let edited = fixtures::COUNTER.replace(
        "...(w.apps.counter.count > 0 ? [choice<Act>({ op: \"Dec\" })] : []),",
        "",
    );
    assert_ne!(edited, fixtures::COUNTER);
    project.install("counter.tear.ts", &edited);

    let replay = json(
        &project.tear(&["test", "counter.tear.ts", "--plant-bug", "--replay", &token]),
        1,
    );
    assert_eq!(replay["reproducedFailure"], false, "{replay}");
    assert_eq!(replay["staleToken"], true, "{replay}");
    assert_eq!(replay["failure"]["kind"]["phase"], "choices", "{replay}");

    let human = project.tear_human(&["test", "counter.tear.ts", "--plant-bug", "--replay", &token]);
    assert_eq!(human.status.code(), Some(1), "{}", said(&human));
    let text = said(&human);
    assert!(text.contains("replay — stale token"), "{text}");
    assert!(!text.contains("reproduced the failure"), "{text}");
}

#[test]
fn replay_and_shrink_of_a_choices_failure_token_do_not_pass() {
    let project = Project::new();
    let edited = fixtures::COUNTER.replace(
        "  choices: (w) => [\n    choice({ op: \"Inc\" }),\n    ...(w.apps.counter.count > 0 ? [choice<Act>({ op: \"Dec\" })] : []),\n  ],",
        "  choices: (w) => {\n    if (w.apps.counter.count >= 2) throw new Error(\"choices boom at two\");\n    return [\n      choice({ op: \"Inc\" }),\n      ...(w.apps.counter.count > 0 ? [choice<Act>({ op: \"Dec\" })] : []),\n    ];\n  },",
    );
    assert_ne!(edited, fixtures::COUNTER);
    project.install("counter.tear.ts", &edited);

    let found = json(
        &project.tear(&["test", "counter.tear.ts", "--runs", "20", "--seed", "1"]),
        1,
    );
    assert_eq!(found["failure"]["kind"]["phase"], "choices", "{found}");
    let token = found["failure"]["replayToken"].as_str().unwrap().to_owned();

    let replay = json(
        &project.tear(&["test", "counter.tear.ts", "--replay", &token]),
        1,
    );
    assert_eq!(replay["status"], "fail", "{replay}");
    assert_eq!(replay["verdict"], "fail", "{replay}");
    assert_eq!(replay["reproducedFailure"], true, "{replay}");
    assert_eq!(replay["staleToken"], false, "{replay}");
    assert_eq!(replay["maskedBugs"], json!({}), "{replay}");
    assert_eq!(replay["failure"]["kind"]["phase"], "choices", "{replay}");

    let human = project.tear_human(&["test", "counter.tear.ts", "--replay", &token]);
    assert_eq!(human.status.code(), Some(1), "{}", said(&human));
    let text = said(&human);
    assert!(text.contains("reproduced the failure"), "{text}");

    let twice = json(
        &project.tear(&["test", "counter.tear.ts", "--replay", &token, "--twice"]),
        1,
    );
    assert_eq!(twice["status"], "fail", "{twice}");
    assert_eq!(twice["verdict"], "fail", "{twice}");
    assert_eq!(twice["identical"], true, "{twice}");
    assert_eq!(twice["reproducedFailure"], true, "{twice}");

    let shrink = json(
        &project.tear(&["test", "counter.tear.ts", "--shrink", &token]),
        1,
    );
    assert_eq!(shrink["status"], "shrunk", "{shrink}");
    assert_eq!(shrink["verdict"], "fail", "{shrink}");
    assert_eq!(shrink["unshrunkSteps"], 2, "{shrink}");
    assert_eq!(shrink["shrunkSteps"], 2, "{shrink}");
    assert_eq!(shrink["failure"]["kind"]["phase"], "choices", "{shrink}");
}

#[test]
fn a_known_bug_in_choices_is_masked_on_replay_and_unknown_on_shrink_under_skip() {
    let project = Project::new();
    let edited = fixtures::COUNTER
        .replace(
            "import { assert, choice, host, test } from \"@tear/mbt\";",
            "import { assert, choice, host, knownBug, test } from \"@tear/mbt\";",
        )
        .replace(
            "  choices: (w) => [\n    choice({ op: \"Inc\" }),\n    ...(w.apps.counter.count > 0 ? [choice<Act>({ op: \"Dec\" })] : []),\n  ],",
            "  choices: (w) => {\n    if (w.apps.counter.count >= 2) knownBug(\"latechoices\");\n    return [\n      choice({ op: \"Inc\" }),\n      ...(w.apps.counter.count > 0 ? [choice<Act>({ op: \"Dec\" })] : []),\n    ];\n  },",
        );
    assert_ne!(edited, fixtures::COUNTER);
    assert!(edited.contains("knownBug(\"latechoices\")"), "{edited}");
    project.install("counter.tear.ts", &edited);

    // The token comes from a run-mode exploration: under the default skip the
    // known bug in choices is masked away and no failure is reported.
    let found = json(
        &project.tear(&[
            "test",
            "counter.tear.ts",
            "--runs",
            "20",
            "--seed",
            "1",
            "--masks",
            "run",
        ]),
        1,
    );
    assert_eq!(found["status"], "fail", "{found}");
    assert_eq!(found["maskedBugs"], json!({}), "{found}");
    assert_eq!(operator(&found), "known-bug:latechoices", "{found}");
    assert_eq!(found["failure"]["kind"]["kind"], "knownBug", "{found}");
    assert_eq!(found["failure"]["kind"]["name"], "latechoices", "{found}");
    let token = found["failure"]["replayToken"].as_str().unwrap().to_owned();

    let explored_skip = json(
        &project.tear(&[
            "test",
            "counter.tear.ts",
            "--runs",
            "20",
            "--seed",
            "1",
            "--masks",
            "skip",
        ]),
        0,
    );
    assert_eq!(explored_skip["status"], "pass", "{explored_skip}");
    assert_eq!(explored_skip["runs"], 20, "{explored_skip}");
    assert_eq!(
        explored_skip["maskedBugs"],
        json!({ "latechoices": 16 }),
        "{explored_skip}"
    );

    let explored_stop = json(
        &project.tear(&[
            "test",
            "counter.tear.ts",
            "--runs",
            "20",
            "--seed",
            "1",
            "--masks",
            "stop",
        ]),
        0,
    );
    assert_eq!(explored_stop["status"], "pass", "{explored_stop}");
    assert_eq!(explored_stop["runs"], 1, "{explored_stop}");
    assert_eq!(
        explored_stop["maskedBugs"],
        json!({ "latechoices": 1 }),
        "{explored_stop}"
    );

    let replay_skip = json(
        &project.tear(&[
            "test",
            "counter.tear.ts",
            "--replay",
            &token,
            "--masks",
            "skip",
        ]),
        0,
    );
    assert_eq!(replay_skip["status"], "pass", "{replay_skip}");
    assert_eq!(replay_skip["reproducedFailure"], false, "{replay_skip}");
    assert_eq!(replay_skip["staleToken"], false, "{replay_skip}");
    assert_eq!(replay_skip["masked"], true, "{replay_skip}");
    assert_eq!(
        replay_skip["maskedBugs"],
        json!({ "latechoices": 1 }),
        "{replay_skip}"
    );

    let replay_stop = json(
        &project.tear(&[
            "test",
            "counter.tear.ts",
            "--replay",
            &token,
            "--masks",
            "stop",
        ]),
        0,
    );
    assert_eq!(replay_stop["status"], "pass", "{replay_stop}");
    assert_eq!(replay_stop["masked"], true, "{replay_stop}");
    assert_eq!(
        replay_stop["maskedBugs"],
        json!({ "latechoices": 1 }),
        "{replay_stop}"
    );

    let replay_run = json(
        &project.tear(&[
            "test",
            "counter.tear.ts",
            "--replay",
            &token,
            "--masks",
            "run",
        ]),
        1,
    );
    assert_eq!(replay_run["status"], "fail", "{replay_run}");
    assert_eq!(replay_run["verdict"], "fail", "{replay_run}");
    assert_eq!(replay_run["reproducedFailure"], true, "{replay_run}");
    assert_eq!(replay_run["maskedBugs"], json!({}), "{replay_run}");
    assert_eq!(
        operator(&replay_run),
        "known-bug:latechoices",
        "{replay_run}"
    );
    assert_eq!(
        replay_run["failure"]["kind"]["kind"], "knownBug",
        "{replay_run}"
    );
    assert_eq!(
        replay_run["failure"]["kind"]["name"], "latechoices",
        "{replay_run}"
    );

    let twice_skip = json(
        &project.tear(&[
            "test",
            "counter.tear.ts",
            "--replay",
            &token,
            "--twice",
            "--masks",
            "skip",
        ]),
        0,
    );
    assert_eq!(twice_skip["status"], "pass", "{twice_skip}");
    assert_eq!(twice_skip["identical"], true, "{twice_skip}");
    assert_eq!(
        twice_skip["maskedBugs"],
        json!({ "latechoices": 1 }),
        "{twice_skip}: twice does not double the masked count"
    );

    // Current behavior, pinned as observed: shrinking the masked token under
    // skip reports passed at exit 2, with an unknown verdict and no failure.
    let shrink_skip = json(
        &project.tear(&[
            "test",
            "counter.tear.ts",
            "--shrink",
            &token,
            "--masks",
            "skip",
        ]),
        2,
    );
    assert_eq!(shrink_skip["status"], "passed", "{shrink_skip}");
    assert_eq!(shrink_skip["verdict"], "unknown", "{shrink_skip}");
    assert_eq!(shrink_skip["failure"], Value::Null, "{shrink_skip}");
}

#[test]
fn a_planted_bug_is_found_shrunk_and_replayed_and_the_fixed_app_passes() {
    let project = Project::new();
    project.install("counter.tear.ts", fixtures::COUNTER);

    let out = project.tear(&["test", "counter.tear.ts", "--plant-bug", "--runs", "20"]);
    let rep = json(&out, 1);
    assert_eq!(rep["operation"], "test", "{rep}");
    assert_eq!(rep["testId"], "counter-ts", "{rep}");
    assert_eq!(rep["target"], "counter.tear.ts", "{rep}");
    assert_eq!(rep["status"], "fail", "{rep}");
    assert_eq!(rep["verdict"], "fail", "{rep}");
    assert_eq!(rep["bug"], "dec_twice", "{rep}");
    assert_eq!(rep["runs"], 1, "{rep}");
    assert_eq!(rep["failedRuns"], 1, "{rep}");
    assert_eq!(rep["totalSteps"], 2, "{rep}");
    assert_eq!(rep["maskedBugs"], json!({}), "{rep}");
    assert!(
        rep.get("models").is_none() && rep.get("modelId").is_none(),
        "{rep}"
    );

    let failure = &rep["failure"];
    assert_eq!(
        failure["origin"],
        json!({ "property": "counter-ts", "operator": "assert:count-agrees", "verdict": "assert" }),
        "{rep}"
    );
    assert_eq!(failure["kind"]["kind"], "assert", "{rep}");
    assert_eq!(failure["kind"]["phase"], "check", "{rep}");
    assert_eq!(failure["kind"]["name"], "count-agrees", "{rep}");
    assert_eq!(failure["kind"]["message"], "-1 != 0", "{rep}");
    assert_eq!(failure["step"], 1, "{rep}");
    let steps = failure["steps"].as_array().unwrap();
    assert_eq!(steps.len(), 2, "{rep}");
    assert_eq!(steps[0]["step"], json!({ "op": "Inc" }), "{rep}");
    assert_eq!(steps[0]["reply"], json!({ "count": 1 }), "{rep}");
    assert_eq!(steps[0]["state"], json!({ "count": 1 }), "{rep}");
    assert_eq!(steps[0]["snapshot"], json!({ "count": 1 }), "{rep}");
    assert_eq!(steps[1]["step"], json!({ "op": "Dec" }), "{rep}");
    assert_eq!(steps[1]["reply"], json!({ "count": -1 }), "{rep}");
    assert_eq!(
        steps[1]["failures"],
        json!([{ "name": "count-agrees", "operator": "assert:count-agrees", "message": "-1 != 0" }]),
        "{rep}"
    );
    let token = failure["replayToken"].as_str().unwrap().to_owned();
    assert!(token.starts_with("tpbt1_"), "{rep}");

    // Shrinking keeps the shortest witness.
    let shrunk = json(
        &project.tear(&["test", "counter.tear.ts", "--shrink", &token, "--plant-bug"]),
        1,
    );
    assert_eq!(shrunk["operation"], "shrink", "{shrunk}");
    assert_eq!(shrunk["status"], "shrunk", "{shrunk}");
    assert_eq!(shrunk["unshrunkSteps"], 2, "{shrunk}");
    assert_eq!(shrunk["shrunkSteps"], 2, "{shrunk}");
    assert_eq!(shrunk["failure"]["origin"], failure["origin"], "{shrunk}");

    // Replay reproduces it, twice in a row identically.
    let replay = json(
        &project.tear(&["test", "counter.tear.ts", "--plant-bug", "--replay", &token]),
        1,
    );
    assert_eq!(replay["operation"], "replay", "{replay}");
    assert_eq!(replay["reproducedFailure"], true, "{replay}");
    assert_eq!(replay["replays"], 1, "{replay}");
    assert_eq!(replay["identical"], Value::Null, "{replay}");
    assert_eq!(replay["totalSteps"], 2, "{replay}");
    assert_eq!(replay["steps"], failure["steps"], "{replay}");
    let twice = json(
        &project.tear(&[
            "test",
            "counter.tear.ts",
            "--plant-bug",
            "--replay",
            &token,
            "--twice",
        ]),
        1,
    );
    assert_eq!(twice["replays"], 2, "{twice}");
    assert_eq!(twice["identical"], true, "{twice}");

    // Without the bug the same actions pass, and so does a batch.
    let fixed = json(
        &project.tear(&["test", "counter.tear.ts", "--replay", &token]),
        0,
    );
    assert_eq!(fixed["reproducedFailure"], false, "{fixed}");
    assert_eq!(fixed["failure"], Value::Null, "{fixed}");
    let passing = json(
        &project.tear(&["test", "counter.tear.ts", "--runs", "5"]),
        0,
    );
    assert_eq!(passing["status"], "pass", "{passing}");
    assert_eq!(passing["passed"], 5, "{passing}");
    assert_eq!(passing["failedRuns"], 0, "{passing}");

    // --out saves the same report it prints.
    let out_file = project.path().join("report.json");
    let saved = json(
        &project.tear(&[
            "test",
            "counter.tear.ts",
            "--plant-bug",
            "--runs",
            "5",
            "--out",
            out_file.to_str().unwrap(),
        ]),
        1,
    );
    let written: Value = serde_json::from_slice(&std::fs::read(&out_file).unwrap()).unwrap();
    assert_eq!(written, saved, "the file holds the report");

    // The human report names the failure and prints a replay command that runs as printed.
    let human = project.tear_human(&["test", "counter.tear.ts", "--plant-bug", "--runs", "20"]);
    assert_eq!(human.status.code(), Some(1), "{}", said(&human));
    let text = String::from_utf8_lossy(&human.stdout).into_owned();
    assert!(text.contains("FAIL test counter-ts"), "{text}");
    assert!(
        text.contains("failed: assert:count-agrees (assert)"),
        "{text}"
    );
    assert!(text.contains("state: {\"count\":1}"), "{text}");
    let replay = printed_replay(&text);
    assert_eq!(replay[0], "counter.tear.ts", "{text}");
    assert_eq!(&replay[1..3], ["--test", "counter-ts"], "{text}");
    assert_eq!(&replay[3..5], ["--plant-bug", "--replay"], "{text}");
    let mut args = vec!["test"];
    args.extend(replay.iter().map(String::as_str));
    let printed = json(&project.tear(&args), 1);
    assert_eq!(printed["reproducedFailure"], true, "{printed}");
}

#[test]
fn a_seed_range_runs_runs_trials_per_seed() {
    let project = Project::new();
    project.install("counter.tear.ts", fixtures::COUNTER);

    let rep = json(
        &project.tear(&["test", "counter.tear.ts", "--seeds", "1..3", "--runs", "4"]),
        0,
    );
    assert_eq!(rep["status"], "pass", "{rep}");
    assert_eq!(rep["runs"], 12, "{rep}");
    assert_eq!(rep["passed"], 12, "{rep}");
    let seeds: Vec<(u64, u64)> = rep["seeds"]
        .as_array()
        .unwrap()
        .iter()
        .map(|s| (s["seed"].as_u64().unwrap(), s["runs"].as_u64().unwrap()))
        .collect();
    assert_eq!(seeds, [(1, 4), (2, 4), (3, 4)], "{rep}");

    // A failing seed stops at its first failure: its report counts the trials that ran.
    let failing = json(
        &project.tear(&[
            "test",
            "counter.tear.ts",
            "--plant-bug",
            "--seeds",
            "1..3",
            "--runs",
            "4",
        ]),
        1,
    );
    assert_eq!(failing["status"], "fail", "{failing}");
    assert_eq!(failing["runs"], 3, "{failing}");
    assert_eq!(failing["passed"], 0, "{failing}");
    assert_eq!(failing["failedRuns"], 3, "{failing}");
    let seed_runs: Vec<u64> = failing["seeds"]
        .as_array()
        .unwrap()
        .iter()
        .map(|s| s["runs"].as_u64().unwrap())
        .collect();
    assert_eq!(seed_runs, [1, 1, 1], "{failing}");
    assert_eq!(
        seed_runs.iter().sum::<u64>(),
        failing["runs"].as_u64().unwrap(),
        "the seed counts add up to the summary"
    );
    let human = project.tear_human(&[
        "test",
        "counter.tear.ts",
        "--plant-bug",
        "--seeds",
        "1..3",
        "--runs",
        "4",
    ]);
    assert_eq!(human.status.code(), Some(1), "{}", said(&human));
    let text = String::from_utf8_lossy(&human.stdout).into_owned();
    assert!(text.contains("0/3 passed"), "{text}");
    assert!(text.contains("seeds 1\u{2013}3 (3 of 3)"), "{text}");
    assert_eq!(text.matches("  replay: ").count(), 1, "{text}");
    assert!(!text.contains("seed 1: FAIL"), "{text}");

    let both = project.tear(&["test", "counter.tear.ts", "--seed", "1", "--seeds", "1..2"]);
    assert_eq!(both.status.code(), Some(3), "{}", said(&both));
    assert!(said(&both).contains("--seed"), "{}", said(&both));
}

#[test]
fn a_time_budget_stops_a_long_batch_and_says_so() {
    let project = Project::new();
    project.install("counter.tear.ts", fixtures::COUNTER);

    let started = std::time::Instant::now();
    let out = project.tear(&[
        "test",
        "counter.tear.ts",
        "--runs",
        "100000",
        "--time",
        "2s",
        "--progress",
    ]);
    assert!(
        started.elapsed() < std::time::Duration::from_secs(10),
        "the budget ended the batch: {}",
        said(&out)
    );
    // Whether the budget expired before the first trial or after some ran is timing, so the
    // exit code follows the runs the report actually counted: none executed is unknown (2),
    // a partial batch that ran at least one trial and failed none is pass (0).
    let rep: Value = serde_json::from_slice(&out.stdout).unwrap_or_else(|e| {
        panic!(
            "{e}: {}\nstderr: {}",
            String::from_utf8_lossy(&out.stdout),
            String::from_utf8_lossy(&out.stderr)
        )
    });
    let runs = rep["runs"].as_u64().expect("a runs count");
    let (code, status) = if runs == 0 {
        (2, "unknown")
    } else {
        (0, "pass")
    };
    assert_eq!(out.status.code(), Some(code), "runs={runs}: {rep}");
    assert_eq!(rep["status"], status, "{rep}");
    assert_eq!(rep["verdict"], status, "{rep}");
    assert_eq!(rep["timeBudgetReached"], true, "{rep}");
    if runs > 0 {
        let progress = String::from_utf8_lossy(&out.stderr);
        assert!(progress.contains("tear: "), "{progress}");
        assert!(progress.contains("/100000 runs"), "{progress}");
    }
}

#[test]
fn a_zero_time_budget_runs_no_trials_and_is_unknown_not_pass() {
    let project = Project::new();
    project.install("counter.tear.ts", fixtures::COUNTER);

    let rep = json(
        &project.tear(&["test", "counter.tear.ts", "--time", "0s"]),
        2,
    );
    assert_eq!(rep["status"], "unknown", "{rep}");
    assert_eq!(rep["verdict"], "unknown", "{rep}");
    assert_eq!(rep["runs"], 0, "{rep}");
    assert_eq!(rep["timeBudgetReached"], true, "{rep}");
}

#[test]
fn a_zero_time_budget_over_seeds_is_unknown_when_no_seed_ran() {
    let project = Project::new();
    project.install("counter.tear.ts", fixtures::COUNTER);

    let rep = json(
        &project.tear(&["test", "counter.tear.ts", "--seeds", "1..3", "--time", "0s"]),
        2,
    );
    assert_eq!(rep["status"], "unknown", "{rep}");
    assert_eq!(rep["verdict"], "unknown", "{rep}");
    assert_eq!(rep["runs"], 0, "{rep}");
    assert_eq!(rep["timeBudgetReached"], true, "{rep}");
}

#[test]
fn rejected_runs_do_not_erase_previous_recordings() {
    for (file, spec) in [
        ("explore.system.ts", fixtures::SYSTEM),
        ("counter.tear.ts", fixtures::COUNTER),
    ] {
        let project = Project::new();
        project.install(file, spec);
        json(
            &project.tear(&[
                "test",
                file,
                "--runs",
                "1",
                "--max-steps",
                "1",
                "--record",
                "rec",
            ]),
            0,
        );
        let manifest = project.path().join("rec/manifest.json");
        let player = project.path().join("rec/index.html");
        let saved = std::fs::read(&manifest).unwrap();
        let html = std::fs::read(&player).unwrap();

        for flags in [["--time", "0s"], ["--replay", "tpbt1_truncated"]] {
            let rejected = project.tear(&["test", file, flags[0], flags[1], "--record", "rec"]);
            assert_eq!(rejected.status.code(), Some(3), "{}", said(&rejected));
            assert!(
                manifest.is_file(),
                "{file} {flags:?} removed the previous manifest"
            );
            assert_eq!(std::fs::read(&manifest).unwrap(), saved);
            assert_eq!(std::fs::read(&player).unwrap(), html);
        }
    }
}

#[test]
fn recording_a_zero_run_batch_errors_because_there_is_no_trial_to_record() {
    let project = Project::new();
    project.install("counter.tear.ts", fixtures::COUNTER);

    let out = project.tear(&["test", "counter.tear.ts", "--time", "0s", "--record", "rec"]);
    assert_eq!(out.status.code(), Some(3), "{}", said(&out));
    let text = said(&out);
    assert!(
        text.contains("--record: the run has no trial to record (it ran none)"),
        "{text}"
    );
}

#[test]
fn a_time_budget_is_refused_with_a_token_or_twice() {
    let project = Project::new();
    project.install("counter.tear.ts", fixtures::COUNTER);

    for args in [
        vec![
            "test",
            "counter.tear.ts",
            "--replay",
            "tpbt1_demo",
            "--time",
            "1s",
        ],
        vec![
            "test",
            "counter.tear.ts",
            "--shrink",
            "tpbt1_demo",
            "--time",
            "1s",
        ],
        vec!["test", "counter.tear.ts", "--twice", "--time", "1s"],
    ] {
        let out = project.tear(&args);
        assert_eq!(out.status.code(), Some(3), "{}", said(&out));
        assert!(said(&out).contains("--time"), "{}", said(&out));
    }
}

#[test]
fn a_seed_range_reports_progress_across_the_whole_sweep() {
    let project = Project::new();
    project.install("counter.tear.ts", fixtures::COUNTER);

    let out = project.tear_human(&[
        "test",
        "counter.tear.ts",
        "--seeds",
        "1..3",
        "--runs",
        "2",
        "--progress",
    ]);
    assert_eq!(out.status.code(), Some(0), "{}", said(&out));
    let progress = String::from_utf8_lossy(&out.stderr);
    // Two runs for each of three seeds: progress counts the whole sweep, not one seed's batch.
    assert!(progress.contains("/6 runs"), "{progress}");
    assert!(!progress.contains("/2 runs"), "{progress}");
}

#[test]
fn one_run_at_a_seed_is_a_range_of_one_and_the_failure_seed_reproduces() {
    let project = Project::new();
    project.install("counter.tear.ts", fixtures::COUNTER);

    let one = json(
        &project.tear(&["test", "counter.tear.ts", "--seed", "7", "--runs", "1"]),
        0,
    );
    let range = json(
        &project.tear(&["test", "counter.tear.ts", "--seeds", "7..7", "--runs", "1"]),
        0,
    );
    assert_eq!(
        one["lastReplayToken"], range["lastReplayToken"],
        "{one} {range}"
    );

    let found = json(
        &project.tear(&[
            "test",
            "counter.tear.ts",
            "--plant-bug",
            "--seed",
            "7",
            "--runs",
            "1",
        ]),
        1,
    );
    let seed = found["failure"]["seed"].as_u64().expect("a failure seed");
    let again = json(
        &project.tear(&[
            "test",
            "counter.tear.ts",
            "--plant-bug",
            "--seed",
            &seed.to_string(),
            "--runs",
            "1",
        ]),
        1,
    );
    assert_eq!(
        again["failure"]["replayToken"], found["failure"]["replayToken"],
        "the printed failure seed reproduces the trial"
    );

    let batch = json(
        &project.tear(&[
            "test",
            "counter.tear.ts",
            "--plant-bug",
            "--seed",
            "3",
            "--runs",
            "5",
        ]),
        1,
    );
    let seed = batch["failure"]["seed"]
        .as_u64()
        .expect("a failing run's seed");
    let again = json(
        &project.tear(&[
            "test",
            "counter.tear.ts",
            "--plant-bug",
            "--seed",
            &seed.to_string(),
            "--runs",
            "1",
        ]),
        1,
    );
    assert_eq!(
        again["failure"]["replayToken"], batch["failure"]["replayToken"],
        "a failing run's seed reproduces it as one trial"
    );
}

#[test]
fn keep_going_reports_each_distinct_failure_identity() {
    let project = Project::new();
    project.install("keepgoing.tear.ts", fixtures::KEEPGOING);

    let rep = json(
        &project.tear(&[
            "test",
            "keepgoing.tear.ts",
            "--runs",
            "20",
            "--keep-going",
            "--no-shrink",
        ]),
        1,
    );
    assert_eq!(rep["status"], "fail", "{rep}");
    assert_eq!(rep["runs"], 20, "{rep}");
    let failures = rep["failures"].as_array().unwrap();
    let names: Vec<&str> = failures
        .iter()
        .map(|f| f["origin"]["operator"].as_str().unwrap())
        .collect();
    assert_eq!(names, ["assert:bad-a", "assert:bad-b"], "{rep}");
    assert_eq!(rep["failure"], failures[0], "{rep}");
    assert!(rep["failedRuns"].as_u64().unwrap() > 0, "{rep}");
    let occurrences = rep["occurrences"].as_array().unwrap();
    assert!(
        occurrences
            .iter()
            .any(|o| o["origin"]["operator"] == "assert:bad-b"),
        "{rep}"
    );

    // Without --keep-going the first identity ends the batch.
    let first = json(
        &project.tear(&["test", "keepgoing.tear.ts", "--runs", "20"]),
        1,
    );
    assert_eq!(first["runs"], 1, "{first}");
    assert_eq!(first["failures"].as_array().unwrap().len(), 1, "{first}");
}

#[test]
fn known_bugs_skip_stop_or_fail_by_masks() {
    let project = Project::new();
    project.install("masks.tear.ts", fixtures::MASKS);

    let skipped = json(
        &project.tear(&["test", "masks.tear.ts", "--plant-bug", "--runs", "3"]),
        0,
    );
    assert_eq!(skipped["status"], "pass", "{skipped}");
    assert_eq!(skipped["runs"], 3, "{skipped}");
    assert_eq!(
        skipped["maskedBugs"],
        json!({ "known-flaky": 3 }),
        "{skipped}"
    );
    assert_eq!(skipped["masked"], true, "{skipped}");
    assert_eq!(
        skipped["maskedIssues"],
        json!({ "known-flaky": "TICKET-1" }),
        "{skipped}"
    );
    assert_eq!(skipped["failure"], Value::Null, "{skipped}");
    assert!(
        skipped["totalSteps"].as_u64().unwrap() >= 3,
        "each masked Risky step is counted: {skipped}"
    );
    let skipped_token = skipped["lastReplayToken"]
        .as_str()
        .expect("a token")
        .to_owned();
    let replayed = json(
        &project.tear(&[
            "test",
            "masks.tear.ts",
            "--plant-bug",
            "--replay",
            &skipped_token,
        ]),
        0,
    );
    assert_eq!(
        replayed["maskedBugs"],
        json!({ "known-flaky": 1 }),
        "{replayed}"
    );
    assert!(
        replayed["totalSteps"].as_u64().unwrap() >= 1,
        "the masked Risky step replays: {replayed}"
    );
    let replayed_steps = replayed["steps"].as_array().unwrap();
    assert!(!replayed_steps.is_empty(), "{replayed}");
    assert_eq!(
        replayed_steps.last().unwrap()["step"],
        json!({ "op": "Risky" }),
        "the replay ends at its masked step: {replayed}"
    );
    let human = said(&project.tear_human(&["test", "masks.tear.ts", "--plant-bug", "--runs", "3"]));
    assert!(human.contains("PASS (masked) test masks-ts"), "{human}");
    assert!(
        human.contains(
            "  masked: known-flaky x3 (TICKET-1) (known bugs hit and skipped; --masks run fails on them)"
        ),
        "{human}"
    );

    let stopped = json(
        &project.tear(&[
            "test",
            "masks.tear.ts",
            "--plant-bug",
            "--runs",
            "3",
            "--masks",
            "stop",
        ]),
        0,
    );
    assert_eq!(stopped["status"], "pass", "{stopped}");
    assert_eq!(stopped["runs"], 1, "stop ends the batch: {stopped}");
    assert_eq!(stopped["masked"], true, "{stopped}");
    assert_eq!(
        stopped["maskedBugs"],
        json!({ "known-flaky": 1 }),
        "{stopped}"
    );
    assert!(
        stopped["totalSteps"].as_u64().unwrap() >= 1,
        "the masked Risky step is counted: {stopped}"
    );
    let run = json(
        &project.tear(&[
            "test",
            "masks.tear.ts",
            "--plant-bug",
            "--runs",
            "3",
            "--masks",
            "run",
        ]),
        1,
    );
    assert_eq!(run["status"], "fail", "{run}");
    assert_eq!(run["masked"], false, "{run}");
    assert_eq!(run["maskedBugs"], json!({}), "{run}");
    assert_eq!(run["maskedIssues"], json!({}), "{run}");
    assert_eq!(
        run["failure"]["origin"],
        json!({ "property": "masks-ts", "operator": "known-bug:known-flaky", "verdict": "knownBug" }),
        "{run}"
    );
    assert_eq!(run["failure"]["kind"]["kind"], "knownBug", "{run}");
    assert_eq!(run["failure"]["kind"]["name"], "known-flaky", "{run}");
    assert_eq!(run["failure"]["kind"]["issue"], "TICKET-1", "{run}");
    let steps = run["failure"]["steps"].as_array().unwrap();
    assert_eq!(steps.len(), 1, "{run}");
    assert_eq!(steps[0]["step"], json!({ "op": "Risky" }), "{run}");

    let fixed = json(&project.tear(&["test", "masks.tear.ts", "--runs", "3"]), 0);
    assert_eq!(fixed["masked"], false, "{fixed}");
    assert_eq!(fixed["maskedBugs"], json!({}), "{fixed}");
    assert_eq!(fixed["runs"], 3, "{fixed}");
}

#[test]
fn concurrent_actions_are_one_step() {
    let project = Project::new();
    project.install("concurrency.tear.ts", fixtures::CONCURRENCY);

    let rep = json(
        &project.tear(&["test", "concurrency.tear.ts", "--plant-bug", "--runs", "50"]),
        1,
    );
    assert_eq!(operator(&rep), "assert:count-agrees", "{rep}");
    let steps = rep["failure"]["steps"].as_array().unwrap();
    assert_eq!(steps.len(), 1, "the round shrinks to one step: {rep}");
    assert_eq!(
        steps[0]["step"],
        json!({ "round": [{ "op": "Deposit" }, { "op": "Deposit" }] }),
        "{rep}"
    );
    assert_eq!(
        steps[0]["reply"],
        json!([{ "count": 1 }, { "count": 1 }]),
        "{rep}"
    );
    assert_eq!(steps[0]["state"], json!({ "count": 2 }), "{rep}");
    assert_eq!(steps[0]["snapshot"], json!({ "count": 1 }), "{rep}");
    assert_eq!(rep["failure"]["unshrunkSteps"], 2, "{rep}");

    // One action at a time, the lost update cannot happen.
    let sequential = json(
        &project.tear(&[
            "test",
            "concurrency.tear.ts",
            "--plant-bug",
            "--runs",
            "10",
            "--concurrency",
            "1",
        ]),
        0,
    );
    assert_eq!(sequential["status"], "pass", "{sequential}");
    let fixed = json(
        &project.tear(&["test", "concurrency.tear.ts", "--runs", "10"]),
        0,
    );
    assert_eq!(fixed["status"], "pass", "{fixed}");
}

#[test]
fn a_file_runs_every_test_and_a_positional_filters_by_id() {
    let project = Project::new();
    project.install("list.tear.ts", fixtures::LIST);

    let both = json(&project.tear(&["test", "list.tear.ts", "--runs", "2"]), 0);
    assert_eq!(both["status"], "pass", "{both}");
    let tests = both["tests"].as_array().unwrap();
    assert_eq!(tests.len(), 2, "{both}");
    assert_eq!(tests[0]["test"], "a-test", "{both}");
    assert_eq!(tests[0]["status"], "pass", "{both}");
    assert_eq!(tests[0]["report"]["testId"], "a-test", "{both}");
    assert_eq!(tests[1]["test"], "b-test", "{both}");
    assert!(both.get("models").is_none(), "{both}");

    let one = json(
        &project.tear(&["test", "list.tear.ts", "a-test", "--runs", "2"]),
        0,
    );
    assert_eq!(one["testId"], "a-test", "{one}");
    assert_eq!(one["runs"], 2, "{one}");

    let missing = project.tear(&["test", "list.tear.ts", "nope"]);
    assert_eq!(missing.status.code(), Some(3), "{}", said(&missing));
    assert!(
        said(&missing).contains("no test \"nope\" found"),
        "{}",
        said(&missing)
    );
}

#[test]
fn a_rust_crate_is_built_and_run_as_the_host() {
    let manifest = rust_host_manifest();
    let root = repo_root();
    let manifest = manifest.to_str().unwrap();

    let rep = json(
        &run_tear(&root, &["test", manifest, "--plant-bug", "--runs", "20"]),
        1,
    );
    assert_eq!(rep["testId"], "rust-counter", "{rep}");
    assert_eq!(operator(&rep), "assert:count-agrees", "{rep}");
    assert_eq!(rep["failure"]["kind"]["phase"], "check", "{rep}");
    let steps = rep["failure"]["steps"].as_array().unwrap();
    assert_eq!(steps.len(), 3, "{rep}");
    assert_eq!(steps[2]["step"], json!({ "kind": "inc" }), "{rep}");
    assert_eq!(steps[2]["state"], json!({ "promised": 3 }), "{rep}");
    let token = rep["failure"]["replayToken"].as_str().unwrap().to_owned();
    let replayed = json(
        &run_tear(
            &root,
            &["test", manifest, "--plant-bug", "--replay", &token],
        ),
        1,
    );
    assert_eq!(replayed["reproducedFailure"], true, "{replayed}");

    let fixed = json(&run_tear(&root, &["test", manifest, "--runs", "5"]), 0);
    assert_eq!(fixed["status"], "pass", "{fixed}");
    assert_eq!(fixed["passed"], 5, "{fixed}");
    let cached = json(
        &run_tear(&root, &["test", manifest, "--runs", "2", "--no-build"]),
        0,
    );
    assert_eq!(cached["status"], "pass", "{cached}");

    // The crate's directory is a target too.
    let dir = support::fixture("rust-host");
    let by_dir = json(
        &run_tear(&root, &["test", dir.to_str().unwrap(), "--runs", "2"]),
        0,
    );
    assert_eq!(by_dir["testId"], "rust-counter", "{by_dir}");
}

#[test]
fn a_rust_crate_is_rebuilt_when_a_path_dependency_changes() {
    // The host crate tests a library it depends on by path, as an app's own crate is tested.
    // The library's source sits outside the host crate, so only cargo knows the host reads it.
    let project = Project::new();
    let crates = repo_root().join("crates");
    project.write(
        "app/Cargo.toml",
        "[package]\nname = \"app\"\nversion = \"0.1.0\"\nedition = \"2021\"\n\n[lib]\npath = \"lib.rs\"\n",
    );
    project.write("app/lib.rs", "pub const STEP: u64 = 1;\n");
    project.write(
        "host/Cargo.toml",
        &format!(
            "[package]\nname = \"tear-cli-path-dep-host\"\nversion = \"0.1.0\"\nedition = \"2021\"\n\n\
             [workspace]\n\n[dependencies]\napp = {{ path = \"../app\" }}\nserde_json = \"1\"\n\
             tear-protocol = {{ path = {:?} }}\ntear-host = {{ path = {:?}, optional = true }}\n",
            crates.join("tear-protocol"),
            crates.join("tear-host"),
        ),
    );
    project.copy("host/Cargo.lock", &support::fixture("rust-host/Cargo.lock"));
    let main = std::fs::read_to_string(support::fixture("rust-host/src/main.rs")).unwrap();
    let counted = "counter.n += if counter.bug && counter.n == 2 { 2 } else { 1 };";
    assert!(main.contains(counted), "the fixture host changed");
    project.write(
        "host/src/main.rs",
        &main.replace(
            counted,
            "counter.n += if counter.bug && counter.n == 2 { 2 } else { app::STEP };",
        ),
    );
    // The dependencies are built once and shared between runs of this test.
    let target = support::target_dir()
        .parent()
        .unwrap()
        .join("tear-cli-path-dep-host");
    let run = || {
        Command::new(tear_bin())
            .args(["--json", "test", "host/Cargo.toml", "--runs", "5"])
            .current_dir(project.path())
            .env("CARGO_TARGET_DIR", &target)
            .output()
            .unwrap()
    };

    let passed = json(&run(), 0);
    assert_eq!(passed["status"], "pass", "{passed}");

    // The library now counts two per step: a binary built before this edit still counts one.
    project.write("app/lib.rs", "pub const STEP: u64 = 2;\n");
    let failed = json(&run(), 1);
    assert_eq!(operator(&failed), "assert:count-agrees", "{failed}");

    // Nothing changed since: the binary runs without cargo, which would re-link it under a
    // parallel run of the same crate.
    let again = run();
    json(&again, 1);
    let said = String::from_utf8_lossy(&again.stderr);
    assert!(!said.contains("Finished"), "cargo ran: {said}");
}

/// The layout the issue reports: a host crate whose app is a path dependency next to it
/// (`step = { path = "../rust-host-step" }`), copied so a test may edit the app.
fn rust_host_with_a_path_dependency() -> tempfile::TempDir {
    fn copy_tree(from: &Path, to: &Path) {
        std::fs::create_dir_all(to).unwrap();
        for entry in std::fs::read_dir(from).unwrap().flatten() {
            let target = to.join(entry.file_name());
            if entry.file_type().unwrap().is_dir() {
                copy_tree(&entry.path(), &target);
            } else {
                std::fs::copy(entry.path(), target).unwrap();
            }
        }
    }

    let dir = tempfile::tempdir().unwrap();
    copy_tree(&fixture("rust-host"), &dir.path().join("host"));
    copy_tree(
        &fixture("rust-host-step"),
        &dir.path().join("rust-host-step"),
    );
    let manifest = dir.path().join("host/Cargo.toml");
    let raw = std::fs::read_to_string(&manifest).unwrap();
    let crates = format!("{}/crates/", repo_root().display());
    let raw = raw.replace("../../../../../crates/", &crates).replace(
        "[dependencies]\n",
        "[dependencies]\nstep = { path = \"../rust-host-step\" }\n",
    );
    std::fs::write(&manifest, raw).unwrap();
    let main = dir.path().join("host/src/main.rs");
    let source = std::fs::read_to_string(&main).unwrap();
    let counted = "counter.n += if counter.bug && counter.n == 2 { 2 } else { 1 };";
    assert!(source.contains(counted), "the fixture host changed");
    std::fs::write(
        &main,
        source.replace(
            counted,
            "counter.n += if counter.bug && counter.n == 2 { 2 } else { step::STEP };",
        ),
    )
    .unwrap();
    dir
}

#[test]
fn a_rust_crate_is_rebuilt_after_a_path_dependency_edit_and_reused_when_unchanged() {
    let project = rust_host_with_a_path_dependency();
    let manifest = project.path().join("host/Cargo.toml");
    let manifest = manifest.to_str().unwrap().to_owned();
    let bin = project.path().join("host/target/debug").join(format!(
        "tear-cli-test-host{}",
        std::env::consts::EXE_SUFFIX
    ));

    let first = json(
        &run_tear(project.path(), &["test", &manifest, "--runs", "5"]),
        0,
    );
    assert_eq!(first["status"], "pass", "{first}");

    // Nothing changed, so the binary the first run built is the one the second run tests.
    let built = std::fs::metadata(&bin).unwrap().modified().unwrap();
    let again = json(
        &run_tear(project.path(), &["test", &manifest, "--runs", "5"]),
        0,
    );
    assert_eq!(again["status"], "pass", "{again}");
    assert_eq!(
        std::fs::metadata(&bin).unwrap().modified().unwrap(),
        built,
        "nothing changed, so the binary must not be rebuilt"
    );

    // The app's step changes: the next run must test the new code, not the old binary.
    std::thread::sleep(std::time::Duration::from_millis(20));
    std::fs::write(
        project.path().join("rust-host-step/src/lib.rs"),
        "pub const STEP: u64 = 2;\n",
    )
    .unwrap();
    let changed = json(
        &run_tear(project.path(), &["test", &manifest, "--runs", "5"]),
        1,
    );
    assert_eq!(operator(&changed), "assert:count-agrees", "{changed}");
    assert_eq!(changed["failure"]["kind"]["phase"], "check", "{changed}");
}

#[test]
fn a_rerun_if_changed_dot_host_is_not_rebuilt_when_unchanged() {
    let project = rust_host_with_a_path_dependency();
    let target = project.path().join("host/target");
    assert_a_rerun_if_changed_host_is_not_rebuilt(&project, &target, ".");
}

#[cfg(unix)]
#[test]
fn a_rerun_if_changed_dot_host_with_a_symlinked_target_dir_is_not_rebuilt_when_unchanged() {
    let project = rust_host_with_a_path_dependency();
    // `CARGO_TARGET_DIR` reached through a symlink, as `/tmp` and `/var` are on macOS: tear
    // reads the crate from its real path, so the target dir must be compared the same way.
    let link = project.path().join("link");
    std::os::unix::fs::symlink(project.path(), &link).unwrap();
    assert_a_rerun_if_changed_host_is_not_rebuilt(&project, &link.join("host/target"), ".");
}

#[cfg(unix)]
#[test]
fn a_rerun_if_changed_dot_host_whose_target_dir_is_a_symlink_is_not_rebuilt_when_unchanged() {
    let project = rust_host_with_a_path_dependency();
    // `target` itself a symlink to a build cache in the crate, named by its canonical path so
    // only the link is in play.
    let host = std::fs::canonicalize(project.path().join("host")).unwrap();
    let cache = host.join("build-cache");
    std::fs::create_dir(&cache).unwrap();
    let target = host.join("target");
    std::os::unix::fs::symlink(&cache, &target).unwrap();
    assert_a_rerun_if_changed_host_is_not_rebuilt(&project, &target, ".");
}

#[cfg(unix)]
#[test]
fn a_rerun_if_changed_target_host_with_a_symlinked_parent_is_not_rebuilt_when_unchanged() {
    let project = rust_host_with_a_path_dependency();
    // The build script names the target dir itself, which cargo lists by the crate's real
    // path, while `CARGO_TARGET_DIR` reaches it through a symlinked parent.
    let link = project.path().join("link");
    std::os::unix::fs::symlink(project.path(), &link).unwrap();
    assert_a_rerun_if_changed_host_is_not_rebuilt(&project, &link.join("host/target"), "target");
}

/// Runs the host whose build script prints `cargo:rerun-if-changed=<listed>` three times
/// against `target`: unchanged it is reused, and after an edit the new code is tested.
fn assert_a_rerun_if_changed_host_is_not_rebuilt(
    project: &tempfile::TempDir,
    target: &Path,
    listed: &str,
) {
    std::fs::write(
        project.path().join("host/build.rs"),
        format!("fn main() {{\n    println!(\"cargo:rerun-if-changed={listed}\");\n}}\n"),
    )
    .unwrap();
    let manifest = project.path().join("host/Cargo.toml");
    let manifest = manifest.to_str().unwrap().to_owned();
    let bin = target.join("debug").join(format!(
        "tear-cli-test-host{}",
        std::env::consts::EXE_SUFFIX
    ));
    let run = || {
        Command::new(tear_bin())
            .args(["--json", "test", &manifest, "--runs", "3"])
            .current_dir(project.path())
            .env("CARGO_TARGET_DIR", target)
            .output()
            .unwrap()
    };

    let first = json(&run(), 0);
    assert_eq!(first["status"], "pass", "{first}");
    let built = std::fs::metadata(&bin).unwrap().modified().unwrap();

    // The build script names the target dir or a directory holding it: the files cargo writes
    // there after linking must not make the binary stale.
    let again = run();
    json(&again, 0);
    let said = String::from_utf8_lossy(&again.stderr);
    assert!(
        !said.contains("Compiling"),
        "cargo rebuilt the host: {said}"
    );
    assert_eq!(
        std::fs::metadata(&bin).unwrap().modified().unwrap(),
        built,
        "nothing changed, so the binary must not be rebuilt"
    );

    // The app's step changes: the next run must test the new code, not the old binary.
    std::thread::sleep(std::time::Duration::from_millis(20));
    std::fs::write(
        project.path().join("rust-host-step/src/lib.rs"),
        "pub const STEP: u64 = 2;\n",
    )
    .unwrap();
    let changed = json(&run(), 1);
    assert_eq!(operator(&changed), "assert:count-agrees", "{changed}");
    assert_eq!(changed["failure"]["kind"]["phase"], "check", "{changed}");
}

#[test]
fn a_host_command_serves_its_tests_to_tear() {
    let root = repo_root();
    // Build the fixture once so --host has a binary.
    let built = json(
        &run_tear(
            &root,
            &[
                "test",
                rust_host_manifest().to_str().unwrap(),
                "--runs",
                "2",
            ],
        ),
        0,
    );
    assert_eq!(built["status"], "pass", "{built}");
    let bin = rust_host_bin();
    let command = bin.to_str().unwrap();

    let rep = json(
        &run_tear(
            &root,
            &[
                "test",
                "--host",
                command,
                "rust-counter",
                "--plant-bug",
                "--runs",
                "20",
            ],
        ),
        1,
    );
    assert_eq!(rep["testId"], "rust-counter", "{rep}");
    assert_eq!(operator(&rep), "assert:count-agrees", "{rep}");
    assert!(
        rep["target"].as_str().unwrap().starts_with("--host "),
        "{rep}"
    );

    let fixed = json(
        &run_tear(
            &root,
            &["test", "--host", command, "rust-counter", "--runs", "3"],
        ),
        0,
    );
    assert_eq!(fixed["passed"], 3, "{fixed}");
}

#[test]
fn a_host_command_that_throws_in_describe_shows_the_throwing_line() {
    let project = Project::new();
    project.write(
        "host.ts",
        r#"import { host, serveTests } from "@tear/host";
const app = host({ open: () => 0, act: () => 0 });
function limit(): number {
  throw new Error("no limit is set");
}
await serveTests([{ id: "m", get maxSteps() { return limit(); }, hosts: { app }, choices: () => [] }]);
"#,
    );
    let out = project.tear_human(&["test", "--host", &format!("{} host.ts", support::bun())]);
    assert_eq!(out.status.code(), Some(3), "{}", said(&out));
    let err = String::from_utf8_lossy(&out.stderr);
    let lines: Vec<&str> = err.lines().collect();
    assert!(lines[0].ends_with("no limit is set"), "{err}");
    assert!(lines[1].starts_with("  at limit ("), "{err}");
    assert!(lines[1].contains("host.ts:4:"), "{err}");
}

#[test]
fn a_host_inherits_the_parent_environment_and_passes_through_listed_variables() {
    let root = repo_root();
    let built = json(
        &run_tear(
            &root,
            &[
                "test",
                rust_host_manifest().to_str().unwrap(),
                "--test",
                "rust-counter",
                "--runs",
                "1",
            ],
        ),
        0,
    );
    assert_eq!(built["status"], "pass", "{built}");
    let bin = rust_host_bin();
    let command = bin.to_str().unwrap();
    let parent = [
        ("RUST_HOST_ENV_TESTS", "1"),
        ("TEAR_PROBE", "hello"),
        ("BUN_OPTIONS", "--preload=/tmp/tear-tracer.js"),
    ];

    // Unset: the child keeps inheriting the parent's variables, and tear's own values win.
    let out = run_tear_env(
        &root,
        &["test", "--host", command, "rust-env-unset", "--runs", "1"],
        &parent,
    );
    let rep = json(&out, 0);
    assert_eq!(rep["testId"], "rust-env-unset", "{rep}");

    // Set: the listed variables are applied over the values tear set itself.
    let mut env = parent.to_vec();
    env.push(("TEAR_PASSTHROUGH_ENV", "TEAR_PROBE,BUN_OPTIONS,TZ"));
    env.push(("TZ", "Pacific/Auckland"));
    let out = run_tear_env(
        &root,
        &[
            "test",
            "--host",
            command,
            "rust-env-passthrough",
            "--runs",
            "1",
        ],
        &env,
    );
    let rep = json(&out, 0);
    assert_eq!(rep["testId"], "rust-env-passthrough", "{rep}");
}

#[cfg(unix)]
struct HostGuard(Child);

#[cfg(unix)]
impl Drop for HostGuard {
    fn drop(&mut self) {
        let _ = self.0.kill();
        let _ = self.0.wait();
    }
}

/// Reads tear's `tear: listening on <PATH> (TEAR_SOCKET_TOKEN=<TOKEN>)` banner, checks the
/// address is the socket the test named, and returns the token the host must send.
#[cfg(unix)]
fn read_listen_token(stderr: &mut BufReader<std::process::ChildStderr>, path: &Path) -> String {
    let deadline = Instant::now() + Duration::from_secs(120);
    let mut seen = String::new();
    loop {
        let mut line = String::new();
        let read = stderr.read_line(&mut line).expect("read tear's stderr");
        assert!(
            read > 0,
            "tear exited before it said where it listens; stderr: {seen}"
        );
        seen.push_str(&line);
        if let Some(rest) = line.trim_end().strip_prefix("tear: listening on ") {
            let (addr, token) = rest
                .split_once(" (TEAR_SOCKET_TOKEN=")
                .unwrap_or_else(|| panic!("tear printed no token: {rest:?}"));
            assert_eq!(Path::new(addr), path, "tear printed {addr:?}");
            let token = token
                .strip_suffix(')')
                .unwrap_or_else(|| panic!("unterminated token: {rest:?}"));
            return token.to_owned();
        }
        assert!(
            Instant::now() < deadline,
            "tear never said where it listens; stderr: {seen}"
        );
    }
}

#[cfg(unix)]
#[test]
fn listen_waits_for_a_host_started_elsewhere() {
    let root = repo_root();
    let manifest = rust_host_manifest();
    let manifest = manifest.to_str().unwrap();
    // Build the fixture first.
    let built = json(&run_tear(&root, &["test", manifest, "--runs", "2"]), 0);
    assert_eq!(built["status"], "pass", "{built}");
    let bin = rust_host_bin();

    for (plant, runs, code) in [(false, 3, 0), (true, 20, 1)] {
        let runs = runs.to_string();
        let dir = tempfile::tempdir().unwrap();
        let sock = dir.path().join("host.sock");
        let mut args = vec![
            "--json",
            "test",
            manifest,
            "rust-counter",
            "--listen",
            sock.to_str().unwrap(),
            "--runs",
            &runs,
        ];
        if plant {
            args.push("--plant-bug");
        }
        let mut run = Command::new(tear_bin())
            .args(&args)
            .current_dir(&root)
            .stdout(Stdio::piped())
            .stderr(Stdio::piped())
            .spawn()
            .unwrap();
        let mut stderr = BufReader::new(run.stderr.take().expect("tear's stderr"));
        let token = read_listen_token(&mut stderr, &sock);

        let host = Command::new(&bin)
            .env("TEAR_SOCKET", &sock)
            .env("TEAR_SOCKET_TOKEN", &token)
            .current_dir(&root)
            .stdout(Stdio::null())
            .stderr(Stdio::null())
            .spawn()
            .unwrap();
        let mut host = HostGuard(host);
        let mut stdout = run.stdout.take().expect("tear's stdout");
        let drained = std::thread::spawn(move || {
            let mut buf = Vec::new();
            stdout.read_to_end(&mut buf).expect("read tear's stdout");
            buf
        });
        let status = run.wait().unwrap();
        let mut rest = String::new();
        stderr.read_to_string(&mut rest).expect("tear's stderr");
        let stdout = drained.join().expect("join stdout");
        assert_eq!(
            status.code(),
            Some(code),
            "plant={plant}: stdout={} stderr={rest}",
            String::from_utf8_lossy(&stdout)
        );
        let rep: Value = serde_json::from_slice(&stdout).unwrap();
        assert_eq!(rep["testId"], "rust-counter", "{rep}");
        if plant {
            assert_eq!(operator(&rep), "assert:count-agrees", "{rep}");
        } else {
            assert_eq!(rep["passed"], 3, "{rep}");
        }
        // tear hung up, so the host's serve returned and it exited.
        let status = host.0.wait().unwrap();
        assert!(status.success(), "{status:?}");
    }
}

/// A --twice replay whose runs diverge must still print a failure either run reproduced, and
/// name the first step and field that differed.
#[test]
fn a_diverging_twice_replay_shows_the_failure_and_the_first_difference() {
    let project = Project::new();
    project.install("drift.tear.ts", fixtures::DRIFT);

    let found = json(
        &project.tear(&["test", "drift.tear.ts", "--runs", "1", "--no-shrink"]),
        1,
    );
    let token = found["failure"]["replayToken"].as_str().unwrap().to_owned();

    let out = project.tear(&["test", "drift.tear.ts", "--replay", &token, "--twice"]);
    let rep = json(&out, 1);
    assert_eq!(rep["status"], "fail", "{rep}");
    assert_eq!(rep["identical"], false, "{rep}");
    assert_eq!(rep["reproducedFailure"], true, "{rep}");
    assert_eq!(operator(&rep), "assert:second-open", "{rep}");
    assert_eq!(rep["divergence"]["step"], 0, "{rep}");
    assert_eq!(rep["divergence"]["field"], "reply", "{rep}");
    assert_eq!(rep["divergence"]["path"], "n", "{rep}");
    assert_eq!(rep["divergence"]["first"], json!(1), "{rep}");
    assert_eq!(rep["divergence"]["second"], json!(2), "{rep}");

    let human = project.tear_human(&["test", "drift.tear.ts", "--replay", &token, "--twice"]);
    assert_eq!(human.status.code(), Some(1), "{}", said(&human));
    let text = String::from_utf8_lossy(&human.stdout).into_owned();
    assert!(text.contains("diverged across replays"), "{text}");
    assert!(text.contains("failed: assert:second-open"), "{text}");
    assert!(text.contains("steps:"), "{text}");
    assert!(text.contains("replay: tear test"), "{text}");
    assert!(
        text.contains("diverged at step 1 reply.n: 1 -> 2"),
        "{text}"
    );
}

/// --record's refusal names how many tests matched: --runs doesn't narrow the choice.
#[test]
fn record_names_how_many_tests_matched() {
    let project = Project::new();
    project.install("counter.tear.ts", fixtures::COUNTER);
    project.install("recording.tear.ts", fixtures::RECORDING);

    let out = project.tear(&["test", "--record", "rec"]);
    assert_eq!(out.status.code(), Some(3), "{}", said(&out));
    let text = said(&out);
    assert!(text.contains("2 tests matched"), "{text}");
    assert!(text.contains("--test"), "{text}");
}

#[test]
fn usage_errors_name_the_flag_and_the_command() {
    let project = Project::new();
    project.install("counter.tear.ts", fixtures::COUNTER);

    for (args, what) in [
        (vec!["test", "counter.tear.ts", "--novelty"], "--novelty"),
        (
            vec![
                "test",
                "counter.tear.ts",
                "--replay",
                "tpbt1_demo",
                "--runs",
                "5",
            ],
            "--runs",
        ),
        (vec!["test", "counter.tear.ts", "--twice"], "--twice"),
    ] {
        let out = project.tear(&args);
        assert_eq!(out.status.code(), Some(3), "{args:?}: {}", said(&out));
        assert!(said(&out).contains(what), "{args:?}: {}", said(&out));
    }

    let empty = Project::new();
    let none = empty.tear(&["test"]);
    assert_eq!(none.status.code(), Some(3), "{}", said(&none));
    assert!(said(&none).contains("no tests found"), "{}", said(&none));

    let both = project.tear(&["test", "counter.tear.ts", "--plant-bug", "--fixed"]);
    assert_eq!(both.status.code(), Some(3), "{}", said(&both));
    assert!(said(&both).contains("--plant-bug"), "{}", said(&both));
}

#[test]
fn a_pct_depth_above_max_is_a_usage_error_before_running() {
    let project = Project::new();
    project.install("counter.tear.ts", fixtures::COUNTER);
    for bad in ["pct:1025", "pct:4294967295"] {
        let out = project.tear(&["test", "counter.tear.ts", "--schedule", bad, "--runs", "1"]);
        let text = said(&out);
        assert_eq!(out.status.code(), Some(3), "{bad}: {text}");
        assert!(out.stdout.is_empty(), "a usage error, not a report: {text}");
        assert!(text.contains("--schedule"), "{bad}: {text}");
        assert!(text.contains("pct:<depth>"), "{bad}: {text}");
        assert!(text.contains("1024"), "{bad}: {text}");
    }
    // The maximum depth itself is accepted and runs.
    let out = project.tear(&[
        "test",
        "counter.tear.ts",
        "--schedule",
        "pct:1024",
        "--runs",
        "1",
    ]);
    assert_eq!(out.status.code(), Some(0), "{}", said(&out));
}

/// A replay token holds at most 16384 steps, so a longer --max-steps used to run a whole trial
/// and then panic encoding its token, printing no report even with --json. It is now refused
/// before any trial runs, like any other bad flag; the limit itself is still accepted.
#[test]
fn a_max_steps_above_the_replay_token_limit_is_a_usage_error_not_a_panic() {
    let project = Project::new();
    project.install("counter.tear.ts", fixtures::COUNTER);
    let refused =
        "error: --max-steps takes at most 16384 (the most steps a replay token holds), got 16385";

    let out = project.tear(&[
        "test",
        "counter.tear.ts",
        "--runs",
        "1",
        "--max-steps",
        "16385",
    ]);
    let text = said(&out);
    assert_eq!(out.status.code(), Some(3), "{text}");
    assert!(out.stdout.is_empty(), "a usage error, not a report: {text}");
    assert!(
        String::from_utf8_lossy(&out.stderr).contains(refused),
        "{text}"
    );
    assert!(!text.contains("panicked"), "{text}");

    let human = project.tear_human(&["test", "counter.tear.ts", "--max-steps=16385"]);
    assert_eq!(human.status.code(), Some(3), "{}", said(&human));
    assert!(said(&human).contains(refused), "{}", said(&human));

    // The limit itself still parses and runs (a zero time budget keeps the run short).
    let rep = json(
        &project.tear(&[
            "test",
            "counter.tear.ts",
            "--max-steps",
            "16384",
            "--time",
            "0s",
        ]),
        2,
    );
    assert_eq!(rep["verdict"], "unknown", "{rep}");
}

/// A --weight N above u32 used to wrap silently: Dec=4294967296 became weight 0, so Dec was
/// never chosen while Inc was offered and the planted Dec bug passed unseen. It is now refused
/// before any trial runs, as a system's --weight already was; u32::MAX itself is still accepted.
#[test]
fn a_weight_above_u32_is_a_usage_error_not_a_wrapped_weight() {
    let project = Project::new();
    project.install("counter.tear.ts", fixtures::COUNTER);
    let refused = "error: --weight takes at most 4294967295, got \"4294967296\"";

    let out = project.tear(&[
        "test",
        "counter.tear.ts",
        "--plant-bug",
        "--runs",
        "20",
        "--weight",
        "Dec=4294967296",
    ]);
    let text = said(&out);
    assert_eq!(out.status.code(), Some(3), "{text}");
    assert!(out.stdout.is_empty(), "a usage error, not a report: {text}");
    assert!(
        String::from_utf8_lossy(&out.stderr).contains(refused),
        "{text}"
    );

    let human = project.tear_human(&["test", "counter.tear.ts", "--weight=Dec=4294967296"]);
    assert_eq!(human.status.code(), Some(3), "{}", said(&human));
    assert!(said(&human).contains(refused), "{}", said(&human));

    // The largest u32 still parses and runs (a zero time budget keeps the run short).
    let rep = json(
        &project.tear(&[
            "test",
            "counter.tear.ts",
            "--weight",
            "Dec=4294967295",
            "--time",
            "0s",
        ]),
        2,
    );
    assert_eq!(rep["verdict"], "unknown", "{rep}");
}

/// --record for a single-host test: the recording trial's host gets <DIR>/host as its
/// recordDir, its frame series is collected into the manifest after the host exits, and the
/// steps are stamped with the frames' clock (the first frame is the epoch). Only the recording
/// trial gets a recordDir: the exploring trials don't.
#[test]
fn a_single_host_test_records_frames_and_stamps_its_steps() {
    let project = Project::new();
    project.install("recording.tear.ts", fixtures::RECORDING);
    let plain = json(
        &project.tear(&["test", "recording.tear.ts", "--runs", "3", "--seed", "1"]),
        0,
    );
    let out = project.tear(&[
        "test",
        "recording.tear.ts",
        "--runs",
        "3",
        "--seed",
        "1",
        "--record",
        "rec",
    ]);
    let rep = json(&out, 0);
    assert_eq!(
        rep["totalSteps"], plain["totalSteps"],
        "--record changed the run: {rep} {plain}"
    );
    assert_eq!(
        rep["lastReplayToken"], plain["lastReplayToken"],
        "--record changed the run: {rep} {plain}"
    );
    assert_eq!(rep["recording"]["frames"], 4, "{rep}");
    assert_eq!(rep["recording"]["steps"], 3, "{rep}");

    let rec = project.path().join("rec");
    let opens: Value =
        serde_json::from_str(&std::fs::read_to_string(rec.join("host/opens.json")).unwrap())
            .unwrap();
    assert_eq!(
        opens,
        json!({ "plain": 3, "recorded": 1 }),
        "only the recording trial got a recordDir"
    );
    let m: Value =
        serde_json::from_str(&std::fs::read_to_string(rec.join("manifest.json")).unwrap()).unwrap();
    assert_eq!(m["clock"], json!(true), "{m}");
    assert_eq!(m["hosts"], json!(["host"]), "{m}");
    assert_eq!(
        m["artifacts"],
        json!([{
            "node": "host",
            "kind": "frame-series",
            "mime": "application/vnd.tear.frame-series+jsonl",
            "path": "host/frames.jsonl",
            "host": "host",
            "meta": { "width": 8, "height": 6, "frames": 4 },
        }]),
        "{m}"
    );
    let frames: Vec<Value> = std::fs::read_to_string(rec.join("host/frames.jsonl"))
        .unwrap()
        .lines()
        .map(|l| serde_json::from_str(l).unwrap())
        .collect();
    assert_eq!(frames.len(), 4);
    assert_eq!(m["epochNs"], frames[0]["tNs"], "{m}");
    let steps = m["steps"].as_array().unwrap();
    assert_eq!(steps.len(), 3);
    for (i, step) in steps.iter().enumerate() {
        assert_eq!(step["tStartNs"], frames[i]["tNs"], "step {i}: {step}");
        assert_eq!(step["tEndNs"], frames[i + 1]["tNs"], "step {i}: {step}");
        assert_eq!(step["clockJumpMs"], 100.0, "step {i}: {step}");
    }

    // A recording replay run twice records both and keeps the last one's frames.
    let token = rep["lastReplayToken"].as_str().unwrap();
    let twice = json(
        &project.tear(&[
            "test",
            "recording.tear.ts",
            "--replay",
            token,
            "--twice",
            "--record",
            "rec2",
        ]),
        0,
    );
    assert_eq!(twice["identical"], true, "{twice}");
    assert_eq!(twice["recording"]["frames"], 4, "{twice}");
    let rec2 = project.path().join("rec2");
    let m2: Value =
        serde_json::from_str(&std::fs::read_to_string(rec2.join("manifest.json")).unwrap())
            .unwrap();
    assert_eq!(m2["clock"], json!(true), "{m2}");
    assert_eq!(m2["steps"][2]["tEndNs"], frames[3]["tNs"], "{m2}");
    let opens2: Value =
        serde_json::from_str(&std::fs::read_to_string(rec2.join("host/opens.json")).unwrap())
            .unwrap();
    assert_eq!(
        opens2,
        json!({ "plain": 0, "recorded": 2 }),
        "both replays recorded, neither was an exploring trial"
    );

    let info = json(&project.tear(&["view", "rec", "--info"]), 0);
    assert_eq!(info["frameCount"], 4, "{info}");
    assert_eq!(info["artifacts"][0]["path"], "host/frames.jsonl", "{info}");
    assert_eq!(info["artifacts"][0]["frames"], 4, "{info}");
}

#[test]
fn recording_refuses_to_replace_unrelated_project_files() {
    let project = Project::new();
    project.install("counter.tear.ts", fixtures::COUNTER);
    let source = project.write("host/main.ts", "export const app = true;");
    let html = project.write("index.html", "<title>my app</title>");
    let manifest = project.write("manifest.json", r#"{"name":"my app"}"#);
    let out = project.tear(&["test", "counter.tear.ts", "--runs", "1", "--record", "."]);
    assert!(source.is_file(), "removed host/main.ts: {}", said(&out));
    assert_eq!(
        std::fs::read_to_string(html).unwrap(),
        "<title>my app</title>"
    );
    assert_eq!(
        std::fs::read_to_string(manifest).unwrap(),
        r#"{"name":"my app"}"#
    );
    assert_eq!(out.status.code(), Some(3), "{}", said(&out));
    assert!(said(&out).contains("--record"), "{}", said(&out));
}

/// The fixture's wrapped driver error, and the same fixture with that cause taken off.
const DRIVER_CAUSE: &str = r#", { cause: new DatabaseError("deadlock detected", "40P01") }"#;
/// What an act failure from the fixture's host reads as on `dev`, before any cause.
const QUERY_FAILED: &str =
    "act (id 5): host error (defect): QueryError: Failed query: update accounts set balance = $1";

/// `tear test <file> --runs 1` on the fixture: its error-kind failure, asserting the identity.
fn act_error(project: &Project, file: &str) -> (String, String) {
    let rep = json(&project.tear(&["test", file, "--runs", "1"]), 1);
    assert_eq!(operator(&rep), "error:act", "{rep}");
    assert_eq!(rep["failure"]["kind"]["phase"], "act", "{rep}");
    let message = rep["failure"]["kind"]["message"]
        .as_str()
        .unwrap()
        .to_owned();
    let token = rep["failure"]["replayToken"].as_str().unwrap().to_owned();
    (message, token)
}

#[test]
fn a_host_error_shows_its_drivers_cause_and_code_under_the_orms_message() {
    // An ORM's "Failed query" over a Postgres driver's `40P01`: the reason the step failed is the cause.
    let project = Project::new();
    assert!(
        fixtures::CAUSE.contains(DRIVER_CAUSE),
        "the fixture host changed"
    );
    project.install("cause.tear.ts", fixtures::CAUSE);

    let (message, token) = act_error(&project, "cause.tear.ts");
    assert_eq!(
        message,
        format!("{QUERY_FAILED}\ncaused by: DatabaseError: deadlock detected (code 40P01)"),
        "the driver's error and its code must follow the ORM's message"
    );

    let human = project.tear_human(&["test", "cause.tear.ts", "--runs", "1"]);
    assert_eq!(human.status.code(), Some(1), "{}", said(&human));
    let text = said(&human);
    assert!(
        text.lines()
            .any(|l| l == "caused by: DatabaseError: deadlock detected (code 40P01)"),
        "{text}"
    );

    let replayed = json(
        &project.tear(&["test", "cause.tear.ts", "--replay", &token]),
        1,
    );
    assert_eq!(
        replayed["failure"]["kind"]["message"].as_str(),
        Some(message.as_str()),
        "a replay must print the same chain: {replayed}"
    );
}

/// The fixture's action: an emoji whose high half lands on the app's 6-code-unit cut.
const CUT_EMOJI: &str = r#"to: "hello👋""#;

#[test]
fn a_label_cut_inside_an_emoji_is_refused_by_name_not_as_a_malformed_frame() {
    // `"hello👋".slice(0, 6)` keeps a lone high surrogate: the host refuses the reply and says why.
    let project = Project::new();
    assert!(
        fixtures::LABEL.contains(CUT_EMOJI),
        "the fixture host changed"
    );
    project.install("label.tear.ts", fixtures::LABEL);

    let rep = json(&project.tear(&["test", "label.tear.ts", "--runs", "1"]), 1);
    assert_eq!(operator(&rep), "error:act", "{rep}");
    let message = rep["failure"]["kind"]["message"].as_str().unwrap();
    assert_eq!(
        message,
        r#"act (id 5): host error (protocol): the reply couldn't be encoded: the app string at key "label" holds half a character (a lone surrogate) and can't be sent as JSON: "hello\ud83d""#,
        "the failure must name the cut string, not a malformed frame"
    );
}

/// The fixture's send.
const SEND: &str = "w.hosts.app.send(a);";

/// The fixture app's cut.
const CUT: &str = "p.label = a.to.slice(0, 6);";

#[test]
fn an_event_cut_inside_an_emoji_fails_the_step_as_protocol_without_the_event() {
    // The event is the only cut value; the failure can't carry it, so it goes without it.
    let project = Project::new();
    for line in [SEND, CUT] {
        assert!(fixtures::LABEL.contains(line), "the fixture host changed");
    }
    let edited = fixtures::LABEL.replace(CUT, "p.label = a.to;").replace(
        SEND,
        r#"w.emit("renamed", { renamedTo: a.to.slice(0, 6) }); w.hosts.app.send(a);"#,
    );
    project.install("label.tear.ts", &edited);
    let rep = json(&project.tear(&["test", "label.tear.ts", "--runs", "1"]), 1);
    assert_eq!(operator(&rep), "error:act", "{rep}");
    let message = rep["failure"]["kind"]["message"].as_str().unwrap();
    assert_eq!(
        message,
        r#"act (id 5): host error (protocol): the reply couldn't be encoded: the app string at key "renamedTo" holds half a character (a lone surrogate) and can't be sent as JSON: "hello\ud83d""#
    );
}

#[test]
fn a_service_reply_cut_inside_an_emoji_fails_the_step_as_protocol() {
    // The service reply is the only cut value; the failure can't carry it, so it goes without it.
    let project = Project::new();
    for line in [SEND, CUT, "maxSteps: 1,"] {
        assert!(fixtures::LABEL.contains(line), "the fixture host changed");
    }
    let edited = fixtures::LABEL
        .replace(CUT, "p.label = a.to;")
        .replace("maxSteps: 1,", r#"maxSteps: 1, services: ["llm"],"#)
        .replace(
            SEND,
            r#"w.hosts.app.send(a); w.services.llm.reply("llm#1", { kind: "send", text: a.to.slice(0, 6) });"#,
        );
    project.install("label.tear.ts", &edited);
    let rep = json(&project.tear(&["test", "label.tear.ts", "--runs", "1"]), 1);
    assert_eq!(operator(&rep), "error:act", "{rep}");
    let message = rep["failure"]["kind"]["message"].as_str().unwrap();
    assert!(
        message.starts_with(r#"act (id 5): host error (protocol): the reply couldn't be encoded: the app string at key "text" holds half a character"#),
        "{message}"
    );
}

#[test]
fn a_label_with_a_whole_emoji_passes_with_the_emoji_intact() {
    // The other direction: a well-formed emoji is sent as is, and the test passes.
    let project = Project::new();
    assert!(
        fixtures::LABEL.contains(CUT_EMOJI),
        "the fixture host changed"
    );
    project.install(
        "label.tear.ts",
        &fixtures::LABEL.replace(CUT_EMOJI, r#"to: "hi 👋""#),
    );
    let rep = json(&project.tear(&["test", "label.tear.ts", "--runs", "1"]), 0);
    let token = rep["lastReplayToken"].as_str().unwrap();
    let replay = json(
        &project.tear(&["test", "label.tear.ts", "--replay", token]),
        0,
    );
    assert_eq!(replay["steps"][0]["reply"]["label"], "hi 👋", "{replay}");
}

#[test]
fn a_host_error_without_a_cause_reads_as_before_with_the_same_identity_and_token() {
    // The chain only adds lines: no cause, no change, and the cause never reaches the identity or the tape.
    let project = Project::new();
    assert!(
        fixtures::CAUSE.contains(DRIVER_CAUSE),
        "the fixture host changed"
    );
    project.install("cause.tear.ts", fixtures::CAUSE);
    project.install("bare.tear.ts", &fixtures::CAUSE.replace(DRIVER_CAUSE, ""));

    let (bare, bare_token) = act_error(&project, "bare.tear.ts");
    assert_eq!(
        bare, QUERY_FAILED,
        "an error with no cause must read exactly as it did"
    );
    let (caused, caused_token) = act_error(&project, "cause.tear.ts");
    assert!(caused.starts_with(&format!("{QUERY_FAILED}\n")), "{caused}");
    assert_eq!(
        caused_token, bare_token,
        "a cause must not change the replay token"
    );
}

#[test]
fn a_label_free_run_keeps_the_report_shape_without_label_fields() {
    let project = Project::new();
    project.install("counter.tear.ts", fixtures::COUNTER);
    let rep = json(
        &project.tear(&["test", "counter.tear.ts", "--runs", "3", "--seed", "1"]),
        0,
    );
    for field in ["labels", "labelsDropped", "coverage", "coverageFailure"] {
        assert!(rep.get(field).is_none(), "{field} appeared: {rep}");
    }
    let human = project.tear_human(&["test", "counter.tear.ts", "--runs", "3", "--seed", "1"]);
    assert_eq!(human.status.code(), Some(0), "{}", said(&human));
    let text = said(&human);
    assert!(!text.contains("labels ("), "{text}");
    assert!(!text.contains("coverage:"), "{text}");
}

#[test]
fn explore_reports_actions_offered_and_never_chosen() {
    const ACTIONS: &str = r#"import { assert, choice, host, test } from "@tear/mbt";

type Act = { op: "Inc" } | { op: "Skip" };
class Counter {
  count = 0;
}

const app = host<Counter, Act, { count: number }, { count: number }>({
  open: () => new Counter(),
  act(counter, action) {
    if (action.op === "Inc") counter.count += 1;
    return { count: counter.count };
  },
  observe: (counter) => ({ count: counter.count }),
});

export default test<Act, { count: number }, { app: typeof app }>({
  id: "actions-never",
  maxSteps: 3,
  hosts: { app },
  state: () => ({ count: 0 }),
  choices: () => [choice({ op: "Inc" as const }), choice<Act>({ op: "Skip" })],
  act(w, action) {
    if (action.op === "Inc") w.state.count += 1;
    w.hosts.app.send(action);
  },
  check(w) {
    assert(w.snapshots.app.count === w.state.count, "count-agrees");
  },
});
"#;
    let project = Project::new();
    project.install("actions.tear.ts", ACTIONS);
    let args = [
        "test",
        "actions.tear.ts",
        "--runs",
        "2",
        "--seed",
        "1",
        "--max-steps",
        "3",
        "--weight",
        "Skip=0",
    ];
    let rep = json(&project.tear(&args), 0);
    assert_eq!(rep["status"], "pass", "{rep}");
    assert_eq!(
        rep["actions"],
        json!([
            { "tag": "Inc", "offered": 6, "chosen": 6, "trials": 2 },
            { "tag": "Skip", "offered": 6, "chosen": 0, "trials": 0 },
        ]),
        "{rep}"
    );
    assert!(rep.get("actionsDropped").is_none(), "{rep}");

    let human = project.tear_human(&args);
    assert_eq!(human.status.code(), Some(0), "{}", said(&human));
    let text = said(&human);
    assert!(
        text.contains("  actions never chosen: Skip (offered 6 steps)"),
        "{text}"
    );

    let token = rep["lastReplayToken"].as_str().expect("a token");
    let replay = json(
        &project.tear(&["test", "actions.tear.ts", "--replay", token]),
        0,
    );
    assert_eq!(replay["status"], "pass", "{replay}");
    assert!(replay.get("actions").is_none(), "{replay}");

    let seeds = json(
        &project.tear(&[
            "test",
            "actions.tear.ts",
            "--seeds",
            "1..2",
            "--runs",
            "1",
            "--max-steps",
            "2",
            "--weight",
            "Skip=0",
        ]),
        0,
    );
    assert_eq!(
        seeds["actions"],
        json!([
            { "tag": "Inc", "offered": 4, "chosen": 4, "trials": 2 },
            { "tag": "Skip", "offered": 4, "chosen": 0, "trials": 0 },
        ]),
        "{seeds}"
    );
}

#[test]
fn rust_labels_report_labels_witnesses_boot_labels_and_replay_without_an_aggregate() {
    let root = repo_root();
    let manifest = rust_host_manifest();
    let manifest = manifest.to_str().unwrap();
    let rep = json(
        &run_tear_env(
            &root,
            &[
                "test",
                manifest,
                "--test",
                "rust-labels",
                "--runs",
                "20",
                "--seed",
                "3",
            ],
            LABEL_TESTS,
        ),
        0,
    );
    assert_eq!(rep["status"], "pass", "{rep}");
    assert!(rep.get("labelsDropped").is_none(), "{rep}");
    assert!(rep.get("coverage").is_none(), "{rep}");
    assert!(rep.get("coverageFailure").is_none(), "{rep}");
    let labels = rep["labels"].as_array().expect("labels");
    assert!(!labels.is_empty(), "{rep}");

    let all = labels.iter().find(|l| l["tag"] == "all").expect("all");
    assert_eq!(all["trials"], 20, "{all}");
    assert_eq!(all["percent"], 100.0, "{all}");
    assert!(all["steps"].as_u64().unwrap() >= 20, "{all}");
    assert!(all.get("category").is_none(), "{all}");
    let witness = all["witness"].as_object().expect("witness");
    assert!(
        witness["replayToken"]
            .as_str()
            .unwrap()
            .starts_with("tpbt1_"),
        "{all}"
    );
    assert!(witness["step"].is_null(), "{all}");
    assert!(witness["seed"].is_string(), "{all}");
    assert!(witness["runIndex"].is_u64(), "{all}");

    let after = labels
        .iter()
        .find(|l| l["tag"] == "after-step")
        .expect("after-step");
    assert_eq!(after["witness"]["step"], 0, "{after}");
    let phase = labels
        .iter()
        .find(|l| l["tag"] == "step-phase")
        .expect("step-phase");
    assert_eq!(phase["category"], "phase", "{phase}");

    // The after-step witness replays and shows the label on its last step; per-step labels
    // replace the aggregate.
    let after_token = after["witness"]["replayToken"].as_str().unwrap();
    let replay = json(
        &run_tear_env(
            &root,
            &[
                "test",
                manifest,
                "--test",
                "rust-labels",
                "--replay",
                after_token,
            ],
            LABEL_TESTS,
        ),
        0,
    );
    assert_eq!(replay["status"], "pass", "{replay}");
    assert!(replay.get("labels").is_none(), "{replay}");
    assert!(replay.get("coverage").is_none(), "{replay}");
    assert!(replay.get("coverageFailure").is_none(), "{replay}");
    let steps = replay["steps"].as_array().expect("steps");
    assert_eq!(steps.len(), 1, "{replay}");
    let step_labels = steps[0]["labels"].as_array().expect("step labels");
    assert!(
        step_labels.iter().any(|l| l["tag"] == "after-step"),
        "{replay}"
    );
    let boot = replay["bootLabels"].as_array().expect("bootLabels");
    let boot_open = boot.iter().find(|l| l["tag"] == "boot-open").unwrap();
    assert!(boot_open.get("category").is_none(), "{boot_open}");
    assert!(
        boot.iter()
            .any(|l| l["tag"] == "boot-phase" && l["category"] == "phase"),
        "{boot:?}"
    );
    let human_replay = run_tear_human_env(
        &root,
        &[
            "test",
            manifest,
            "--test",
            "rust-labels",
            "--replay",
            after_token,
        ],
        LABEL_TESTS,
    );
    assert_eq!(
        human_replay.status.code(),
        Some(0),
        "{}",
        said(&human_replay)
    );
    let text = said(&human_replay);
    assert!(
        text.lines().any(|l| l.trim_start().starts_with("labels:")
            && l.contains("after-step")
            && l.contains("phase/step-phase")),
        "{text}"
    );
    assert!(
        text.lines().any(|l| l.starts_with("  boot labels:")
            && l.contains("boot-open")
            && l.contains("phase/boot-phase")),
        "{text}"
    );

    // The boot witness is a zero-step token whose replay keeps the boot labels.
    let all_token = all["witness"]["replayToken"].as_str().unwrap();
    let boot_replay = json(
        &run_tear_env(
            &root,
            &[
                "test",
                manifest,
                "--test",
                "rust-labels",
                "--replay",
                all_token,
            ],
            LABEL_TESTS,
        ),
        0,
    );
    assert_eq!(boot_replay["totalSteps"], 0, "{boot_replay}");
    assert_eq!(boot_replay["steps"], json!([]), "{boot_replay}");
    assert!(
        boot_replay["bootLabels"]
            .as_array()
            .unwrap()
            .iter()
            .any(|l| l["tag"] == "all"),
        "{boot_replay}"
    );

    // The human summary lists labels in passing-trial counts and the 1-based witness step.
    let human = run_tear_human_env(
        &root,
        &[
            "test",
            manifest,
            "--test",
            "rust-labels",
            "--runs",
            "4",
            "--seed",
            "3",
        ],
        LABEL_TESTS,
    );
    assert_eq!(human.status.code(), Some(0), "{}", said(&human));
    let text = said(&human);
    assert!(text.contains("labels (4 passing trials):"), "{text}");
    assert!(
        text.lines()
            .any(|l| l.contains("all") && l.contains("witness: tear test ")),
        "{text}"
    );
    assert!(
        text.lines()
            .any(|l| l.contains("after-step") && l.contains("(step 1)")),
        "{text}"
    );
}

#[test]
fn rust_label_cover_meets_fails_without_extension_and_evaluates_a_time_budget() {
    let root = repo_root();
    let manifest = rust_host_manifest();
    let manifest = manifest.to_str().unwrap();

    let met = json(
        &run_tear_env(
            &root,
            &[
                "test",
                manifest,
                "--test",
                "rust-label-cover",
                "--runs",
                "3",
                "--seed",
                "1",
            ],
            LABEL_TESTS,
        ),
        0,
    );
    assert_eq!(met["status"], "pass", "{met}");
    assert_eq!(met["runs"], 3, "{met}");
    assert!(met.get("coverageFailure").is_none(), "{met}");
    let coverage = met["coverage"].as_array().expect("coverage");
    assert_eq!(coverage.len(), 1, "{met}");
    assert_eq!(coverage[0]["label"], "all", "{met}");
    assert_eq!(coverage[0]["minPercent"], 0.0, "{met}");
    assert_eq!(coverage[0]["trials"], 3, "{met}");
    assert_eq!(coverage[0]["percent"], 100.0, "{met}");
    assert_eq!(coverage[0]["status"], "met", "{met}");
    assert!(met["labels"]
        .as_array()
        .unwrap()
        .iter()
        .any(|l| l["tag"] == "all" && l["trials"] == 3));

    let met_human = run_tear_human_env(
        &root,
        &[
            "test",
            manifest,
            "--test",
            "rust-label-cover",
            "--runs",
            "3",
            "--seed",
            "1",
        ],
        LABEL_TESTS,
    );
    assert_eq!(met_human.status.code(), Some(0), "{}", said(&met_human));
    let text = said(&met_human);
    assert!(text.contains("labels (3 passing trials):"), "{text}");
    assert!(text.contains("coverage: PASS all"), "{text}");

    let fail_args = [
        "test",
        manifest,
        "--test",
        "rust-label-cover-fail",
        "--runs",
        "2",
        "--seed",
        "1",
    ];
    let failed = run_tear_env(&root, &fail_args, LABEL_TESTS);
    let rep = json(&failed, 1);
    assert_eq!(rep["status"], "fail", "{rep}");
    let cf = &rep["coverageFailure"];
    assert_eq!(cf["verdict"], "insufficientCoverage", "{rep}");
    assert!(
        cf["message"]
            .as_str()
            .unwrap()
            .starts_with("coverage not met after 2 passing trials:"),
        "{rep}"
    );
    assert!(cf.get("replayToken").is_none(), "{rep}");
    assert_eq!(rep["coverage"][0]["status"], "insufficient", "{rep}");
    assert_eq!(rep["coverage"][0]["trials"], 0, "{rep}");
    let fail_human = run_tear_human_env(&root, &fail_args, LABEL_TESTS);
    assert_eq!(fail_human.status.code(), Some(1), "{}", said(&fail_human));
    let text = said(&fail_human);
    assert!(
        text.lines().next().is_some_and(
            |l| l.contains("FAIL") && l.contains("coverage not met after 2 passing trials:")
        ),
        "{text}"
    );
    assert!(
        text.contains("coverage: FAIL never 0.0% < 99% (insufficient)"),
        "{text}"
    );

    // Cover is never evaluated on --replay or --shrink, even with a failing requirement.
    let token = rep["lastReplayToken"].as_str().unwrap();
    let replay = json(
        &run_tear_env(
            &root,
            &[
                "test",
                manifest,
                "--test",
                "rust-label-cover-fail",
                "--replay",
                token,
            ],
            LABEL_TESTS,
        ),
        0,
    );
    assert_eq!(replay["status"], "pass", "{replay}");
    assert!(replay.get("coverage").is_none(), "{replay}");
    assert!(replay.get("coverageFailure").is_none(), "{replay}");
    assert!(replay.get("labels").is_none(), "{replay}");
    let shrink = json(
        &run_tear_env(
            &root,
            &[
                "test",
                manifest,
                "--test",
                "rust-label-cover-fail",
                "--shrink",
                token,
            ],
            LABEL_TESTS,
        ),
        2,
    );
    assert_eq!(shrink["status"], "passed", "{shrink}");
    assert!(shrink.get("coverage").is_none(), "{shrink}");
    assert!(shrink.get("coverageFailure").is_none(), "{shrink}");

    // Cover never extends the declared run count: one run is all that executes.
    let capped = run_tear_env(
        &root,
        &[
            "test",
            manifest,
            "--test",
            "rust-label-cover-cap",
            "--runs",
            "1",
            "--seed",
            "1",
        ],
        LABEL_TESTS,
    );
    let rep = json(&capped, 1);
    assert_eq!(rep["runs"], 1, "{rep}");
    assert_eq!(rep["coverage"][0]["status"], "insufficient", "{rep}");
    assert_eq!(rep["coverage"][0]["trials"], 0, "{rep}");
    assert_eq!(
        rep["coverageFailure"]["verdict"], "insufficientCoverage",
        "{rep}"
    );
    assert_eq!(
        rep["coverageFailure"]["message"],
        "coverage not met after 1 passing trials: never in 0.0% of trials, needs 5% (never hit)",
        "{rep}"
    );

    // Build the fixture without a time budget, then run the slow first trial through --host
    // so the budget starts right before the run.
    let built = json(
        &run_tear_env(
            &root,
            &[
                "test",
                manifest,
                "--test",
                "rust-label-toggle",
                "--runs",
                "1",
            ],
            LABEL_TESTS,
        ),
        0,
    );
    assert_eq!(built["status"], "pass", "{built}");
    let bin = rust_host_bin();
    let slow = run_tear_env(
        &root,
        &[
            "test",
            "--host",
            bin.to_str().unwrap(),
            "rust-label-cover-slow",
            "--runs",
            "1000",
            "--seed",
            "1",
            "--time",
            "1s",
        ],
        LABEL_TESTS,
    );
    let rep = json(&slow, 1);
    assert_eq!(rep["status"], "fail", "{rep}");
    assert_eq!(rep["timeBudgetReached"], true, "{rep}");
    assert_eq!(rep["runs"], 1, "{rep}");
    assert_eq!(rep["coverage"][0]["status"], "insufficient", "{rep}");
    let cf = &rep["coverageFailure"];
    assert_eq!(cf["verdict"], "insufficientCoverage", "{rep}");
    assert_eq!(
        cf["message"],
        "coverage not met after 1 passing trials: never in 0.0% of trials, needs 10% (never hit)",
        "{rep}"
    );
    assert!(cf.get("replayToken").is_none(), "{rep}");
}

#[test]
fn a_zero_trial_run_reports_cover_without_failing_on_it() {
    let project = Project::new();
    let covered = fixtures::COUNTER
        .replace("  check(w) {", "  check(w) {\n    w.collect(\"never\");")
        .replace(
            "  hosts: { counter: counterHost },",
            "  hosts: { counter: counterHost },\n  cover: { never: 50 },",
        );
    assert_ne!(covered, fixtures::COUNTER);
    project.install("covered.tear.ts", &covered);
    let rep = json(
        &project.tear(&["test", "covered.tear.ts", "--time", "0s"]),
        2,
    );
    assert_eq!(rep["status"], "unknown", "{rep}");
    assert_eq!(rep["runs"], 0, "{rep}");
    assert_eq!(rep["coverage"][0]["status"], "skipped", "{rep}");
    assert_eq!(rep["coverage"][0]["trials"], 0, "{rep}");
    assert_eq!(rep["labels"][0]["tag"], "never", "{rep}");
    assert_eq!(rep["labels"][0]["trials"], 0, "{rep}");
    assert!(rep.get("coverageFailure").is_none(), "{rep}");

    // A multi-seed sweep stopped before its first seed reports the same labels and cover.
    let seeds = json(
        &project.tear(&["test", "covered.tear.ts", "--seeds", "1..3", "--time", "0s"]),
        2,
    );
    assert_eq!(seeds["status"], "unknown", "{seeds}");
    assert_eq!(seeds["runs"], 0, "{seeds}");
    assert_eq!(seeds["labels"], rep["labels"], "{seeds}");
    assert_eq!(seeds["coverage"], rep["coverage"], "{seeds}");
    assert!(seeds.get("coverageFailure").is_none(), "{seeds}");

    let human = project.tear_human(&["test", "covered.tear.ts", "--time", "0s"]);
    assert_eq!(human.status.code(), Some(2), "{}", said(&human));
    let text = said(&human);
    assert!(
        text.contains("coverage: skipped (no passing trials)"),
        "{text}"
    );
    assert!(!text.contains("coverage: FAIL"), "{text}");
    assert!(!text.contains("(insufficient)"), "{text}");
}

fn build_failing_single_host_fixtures(base: &str) -> (String, String) {
    const COUNT_ASSERT: &str = r#"assert(w.apps.counter.count === w.state.count, "count-agrees", `${w.apps.counter.count} != ${w.state.count}`);"#;
    const HOSTS_LINE: &str = "  hosts: { counter: counterHost },";
    assert!(
        base.contains(COUNT_ASSERT),
        "counter fixture missing expected assertion line"
    );
    assert!(
        base.contains(HOSTS_LINE),
        "counter fixture missing expected hosts line"
    );
    let plain_fail = base.replace(COUNT_ASSERT, r#"assert(false, "always", "always fails");"#);
    let covered_fail = plain_fail
        .replace(
            HOSTS_LINE,
            "  hosts: { counter: counterHost },\n  cover: { never: 0, rare: 50 },",
        )
        .replace(
            r#"assert(false, "always", "always fails");"#,
            "w.collect(\"seen\");\n    assert(false, \"always\", \"always fails\");",
        );
    assert!(plain_fail.contains(r#"assert(false, "always", "always fails");"#));
    assert!(!plain_fail.contains(COUNT_ASSERT));
    assert!(covered_fail.contains("cover: { never: 0, rare: 50 },"));
    assert!(covered_fail.contains(r#"w.collect("seen");"#));
    assert!(covered_fail.contains(r#"assert(false, "always", "always fails");"#));
    (plain_fail, covered_fail)
}

#[test]
fn failing_single_host_fixture_rewrite_handles_lf_and_crlf() {
    let lf = fixtures::COUNTER.replace("\r\n", "\n");
    let crlf = lf.replace('\n', "\r\n");
    for src in [fixtures::COUNTER, lf.as_str(), crlf.as_str()] {
        let (plain_fail, covered_fail) = build_failing_single_host_fixtures(src);
        assert_ne!(plain_fail, src);
        assert_ne!(covered_fail, plain_fail);
    }
}

#[test]
fn failing_single_host_run_skips_coverage_without_coverage_failure() {
    let project = Project::new();
    let (plain_fail, covered_fail) = build_failing_single_host_fixtures(fixtures::COUNTER);
    project.install("covered-fail.tear.ts", &covered_fail);
    project.install("plain-fail.tear.ts", &plain_fail);

    // Single seed (--keep-going) and multi-seed runs with 0 passing trials skip coverage
    // across all failing trials and keep the original assertion failure.
    for args in [
        &[
            "test",
            "covered-fail.tear.ts",
            "--runs",
            "2",
            "--seed",
            "1",
            "--keep-going",
        ][..],
        &[
            "test",
            "covered-fail.tear.ts",
            "--seeds",
            "1..2",
            "--runs",
            "1",
        ][..],
    ] {
        let rep = json(&project.tear(args), 1);
        assert_eq!(rep["status"], "fail", "{rep}");
        assert_eq!(rep["runs"], 2, "{rep}");
        assert_eq!(rep["passed"], 0, "{rep}");
        assert_eq!(rep["failedRuns"], 2, "{rep}");
        assert_eq!(rep["failure"]["origin"]["verdict"], "assert", "{rep}");
        assert!(rep.get("coverageFailure").is_none(), "{rep}");
        let cov = rep["coverage"].as_array().expect("coverage array");
        assert_eq!(cov.len(), 2, "{rep}");
        for entry in cov {
            assert_eq!(entry["status"], "skipped", "{rep}");
            assert_eq!(entry["trials"], 0, "{rep}");
        }

        let human = project.tear_human(args);
        assert_eq!(human.status.code(), Some(1), "{}", said(&human));
        let text = said(&human);
        assert_eq!(
            text.matches("coverage: skipped (no passing trials)")
                .count(),
            1,
            "{text}"
        );
        assert!(!text.contains("coverage: FAIL"), "{text}");
        assert!(!text.contains("(insufficient)"), "{text}");
        assert!(!text.contains("coverage not met"), "{text}");
    }

    // Control without cover rules stays untouched.
    let plain = json(
        &project.tear(&[
            "test",
            "plain-fail.tear.ts",
            "--runs",
            "2",
            "--seed",
            "1",
            "--keep-going",
        ]),
        1,
    );
    assert_eq!(plain["status"], "fail", "{plain}");
    assert_eq!(plain["runs"], 2, "{plain}");
    assert_eq!(plain["passed"], 0, "{plain}");
    assert_eq!(plain["failedRuns"], 2, "{plain}");
    assert_eq!(plain["failure"]["origin"]["verdict"], "assert", "{plain}");
    assert!(plain.get("coverage").is_none(), "{plain}");
    assert!(plain.get("coverageFailure").is_none(), "{plain}");
    let plain_human = project.tear_human(&[
        "test",
        "plain-fail.tear.ts",
        "--runs",
        "2",
        "--seed",
        "1",
        "--keep-going",
    ]);
    assert_eq!(plain_human.status.code(), Some(1), "{}", said(&plain_human));
    assert!(
        !said(&plain_human).contains("coverage:"),
        "{}",
        said(&plain_human)
    );
}

const SYSTEM_LABELS: &str = r#"
import { assert, choice, test, type Choice } from "@tear/mbt";
import { js } from "@tear/host/js";

interface App { count: number }
type Action = { op: "Inc" };
type Act = { app: Action };
interface State { count: number }

const app = js<App, Action, { count: number }>({
  start: async () => ({ count: 0 }),
  act: (app) => { app.count += 1; return { count: app.count }; },
  observe: (app) => ({ count: app.count }),
});

export default test<Act, State>({
  id: "system-labels",
  maxSteps: 2,
  hosts: { app },
  state: () => ({ count: 0 }),
  cover: { "step": 100 },
  choices(_w) {
    return [choice<Act>({ app: { op: "Inc" } })];
  },
  act(w, action) {
    w.hosts.app.send(action.app);
    w.state.count += 1;
  },
  check(w) {
    w.collect("step");
    w.collect("p", "phase");
    assert((w.snapshots.app as { count: number }).count === w.state.count, "count");
  },
});
"#;

const SYSTEM_LABELS_FAIL: &str = r#"
import { assert, choice, test, type Choice } from "@tear/mbt";
import { js } from "@tear/host/js";

interface App { count: number }
type Action = { op: "Inc" };
type Act = { app: Action };

const app = js<App, Action, { count: number }>({
  start: async () => ({ count: 0 }),
  act: (app) => ({ count: app.count }),
  observe: (app) => ({ count: app.count }),
});

export default test<Act, {}>({
  id: "system-labels-fail",
  maxSteps: 1,
  hosts: { app },
  state: () => ({}),
  cover: { "never": 0, "rare": 50 },
  choices(_w) {
    return [choice<Act>({ app: { op: "Inc" } })];
  },
  act(w, action) {
    w.hosts.app.send(action.app);
  },
  check(w) {
    w.collect("seen");
    assert(false, "always");
  },
});
"#;

#[test]
fn system_labels_cover_zero_seed_and_failed_runs_reach_the_human_replay() {
    let project = Project::new();
    project.install("system-labels.system.ts", SYSTEM_LABELS);
    project.install("system-labels-fail.system.ts", SYSTEM_LABELS_FAIL);

    // A zero-seed sweep reports declared cover exactly like a single zero-trial run.
    let one = json(
        &project.tear(&["test", "system-labels.system.ts", "--time", "0s"]),
        2,
    );
    let sweep = json(
        &project.tear(&[
            "test",
            "system-labels.system.ts",
            "--seeds",
            "1..2",
            "--time",
            "0s",
        ]),
        2,
    );
    assert_eq!(one["runs"], 0, "{one}");
    assert_eq!(sweep["runs"], 0, "{sweep}");
    assert_eq!(sweep["labels"], one["labels"], "{sweep} vs {one}");
    assert_eq!(sweep["coverage"], one["coverage"], "{sweep} vs {one}");
    assert_eq!(sweep["labels"][0]["tag"], "step", "{sweep}");
    assert_eq!(sweep["labels"][0]["trials"], 0, "{sweep}");
    assert_eq!(sweep["coverage"][0]["status"], "skipped", "{sweep}");

    // A passing replay's human output shows boot and step labels, with categories.
    let passed = json(
        &project.tear(&[
            "test",
            "system-labels.system.ts",
            "--runs",
            "1",
            "--seed",
            "1",
        ]),
        0,
    );
    let token = passed["lastToken"].as_str().expect("lastToken").to_owned();
    let replay = project.tear_human(&["test", "system-labels.system.ts", "--replay", &token]);
    assert_eq!(replay.status.code(), Some(0), "{}", said(&replay));
    let text = said(&replay);
    assert!(text.contains("boot labels: step, phase/p"), "{text}");
    assert!(text.contains("labels: step, phase/p"), "{text}");

    // Single-seed and multi-seed all-failing system runs skip coverage without a coverageFailure
    // and keep the original assertion failure.
    for (args, expected_runs) in [
        (
            &[
                "test",
                "system-labels-fail.system.ts",
                "--runs",
                "1",
                "--seed",
                "1",
            ][..],
            1u64,
        ),
        (
            &[
                "test",
                "system-labels-fail.system.ts",
                "--seeds",
                "1..2",
                "--runs",
                "1",
            ][..],
            2u64,
        ),
    ] {
        let failed = json(&project.tear(args), 1);
        assert_eq!(failed["status"], "fail", "{failed}");
        assert_eq!(failed["runs"], expected_runs, "{failed}");
        if expected_runs > 1 {
            assert_eq!(failed["failedRuns"], expected_runs, "{failed}");
        }
        assert_eq!(failed["failure"]["origin"]["verdict"], "assert", "{failed}");
        assert!(failed.get("coverageFailure").is_none(), "{failed}");
        let cov = failed["coverage"].as_array().expect("coverage array");
        assert_eq!(cov.len(), 2, "{failed}");
        for entry in cov {
            assert_eq!(entry["status"], "skipped", "{failed}");
            assert_eq!(entry["trials"], 0, "{failed}");
        }
        let failed_human = project.tear_human(args);
        assert_eq!(
            failed_human.status.code(),
            Some(1),
            "{}",
            said(&failed_human)
        );
        let text = said(&failed_human);
        assert!(text.contains("labels (0 passing trials):"), "{text}");
        assert_eq!(
            text.matches("coverage: skipped (no passing trials)")
                .count(),
            1,
            "{text}"
        );
        assert!(!text.contains("coverage: FAIL"), "{text}");
        assert!(!text.contains("(insufficient)"), "{text}");
        assert!(!text.contains("coverage not met"), "{text}");
    }
}

#[test]
fn collect_changes_no_token_or_steps_and_replays_twice_identically() {
    let root = repo_root();
    let manifest = rust_host_manifest();
    let manifest = manifest.to_str().unwrap();
    let args = [
        "test",
        manifest,
        "--test",
        "rust-label-toggle",
        "--runs",
        "4",
        "--seed",
        "5",
    ];
    let without = json(&run_tear_env(&root, &args, LABEL_TESTS), 0);
    let with_env = [("RUST_LABEL_TESTS", "1"), ("RUST_LABEL_COLLECT", "1")];
    let with = json(&run_tear_env(&root, &args, &with_env), 0);
    assert!(without.get("labels").is_none(), "{without}");
    assert!(with["labels"]
        .as_array()
        .unwrap()
        .iter()
        .any(|l| l["tag"] == "toggle"));
    assert_eq!(
        with["lastReplayToken"], without["lastReplayToken"],
        "{with} {without}"
    );
    assert_eq!(
        with["totalSteps"], without["totalSteps"],
        "{with} {without}"
    );
    assert_eq!(
        with["seeds"][0]["lastReplayToken"], without["seeds"][0]["lastReplayToken"],
        "{with} {without}"
    );
    let token = with["lastReplayToken"].as_str().unwrap();
    let twice = json(
        &run_tear_env(
            &root,
            &[
                "test",
                manifest,
                "--test",
                "rust-label-toggle",
                "--replay",
                token,
                "--twice",
            ],
            &with_env,
        ),
        0,
    );
    assert_eq!(twice["status"], "pass", "{twice}");
    assert_eq!(twice["identical"], true, "{twice}");
}

#[test]
fn multi_seed_labels_merge_in_seed_order_with_the_earliest_witness() {
    let root = repo_root();
    let manifest = rust_host_manifest();
    let manifest = manifest.to_str().unwrap();
    let args = [
        "test",
        manifest,
        "--test",
        "rust-labels",
        "--seeds",
        "1..3",
        "--runs",
        "2",
    ];
    let first = json(&run_tear_env(&root, &args, LABEL_TESTS), 0);
    let second = json(&run_tear_env(&root, &args, LABEL_TESTS), 0);
    assert_eq!(first["status"], "pass", "{first}");
    assert_eq!(
        first["labels"], second["labels"],
        "multi-seed labels differ"
    );
    let labels = first["labels"].as_array().expect("labels");
    let all = labels.iter().find(|l| l["tag"] == "all").expect("all");
    assert_eq!(all["trials"], 6, "{all}");
    assert_eq!(all["percent"], 100.0, "{all}");
    // Equal witness prefixes break to the earliest seed in the run's seed order.
    let seed1 = json(
        &run_tear_env(
            &root,
            &[
                "test",
                manifest,
                "--test",
                "rust-labels",
                "--seed",
                "1",
                "--runs",
                "2",
            ],
            LABEL_TESTS,
        ),
        0,
    );
    let seed1_all = seed1["labels"]
        .as_array()
        .unwrap()
        .iter()
        .find(|l| l["tag"] == "all")
        .unwrap()
        .clone();
    assert_eq!(all["witness"], seed1_all["witness"], "{all} {seed1_all}");
    let after = labels
        .iter()
        .find(|l| l["tag"] == "after-step")
        .expect("after-step");
    assert!(
        !after["witness"]["seed"].is_null(),
        "merged witness keeps its seed: {after}"
    );
}

#[test]
fn recording_a_labeled_trial_keeps_step_and_boot_labels_and_old_manifests_load() {
    let root = repo_root();
    let manifest = rust_host_manifest();
    let manifest = manifest.to_str().unwrap();
    let dir = tempfile::tempdir().unwrap();
    let rec = dir.path().join("rec");
    let rep = json(
        &run_tear_env(
            &root,
            &[
                "test",
                manifest,
                "--test",
                "rust-labels",
                "--runs",
                "3",
                "--seed",
                "1",
                "--record",
                rec.to_str().unwrap(),
            ],
            LABEL_TESTS,
        ),
        0,
    );
    assert_eq!(rep["status"], "pass", "{rep}");
    let m: Value =
        serde_json::from_str(&std::fs::read_to_string(rec.join("manifest.json")).unwrap()).unwrap();
    let steps = m["steps"].as_array().expect("steps");
    assert!(!steps.is_empty(), "{m}");
    for step in steps {
        let labels = step["labels"].as_array().expect("step labels");
        assert!(labels.iter().any(|l| l["tag"] == "all"), "{step}");
        assert!(
            labels
                .iter()
                .all(|l| l.get("category").is_none() || l["tag"] == "step-phase"),
            "{step}"
        );
        assert!(
            labels
                .iter()
                .any(|l| l["tag"] == "step-phase" && l["category"] == "phase"),
            "{step}"
        );
    }
    let boot = m["boot"]["labels"].as_array().expect("boot labels");
    assert!(boot.iter().any(|l| l["tag"] == "boot-open"), "{m}");
    assert!(boot.iter().any(|l| l["tag"] == "boot-check"), "{m}");
    assert!(
        boot.iter()
            .any(|l| l["tag"] == "boot-phase" && l["category"] == "phase"),
        "{m}"
    );
    assert!(boot.iter().all(|l| l["tag"] != "after-step"), "{m}");

    // An old manifest with no labels on its steps or boot still reads and summarizes.
    let old = dir.path().join("old");
    std::fs::create_dir_all(&old).unwrap();
    let mut old_manifest = m.clone();
    for step in old_manifest["steps"].as_array_mut().unwrap() {
        step.as_object_mut().unwrap().remove("labels");
    }
    if let Some(boot) = old_manifest["boot"].as_object_mut() {
        boot.remove("labels");
    }
    std::fs::write(
        old.join("manifest.json"),
        serde_json::to_string_pretty(&old_manifest).unwrap(),
    )
    .unwrap();
    let info = json(
        &run_tear(&root, &["view", old.to_str().unwrap(), "--info"]),
        0,
    );
    assert_eq!(info["testId"], "rust-labels", "{info}");
    assert_eq!(info["steps"], steps.len(), "{info}");
}

#[test]
fn a_test_file_that_throws_at_load_reports_its_cause_and_exits_3() {
    // A module that connects at top level (`await db.connect()`) and is refused.
    let project = Project::new();
    let caused = r#"import { test } from "@tear/mbt";
await Promise.reject(new Error("service did not start", { cause: Object.assign(new Error("connect refused"), { code: "ECONNREFUSED" }) }));
export default test({ id: "m", choices: () => [] });
"#;
    project.install("startup.tear.ts", caused);
    let out = project.tear_human(&["test", "startup.tear.ts", "--runs", "1"]);
    assert_eq!(out.status.code(), Some(3), "{}", said(&out));
    let err = String::from_utf8_lossy(&out.stderr);
    let (message, stack) = err.split_once("\n  at ").expect(&err);
    assert_eq!(
        message, "error: service did not start\ncaused by: connect refused (code ECONNREFUSED)",
        "{err}"
    );
    assert!(stack.contains("startup.tear.ts:2:"), "{err}");

    let bare =
        r#", { cause: Object.assign(new Error("connect refused"), { code: "ECONNREFUSED" }) }"#;
    assert!(caused.contains(bare), "the fixture module changed");
    project.install("startup.tear.ts", &caused.replace(bare, ""));
    let out = project.tear_human(&["test", "startup.tear.ts", "--runs", "1"]);
    assert_eq!(out.status.code(), Some(3), "{}", said(&out));
    let err = String::from_utf8_lossy(&out.stderr);
    let (message, stack) = err.split_once("\n  at ").expect(&err);
    assert_eq!(message, "error: service did not start", "{err}");
    assert!(stack.contains("startup.tear.ts:2:"), "{err}");
}

/// `tear test` with `--concurrency` (`--json` unless `human`), expected to stop as a usage error.
fn refused_width(project: &Project, args: &[&str], human: bool, says: &str) {
    let out = if human {
        project.tear_human(args)
    } else {
        project.tear(args)
    };
    let text = said(&out);
    assert_eq!(
        out.status.code(),
        Some(3),
        "{args:?} is a usage error, not a failing test: {text}"
    );
    assert!(text.contains(says), "{args:?} must say {says:?}: {text}");
    // Refused before any trial: no test of the run printed a report, a pass included.
    assert!(
        out.stdout.is_empty(),
        "{args:?}: no test runs before the refusal: {text}"
    );
    assert!(
        !text.contains("tpbt1_") && !text.contains("replay:"),
        "{args:?}: a usage error prints no replay token: {text}"
    );
}

#[test]
fn a_concurrency_wider_than_the_test_declares_is_refused_before_any_trial() {
    // Wider than the test declares, the host refuses the round, and that refusal used to come back
    // as a failing test with a replay token that "reproduced" it (#206).
    let project = Project::new();
    project.install("concurrency.tear.ts", fixtures::CONCURRENCY);
    project.install("counter.tear.ts", fixtures::COUNTER);
    assert!(
        fixtures::CONCURRENCY.contains("concurrency: 2,")
            && !fixtures::COUNTER.contains("concurrency"),
        "the fixtures' declared widths changed"
    );

    let wider = r#"--concurrency 3 is wider than test "concurrency-ts" declares (2)"#;
    for human in [false, true] {
        refused_width(
            &project,
            &["test", "concurrency.tear.ts", "--concurrency", "3"],
            human,
            wider,
        );
    }
    // A bare --concurrency means 3; a test with no `concurrency` takes none.
    refused_width(
        &project,
        &["test", "counter.tear.ts", "--concurrency"],
        false,
        r#"--concurrency 3 is wider than test "counter-ts" declares (none)"#,
    );
    // Every test a directory finds is checked, and the message names the one that stops the run.
    refused_width(
        &project,
        &["test", "--concurrency", "2"],
        true,
        r#"--concurrency 2 is wider than test "counter-ts" declares (none)"#,
    );
    // A Rust crate host's tests are checked against what its `describe` says.
    let manifest = rust_host_manifest();
    refused_width(
        &project,
        &["test", manifest.to_str().unwrap(), "--concurrency", "2"],
        false,
        r#"--concurrency 2 is wider than test "rust-counter" declares (none)"#,
    );
    // So is a host started with --host (the crate above built its binary).
    let bin = rust_host_bin();
    refused_width(
        &project,
        &[
            "test",
            "--host",
            bin.to_str().unwrap(),
            "--concurrency",
            "2",
        ],
        false,
        r#"--concurrency 2 is wider than test "rust-counter" declares (none)"#,
    );

    // A token found at the declared width replays at it, and is refused wider.
    let found = json(
        &project.tear(&[
            "test",
            "concurrency.tear.ts",
            "--plant-bug",
            "--concurrency",
            "2",
            "--runs",
            "50",
        ]),
        1,
    );
    let token = found["failure"]["replayToken"].as_str().unwrap().to_owned();
    for mode in ["--replay", "--shrink"] {
        refused_width(
            &project,
            &[
                "test",
                "concurrency.tear.ts",
                "--plant-bug",
                "--concurrency",
                "3",
                mode,
                &token,
            ],
            false,
            wider,
        );
    }
    let replayed = json(
        &project.tear(&[
            "test",
            "concurrency.tear.ts",
            "--plant-bug",
            "--concurrency",
            "2",
            "--replay",
            &token,
        ]),
        1,
    );
    assert_eq!(operator(&replayed), "assert:count-agrees", "{replayed}");

    // At or below the declared width nothing is refused: the check is not a ban on the flag.
    for (file, width) in [
        ("concurrency.tear.ts", "2"),
        ("concurrency.tear.ts", "1"),
        ("counter.tear.ts", "1"),
        ("counter.tear.ts", "0"),
    ] {
        let run = json(
            &project.tear(&["test", file, "--concurrency", width, "--runs", "5"]),
            0,
        );
        assert_eq!(run["status"], "pass", "{file} --concurrency {width}: {run}");
    }
    // Narrower than declared runs too: the width need not equal the test's.
    let wider_test = Project::new();
    wider_test.install(
        "wide.tear.ts",
        &fixtures::CONCURRENCY.replace("concurrency: 2,", "concurrency: 3,"),
    );
    let run = json(
        &wider_test.tear(&["test", "wide.tear.ts", "--concurrency", "2", "--runs", "5"]),
        0,
    );
    assert_eq!(
        run["status"], "pass",
        "--concurrency 2 under a declared 3: {run}"
    );
}

#[test]
fn mbt_cli_falls_back_to_cwd_and_prefers_file_dir() {
    fn write_stub_tear(root: &Path, marker: &str) {
        let pkg = root.join("node_modules").join("@anomaly").join("tear");
        std::fs::create_dir_all(&pkg).unwrap();
        std::fs::write(
            pkg.join("package.json"),
            r#"{"name":"@anomaly/tear","exports":{"./mbt/cli":"./cli.ts"}}"#,
        )
        .unwrap();
        std::fs::write(
            pkg.join("cli.ts"),
            format!(
                "import {{ writeFileSync }} from \"node:fs\";\n\
                 writeFileSync(process.argv[4], JSON.stringify({{ error: \"{marker}\" }}));\n"
            ),
        )
        .unwrap();
    }

    fn clean_canonical(p: &Path) -> std::path::PathBuf {
        let c = std::fs::canonicalize(p).unwrap();
        #[cfg(windows)]
        {
            let s = c.to_string_lossy();
            if let Some(rest) = s.strip_prefix(r"\\?\") {
                if !rest.starts_with("UNC\\") {
                    return std::path::PathBuf::from(rest);
                }
            }
        }
        c
    }

    let tmp = tempfile::tempdir().unwrap();
    let file_dir = tmp.path().join("outside");
    let cwd_dir = tmp.path().join("project");
    let empty_cwd = tmp.path().join("empty-cwd");
    std::fs::create_dir_all(&file_dir).unwrap();
    std::fs::create_dir_all(&cwd_dir).unwrap();
    std::fs::create_dir_all(&empty_cwd).unwrap();

    let test_file = file_dir.join("sample.tear.ts");
    std::fs::write(&test_file, "export default {};\n").unwrap();
    write_stub_tear(&cwd_dir, "STUB_CLI_FROM_CWD");

    // 1. Neither directory has @anomaly/tear: error names both directories.
    let neither = run_tear(&empty_cwd, &["test", test_file.to_str().unwrap()]);
    assert!(!neither.status.success());
    let msg = said(&neither);
    let canon_file_dir = clean_canonical(&file_dir);
    let canon_empty_cwd = clean_canonical(&empty_cwd);
    assert!(
        msg.contains(&canon_file_dir.display().to_string()),
        "expected file dir {} in error:\n{msg}",
        canon_file_dir.display()
    );
    assert!(
        msg.contains(&canon_empty_cwd.display().to_string()),
        "expected cwd {} in error:\n{msg}",
        canon_empty_cwd.display()
    );

    // 2. File's dir has no @anomaly/tear, cwd does: falls back to cwd.
    let fallback = run_tear(&cwd_dir, &["test", test_file.to_str().unwrap()]);
    let msg = said(&fallback);
    assert!(
        msg.contains("STUB_CLI_FROM_CWD"),
        "expected cwd fallback cli to run:\n{msg}"
    );

    // 3. Both file's dir and cwd have @anomaly/tear: file's dir always wins.
    write_stub_tear(&file_dir, "STUB_CLI_FROM_FILE_DIR");
    let own = run_tear(&cwd_dir, &["test", test_file.to_str().unwrap()]);
    let msg = said(&own);
    assert!(
        msg.contains("STUB_CLI_FROM_FILE_DIR"),
        "expected file dir's own copy to win:\n{msg}"
    );
}

#[test]
fn mbt_cli_fallback_runs_out_of_tree_test_importing_tear_offline() {
    fn path_url(p: &Path) -> String {
        let s = p.to_string_lossy().replace('\\', "/");
        if s.starts_with('/') {
            format!("file://{s}")
        } else {
            format!("file:///{s}")
        }
    }

    let tmp = tempfile::tempdir().unwrap();
    let cwd = tmp.path().join("project");
    let pkg = cwd.join("node_modules").join("@anomaly").join("tear");
    std::fs::create_dir_all(&pkg).unwrap();

    // Point cwd's `@anomaly/tear` at this checkout's real `mbt/typescript` sources (no symlinks,
    // so this runs without elevated privileges on Windows too).
    let root = repo_root();
    let mbt_index = path_url(&root.join("mbt/typescript/src/index.ts"));
    let mbt_cli = path_url(&root.join("mbt/typescript/src/cli.ts"));
    std::fs::write(
        pkg.join("package.json"),
        r#"{"name":"@anomaly/tear","type":"module","exports":{"./mbt":"./mbt.ts","./mbt/cli":"./cli.ts"}}"#,
    )
    .unwrap();
    std::fs::write(
        pkg.join("mbt.ts"),
        format!("export * from \"{mbt_index}\";\n"),
    )
    .unwrap();
    std::fs::write(
        pkg.join("cli.ts"),
        format!(
            "import {{ runCli }} from \"{mbt_cli}\";\n\
             if (import.meta.main) runCli(process.argv.slice(2));\n"
        ),
    )
    .unwrap();

    let counter_src = fixtures::COUNTER.replace("\"@tear/mbt\"", "\"@anomaly/tear/mbt\"");
    assert!(
        counter_src.contains("\"@anomaly/tear/mbt\""),
        "fixture should import @anomaly/tear/mbt"
    );

    // Case 1: out-of-tree file with an empty `node_modules` beside it, completely offline.
    let outside_empty_nm = tmp.path().join("outside-empty-nm");
    std::fs::create_dir_all(outside_empty_nm.join("node_modules")).unwrap();
    let file_empty_nm = outside_empty_nm.join("counter.tear.ts");
    std::fs::write(&file_empty_nm, &counter_src).unwrap();

    // Case 2: out-of-tree file with no `node_modules` at all, completely offline.
    let outside_no_nm = tmp.path().join("outside-no-nm");
    std::fs::create_dir_all(&outside_no_nm).unwrap();
    let file_no_nm = outside_no_nm.join("counter.tear.ts");
    std::fs::write(&file_no_nm, &counter_src).unwrap();

    let cache = tmp.path().join("bun-cache");
    std::fs::create_dir_all(&cache).unwrap();
    let offline_env = [
        ("BUN_CONFIG_REGISTRY", "http://127.0.0.1:1"),
        ("BUN_INSTALL_CACHE_DIR", cache.to_str().unwrap()),
    ];

    let pass_empty_nm = json(
        &run_tear_env(
            &cwd,
            &["test", file_empty_nm.to_str().unwrap(), "--runs", "5"],
            &offline_env,
        ),
        0,
    );
    assert_eq!(pass_empty_nm["status"], "pass", "{pass_empty_nm}");

    let bug_empty_nm = json(
        &run_tear_env(
            &cwd,
            &[
                "test",
                file_empty_nm.to_str().unwrap(),
                "--plant-bug",
                "--runs",
                "20",
            ],
            &offline_env,
        ),
        1,
    );
    assert_eq!(bug_empty_nm["status"], "fail", "{bug_empty_nm}");

    let pass_no_nm = json(
        &run_tear_env(
            &cwd,
            &["test", file_no_nm.to_str().unwrap(), "--runs", "5"],
            &offline_env,
        ),
        0,
    );
    assert_eq!(pass_no_nm["status"], "pass", "{pass_no_nm}");
}

#[test]
fn mbt_cli_fallback_runs_out_of_tree_node_system_host_offline() {
    fn path_url(p: &Path) -> String {
        let s = p.to_string_lossy().replace('\\', "/");
        if s.starts_with('/') {
            format!("file://{s}")
        } else {
            format!("file:///{s}")
        }
    }

    let tmp = tempfile::tempdir().unwrap();
    let cwd = tmp.path().join("project");
    let pkg = cwd.join("node_modules").join("@anomaly").join("tear");
    std::fs::create_dir_all(&pkg).unwrap();

    let root = repo_root();
    let mbt_index = path_url(&root.join("mbt/typescript/src/index.ts"));
    let mbt_cli = path_url(&root.join("mbt/typescript/src/cli.ts"));
    let host_js = path_url(&root.join("hosts/typescript/src/js/index.ts"));
    std::fs::write(
        pkg.join("package.json"),
        r#"{"name":"@anomaly/tear","type":"module","exports":{"./mbt":"./mbt.ts","./mbt/cli":"./cli.ts","./host/js":"./host-js.ts"}}"#,
    )
    .unwrap();
    std::fs::write(
        pkg.join("mbt.ts"),
        format!("export * from \"{mbt_index}\";\n"),
    )
    .unwrap();
    std::fs::write(
        pkg.join("cli.ts"),
        format!(
            "import {{ runCli }} from \"{mbt_cli}\";\n\
             if (import.meta.main) runCli(process.argv.slice(2));\n"
        ),
    )
    .unwrap();
    std::fs::write(
        pkg.join("host-js.ts"),
        format!("export * from \"{host_js}\";\n"),
    )
    .unwrap();

    let outside = tmp.path().join("outside-node-system");
    std::fs::create_dir_all(outside.join("node_modules")).unwrap();
    let sys_file = outside.join("pair.system.ts");
    std::fs::write(
        &sys_file,
        r#"import { assert, choice, test } from "@anomaly/tear/mbt";
import { js } from "@anomaly/tear/host/js";

interface App {
  count: number;
  engine: string;
}

const worker = js<App, { op: "inc" }, { count: number; engine: string }>({
  engine: "node",
  start: () => ({
    count: 0,
    engine: typeof (globalThis as { Bun?: unknown }).Bun === "undefined" ? "node" : "bun",
  }),
  act(app) {
    app.count += 1;
    return { count: app.count, engine: app.engine };
  },
  observe: (app) => ({ count: app.count, engine: app.engine }),
});

export default test<{ worker: { op: "inc" } }, { count: number }>({
  id: "node-fallback-system",
  maxSteps: 3,
  hosts: { worker },
  state: () => ({ count: 0 }),
  choices: () => [choice({ worker: { op: "inc" } })],
  act(w, action) {
    w.hosts.worker.send(action.worker);
    w.state.count += 1;
  },
  check(w) {
    const snap = w.snapshots.worker as { count: number; engine: string };
    assert(snap.engine === "node", "runs-on-node", `expected node, got ${snap.engine}`);
    assert(snap.count === w.state.count, "count-agrees", `${snap.count} != ${w.state.count}`);
  },
});
"#,
    )
    .unwrap();

    let cache = tmp.path().join("bun-cache");
    std::fs::create_dir_all(&cache).unwrap();
    let offline_env = [
        ("BUN_CONFIG_REGISTRY", "http://127.0.0.1:1"),
        ("BUN_INSTALL_CACHE_DIR", cache.to_str().unwrap()),
    ];

    let rep = json(
        &run_tear_env(
            &cwd,
            &["test", sys_file.to_str().unwrap(), "--runs", "3"],
            &offline_env,
        ),
        0,
    );
    assert_eq!(rep["status"], "pass", "{rep}");
}
