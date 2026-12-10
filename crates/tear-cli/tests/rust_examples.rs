#![cfg(unix)]
//! Rust examples run by `tear test` as a user runs them: a planted bug is found, shrunk and
//! replayed, and the fixed app passes.

mod support;

use serde_json::Value;
use std::process::{Command, Output};
use support::{repo_root, tear_bin};

/// `tear --json test <target> <args...>` from the repository root.
fn tear_test(target: &str, args: &[&str]) -> (i32, Value) {
    let out: Output = Command::new(tear_bin())
        .arg("--json")
        .arg("test")
        .arg(repo_root().join(target))
        .args(args)
        .current_dir(repo_root())
        .output()
        .unwrap();
    let stdout = String::from_utf8_lossy(&out.stdout);
    let json = serde_json::from_str(&stdout).unwrap_or_else(|e| {
        panic!(
            "{e}: {stdout}\nstderr: {}",
            String::from_utf8_lossy(&out.stderr)
        )
    });
    (out.status.code().unwrap_or(-1), json)
}

fn operator(report: &Value) -> &str {
    report["failure"]["origin"]["operator"]
        .as_str()
        .unwrap_or("")
}

fn token(report: &Value) -> String {
    report["failure"]["replayToken"]
        .as_str()
        .unwrap()
        .to_owned()
}

fn steps(report: &Value) -> Vec<String> {
    report["failure"]["steps"]
        .as_array()
        .unwrap()
        .iter()
        .map(|s| {
            let step = &s["step"];
            if let Some(name) = step.as_str() {
                name.to_owned()
            } else if let Some(op) = step["op"].as_str() {
                op.to_owned()
            } else if let Some(kind) = step["kind"].as_str() {
                kind.to_owned()
            } else if step.get("round").is_some() {
                step.to_string()
            } else {
                step.as_object()
                    .and_then(|o| o.keys().next().cloned())
                    .unwrap_or_default()
            }
        })
        .collect()
}

/// Replays the failure with the bug flags it was found with: the same identity, reproduced.
fn assert_replays(target: &str, bug_args: &[&str], report: &Value) {
    let tape = token(report);
    let mut args = bug_args.to_vec();
    args.extend(["--replay", &tape]);
    let (code, replayed) = tear_test(target, &args);
    assert_eq!(code, 1, "the replay passed: {replayed}");
    assert_eq!(replayed["reproducedFailure"], true, "{replayed}");
    assert_eq!(
        replayed["failure"]["origin"], report["failure"]["origin"],
        "{replayed}"
    );
}

#[test]
fn counter_rust_finds_the_stale_reset_and_replays() {
    let target = "examples/counter";
    let (code, rep) = tear_test(target, &["--plant-bug", "--runs", "100"]);
    assert_eq!(code, 1, "{rep}");
    assert_eq!(operator(&rep), "assert:reply", "{rep}");
    assert_eq!(rep["failure"]["kind"]["phase"], "reply", "{rep}");
    assert_eq!(steps(&rep), ["Increment", "Increment", "Reset"], "{rep}");
    assert_replays(target, &["--plant-bug"], &rep);
    let (code, fixed) = tear_test(target, &["--runs", "100"]);
    assert_eq!(code, 0, "the fixed counter passes: {fixed}");
    assert_eq!(fixed["passed"], 100, "{fixed}");
}

#[test]
fn git_index_finds_the_same_size_stage_and_replays() {
    let target = "examples/git-index";
    let (code, rep) = tear_test(target, &["--plant-bug", "--runs", "100"]);
    assert_eq!(code, 1, "{rep}");
    assert_eq!(operator(&rep), "assert:index", "{rep}");
    assert_eq!(rep["failure"]["kind"]["phase"], "reply", "{rep}");
    assert_eq!(steps(&rep), ["edit", "stage"], "{rep}");
    assert_eq!(
        rep["failure"]["steps"][0]["step"],
        serde_json::json!({ "kind": "edit", "text": "beta" }),
        "{rep}"
    );
    assert_replays(target, &["--plant-bug"], &rep);
    let (code, fixed) = tear_test(target, &["--runs", "100"]);
    assert_eq!(code, 0, "the fixed repository passes: {fixed}");
}

#[test]
fn stream_race_finds_the_torn_publication_in_a_round() {
    let target = "examples/stream-race";
    let (code, rep) = tear_test(target, &["--plant-bug", "--runs", "200"]);
    assert_eq!(code, 1, "{rep}");
    assert_eq!(
        operator(&rep),
        "assert:published-atomically@/complete",
        "{rep}"
    );
    assert_eq!(rep["failure"]["kind"]["phase"], "reply", "{rep}");
    let steps = rep["failure"]["steps"].as_array().unwrap();
    assert_eq!(steps.len(), 1, "shrunk to one round: {rep}");
    assert_eq!(
        steps[0]["step"]["round"],
        serde_json::json!([
            { "kind": "deliver", "chunk": "a" },
            { "kind": "read" }
        ]),
        "{rep}"
    );
    assert_replays(target, &["--plant-bug"], &rep);
    let (code, fixed) = tear_test(target, &["--runs", "100"]);
    assert_eq!(code, 0, "the fixed cell passes: {fixed}");
}

#[test]
fn llm_chat_finds_a_cut_stream_and_replays() {
    let target = "examples/llm-chat";
    let (code, rep) = tear_test(target, &["--plant-bug", "--runs", "30"]);
    assert_eq!(code, 1, "{rep}");
    assert_eq!(operator(&rep), "assert:status-agrees", "{rep}");
    assert_eq!(rep["failure"]["kind"]["phase"], "check", "{rep}");
    let steps = rep["failure"]["steps"].as_array().unwrap();
    assert_eq!(steps.len(), 4, "{rep}");
    assert_eq!(
        steps[0]["step"],
        serde_json::json!({ "Send": { "text": "a" } }),
        "{rep}"
    );
    assert_eq!(
        steps[3]["step"],
        serde_json::json!({ "llm": { "call": "llm#1", "part": { "kind": "cut" } } }),
        "{rep}"
    );
    assert_replays(target, &["--plant-bug"], &rep);
    let (code, fixed) = tear_test(target, &["--runs", "30"]);
    assert_eq!(code, 0, "the fixed chat passes: {fixed}");
}

#[test]
fn retry_backoff_rust_finds_the_same_interrupt_as_typescript() {
    let target = "examples/retry-backoff/Cargo.toml";
    let (code, rep) = tear_test(target, &["--plant-bug", "--runs", "40", "--seed", "3"]);
    assert_eq!(code, 1, "{rep}");
    assert_eq!(operator(&rep), "assert:transcript@/finished/0", "{rep}");
    assert_eq!(steps(&rep), ["Send", "llm", "Interrupt", "Read"], "{rep}");
    assert_replays(target, &["--plant-bug"], &rep);
    let (code, fixed) = tear_test(target, &["--fixed", "--runs", "40", "--seed", "3"]);
    assert_eq!(code, 0, "the fixed app passes: {fixed}");
}

#[test]
fn fiber_race_rust_finds_the_lost_update_on_the_step_scheduler() {
    let target = "examples/fiber-race/Cargo.toml";
    let (code, rep) = tear_test(
        target,
        &[
            "--plant-bug",
            "--schedule",
            "random",
            "--runs",
            "200",
            "--max-steps",
            "6",
            "--seed",
            "1",
        ],
    );
    assert_eq!(code, 1, "{rep}");
    assert_eq!(operator(&rep), "assert:balance", "{rep}");
    let witness = steps(&rep);
    assert_eq!(witness, ["Deposit", "Purchase"], "{rep}");
    assert_eq!(
        rep["failure"]["steps"][0]["step"],
        serde_json::json!({ "Deposit": { "amount": 10 } }),
        "{rep}"
    );
    assert_replays(target, &["--plant-bug"], &rep);
    let (code, fixed) = tear_test(
        target,
        &[
            "--fixed",
            "--schedule",
            "random",
            "--runs",
            "40",
            "--max-steps",
            "6",
            "--seed",
            "1",
        ],
    );
    assert_eq!(code, 0, "the fixed wallet passes: {fixed}");
}

#[test]
fn ledger_rust_finds_a_lost_update_in_a_round() {
    let target = "examples/ledger/Cargo.toml";
    let bug = ["--bug-name", "race"];
    let (code, rep) = tear_test(target, &["--bug-name", "race", "--runs", "100"]);
    assert_eq!(code, 1, "{rep}");
    assert_eq!(operator(&rep), "assert:balance-agrees", "{rep}");
    assert_eq!(rep["failure"]["kind"]["phase"], "check", "{rep}");
    let steps = rep["failure"]["steps"].as_array().unwrap();
    assert_eq!(steps.len(), 1, "shrunk to one round: {rep}");
    assert_eq!(
        steps[0]["step"],
        serde_json::json!({ "round": [{ "Deposit": { "n": 1 } }, { "Deposit": { "n": 1 } }] }),
        "{rep}"
    );
    assert_replays(target, &bug, &rep);
    let (code, fixed) = tear_test(target, &["--runs", "50"]);
    assert_eq!(code, 0, "the fixed ledger passes: {fixed}");
}
