//! System fixtures through tear test: real two-host TypeScript systems (a tui host process, a
//! server host process, the test in a driver process, and a fake LLM in tear), their planted
//! races found, replayed and shrunk, --twice, --jobs, env.restart, the hosts' shared directory,
//! per-stream --schedule, recording and tear view --info, and the Node and Effect host fixtures.
//! The systems are under tests/fixtures/systems*/.
mod support;

use serde_json::{json, Value};
use std::path::{Path, PathBuf};
use std::process::Command;
use support::symlink_dir;

const TEAR_BIN: &str = env!("CARGO_BIN_EXE_tear");

fn repo_root() -> PathBuf {
    Path::new(env!("CARGO_MANIFEST_DIR"))
        .parent()
        .and_then(Path::parent)
        .expect("workspace root")
        .to_path_buf()
}

fn copy_dir(from: &Path, to: &Path) {
    std::fs::create_dir_all(to).unwrap();
    for e in std::fs::read_dir(from).unwrap() {
        let e = e.unwrap();
        let dest = to.join(e.file_name());
        if e.file_type().unwrap().is_dir() {
            copy_dir(&e.path(), &dest);
        } else {
            std::fs::copy(e.path(), dest).unwrap();
        }
    }
}

fn fixture(name: &str) -> PathBuf {
    Path::new(env!("CARGO_MANIFEST_DIR"))
        .join("tests/fixtures")
        .join(name)
}

/// A project of its own (its own .git, so discovery stays inside it) with the systems fixture in
/// chat/ and @tear/mbt and @tear/host linked in.
fn project() -> tempfile::TempDir {
    let dir = tempfile::tempdir().unwrap();
    std::fs::create_dir(dir.path().join(".git")).unwrap();
    let scope = dir.path().join("node_modules/@tear");
    std::fs::create_dir_all(&scope).unwrap();
    let root = repo_root();
    symlink_dir(root.join("mbt/typescript"), scope.join("mbt")).unwrap();
    symlink_dir(root.join("hosts/typescript"), scope.join("host")).unwrap();
    copy_dir(&fixture("systems"), &dir.path().join("chat"));
    dir
}

/// project() plus extra's files over chat/ (its hosts use the fixture's hosts/kit.ts).
fn project_with(extra: &str) -> tempfile::TempDir {
    let p = project();
    copy_dir(&fixture(extra), &p.path().join("chat"));
    p
}

fn tear(cwd: &Path, args: &[&str]) -> (i32, Value) {
    let out = Command::new(TEAR_BIN)
        .arg("--json")
        .args(args)
        .current_dir(cwd)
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

fn tags(f: &Value) -> Vec<String> {
    f["steps"]
        .as_array()
        .unwrap()
        .iter()
        .map(|s| s["tag"].as_str().unwrap().to_owned())
        .collect()
}

fn deviations(f: &Value) -> (u64, u64) {
    let d = f["deviations"].as_object().unwrap();
    let total = d.values().map(|v| v.as_u64().unwrap()).sum();
    (d.get("switch").and_then(Value::as_u64).unwrap_or(0), total)
}

/// Replays token ten times: the same failure and the same token every time.
fn replays_ten_times(p: &Path, file: &str, bug: &str, token: &str, origin: &Value) {
    for i in 0..10 {
        let (code, r) = tear(p, &["test", file, "--bug-name", bug, "--replay", token]);
        assert_ne!(code, 0, "replay {i} passed: {r}");
        assert_eq!(&r["failure"]["origin"], origin, "replay {i}: {r}");
        assert_eq!(r["token"], token, "replay {i} made a different tape");
        assert_eq!(r["status"], "fail", "replay {i}: {r}");
    }
}

#[test]
fn response_clobbers_sse_is_found_replayed_shrunk_and_runs_twice_the_same() {
    let p = project();
    let file = "chat/chat.system.ts";
    let bug = "response-clobbers-sse";
    let (code, r) = tear(
        p.path(),
        &[
            "test",
            file,
            "--bug-name",
            bug,
            "--schedule",
            "pct",
            "--runs",
            "200",
            "--seed",
            "1",
        ],
    );
    assert_eq!(r["status"], "fail", "{r}");
    assert_ne!(code, 0);
    let f = &r["failure"];
    assert_eq!(f["kind"]["kind"], "assert", "{f}");
    assert_eq!(f["kind"]["phase"], "check", "{f}");
    assert_eq!(f["origin"]["operator"], "assert:busy-agrees", "{f}");
    let steps = tags(f);
    assert!(steps.len() <= 5, "{steps:?}");
    assert_eq!(steps.last().unwrap(), "tui/type");
    assert_eq!(
        deviations(f),
        (1, 1),
        "one delivery decision: {}",
        f["deviations"]
    );
    let last = f["steps"].as_array().unwrap().last().unwrap();
    assert_eq!(
        last["streams"][0]["decisions"][0]["among"],
        serde_json::json!([
            "server>tui:response POST /session/*/message",
            "server>tui:chunk GET /event"
        ])
    );
    let token = f["replayToken"].as_str().unwrap();
    replays_ten_times(p.path(), file, bug, token, &f["origin"]);

    // The run as found shrinks again to the same one decision.
    let unshrunk = f["unshrunkToken"].as_str().unwrap();
    let (_, s) = tear(
        p.path(),
        &["test", file, "--bug-name", bug, "--shrink", unshrunk],
    );
    assert_eq!(s["status"], "fail", "{s}");
    assert!(tags(&s["failure"]).len() <= 5);
    assert_eq!(
        deviations(&s["failure"]),
        (1, 1),
        "{}",
        s["failure"]["deviations"]
    );

    // Every exchange of the exploration and of a replay is the same in a second run.
    let (_, t) = tear(
        p.path(),
        &[
            "test",
            file,
            "--bug-name",
            bug,
            "--schedule",
            "pct",
            "--runs",
            "200",
            "--seed",
            "1",
            "--twice",
        ],
    );
    assert_eq!(t["twice"]["same"], true, "{}", t["twice"]);
    assert!(t["twice"]["exchanges"].as_u64().unwrap() > 10);
    assert_eq!(t["failure"]["replayToken"], token);
    let (_, t) = tear(
        p.path(),
        &[
            "test",
            file,
            "--bug-name",
            bug,
            "--replay",
            token,
            "--twice",
        ],
    );
    assert_eq!(t["twice"]["same"], true, "{}", t["twice"]);
}

/// Runs tear as a person would, without --json: its exit code and its output.
fn tear_human(cwd: &Path, args: &[&str]) -> (i32, String) {
    let out = Command::new(TEAR_BIN)
        .args(args)
        .current_dir(cwd)
        .output()
        .unwrap();
    let text = format!(
        "{}{}",
        String::from_utf8_lossy(&out.stdout),
        String::from_utf8_lossy(&out.stderr)
    );
    (out.status.code().unwrap_or(-1), text)
}

/// Splits a printed command into its words (plain words and single-quoted ones).
fn shell_words(line: &str) -> Vec<String> {
    let mut words = Vec::new();
    let mut word: Option<String> = None;
    let mut quoted = false;
    for c in line.chars() {
        match c {
            '\'' => {
                quoted = !quoted;
                word.get_or_insert_with(String::new);
            }
            c if c.is_whitespace() && !quoted => words.extend(word.take()),
            c => word.get_or_insert_with(String::new).push(c),
        }
    }
    words.extend(word);
    words
}

/// The line what starts in out, what taken off.
fn line_after<'a>(out: &'a str, what: &str) -> &'a str {
    out.lines()
        .find_map(|l| l.trim_start().strip_prefix(what))
        .unwrap_or_else(|| panic!("no {what:?} line in:\n{out}"))
}

/// The printed replay: command plants the bug the failing run planted (--bug-name or
/// --plant-bug): run as it's printed, it fails the same way.
#[test]
fn the_printed_replay_command_reproduces_the_failure_as_printed() {
    let p = project();
    for bug in [
        &["--bug-name", "response-clobbers-sse"][..],
        &["--plant-bug"][..],
    ] {
        let mut args = vec!["test", "chat/chat.system.ts"];
        args.extend(bug);
        args.extend(["--schedule", "pct", "--runs", "200", "--seed", "1"]);
        let (code, out) = tear_human(p.path(), &args);
        assert_ne!(code, 0, "{out}");
        let failed = line_after(&out, "failed: ");
        let printed = shell_words(line_after(&out, "replay: "));
        assert_eq!(printed[0], "tear", "{out}");
        let words: Vec<&str> = printed[1..].iter().map(String::as_str).collect();
        let (again, replayed) = tear_human(p.path(), &words);
        assert_ne!(again, 0, "the printed replay passed:\n{replayed}");
        assert_eq!(line_after(&replayed, "failed: "), failed, "{replayed}");
        for flag in bug {
            assert!(words.contains(flag), "{flag} missing from {printed:?}");
        }
    }
}

#[test]
fn a_single_trial_uses_the_seed_flag_and_a_failure_seed_reproduces() {
    let p = project();
    let file = "chat/chat.system.ts";
    let range = tear(p.path(), &["test", file, "--seeds", "3..3", "--runs", "1"]);
    let one = tear(p.path(), &["test", file, "--seed", "3", "--runs", "1"]);
    assert_eq!(range.0, 0, "{}", range.1);
    assert_eq!(one.0, 0, "{}", one.1);
    assert_eq!(
        range.1["seeds"][0]["lastToken"], one.1["lastToken"],
        "one run at a seed is the seed itself, and a range of one is the same trial"
    );

    let batch = tear(p.path(), &["test", file, "--seeds", "3..3", "--runs", "2"]);
    assert_eq!(batch.0, 0, "{}", batch.1);
    assert_eq!(batch.1["runs"], 2, "{}", batch.1);
    assert_eq!(batch.1["seeds"][0]["runs"], 2, "{}", batch.1);

    let (code, found) = tear(
        p.path(),
        &[
            "test",
            file,
            "--plant-bug",
            "--schedule",
            "pct",
            "--runs",
            "20",
            "--seed",
            "1",
            "--no-shrink",
        ],
    );
    assert_ne!(code, 0, "{found}");
    let seed = found["failure"]["seed"].as_u64().expect("a failure seed");
    let (code, again) = tear(
        p.path(),
        &[
            "test",
            file,
            "--plant-bug",
            "--schedule",
            "pct",
            "--runs",
            "1",
            "--seed",
            &seed.to_string(),
            "--no-shrink",
        ],
    );
    assert_ne!(code, 0, "the failure seed reproduces: {again}");
    assert_eq!(
        again["failure"]["replayToken"], found["failure"]["replayToken"],
        "{}",
        again
    );
}

#[test]
fn abort_before_prompt_is_found_replayed_and_shrunk() {
    let p = project();
    let file = "chat/chat.system.ts";
    let bug = "abort-before-prompt";
    let (_, r) = tear(
        p.path(),
        &[
            "test",
            file,
            "--bug-name",
            bug,
            "--schedule",
            "pct",
            "--runs",
            "500",
            "--seed",
            "7",
        ],
    );
    assert_eq!(r["status"], "fail", "{r}");
    let f = &r["failure"];
    let steps = tags(f);
    assert!(steps.len() <= 5, "{steps:?}");
    assert!(steps.contains(&"tui/esc".to_owned()), "{steps:?}");
    assert_eq!(deviations(f), (1, 1), "{}", f["deviations"]);
    let token = f["replayToken"].as_str().unwrap();
    replays_ten_times(p.path(), file, bug, token, &f["origin"]);
    let (_, s) = tear(
        p.path(),
        &["test", file, "--bug-name", bug, "--shrink", token],
    );
    assert_eq!(s["status"], "fail", "{s}");
    assert_eq!(
        tags(&s["failure"]),
        steps,
        "a shrunk case shrinks no further"
    );
}

#[test]
fn the_fixed_system_passes_and_plant_bug_plants_the_declared_one() {
    let p = project();
    let (code, r) = tear(
        p.path(),
        &[
            "test",
            "chat/chat.system.ts",
            "--schedule",
            "pct",
            "--runs",
            "150",
            "--seed",
            "3",
        ],
    );
    assert_eq!((code, r["status"].as_str()), (0, Some("pass")), "{r}");
    assert_eq!(r["runs"], 150u64);
    // --plant-bug sends the test's declared bug (response-clobbers-sse).
    let (_, r) = tear(
        p.path(),
        &[
            "test",
            "chat/chat.system.ts",
            "--plant-bug",
            "--schedule",
            "pct",
            "--runs",
            "200",
            "--seed",
            "1",
        ],
    );
    assert_eq!(r["bug"], "response-clobbers-sse");
    assert_eq!(r["status"], "fail", "{r}");
}

#[test]
fn a_host_reading_the_real_random_fails_twice_naming_the_turn() {
    let p = project();
    // Without --twice nothing notices: the noise is in a response header nobody checks.
    let (_, r) = tear(
        p.path(),
        &["test", "chat/noisy.system.ts", "--runs", "3", "--seed", "1"],
    );
    assert_eq!(r["status"], "pass", "{r}");
    let (code, r) = tear(
        p.path(),
        &[
            "test",
            "chat/noisy.system.ts",
            "--runs",
            "3",
            "--seed",
            "1",
            "--twice",
        ],
    );
    assert_ne!(code, 0);
    assert_eq!(r["status"], "fail", "{r}");
    let t = &r["twice"];
    assert_eq!(t["same"], false, "{t}");
    // The first turn the server answers a post: its response carries the noise.
    let first = t["divergence"].as_str().unwrap();
    assert!(
        first.starts_with("trial 1, request")
            && first.contains("turn server: deliver #")
            && first.contains("tui>server:request POST /session/*/message"),
        "{first}"
    );

    // On workers the divergence says which exchange differed, and both replies.
    let (code, r) = tear(
        p.path(),
        &[
            "test",
            "chat/noisy.system.ts",
            "--runs",
            "2",
            "--twice",
            "--jobs",
            "2",
        ],
    );
    assert_ne!(code, 0, "{r}");
    let d = &r["twice"]["divergence"];
    assert_eq!(d["trial"], 1u64, "{d}");
    assert!(
        d["first"]["reply"]
            .as_str()
            .unwrap()
            .contains("x-request-noise"),
        "{d}"
    );
    assert_ne!(d["first"]["reply"], d["second"]["reply"]);
}

#[test]
fn bun_hosts_reading_process_pid_run_twice_the_same() {
    let p = project();
    // Each host process is fresh in both runs, so a real PID in a request header or a response
    // body would differ; under js() every node reads a PID derived from its host's name.
    // The server also answers with the client's `server.requestIP()`, whose port is the same too.
    let (code, r) = tear(
        p.path(),
        &[
            "test",
            "chat/pid.system.ts",
            "--runs",
            "3",
            "--seed",
            "1",
            "--twice",
        ],
    );
    assert_eq!(r["status"], "pass", "{r}");
    assert_eq!(r["twice"]["same"], true, "{}", r["twice"]);
    assert_eq!(code, 0, "{r}");
}

#[test]
fn a_bun_host_calling_bun_gc_starts_and_runs_twice_the_same() {
    let p = project_with("systems-gc");
    // The server calls Bun.gc() at start-up, and Bun.gc(true) before it answers with what its
    // WeakRef still holds. A real collection returns the heap's size instead of 0.
    let (code, r) = tear(
        p.path(),
        &["test", "chat/gc.system.ts", "--runs", "3", "--twice"],
    );
    assert_eq!((code, r["status"].as_str()), (0, Some("pass")), "{r}");
    assert_eq!(r["twice"]["same"], true, "{}", r["twice"]);
}

#[test]
fn env_restart_respawns_the_host_keeping_its_data() {
    let p = project();
    // The test checks, after the restart, a module-level counter back at 0 and the file the old
    // process wrote still there (written by another process). A host that wasn't respawned keeps
    // its counter, and fails.
    let (code, r) = tear(
        p.path(),
        &["test", "chat/restart.system.ts", "--runs", "3", "--twice"],
    );
    assert_eq!((code, r["status"].as_str()), (0, Some("pass")), "{r}");
    assert_eq!(r["twice"]["same"], true, "{}", r["twice"]);
}

#[test]
fn a_host_that_dies_is_reported_with_its_output_and_started_again_for_the_next_trial() {
    let p = project();
    let file = "chat/chat.system.ts";
    let (_, r) = tear(
        p.path(),
        &[
            "test",
            file,
            "--bug-name",
            "server-crashes",
            "--runs",
            "5",
            "--seed",
            "1",
        ],
    );
    assert_eq!(r["status"], "fail", "{r}");
    let f = &r["failure"];
    assert_eq!(f["kind"]["kind"], "nodeFailed", "{f}");
    let error = f["kind"]["error"].as_str().unwrap();
    assert!(
        error.contains("exited with exit status: 7") || error.contains("exited with exit code: 7"),
        "{error}"
    );
    assert!(
        error.contains("server: going down"),
        "the trial's log: {error}"
    );
    // Shrinking ran more trials, each on a server started again.
    assert!(f["shrinkTrials"].as_u64().unwrap() > 0);
    assert_eq!(tags(f), ["tui/type"]);
    let token = f["replayToken"].as_str().unwrap();
    replays_ten_times(p.path(), file, "server-crashes", token, &f["origin"]);
}

#[test]
fn per_stream_schedules_run_and_bad_ones_are_refused() {
    let p = project();
    let file = "chat/chat.system.ts";
    let (_, r) = tear(
        p.path(),
        &[
            "test",
            file,
            "--bug-name",
            "response-clobbers-sse",
            "--schedule",
            "switch=pct,runtime=default",
            "--runs",
            "200",
            "--seed",
            "1",
        ],
    );
    assert_eq!(r["status"], "fail", "{r}");
    assert_eq!(r["schedule"], "switch=pct,runtime=default");
    assert_eq!(deviations(&r["failure"]), (1, 1));
    // With the switch in its default order, the race can't happen.
    let (_, r) = tear(
        p.path(),
        &[
            "test",
            file,
            "--bug-name",
            "response-clobbers-sse",
            "--schedule",
            "switch=default,runtime=pct",
            "--runs",
            "60",
            "--seed",
            "1",
        ],
    );
    assert_eq!(r["status"], "pass", "{r}");
    for bad in ["switch=sometimes", "fibers=pct", "pct:zero"] {
        let out = Command::new(TEAR_BIN)
            .args(["test", file, "--schedule", bad])
            .current_dir(p.path())
            .output()
            .unwrap();
        let err = String::from_utf8_lossy(&out.stderr);
        assert!(!out.status.success(), "{bad} was taken");
        assert!(err.contains("--schedule"), "{bad}: {err}");
    }
}

#[test]
fn a_pct_depth_above_max_is_refused_before_running_a_system() {
    let p = project();
    let file = "chat/chat.system.ts";
    for bad in ["pct:1025", "pct:4294967295", "switch=pct:1025"] {
        let (code, out, err) =
            tear_out(p.path(), &["test", file, "--schedule", bad, "--runs", "1"]);
        assert_eq!(code, 3, "{bad}: {out}{err}");
        assert!(err.contains("--schedule"), "{bad}: {out}{err}");
        assert!(err.contains("pct:<depth>"), "{bad}: {out}{err}");
        assert!(err.contains("1024"), "{bad}: {out}{err}");
    }
    let (code, out, err) = tear_out(
        p.path(),
        &["test", file, "--schedule", "pct:1024", "--runs", "1"],
    );
    assert_eq!(code, 0, "{out}{err}");
}

/// An exact-stream schedule override naming a node the system doesn't have is refused (exit 3,
/// naming the override), while a class override and a real node's override still run.
#[test]
fn an_exact_stream_schedule_for_an_unknown_node_is_refused() {
    let p = project();
    let file = "chat/chat.system.ts";
    let (code, out, err) = tear_out(
        p.path(),
        &[
            "test",
            file,
            "--schedule",
            "platform:nope=pct",
            "--runs",
            "1",
        ],
    );
    assert_eq!(code, 3, "{out}{err}");
    assert!(
        format!("{out}{err}").contains("platform:nope"),
        "{out}{err}"
    );
    // A pattern override names no one node and exact streams match exact names only, so it
    // would silently never schedule anything: refused the same way, naming the override.
    for bad in ["platform:do:Inventory/*=pct", "platform:*=pct"] {
        let (code, out, err) =
            tear_out(p.path(), &["test", file, "--schedule", bad, "--runs", "1"]);
        assert_eq!(code, 3, "{bad}: {out}{err}");
        assert!(
            format!("{out}{err}").contains(bad.split('=').next().unwrap()),
            "{bad}: {out}{err}"
        );
    }
    for good in ["platform=pct", "runtime:server=default", "db:tui=pct"] {
        let (code, r) = tear(p.path(), &["test", file, "--schedule", good, "--runs", "1"]);
        assert_eq!(
            (code, r["status"].as_str()),
            (0, Some("pass")),
            "{good}: {r}"
        );
    }
}

/// A project with only the plain systems (no noisy one, no Node or Effect fixture).
fn systems_only() -> tempfile::TempDir {
    let p = project();
    std::fs::remove_file(p.path().join("chat/noisy.system.ts")).unwrap();
    p
}

#[test]
fn systems_are_discovered_and_run_when_nothing_is_named() {
    let p = systems_only();
    // tear test with nothing named runs every system once, a slot per process.
    let (code, r) = tear(p.path(), &["test", "--runs", "5", "--jobs", "4"]);
    assert_eq!((code, r["status"].as_str()), (0, Some("pass")), "{r}");
    let ids: Vec<&str> = r["tests"]
        .as_array()
        .unwrap()
        .iter()
        .map(|t| t["test"].as_str().unwrap())
        .collect();
    assert_eq!(ids, ["chat-race", "pids", "restart"], "{r}");
    for t in r["tests"].as_array().unwrap() {
        assert_eq!(t["report"]["runs"], 5u64, "{t}");
    }
}

/// A multi-system run validates an exact-stream override against the selected systems together:
/// `runtime:server` exists in chat-race and pids but not in restart (which only has store), so
/// the run passes; an override no selected system has still exits 3.
#[test]
fn a_schedule_override_naming_a_node_in_only_one_selected_system_passes() {
    let p = systems_only();
    let (code, r) = tear(
        p.path(),
        &["test", "--runs", "1", "--schedule", "runtime:server=pct"],
    );
    assert_eq!((code, r["status"].as_str()), (0, Some("pass")), "{r}");
    let ids: Vec<&str> = r["tests"]
        .as_array()
        .unwrap()
        .iter()
        .map(|t| t["test"].as_str().unwrap())
        .collect();
    assert_eq!(ids, ["chat-race", "pids", "restart"], "{r}");

    let (code, out, err) = tear_out(
        p.path(),
        &["test", "--runs", "1", "--schedule", "runtime:nope=pct"],
    );
    assert_eq!(code, 3, "{out}{err}");
    assert!(format!("{out}{err}").contains("runtime:nope"), "{out}{err}");
}

#[test]
fn unnamed_runs_of_systems_take_twice_and_per_stream_schedules() {
    let p = systems_only();
    let (code, r) = tear(
        p.path(),
        &[
            "test",
            "--runs",
            "3",
            "--twice",
            "--schedule",
            "switch=pct,runtime=default",
        ],
    );
    assert_eq!((code, r["status"].as_str()), (0, Some("pass")), "{r}");
    for t in r["tests"].as_array().unwrap() {
        assert_eq!(t["report"]["twice"]["same"], true, "{t}");
        assert_eq!(t["report"]["schedule"], "switch=pct,runtime=default");
    }
}

/// --weight reweights route-qualified actions and --max-stalls bounds shrinking.
#[test]
fn weight_and_max_stalls_apply_to_systems() {
    let p = project();
    let file = "chat/chat.system.ts";
    let bug = "abort-before-prompt";
    let args = |extra: &[&'static str]| {
        let mut a = vec![
            "test",
            file,
            "--bug-name",
            bug,
            "--schedule",
            "pct",
            "--runs",
            "150",
            "--seed",
            "7",
        ];
        a.extend_from_slice(extra);
        a
    };
    let (_, r) = tear(p.path(), &args(&["--max-stalls", "3"]));
    assert_eq!(r["status"], "fail", "{r}");
    // Never holding the link (it's always offered with typing), the race can't happen.
    let (_, r) = tear(p.path(), &args(&["--weight", "env/hold=0"]));
    assert_eq!(r["status"], "pass", "{r}");
}

/// --masks for a system: a known bug's steps are skipped (and counted), never replayed or shrunk
/// onto; --masks run runs them and fails on them.
#[test]
fn masks_skip_masked_steps_in_exploring_replaying_and_shrinking_and_run_runs_them() {
    let p = project_with("systems-dogfood");
    let file = "chat/masked.system.ts";
    let run = |extra: &[&str]| {
        let mut a = vec!["test", file, "--runs", "50", "--seed", "0"];
        a.extend_from_slice(extra);
        tear(p.path(), &a)
    };
    // The planted bug, shrunk: dropping prep would land its step on the masked one.
    let (code, r) = run(&["--plant-bug"]);
    assert_eq!((code, r["status"].as_str()), (1, Some("fail")), "{r}");
    assert_eq!(tags(&r["failure"]), ["flag/prep", "flag/real"], "{r}");
    assert_eq!(r["failure"]["kind"]["kind"], "assert", "{r}");

    // Without it, the masked step is skipped and counted.
    let (code, r) = run(&[]);
    assert_eq!((code, r["status"].as_str()), (0, Some("pass")), "{r}");
    assert_eq!(r["masked"], true, "{r}");
    assert!(r["maskedBugs"]["known"].as_u64().unwrap() > 0, "{r}");
    let (code, r) = run(&["--masks", "stop"]);
    assert_eq!((code, r["status"].as_str()), (0, Some("pass")), "{r}");
    assert_eq!(r["maskedBugs"]["known"], 1, "{r}");
    assert!(
        r["lastToken"].as_str().is_some_and(|t| !t.is_empty()),
        "a stop masked batch reports the token of the trial it stopped on: {r}"
    );
    let stop_token = r["lastToken"].as_str().unwrap().to_owned();
    let (code, r) = run(&["--masks", "stop", "--record", "rec-stop"]);
    assert_eq!((code, r["status"].as_str()), (0, Some("pass")), "{r}");
    assert_eq!(r["lastToken"], stop_token, "{r}");
    assert_eq!(r["recording"]["replayToken"], r["lastToken"], "{r}");
    assert!(p.path().join("rec-stop/manifest.json").is_file(), "{r}");

    // --masks run explores it, and fails there.
    let (code, r) = run(&["--masks", "run"]);
    assert_eq!((code, r["status"].as_str()), (1, Some("fail")), "{r}");
    assert_eq!(tags(&r["failure"]), ["flag/bad"]);
    assert_eq!(r["failure"]["origin"]["operator"], "known-bug:known", "{r}");
    let token = r["failure"]["replayToken"].as_str().unwrap().to_owned();

    // Its token replays the masked step only with --masks run.
    let (code, r) = tear(p.path(), &["test", file, "--replay", &token]);
    assert_eq!((code, r["status"].as_str()), (0, Some("pass")), "{r}");
    assert_eq!(r["masked"], true, "{r}");
    assert!(r["maskedBugs"]["known"].as_u64().unwrap() >= 1, "{r}");
    let (code, r) = tear(p.path(), &["test", file, "--shrink", &token]);
    assert_eq!((code, r["status"].as_str()), (2, Some("unknown")), "{r}");
    assert!(r["failure"].is_null(), "{r}");
    let (_, r) = tear(
        p.path(),
        &["test", file, "--replay", &token, "--masks", "run"],
    );
    assert_eq!(r["status"], "fail", "{r}");

    let out = Command::new(TEAR_BIN)
        .args(["test", file, "--masks", "apply"])
        .current_dir(p.path())
        .output()
        .unwrap();
    assert!(!out.status.success());
    let stderr = String::from_utf8_lossy(&out.stderr);
    assert!(
        stderr.contains("--masks takes skip, stop or run"),
        "{stderr}"
    );
}

/// Shrinking a token that passes without its bug planted is unknown, not a pass: nothing was
/// shrunk. Shrinking the same token with the bug still planted stays a failure, and replaying
/// it without the bug still passes.
#[test]
fn shrinking_a_passing_token_is_unknown_and_a_failing_one_stays_fail() {
    let p = project();
    let file = "chat/chat.system.ts";
    let bug = "response-clobbers-sse";
    let (code, r) = tear(
        p.path(),
        &[
            "test",
            file,
            "--bug-name",
            bug,
            "--schedule",
            "pct",
            "--runs",
            "200",
            "--seed",
            "1",
        ],
    );
    assert_eq!((code, r["status"].as_str()), (1, Some("fail")), "{r}");
    let token = r["failure"]["replayToken"].as_str().unwrap().to_owned();

    let (code, s) = tear(
        p.path(),
        &["test", file, "--bug-name", bug, "--shrink", &token],
    );
    assert_eq!((code, s["status"].as_str()), (1, Some("fail")), "{s}");
    assert!(!s["failure"].is_null(), "{s}");

    let (code, s) = tear(p.path(), &["test", file, "--shrink", &token]);
    assert_eq!((code, s["status"].as_str()), (2, Some("unknown")), "{s}");
    assert!(s["failure"].is_null(), "{s}");

    let (code, s) = tear(p.path(), &["test", file, "--replay", &token]);
    assert_eq!((code, s["status"].as_str()), (0, Some("pass")), "{s}");
}

/// A driver whose choices throw after a step: exploring fails in the choices phase, and the
/// token replays, runs twice the same (the system shape has twice.same, no identical field),
/// and shrinks to a failure. Built by editing the ergo counter driver, as the pid tests edit
/// their fixture.
#[test]
fn replay_and_shrink_of_a_system_choices_failure_token_do_not_pass() {
    let p = ergo_project();
    let file = "ergo/counter.system.ts";
    let path = p.path().join(file);
    let sys = std::fs::read_to_string(&path).unwrap();
    let edited = sys.replace(
        "  choices: (): Choice<Act>[] => [choice({ counter: { kind: \"inc\" } }), choice({ counter: { kind: \"dec\" } })],",
        "  choices: (w): Choice<Act>[] => {\n    if (w.step >= 2) throw new Error(\"choices boom at step two\");\n    return [choice({ counter: { kind: \"inc\" } }), choice({ counter: { kind: \"dec\" } })];\n  },",
    );
    assert_ne!(edited, sys);
    std::fs::write(&path, edited).unwrap();

    let (code, found) = tear(p.path(), &["test", file, "--runs", "20", "--seed", "1"]);
    assert_eq!(code, 1, "{found}");
    assert_eq!(found["status"], "fail", "{found}");
    assert_eq!(found["failure"]["kind"]["phase"], "choices", "{found}");
    let token = found["failure"]["replayToken"].as_str().unwrap().to_owned();

    let (code, replay) = tear(p.path(), &["test", file, "--replay", &token]);
    assert_eq!(code, 1, "{replay}");
    assert_eq!(replay["reproducedFailure"], true, "{replay}");
    assert_eq!(replay["failure"]["kind"]["phase"], "choices", "{replay}");

    let (code, twice) = tear(p.path(), &["test", file, "--replay", &token, "--twice"]);
    assert_eq!(code, 1, "{twice}");
    assert_eq!(twice["reproducedFailure"], true, "{twice}");
    assert_eq!(twice["twice"]["same"], true, "{}", twice["twice"]);
    assert!(twice.get("identical").is_none(), "{twice}");

    let (code, shrink) = tear(p.path(), &["test", file, "--shrink", &token]);
    assert_eq!(code, 1, "{shrink}");
    assert_eq!(shrink["status"], "fail", "{shrink}");
    assert_eq!(shrink["failure"]["kind"]["phase"], "choices", "{shrink}");
}

/// A system batch that executed no trials is unknown, not a pass: one worker, a --seeds sweep,
/// and --jobs 2 all report runs 0. With --record it stays an error (exit 3): there is no trial
/// to record.
#[test]
fn a_system_batch_that_executes_no_trials_is_unknown_and_recording_it_is_an_error() {
    let p = project();
    let file = "chat/chat.system.ts";
    for extra in [
        &["--time", "0s"][..],
        &["--seeds", "1..3", "--time", "0s"][..],
        &["--time", "0s", "--jobs", "2"][..],
    ] {
        let mut args = vec!["test", file];
        args.extend_from_slice(extra);
        let (code, r) = tear(p.path(), &args);
        assert_eq!(
            (code, r["status"].as_str()),
            (2, Some("unknown")),
            "{extra:?}: {r}"
        );
        assert_eq!(r["runs"], 0u64, "{extra:?}: {r}");
        assert!(r["failure"].is_null(), "{extra:?}: {r}");
    }

    let (code, out, err) = tear_out(p.path(), &["test", file, "--time", "0s", "--record", "rec"]);
    assert_eq!(code, 3, "{out}{err}");
    assert!(format!("{out}{err}").contains("--record"), "{out}{err}");
}

/// A failure found under --masks run prints a replay command that runs the masked step again, and
/// a batch that stopped at masked steps says so.
#[test]
fn the_printed_replay_command_keeps_masks_and_masked_steps_are_reported() {
    let p = project_with("systems-dogfood");
    let file = "chat/masked.system.ts";
    let (code, out) = tear_human(
        p.path(),
        &[
            "test", file, "--runs", "50", "--seed", "0", "--masks", "run",
        ],
    );
    assert_eq!(code, 1, "{out}");
    let words = shell_words(line_after(&out, "replay: "));
    assert_eq!(words[0], "tear", "{out}");
    let args: Vec<&str> = words[1..].iter().map(String::as_str).collect();
    assert!(args.windows(2).any(|w| w == ["--masks", "run"]), "{out}");
    let (code, again) = tear_human(p.path(), &args);
    assert_eq!(code, 1, "the printed command reproduces it:\n{again}");
    assert!(again.contains("flag/bad"), "{again}");

    let (code, out) = tear_human(
        p.path(),
        &[
            "test",
            "chat/masked.system.ts",
            "--runs",
            "5",
            "--masks",
            "stop",
        ],
    );
    assert_eq!(code, 0, "{out}");
    assert!(out.contains("PASS (masked) test masked"), "{out}");
    assert!(out.contains("masked: known x"), "{out}");
    assert!(out.contains("(SYSTEM-1)"), "{out}");
    assert!(
        out.contains(
            "(known bugs hit and skipped, and the batch stopped there; --masks run fails on them)"
        ),
        "{out}"
    );
}

fn data_dirs(tmp: &Path) -> Vec<String> {
    std::fs::read_dir(tmp)
        .unwrap()
        .flatten()
        .map(|e| e.file_name().to_string_lossy().into_owned())
        .filter(|n| n.starts_with("tear-test-"))
        .collect()
}

fn tear_in(cwd: &Path, tmp: &Path, args: &[&str]) -> (i32, Value) {
    let out = Command::new(TEAR_BIN)
        .arg("--json")
        .args(args)
        .current_dir(cwd)
        .env("TMPDIR", tmp)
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

/// Every run removes its data directory: one that passes, one whose host is restarted, one
/// whose host dies and is started again, and one run twice.
#[test]
fn runs_leave_no_data_directory_behind() {
    let p = project();
    let tmp = tempfile::tempdir().unwrap();
    let (code, r) = tear_in(
        p.path(),
        tmp.path(),
        &["test", "chat/restart.system.ts", "--runs", "2", "--twice"],
    );
    assert_eq!(code, 0, "{r}");
    let (_, r) = tear_in(
        p.path(),
        tmp.path(),
        &[
            "test",
            "chat/chat.system.ts",
            "--bug-name",
            "server-crashes",
            "--runs",
            "3",
            "--seed",
            "1",
            "--max-trials",
            "5",
        ],
    );
    assert_eq!(r["failure"]["kind"]["kind"], "nodeFailed", "{r}");
    assert_eq!(data_dirs(tmp.path()), Vec::<String>::new());
}

/// A run that is killed can't remove its data directory; the next run removes it.
#[cfg(unix)]
#[test]
fn the_data_directory_of_a_killed_run_is_removed_by_the_next() {
    let p = project();
    let tmp = tempfile::tempdir().unwrap();
    let mut child = Command::new(TEAR_BIN)
        .args(["test", "chat/chat.system.ts", "--runs", "100000"])
        .current_dir(p.path())
        .env("TMPDIR", tmp.path())
        .stdout(std::process::Stdio::null())
        .stderr(std::process::Stdio::null())
        .spawn()
        .unwrap();
    let started = std::time::Instant::now();
    while data_dirs(tmp.path()).is_empty() {
        assert!(
            started.elapsed() < std::time::Duration::from_secs(60),
            "no data directory"
        );
        std::thread::sleep(std::time::Duration::from_millis(50));
    }
    std::thread::sleep(std::time::Duration::from_secs(1));
    child.kill().unwrap();
    child.wait().unwrap();
    assert_eq!(data_dirs(tmp.path()).len(), 1, "SIGKILL leaves it");
    // Its hosts see their channel close and exit.
    std::thread::sleep(std::time::Duration::from_millis(500));
    let (code, r) = tear_in(
        p.path(),
        tmp.path(),
        &["test", "chat/restart.system.ts", "--runs", "1"],
    );
    assert_eq!(code, 0, "{r}");
    assert_eq!(data_dirs(tmp.path()), Vec::<String>::new());
}

/// The fixture's systems plus fixtures/systems-recycle: one js() host that logs its real OS pid
/// at every trial's start.
fn recycle_project() -> tempfile::TempDir {
    project_with("systems-recycle")
}

/// Runs args with the host logging its OS pid to a file: the JSON report and the pids, a trial a
/// line.
fn tear_pids(cwd: &Path, args: &[&str]) -> (i32, Value, Vec<u32>) {
    let log = cwd.join(format!("pids-{}.log", std::process::id()));
    let _ = std::fs::remove_file(&log);
    // Ring 1 default-on virtualizes process.pid identically across both --twice passes; disable
    // Ring 1 here so the recycle fixture logs real OS PIDs across respawns.
    let out = Command::new(TEAR_BIN)
        .arg("--json")
        .args(args)
        .current_dir(cwd)
        .env("RECYCLE_PID_LOG", &log)
        .env("TEAR_DET", "0")
        .output()
        .unwrap();
    let stdout = String::from_utf8_lossy(&out.stdout);
    let json: Value = serde_json::from_str(&stdout).unwrap_or_else(|e| {
        panic!(
            "{e}: {stdout}\nstderr: {}",
            String::from_utf8_lossy(&out.stderr)
        )
    });
    let pids = std::fs::read_to_string(&log)
        .unwrap_or_default()
        .lines()
        .map(|l| l.parse().unwrap())
        .collect();
    (out.status.code().unwrap_or(-1), json, pids)
}

/// maxTrials: 2: trials 1 and 2 share a process, 3 and 4 another, in both runs of --twice (which
/// still sees the same exchanges), and no trial waits for a timeout.
#[test]
fn max_trials_two_recycles_the_host_process_every_two_trials() {
    let p = recycle_project();
    let started = std::time::Instant::now();
    let (code, r, pids) = tear_pids(
        p.path(),
        &[
            "test",
            "chat/recycle-two.system.ts",
            "--runs",
            "4",
            "--seed",
            "1",
            "--twice",
        ],
    );
    assert_eq!((code, r["status"].as_str()), (0, Some("pass")), "{r}");
    assert_eq!(r["twice"]["same"], true, "{}", r["twice"]);
    assert_eq!(r["runs"], 4u64, "{r}");
    assert_eq!(pids.len(), 8, "a pid per trial of each run: {pids:?}");
    for run in pids.chunks(4) {
        assert_eq!(run[0], run[1], "trials 1-2 share a process: {pids:?}");
        assert_eq!(run[2], run[3], "trials 3-4 share a process: {pids:?}");
        assert_ne!(run[0], run[2], "trial 3 starts a fresh process: {pids:?}");
    }
    let distinct: std::collections::BTreeSet<_> = pids.iter().collect();
    assert_eq!(distinct.len(), 4, "{pids:?}");
    assert!(
        started.elapsed() < std::time::Duration::from_secs(10),
        "a recycled host waited for a timeout: {:?}",
        started.elapsed()
    );
}

/// maxTrials: 1: a fresh process every trial; without it, one warm process for all of them.
#[test]
fn max_trials_one_starts_a_fresh_host_process_every_trial() {
    let p = recycle_project();
    let (code, r, pids) = tear_pids(
        p.path(),
        &[
            "test",
            "chat/recycle-each.system.ts",
            "--runs",
            "4",
            "--twice",
        ],
    );
    assert_eq!((code, r["status"].as_str()), (0, Some("pass")), "{r}");
    assert_eq!(r["twice"]["same"], true, "{}", r["twice"]);
    let distinct: std::collections::BTreeSet<_> = pids.iter().collect();
    assert_eq!((pids.len(), distinct.len()), (8, 8), "{pids:?}");

    let (code, r, pids) = tear_pids(
        p.path(),
        &["test", "chat/recycle-warm.system.ts", "--runs", "4"],
    );
    assert_eq!((code, r["status"].as_str()), (0, Some("pass")), "{r}");
    assert_eq!(pids.len(), 4, "{pids:?}");
    assert!(
        pids.iter().all(|p| *p == pids[0]),
        "one warm process: {pids:?}"
    );
}

/// totalTurns: every delivery and timer firing the hosts ran, in explore and replay.
#[test]
fn total_turns_counts_every_turn_in_explore_and_replay() {
    let p = project();
    // Each ask is two turns: the request delivered to the server, its response to the client.
    let (code, r) = tear(
        p.path(),
        &["test", "chat/pid.system.ts", "--runs", "3", "--seed", "1"],
    );
    assert_eq!((code, r["status"].as_str()), (0, Some("pass")), "{r}");
    let steps = r["totalSteps"].as_u64().unwrap();
    assert!(steps > 0, "{r}");
    assert_eq!(r["totalTurns"].as_u64(), Some(2 * steps), "{r}");

    let file = "chat/chat.system.ts";
    let bug = "server-crashes";
    let (_, r) = tear(
        p.path(),
        &[
            "test",
            file,
            "--bug-name",
            bug,
            "--runs",
            "5",
            "--seed",
            "1",
        ],
    );
    assert!(r["totalTurns"].as_u64().unwrap() > 0, "{r}");
    let token = r["failure"]["replayToken"].as_str().unwrap().to_owned();
    let (_, r) = tear(
        p.path(),
        &["test", file, "--bug-name", bug, "--replay", &token],
    );
    let per_step: u64 = r["steps"]
        .as_array()
        .unwrap()
        .iter()
        .map(|s| s["turns"].as_u64().unwrap())
        .sum();
    let total = r["totalTurns"].as_u64().unwrap();
    assert!(total > 0 && total >= per_step, "{r}");
    let (_, again) = tear(
        p.path(),
        &["test", file, "--bug-name", bug, "--replay", &token],
    );
    assert_eq!(again["totalTurns"], r["totalTurns"], "{again}");
}

/// --host-stderr shows the hosts' output on a run that passes; without it, a passing run is quiet.
#[test]
fn host_stderr_shows_the_hosts_output_on_a_passing_run() {
    let p = recycle_project();
    let run = |extra: &[&str]| {
        let out = Command::new(TEAR_BIN)
            .args(["test", "chat/recycle-warm.system.ts", "--runs", "2"])
            .args(extra)
            .current_dir(p.path())
            .output()
            .unwrap();
        assert!(out.status.success(), "{out:?}");
        String::from_utf8_lossy(&out.stderr).into_owned()
    };
    let shown = run(&["--host-stderr"]);
    assert_eq!(
        shown.matches("recycle: a trial starts").count(),
        2,
        "a line per trial: {shown}"
    );
    assert!(
        shown.contains("[host app] recycle: a trial starts"),
        "{shown}"
    );
    let quiet = run(&[]);
    assert!(!quiet.contains("recycle: a trial starts"), "{quiet}");
}

/// Every host of a trial gets the same ctx.sharedDir (the trial's shared directory, beside their
/// own dataDirs): one host's file is there for the other, still there after the writer's
/// env.restart, and gone when the next trial starts (the test predicts an empty directory).
#[test]
fn the_hosts_of_a_trial_share_a_directory_kept_across_restart_and_fresh_each_trial() {
    let p = project_with("systems-shared");
    let (code, r) = tear(
        p.path(),
        &["test", "chat/shared.system.ts", "--runs", "3", "--twice"],
    );
    assert_eq!((code, r["status"].as_str()), (0, Some("pass")), "{r}");
    assert_eq!(
        (r["runs"].as_u64(), r["totalSteps"].as_u64()),
        (Some(3), Some(9))
    );
    assert_eq!(r["twice"]["same"], true, "{}", r["twice"]);
}

/// Runs chat/dirs.system.ts (fixtures/systems-host-dirs) with its two hosts named `a` and `b`, as
/// a person would: its exit code and its output.
fn run_host_dirs(a: &str, b: &str) -> (i32, String) {
    run_host_dirs_file("dirs.system.ts", a, b)
}

/// Runs chat/`file` of fixtures/systems-host-dirs with its two hosts named `a` and `b`.
fn run_host_dirs_file(file: &str, a: &str, b: &str) -> (i32, String) {
    let p = project_with("systems-host-dirs");
    let source = std::fs::read_to_string(p.path().join("chat").join(file)).unwrap();
    assert!(
        source.contains("reads its own file") && source.contains("process.env[\"A\"]"),
        "the host-dirs fixture changed"
    );
    let out = Command::new(TEAR_BIN)
        .args(["test", &format!("chat/{file}"), "--runs", "3"])
        .env("A", a)
        .env("B", b)
        .current_dir(p.path())
        .output()
        .unwrap();
    let text = format!(
        "{}{}",
        String::from_utf8_lossy(&out.stdout),
        String::from_utf8_lossy(&out.stderr)
    );
    (out.status.code().unwrap_or(-1), text)
}

/// Two hosts whose names differ only in the characters a host's directory name replaces, or
/// only in case (one directory on macOS and Windows), would keep their files in one dataDir and
/// silently overwrite each other's: each host of the fixture writes its own name to a file there
/// and reads back the other's. tear refuses such a system before it starts, naming both hosts.
#[test]
fn hosts_that_would_share_a_directory_are_refused_before_the_system_starts() {
    for (a, b, why) in [
        (
            "api.v1",
            "api_v1",
            "hosts \"api.v1\" and \"api_v1\" would share the directory <trial>/api_v1",
        ),
        (
            "服务器",
            "客户端",
            "hosts \"服务器\" and \"客户端\" would share the directory <trial>/___",
        ),
        (
            "Api",
            "api",
            "hosts \"Api\" and \"api\" would share a directory: <trial>/Api and <trial>/api are one \
             directory on a case-insensitive file system (macOS, Windows)",
        ),
        (
            "Shared",
            "beta",
            "host \"Shared\": the name is taken: every host's sharedDir is <trial>/shared",
        ),
    ] {
        let (code, out) = run_host_dirs(a, b);
        assert_eq!(code, 3, "{a:?} and {b:?} were not refused as an error:\n{out}");
        assert!(out.contains(why), "{a:?} and {b:?}: no {why:?} in:\n{out}");
        assert!(
            !out.contains("reads its own file"),
            "{a:?} and {b:?}: the system ran:\n{out}"
        );
    }
}

/// tear refuses the hosts itself, as a bad declaration and not a panic, when the declaration
/// comes from an `@tear/mbt` that doesn't check (raw.system.ts skips test(), as an older package
/// would); hosts with directories of their own still run.
#[test]
fn tear_refuses_hosts_that_would_share_a_directory_as_an_error_whatever_declared_them() {
    let (code, out) = run_host_dirs_file("raw.system.ts", "api.v1", "api_v1");
    assert_eq!(code, 3, "{out}");
    assert!(
        out.contains("bad system declaration from ",)
            && out.contains(
                ": hosts \"api.v1\" and \"api_v1\" would share the directory <trial>/api_v1"
            ),
        "{out}"
    );
    assert!(
        !out.contains("panicked at"),
        "a panic reached the user:\n{out}"
    );
    assert!(
        !out.contains("reads its own file"),
        "the system ran:\n{out}"
    );
    let (code, out) = run_host_dirs_file("raw.system.ts", "alpha", "beta");
    assert_eq!(code, 0, "{out}");
    assert!(out.contains("PASS test own-data-dirs-raw"), "{out}");
}

/// The other direction: hosts with directories of their own, even names one `_` apart, still run
/// and each reads back its own file.
#[test]
fn hosts_with_directories_of_their_own_still_run() {
    for (a, b) in [("alpha", "beta"), ("a", "a_b"), ("a-b", "a_b")] {
        let (code, out) = run_host_dirs(a, b);
        assert_eq!(code, 0, "{a:?} and {b:?}:\n{out}");
        assert!(out.contains("PASS test own-data-dirs"), "{out}");
    }
}

/// E1: after env.restart, the new process calls the fake service on the wire name its
/// predecessor's call had (caller/1), and opens its event stream on the old stream's name. The
/// old call still counts as aborted, the new call gets the reply meant for it, and the new stream
/// gets its events.
#[test]
fn a_pending_send_is_handled_by_the_reply_hook() {
    let p = project_with("systems-pending");
    let (code, r) = tear(
        p.path(),
        &["test", "chat/seat.system.ts", "--runs", "3", "--twice"],
    );
    assert_eq!((code, r["status"].as_str()), (0, Some("pass")), "{r}");
    assert_eq!(r["twice"]["same"], true, "{}", r["twice"]);
}

#[test]
fn a_restarted_host_reusing_connection_names_keeps_old_and_new_connections_apart() {
    let p = project_with("systems-reconnect");
    let (code, r) = tear(
        p.path(),
        &["test", "chat/reconnect.system.ts", "--runs", "3", "--twice"],
    );
    assert_eq!((code, r["status"].as_str()), (0, Some("pass")), "{r}");
    assert_eq!(r["totalSteps"], 15u64, "{r}");
    assert_eq!(r["twice"]["same"], true, "{}", r["twice"]);
}

/// The fixture's systems plus fixtures/systems-recording: two terminal hosts recording their
/// screens with @tear/host/record.
fn recording_project() -> tempfile::TempDir {
    project_with("systems-recording")
}

fn tear_out(cwd: &Path, args: &[&str]) -> (i32, String, String) {
    let out = Command::new(TEAR_BIN)
        .args(args)
        .current_dir(cwd)
        .output()
        .unwrap();
    (
        out.status.code().unwrap_or(-1),
        String::from_utf8_lossy(&out.stdout).into_owned(),
        String::from_utf8_lossy(&out.stderr).into_owned(),
    )
}

fn read_json(p: &Path) -> Value {
    serde_json::from_str(
        &std::fs::read_to_string(p).unwrap_or_else(|e| panic!("{}: {e}", p.display())),
    )
    .unwrap()
}

/// A PNG's width and height, checking its signature.
fn png_size(p: &Path) -> (u32, u32) {
    let b = std::fs::read(p).unwrap();
    assert_eq!(&b[..8], b"\x89PNG\r\n\x1a\n", "{} isn't a PNG", p.display());
    let be = |i: usize| u32::from_be_bytes(b[i..i + 4].try_into().unwrap());
    (be(16), be(20))
}

const NOTES: &str = "chat/script.system.ts";

/// --record <DIR>: the trial is replayed with every host recording into <DIR>/<host>; the
/// terminal hosts' screens become PNG frame series (the ones before tui1's env.restart too), and
/// tear writes the manifest (steps with their clock spans, the 2 s env.advance jump, the hosts'
/// artifacts, pacing) and the player. Recording changes nothing: --twice (which records twice and
/// compares) passes, and the run reports what it reports without --record.
#[test]
fn record_writes_each_hosts_frames_a_manifest_and_a_player_without_changing_the_run() {
    let p = recording_project();
    let rec = p.path().join("rec");
    let mut args = vec!["test", NOTES, "--runs", "1"];
    let (code, plain) = tear(p.path(), &args);
    assert_eq!(
        (code, plain["status"].as_str()),
        (0, Some("pass")),
        "{plain}"
    );
    assert!(plain.get("recording").is_none());
    assert!(!rec.exists());
    args.extend_from_slice(&["--twice", "--record", "rec"]);
    let (code, r) = tear(p.path(), &args);
    assert_eq!((code, r["status"].as_str()), (0, Some("pass")), "{r}");
    assert_eq!(r["twice"]["same"], true, "{}", r["twice"]);
    assert_eq!(r["recording"]["twice"]["same"], true, "{}", r["recording"]);
    for k in ["totalSteps", "lastToken", "failure"] {
        assert_eq!(r[k], plain[k], "{k}: --record changed the run");
    }
    let rec = std::fs::canonicalize(&rec).unwrap();
    let display_rec = {
        #[cfg(windows)]
        {
            let s = rec.to_string_lossy();
            if let Some(rest) = s.strip_prefix(r"\\?\") {
                let bytes = rest.as_bytes();
                if bytes.len() >= 4 && bytes[..4].eq_ignore_ascii_case(br"UNC\") {
                    PathBuf::from(format!(r"\\{}", &rest[4..]))
                } else if bytes.len() >= 3
                    && bytes[0].is_ascii_alphabetic()
                    && bytes[1] == b':'
                    && bytes[2] == b'\\'
                {
                    PathBuf::from(rest)
                } else {
                    rec.clone()
                }
            } else {
                rec.clone()
            }
        }
        #[cfg(not(windows))]
        {
            rec.clone()
        }
    };
    assert_eq!(r["recording"]["dir"], display_rec.to_str().unwrap());
    assert_eq!(
        r["recording"]["manifest"],
        display_rec.join("manifest.json").to_str().unwrap()
    );
    assert_eq!(r["recording"]["replayToken"], r["lastToken"]);

    let m = read_json(&rec.join("manifest.json"));
    assert_eq!(
        (&m["version"], &m["testId"], &m["status"], &m["operation"]),
        (
            &json!(1),
            &json!("notes-script"),
            &json!("pass"),
            &json!("test")
        )
    );
    assert_eq!(
        m["system"], NOTES,
        "the manifest names the test's path, not this machine's"
    );
    assert_eq!(m["epochNs"], "1767225600000000000");
    assert_eq!(m["replayToken"], r["lastToken"]);
    assert_eq!(
        m["pacing"],
        json!({ "frameMs": 200, "clockJumpThresholdMs": 500, "clockJumpPauseMs": 600 })
    );
    let steps = m["steps"].as_array().unwrap();
    let labels: Vec<&str> = steps.iter().map(|s| s["label"].as_str().unwrap()).collect();
    assert_eq!(
        labels,
        [
            "tui1/type",
            "env/advance",
            "env/restart",
            "tui2/type",
            "tui1/type"
        ]
    );
    assert_eq!(steps[1]["clockJumpMs"], 2000.0);
    assert_eq!(steps[1]["tStartNs"], "1767225600000000000");
    assert_eq!(steps[1]["tEndNs"], "1767225602000000000");
    assert_eq!(steps[0]["clockJumpMs"], 0.0);
    assert_eq!(steps[4]["snapshot"]["tui1"]["text"], "hihi", "{}", steps[4]);
    assert_eq!(steps[4]["snapshot"]["tui2"]["text"], "x", "{}", steps[4]);
    assert_eq!(
        steps[4]["state"],
        json!({ "phase": 5, "tui1": "hihi", "tui2": "x" })
    );
    assert!(steps.iter().all(|s| s["turns"].is_u64()));

    let arts = m["artifacts"].as_array().unwrap();
    let paths: Vec<&str> = arts.iter().map(|a| a["path"].as_str().unwrap()).collect();
    assert_eq!(paths, ["tui1/frames.jsonl", "tui2/frames.jsonl"]);
    for a in arts {
        assert_eq!(a["kind"], "frame-series");
        assert_eq!(a["mime"], "application/vnd.tear.frame-series+jsonl");
    }
    assert_eq!(r["recording"]["artifacts"], m["artifacts"]);
    let frames = |host: &str| -> Vec<Value> {
        std::fs::read_to_string(rec.join(host).join("frames.jsonl"))
            .unwrap()
            .lines()
            .map(|l| serde_json::from_str(l).unwrap())
            .collect()
    };
    let tui1 = frames("tui1");
    let tui1_labels: Vec<&str> = tui1.iter().map(|f| f["label"].as_str().unwrap()).collect();
    // Captured before the restart (left by the stopped process) and after it.
    assert_eq!(
        tui1_labels,
        [
            "boot",
            "quiet",
            "type hi",
            "quiet",
            "quiet",
            "restarted",
            "quiet",
            "type hi",
            "quiet"
        ]
    );
    assert_eq!(
        tui1[4]["tNs"], "1767225602000000000",
        "after the clock jump"
    );
    // tui2 has no stop(): its recorder draws its screens as the process exits, which, with
    // --twice too, is before tear reads the artifacts.
    let tui2_labels: Vec<String> = frames("tui2")
        .iter()
        .map(|f| f["label"].as_str().unwrap().to_owned())
        .collect();
    assert_eq!(tui2_labels.first().map(String::as_str), Some("boot"));
    assert!(tui2_labels.iter().any(|l| l == "type x"), "{tui2_labels:?}");
    assert!(!rec.join("tui2/frames.pending.jsonl").exists());
    let total = tui1.len() + frames("tui2").len();
    assert_eq!(r["recording"]["frames"], total as u64);
    for host in ["tui1", "tui2"] {
        for f in frames(host) {
            let size = png_size(&rec.join(host).join(f["file"].as_str().unwrap()));
            assert_eq!(
                size,
                (
                    f["w"].as_u64().unwrap() as u32,
                    f["h"].as_u64().unwrap() as u32
                )
            );
            assert_eq!(size, (608, 192));
        }
    }
    let html = std::fs::read_to_string(rec.join("index.html")).unwrap();
    assert!(
        !html.contains("/*TEAR_RECORDING_DATA*/null"),
        "the player has its data"
    );
    assert!(html.contains("\"tui1/frames/0000.png\""));
    assert!(
        !html.contains("<script src") && !html.contains("http://") && !html.contains("https://"),
        "no external resources"
    );

    // The human report says where it went and how to play it.
    let (code, out, _) = tear_out(p.path(), &["test", NOTES, "--runs", "1", "--record", "rec"]);
    assert_eq!(code, 0, "{out}");
    let dir = display_rec.to_str().unwrap();
    assert!(
        out.contains(&format!("  recording: {dir}  (view: tear view {dir}  |  video: tear view {dir} --video out.mp4)")),
        "{out}"
    );

    // tear view --info: a summary for agents.
    let (code, info) = tear(p.path(), &["view", "rec", "--info"]);
    assert_eq!(code, 0, "{info}");
    assert_eq!(info["testId"], "notes-script");
    assert_eq!(info["steps"], 5u64);
    assert_eq!(info["frameCount"], total as u64);
    assert_eq!(info["replayToken"], m["replayToken"]);
    let jumps = info["clockJumps"].as_array().unwrap();
    assert_eq!(jumps.len(), 1, "{info}");
    assert_eq!(jumps[0]["jumpMs"], 2000u64);
    assert_eq!(jumps[0]["badge"], "⏩ +2.0s");
    assert_eq!(info["playbackMs"], total as u64 * 200 + 600);
    let (code, out, _) = tear_out(p.path(), &["view", "rec", "--info"]);
    assert_eq!(code, 0);
    assert!(out.contains("clock jump at T+2.000s: ⏩ +2.0s"), "{out}");
}

/// Which trial a recording keeps: an exploring run that fails keeps its shrunk failure (the
/// minimal reproducer, not the trial that found it), --replay the replayed one.
#[test]
fn record_keeps_the_shrunk_failure_and_the_replayed_trial() {
    let p = recording_project();
    let file = "chat/notes.system.ts";
    let (code, r) = tear(
        p.path(),
        &[
            "test",
            file,
            "--bug-name",
            "drop-x",
            "--runs",
            "30",
            "--record",
            "rec",
        ],
    );
    assert_eq!((code, r["status"].as_str()), (1, Some("fail")), "{r}");
    let token = r["failure"]["replayToken"].as_str().unwrap().to_owned();
    let m = read_json(&p.path().join("rec/manifest.json"));
    assert_eq!(m["replayToken"], token.as_str());
    assert_eq!(
        (&m["status"], &m["verdict"]),
        (&json!("fail"), &json!("fail"))
    );
    assert_eq!(m["failure"]["origin"], r["failure"]["origin"]);
    assert_eq!(m["bug"], "drop-x");
    let labels: Vec<&str> = m["steps"]
        .as_array()
        .unwrap()
        .iter()
        .map(|s| s["label"].as_str().unwrap())
        .collect();
    assert_eq!(labels, ["tui2/type", "tui2/type"], "the shrunk trial");
    assert!(r["failure"]["unshrunkSteps"].as_u64().unwrap() >= 2);
    // The step it failed at, for the player to mark: the second x, the one dropped.
    assert_eq!(m["failedStep"], 1u64, "{}", m["failure"]);
    assert_eq!(m["failure"]["kind"]["step"], 1u64);
    let (code, info) = tear(p.path(), &["view", "rec", "--info"]);
    assert_eq!(code, 0, "{info}");
    assert_eq!(info["failedStep"], 1u64);
    let (_, out, _) = tear_out(p.path(), &["view", "rec", "--info"]);
    assert!(
        out.contains("failed at step 2: tui2/type (assert)"),
        "{out}"
    );

    let (code, again) = tear(
        p.path(),
        &[
            "test",
            file,
            "--bug-name",
            "drop-x",
            "--replay",
            &token,
            "--record",
            "rec",
        ],
    );
    assert_eq!(code, 1, "{again}");
    let m = read_json(&p.path().join("rec/manifest.json"));
    assert_eq!(
        (&m["operation"], &m["replayToken"]),
        (&json!("replay"), &json!(token))
    );
    // The earlier recording's files were replaced, not added to.
    let tui2 = std::fs::read_to_string(p.path().join("rec/tui2/frames.jsonl")).unwrap();
    assert_eq!(
        tui2.lines().filter(|l| l.contains("\"type x\"")).count(),
        2,
        "{tui2}"
    );
}

/// A recorded step lists what the switch did on it: its messages (held and released ones too),
/// timer firings, faults and restarts. A message keeps a short preview of its body.
#[test]
fn record_lists_each_steps_exchanges_timers_faults_and_restarts() {
    let p = project_with("systems-traffic");
    let file = "chat/traffic.system.ts";
    let args = ["test", file, "--runs", "1", "--twice", "--record", "rec"];
    let (code, r) = tear(p.path(), &args);
    assert_eq!((code, r["status"].as_str()), (0, Some("pass")), "{r}");
    assert_eq!(r["recording"]["twice"]["same"], true, "{}", r["recording"]);
    let m = read_json(&p.path().join("rec/manifest.json"));
    let steps = m["steps"].as_array().unwrap();
    let each = |key: &str, field: &str| -> Vec<Vec<Value>> {
        let of = |s: &Value| s[key].as_array().cloned().unwrap_or_default();
        let field = |v: &Value| v[field].clone();
        steps
            .iter()
            .map(|s| of(s).iter().map(field).collect())
            .collect()
    };
    assert_eq!(
        json!(each("exchanges", "state")),
        json!([
            [],
            ["held"],
            ["released", "delivered"],
            [],
            ["delivered", "delivered"],
            []
        ])
    );
    assert_eq!(
        json!(each("faults", "kind")),
        json!([["hold"], [], ["release"], ["advance"], [], ["restart"]])
    );
    assert_eq!(steps[3]["timers"], json!({ "client": 1 }));
    assert_eq!(steps[5]["restarts"], json!(["server"]));
    let preview = steps[4]["exchanges"][0]["preview"].as_str().unwrap();
    assert_eq!(preview, format!("{{\"text\":\"{}…", "x".repeat(151)));
}

#[test]
fn record_takes_one_system_and_a_directory() {
    let p = recording_project();
    std::fs::write(p.path().join("afile"), "").unwrap();
    let (code, _, err) = tear_out(p.path(), &["test", NOTES, "--record", "afile"]);
    assert_eq!(code, 3);
    assert!(err.contains("--record afile: that's a file"), "{err}");
    let (code, _, err) = tear_out(
        p.path(),
        &["test", NOTES, "chat/notes.system.ts", "--record", "rec"],
    );
    assert_eq!(code, 3);
    assert!(err.contains("--record records one trial"), "{err}");
    let (_, help, _) = tear_out(p.path(), &["test", "--help"]);
    assert!(help.contains("--record <DIR>"), "{help}");
    let (_, top, _) = tear_out(p.path(), &["--help"]);
    assert!(top.contains("  view "), "{top}");
    let (code, _, err) = tear_out(p.path(), &["view", "nowhere"]);
    assert_eq!(code, 3);
    assert!(err.contains("nowhere: no such directory"), "{err}");
}

/// tear view <DIR> serves the player, its manifest and frames on 127.0.0.1, and nothing outside
/// the recording.
#[test]
fn view_serves_the_recording_over_http() {
    use std::io::{BufRead, Read, Write};
    let p = recording_project();
    assert_eq!(
        tear(p.path(), &["test", NOTES, "--runs", "1", "--record", "rec"]).0,
        0
    );
    let mut child = Command::new(TEAR_BIN)
        .args(["view", "rec", "--no-open"])
        .current_dir(p.path())
        .stdout(std::process::Stdio::piped())
        .spawn()
        .unwrap();
    let mut line = String::new();
    std::io::BufReader::new(child.stdout.take().unwrap())
        .read_line(&mut line)
        .unwrap();
    let get = |path: &str| -> (String, Vec<u8>) {
        let addr = line
            .split("http://")
            .nth(1)
            .and_then(|r| r.split('/').next())
            .unwrap_or_else(|| panic!("no URL in {line:?}"));
        let mut s = std::net::TcpStream::connect(addr).unwrap();
        write!(s, "GET {path} HTTP/1.1\r\nHost: x\r\n\r\n").unwrap();
        let mut buf = Vec::new();
        s.read_to_end(&mut buf).unwrap();
        let split = buf.windows(4).position(|w| w == b"\r\n\r\n").unwrap();
        (
            String::from_utf8_lossy(&buf[..split]).into_owned(),
            buf[split + 4..].to_vec(),
        )
    };
    let (head, body) = get("/");
    assert!(
        head.starts_with("HTTP/1.1 200") && head.contains("text/html"),
        "{head}"
    );
    assert!(String::from_utf8_lossy(&body).contains("<title>tear recording</title>"));
    let (head, body) = get("/manifest.json");
    assert!(head.contains("application/json"), "{head}");
    assert_eq!(
        serde_json::from_slice::<Value>(&body).unwrap()["testId"],
        "notes-script"
    );
    let (head, body) = get("/tui1/frames/0000.png");
    assert!(head.contains("image/png"), "{head}");
    assert_eq!(&body[..4], b"\x89PNG");
    for outside in [
        "/../chat/notes.system.ts",
        "/%2e%2e/chat/notes.system.ts",
        "/nope.png",
    ] {
        let (head, _) = get(outside);
        assert!(head.starts_with("HTTP/1.1 404"), "{outside}: {head}");
    }
    child.kill().unwrap();
    child.wait().unwrap();
}

/// The fields of an exploring report that --jobs must not change.
fn batch_fields(r: &Value) -> Value {
    json!({
        "status": r["status"],
        "runs": r["runs"],
        "totalSteps": r["totalSteps"],
        "totalTurns": r["totalTurns"],
        "maskedBugs": r["maskedBugs"],
        "lastToken": r["lastToken"],
        "failure": r["failure"],
        "actions": r["actions"],
        "actionsDropped": r["actionsDropped"],
    })
}

#[test]
fn jobs_run_a_passing_batchs_trials_on_workers_reporting_what_one_worker_does() {
    let p = project();
    let run = |extra: &[&str]| {
        let mut args = vec![
            "test",
            "chat/chat.system.ts",
            "--schedule",
            "pct",
            "--runs",
            "6",
            "--seed",
            "3",
        ];
        args.extend_from_slice(extra);
        tear(p.path(), &args)
    };
    // Without --jobs, one worker: a heavy host (a browser) never runs many at once unasked.
    let (code, one) = run(&[]);
    assert_eq!((code, one["status"].as_str()), (0, Some("pass")), "{one}");
    assert_eq!(one["jobs"], 1u64, "{one}");
    assert_eq!(one["runs"], 6u64);
    assert!(
        one["actions"].as_array().is_some_and(|a| !a.is_empty()),
        "system explore reports actions: {one}"
    );
    let (_, jobs1) = run(&["--jobs", "1"]);
    assert_eq!(jobs1["jobs"], 1u64);
    let (code, three) = run(&["--jobs", "3"]);
    assert_eq!(
        (code, three["status"].as_str()),
        (0, Some("pass")),
        "{three}"
    );
    assert_eq!(three["jobs"], 3u64, "{three}");
    assert_eq!(batch_fields(&three), batch_fields(&one));
    assert_eq!(batch_fields(&jobs1), batch_fields(&one));
    assert!(one["lastToken"].as_str().is_some(), "{one}");
    // At most one worker per trial.
    let (_, many) = run(&["--jobs", "64"]);
    assert_eq!(many["jobs"], 6u64, "{many}");
    assert_eq!(batch_fields(&many), batch_fields(&one));
    // --twice: each worker runs every trial twice, comparing every exchange; the exchanges
    // counted are the batch's, as on one worker (none of a trial run again from other points).
    let (_, one_twice) = run(&["--twice"]);
    assert_eq!(one_twice["twice"]["same"], true, "{one_twice}");
    assert!(one_twice["twice"]["exchanges"].as_u64().unwrap() > 0);
    for jobs in ["3", "6"] {
        let (code, twice) = run(&["--jobs", jobs, "--twice"]);
        assert_eq!(
            (code, twice["status"].as_str()),
            (0, Some("pass")),
            "{twice}"
        );
        assert_eq!(twice["twice"], one_twice["twice"], "--jobs {jobs}");
        assert_eq!(batch_fields(&twice), batch_fields(&one));
    }
    // --record records the batch's last trial, whichever worker ran it.
    let rec = p.path().join("rec");
    let (code, r) = run(&["--jobs", "3", "--record", rec.to_str().unwrap()]);
    assert_eq!((code, r["status"].as_str()), (0, Some("pass")), "{r}");
    assert_eq!(r["recording"]["replayToken"], one["lastToken"], "{r}");
    assert!(rec.join("manifest.json").is_file());
}

#[test]
fn jobs_find_the_lowest_failing_trial_and_shrink_it_as_one_worker_does() {
    let p = project();
    let run = |extra: &[&str]| {
        let mut args = vec![
            "test",
            "chat/chat.system.ts",
            "--bug-name",
            "response-clobbers-sse",
            "--schedule",
            "pct",
            "--runs",
            "6",
            "--seed",
            "13",
        ];
        args.extend_from_slice(extra);
        tear(p.path(), &args)
    };
    let (_, one) = run(&[]);
    assert_eq!(one["status"], "fail", "{one}");
    // Trials 0 and 1 pass; trial 2 fails.
    assert_eq!(one["failure"]["runIndex"], 2u64, "{one}");
    assert_eq!(one["runs"], 3u64);
    for jobs in ["2", "3", "6"] {
        let (code, r) = run(&["--jobs", jobs]);
        assert_ne!(code, 0);
        assert_eq!(r["jobs"].to_string(), jobs, "{r}");
        assert_eq!(batch_fields(&r), batch_fields(&one), "--jobs {jobs}");
        assert_eq!(r["failure"]["replayToken"], one["failure"]["replayToken"]);
    }
    // Trials run past the failure (up to six at once) count no exchanges.
    let (_, one_twice) = run(&["--twice"]);
    assert_eq!(one_twice["twice"]["same"], true, "{one_twice}");
    for jobs in ["2", "6"] {
        let (_, twice) = run(&["--jobs", jobs, "--twice"]);
        assert_eq!(twice["twice"], one_twice["twice"], "--jobs {jobs}");
        assert_eq!(batch_fields(&twice), batch_fields(&one));
    }
    let rec = p.path().join("rec");
    let (_, r) = run(&["--jobs", "3", "--record", rec.to_str().unwrap()]);
    assert_eq!(
        r["recording"]["replayToken"], one["failure"]["replayToken"],
        "{r}"
    );
}

/// A project with the systems fixture in chat/ and fixtures/systems-paths in paths/.
fn paths_project() -> tempfile::TempDir {
    let p = project();
    copy_dir(&fixture("systems-paths"), &p.path().join("paths"));
    p
}

/// A host putting its ctx.dataDir in a URL (encodeURIComponent, lowercase escapes, encodeURI) and
/// in its reply, with a hash of it: each worker's second hosts keep their data in a directory of
/// their own, swapped in at the first hosts' path for their run, and transcripts write the data
/// root the same however it's encoded, so --jobs 3 --twice compares as one worker does.
#[test]
fn jobs_twice_compares_a_data_directory_written_url_encoded() {
    let p = paths_project();
    let run = |jobs: &str| {
        tear(
            p.path(),
            &[
                "test",
                "paths/dirs.system.ts",
                "--runs",
                "3",
                "--seed",
                "1",
                "--twice",
                "--jobs",
                jobs,
            ],
        )
    };
    let (code, one) = run("1");
    assert_eq!((code, one["status"].as_str()), (0, Some("pass")), "{one}");
    assert_eq!(one["twice"]["same"], true, "{one}");
    assert!(one["twice"]["exchanges"].as_u64().unwrap() > 0, "{one}");
    let (code, three) = run("3");
    assert_eq!(
        (code, three["status"].as_str()),
        (0, Some("pass")),
        "{three}"
    );
    assert_eq!(three["jobs"], 3u64);
    assert_eq!(three["twice"], one["twice"], "{three}");
    assert_eq!(batch_fields(&three), batch_fields(&one));
}

/// With nothing named in a directory of one system, --jobs are its trial workers, as when it's
/// named.
#[test]
fn jobs_apply_to_the_one_system_found_when_nothing_is_named() {
    let p = systems_only();
    for e in std::fs::read_dir(p.path().join("chat")).unwrap() {
        let path = e.unwrap().path();
        let name = path.file_name().unwrap().to_str().unwrap().to_owned();
        if name.ends_with(".system.ts") && name != "chat.system.ts" {
            std::fs::remove_file(path).unwrap();
        }
    }
    let args = ["test", "--schedule", "pct", "--runs", "4", "--seed", "3"];
    let (code, one) = tear(p.path(), &args);
    assert_eq!((code, one["status"].as_str()), (0, Some("pass")), "{one}");
    assert_eq!(one["jobs"], 1u64, "{one}");
    let (_, r) = tear(p.path(), &[&args[..], &["--jobs", "3"]].concat());
    assert_eq!(r["jobs"], 3u64, "{r}");
    assert_eq!(batch_fields(&r), batch_fields(&one));
}

/// A project with the systems fixture in chat/ and the counter one in ergo/.
fn ergo_project() -> tempfile::TempDir {
    let p = project();
    copy_dir(&fixture("systems-ergo"), &p.path().join("ergo"));
    p
}

/// `--max-steps 0` means the test's own maxSteps, as it does for a single-host test. A system
/// used to take it as zero steps per trial, so every trial passed without acting and a planted
/// bug went unfound with exit 0.
#[test]
fn a_system_max_steps_of_zero_runs_the_test_default_and_finds_the_bug() {
    let p = project();
    let args = |extra: &[&'static str]| {
        let mut a = vec![
            "test",
            "chat/chat.system.ts",
            "--plant-bug",
            "--schedule",
            "pct",
            "--runs",
            "20",
            "--seed",
            "1",
            "--no-shrink",
        ];
        a.extend(extra);
        a
    };
    let (code, default) = tear(p.path(), &args(&[]));
    assert_eq!(
        code, 1,
        "the planted bug is found without the flag: {default}"
    );
    let (code, zero) = tear(p.path(), &args(&["--max-steps", "0"]));
    assert_eq!(code, 1, "--max-steps 0 ran no steps: {zero}");
    assert!(zero["totalSteps"].as_u64().unwrap_or(0) > 0, "{zero}");
    assert_eq!(
        zero["failure"]["origin"]["operator"], "assert:busy-agrees",
        "{zero}"
    );
    let token = default["failure"]["replayToken"].as_str().expect("a token");
    assert_eq!(
        zero["failure"]["replayToken"].as_str(),
        Some(token),
        "--max-steps 0 runs exactly as the test's default"
    );
}

/// A system's --max-steps is held to the same replay-token limit as a single-host test's: above
/// it, tear refuses the flag before starting any host instead of panicking after the first trial.
#[test]
fn a_system_max_steps_above_the_replay_token_limit_is_a_usage_error() {
    let p = project();
    let file = "chat/chat.system.ts";
    let (code, out) = tear_human(
        p.path(),
        &[
            "test",
            file,
            "--fixed",
            "--runs",
            "1",
            "--max-steps",
            "16385",
        ],
    );
    assert_eq!(code, 3, "{out}");
    assert!(
        out.contains(
            "error: --max-steps takes at most 16384 (the most steps a replay token holds), got 16385"
        ),
        "{out}"
    );
    assert!(!out.contains("panicked"), "{out}");

    let (code, rep) = tear(
        p.path(),
        &[
            "test",
            file,
            "--fixed",
            "--max-steps",
            "16384",
            "--time",
            "0s",
        ],
    );
    assert_eq!(code, 2, "the limit itself is accepted: {rep}");
    assert_eq!(rep["verdict"], "unknown", "{rep}");
}

/// A host whose start() throws: the report names the error, its type and where it was thrown, in
/// the human output (right under failed:) and in the JSON failure, without --host-stderr.
#[test]
fn a_host_whose_start_throws_reports_the_error_and_its_stack() {
    let p = ergo_project();
    let file = "ergo/broken-start.system.ts";
    let (code, out) = tear_human(p.path(), &["test", file, "--runs", "2"]);
    assert_ne!(code, 0, "{out}");
    let lines: Vec<&str> = out.lines().collect();
    let at = lines
        .iter()
        .position(|l| l.trim_start() == "failed: node:counter (nodeFailed)")
        .unwrap_or_else(|| panic!("no failed: line in:\n{out}"));
    assert!(
        lines[at + 1].contains("TypeError: boom in start"),
        "the error comes right under failed:\n{out}"
    );
    assert!(
        lines[at + 2..]
            .iter()
            .take_while(|l| l.trim_start().starts_with("at "))
            .any(|l| l.contains("hosts/counter.ts:") || l.contains(r"hosts\counter.ts:")),
        "a stack frame names the file that threw:\n{out}"
    );
    let (_, r) = tear(p.path(), &["test", file, "--runs", "2"]);
    let k = &r["failure"]["kind"];
    assert_eq!(k["kind"], "nodeFailed", "{r}");
    assert!(
        k["error"]
            .as_str()
            .is_some_and(|e| e.contains("TypeError: boom in start")),
        "{r}"
    );
    assert!(
        k["stack"]
            .as_str()
            .is_some_and(|s| s.contains("hosts/counter.ts:") || s.contains(r"hosts\counter.ts:")),
        "{r}"
    );
}

/// What --jobs and --twice must not change in a report: all of it but the timing, the workers and
/// the --twice summary.
fn without_timing(r: &Value) -> Value {
    let mut r = r.clone();
    for k in ["elapsedMs", "jobs", "twice"] {
        r.as_object_mut().unwrap().remove(k);
    }
    r
}

/// The counter has two bugs (its third inc and its third dec). Without --keep-going the batch
/// stops at its first failure; with it, every trial runs, and both bugs are reported, each shrunk
/// with a replay command of its own, the same with any number of workers, twice or once.
#[test]
fn keep_going_finds_and_shrinks_both_bugs_in_one_batch_with_any_number_of_workers() {
    let p = ergo_project();
    let file = "ergo/counter.system.ts";
    let run = |extra: &[&str]| {
        let mut args = vec!["test", file, "--runs", "30", "--seed", "5"];
        args.extend_from_slice(extra);
        tear(p.path(), &args)
    };
    let (_, first) = run(&[]);
    assert_eq!(first["status"], "fail", "{first}");
    assert!(first["runs"].as_u64().unwrap() < 30, "{first}");
    assert!(first.get("failures").is_none(), "{first}");

    let (code, one) = run(&["--keep-going"]);
    assert_ne!(code, 0, "{one}");
    assert_eq!(one["runs"], 30u64, "every trial runs: {one}");
    let failures = one["failures"].as_array().unwrap();
    assert_eq!(failures.len(), 2, "{one}");
    assert_eq!(one["failure"], failures[0]);
    assert_eq!(one["failure"]["origin"], first["failure"]["origin"]);
    let mut found: Vec<Vec<String>> = failures.iter().map(tags).collect();
    found.sort();
    assert_eq!(
        found,
        [
            vec!["counter/dec".to_owned(); 3],
            vec!["counter/inc".to_owned(); 3]
        ],
        "each shrunk to its three steps: {one}"
    );
    let occurrences = one["occurrences"].as_array().unwrap();
    let failed_runs = one["failedRuns"].as_u64().unwrap();
    assert_eq!(occurrences.len() as u64, failed_runs);
    assert!(failed_runs > 2, "{one}");
    for f in failures {
        let first_seen = occurrences
            .iter()
            .find(|o| o["origin"] == f["origin"])
            .unwrap();
        assert_eq!(first_seen["runIndex"], f["runIndex"], "{one}");
        assert_eq!(first_seen["replayToken"], f["unshrunkToken"], "{one}");
    }

    for jobs in ["3", "1"] {
        let (_, r) = run(&["--keep-going", "--jobs", jobs]);
        assert_eq!(without_timing(&r), without_timing(&one), "--jobs {jobs}");
    }
    let (_, twice) = run(&["--keep-going", "--twice"]);
    assert_eq!(twice["twice"]["same"], true, "{twice}");
    assert_eq!(without_timing(&twice), without_timing(&one));
    let (_, twice3) = run(&["--keep-going", "--twice", "--jobs", "3"]);
    assert_eq!(twice3["twice"], twice["twice"], "{twice3}");
    assert_eq!(without_timing(&twice3), without_timing(&one));

    // --record records the first failure, shrunk.
    let rec = p.path().join("rec");
    let (_, r) = run(&[
        "--keep-going",
        "--jobs",
        "3",
        "--record",
        rec.to_str().unwrap(),
    ]);
    assert_eq!(
        r["recording"]["replayToken"], failures[0]["replayToken"],
        "{r}"
    );

    // Each distinct failure prints its replay command, and each reproduces its own failure.
    let (code, out) = tear_human(
        p.path(),
        &["test", file, "--runs", "30", "--seed", "5", "--keep-going"],
    );
    assert_ne!(code, 0, "{out}");
    assert!(out.contains("2 distinct failures"), "{out}");
    let replays: Vec<Vec<String>> = out
        .lines()
        .filter_map(|l| l.trim_start().strip_prefix("replay: "))
        .map(shell_words)
        .collect();
    assert_eq!(replays.len(), 2, "{out}");
    for (printed, f) in replays.iter().zip(failures) {
        assert_eq!(
            printed.last(),
            f["replayToken"].as_str().map(str::to_owned).as_ref()
        );
        let words: Vec<&str> = printed[1..].iter().map(String::as_str).collect();
        let (_, replayed) = tear(p.path(), &words);
        assert_eq!(replayed["failure"]["origin"], f["origin"], "{replayed}");
    }

    let token = failures[0]["replayToken"].as_str().unwrap();
    for mode in ["--replay", "--shrink"] {
        let (code, out) = tear_human(p.path(), &["test", file, "--keep-going", mode, token]);
        assert_ne!(code, 0, "{out}");
        assert!(
            out.contains("--keep-going is for exploring runs"),
            "{mode}: {out}"
        );
    }
}

/// One bug (dec weighted out, so only the third inc fails): --keep-going still says how many
/// trials failed; with --no-shrink it doesn't claim the failures were shrunk.
#[test]
fn keep_going_counts_one_distinct_failure_and_no_shrink_says_unshrunk() {
    let p = ergo_project();
    let file = "ergo/counter.system.ts";
    let one = [
        "test",
        file,
        "--runs",
        "10",
        "--seed",
        "5",
        "--weight",
        "counter/dec=0",
        "--keep-going",
    ];
    let (_, r) = tear(p.path(), &one);
    assert_eq!(r["failures"].as_array().map(Vec::len), Some(1), "{r}");
    let failed = r["failedRuns"].as_u64().unwrap();
    assert!(failed > 1, "{r}");
    let (code, out) = tear_human(p.path(), &one);
    assert_ne!(code, 0, "{out}");
    assert!(
        out.contains(&format!(
            "1 distinct failure in {failed} failing trials (--keep-going):"
        )),
        "{out}"
    );
    assert!(out.contains(&format!("[1/1] in {failed} trials:")), "{out}");
    assert_eq!(out.matches("replay: ").count(), 1, "{out}");

    let (code, out) = tear_human(
        p.path(),
        &[
            "test",
            file,
            "--runs",
            "30",
            "--seed",
            "5",
            "--keep-going",
            "--no-shrink",
        ],
    );
    assert_ne!(code, 0, "{out}");
    assert!(
        out.contains("2 distinct failures in 30 failing trials (--keep-going):"),
        "{out}"
    );
    assert!(!out.contains("each shrunk"), "{out}");
}

/// A host naming engine: "node" or engine: "bun" reads the same virtual process.pid in both runs
/// of --twice: on Node as on Bun.
#[test]
fn pid_clients_on_node_and_bun_run_twice_the_same() {
    let p = project();
    let hosts = p.path().join("chat/hosts");
    let client = std::fs::read_to_string(hosts.join("pid-client.ts")).unwrap();
    for engine in ["node", "bun"] {
        std::fs::write(
            hosts.join(format!("pid-client-{engine}.ts")),
            client.replace(
                "  runtime: builtins(),\n",
                &format!("  runtime: builtins(),\n  engine: \"{engine}\",\n"),
            ),
        )
        .unwrap();
        let sys = std::fs::read_to_string(p.path().join("chat/pid.system.ts")).unwrap();
        std::fs::write(
            p.path().join(format!("chat/pid-{engine}.system.ts")),
            sys.replace(
                "./hosts/pid-client.ts",
                &format!("./hosts/pid-client-{engine}.ts"),
            ),
        )
        .unwrap();
        let file = format!("chat/pid-{engine}.system.ts");
        let (code, r) = tear(
            p.path(),
            &["test", &file, "--runs", "2", "--seed", "1", "--twice"],
        );
        assert_eq!(
            (code, r["status"].as_str()),
            (0, Some("pass")),
            "{engine}: {r}"
        );
        assert_eq!(r["twice"]["same"], true, "{engine}: {}", r["twice"]);
    }
}

/// The fixture's systems plus fixtures/systems-node in node/: js({ engine: "node" }) and
/// effectHost({ engine: "node" }) hosts, with effect linked in for the Effect ones.
fn node_project() -> tempfile::TempDir {
    let p = project();
    copy_dir(&fixture("systems-node"), &p.path().join("node"));
    symlink_dir(
        repo_root().join("hosts/typescript/node_modules/effect"),
        p.path().join("node_modules/effect"),
    )
    .unwrap();
    p
}

/// A node that logs its arguments to log, then runs the real one.
#[cfg(unix)]
fn logging_node(dir: &Path, log: &Path) -> PathBuf {
    use std::os::unix::fs::PermissionsExt;
    let real = Command::new("sh")
        .args(["-c", "command -v node"])
        .output()
        .unwrap();
    let real = String::from_utf8_lossy(&real.stdout).trim().to_owned();
    assert!(!real.is_empty(), "these tests need node on PATH");
    let script = dir.join("logging-node");
    std::fs::write(
        &script,
        format!(
            "#!/bin/sh\nprintf '%s\\n' \"$*\" >> '{}'\nexec '{real}' \"$@\"\n",
            log.display()
        ),
    )
    .unwrap();
    std::fs::set_permissions(&script, std::fs::Permissions::from_mode(0o755)).unwrap();
    script
}

/// Node to Node and a Node client to a Bun server: each host on the engine it names (the test
/// checks what each reports), the same exchanges in both runs of --twice. TEAR_NODE picks the
/// node, started with the node loader first, then the host's preloads.
#[cfg(unix)]
#[test]
fn node_hosts_run_on_node_next_to_bun_ones_and_twice_the_same() {
    let p = node_project();
    let log = p.path().join("node-args.log");
    let node = logging_node(p.path(), &log);
    for file in ["node/pure.system.ts", "node/mixed.system.ts"] {
        let out = Command::new(TEAR_BIN)
            .args([
                "--json",
                "test",
                file,
                "--schedule",
                "pct",
                "--runs",
                "6",
                "--twice",
            ])
            .current_dir(p.path())
            .env("TEAR_NODE", &node)
            .output()
            .unwrap();
        let r: Value = serde_json::from_slice(&out.stdout)
            .unwrap_or_else(|e| panic!("{e}: {}", String::from_utf8_lossy(&out.stderr)));
        assert_eq!(r["status"], "pass", "{file}: {r}");
        assert_eq!(r["twice"]["same"], true, "{file}: {}", r["twice"]);
    }
    let lines = std::fs::read_to_string(&log).unwrap();
    let host = lines
        .lines()
        .find(|l| l.contains("system-host"))
        .unwrap_or_else(|| panic!("no host started on node: {lines}"));
    let words: Vec<&str> = host.split(' ').collect();
    assert_eq!(words[0], "--no-warnings=ExperimentalWarning", "{host}");
    assert_eq!(words[1], "--import", "{host}");
    assert!(
        words[2].starts_with("file://") && words[2].ends_with("/system/node-loader.mjs"),
        "{host}"
    );
    let imports: Vec<String> = words
        .windows(2)
        .filter(|w| w[0] == "--import")
        .map(|w| w[1].rsplit('/').take(2).collect::<Vec<_>>().join("<"))
        .collect();
    assert_eq!(
        imports,
        ["node-loader.mjs<system", "preload.ts<system", "index.ts<js"],
        "{host}"
    );
    // The mixed system's client ran on Node, its server on Bun.
    assert!(lines.contains("mixed.system.ts client"), "{lines}");
    assert!(!lines.contains("mixed.system.ts server"), "{lines}");
    assert!(lines.contains("pure.system.ts server"), "{lines}");
}

/// effectHost({ engine: "node" }), pure (effect(), the escape watch on) and mixed
/// (effect({ patchBuiltins: true })): the host runs on Node.js (the test checks
/// process.versions.node is set and Bun isn't), started with the node loader, then
/// @tear/host/preload and @tear/host/preload-builtins, the same exchanges in both runs of --twice
/// under PCT. On the pure host, the app's raw Date.now() and dns.lookup fail the step through the
/// watch, on Node as on Bun.
#[cfg(unix)]
#[test]
fn effect_hosts_run_on_node_pure_and_mixed_and_twice_the_same() {
    let p = node_project();
    let log = p.path().join("node-args.log");
    let node = logging_node(p.path(), &log);
    let run = |file: &str| -> Value {
        let out = Command::new(TEAR_BIN)
            .args([
                "--json",
                "test",
                file,
                "--schedule",
                "pct",
                "--runs",
                "6",
                "--twice",
            ])
            .current_dir(p.path())
            .env("TEAR_NODE", &node)
            .output()
            .unwrap();
        serde_json::from_slice(&out.stdout)
            .unwrap_or_else(|e| panic!("{e}: {}", String::from_utf8_lossy(&out.stderr)))
    };
    for file in ["node/effect-pure.system.ts", "node/effect-mixed.system.ts"] {
        let r = run(file);
        assert_eq!(r["status"], "pass", "{file}: {r}");
        assert_eq!(r["twice"]["same"], true, "{file}: {}", r["twice"]);
    }
    let lines = std::fs::read_to_string(&log).unwrap();
    for sys in ["effect-pure.system.ts app", "effect-mixed.system.ts app"] {
        let host = lines
            .lines()
            .find(|l| l.contains(sys))
            .unwrap_or_else(|| panic!("{sys} didn't start on node: {lines}"));
        let imports: Vec<String> = host
            .split(' ')
            .collect::<Vec<_>>()
            .windows(2)
            .filter(|w| w[0] == "--import")
            .map(|w| w[1].rsplit('/').take(2).collect::<Vec<_>>().join("<"))
            .collect();
        assert_eq!(
            imports,
            [
                "node-loader.mjs<system",
                "preload.ts<system",
                "preload-builtins.ts<system"
            ],
            "{host}"
        );
    }
    for (file, kind, reason) in [
        (
            "node/effect-clock.system.ts",
            "unhookedTime",
            "Date.now() called directly",
        ),
        (
            "node/effect-dns.system.ts",
            "unhookedTraffic",
            "node:dns lookup",
        ),
    ] {
        let r = run(file);
        assert_eq!(r["status"], "fail", "{file}: {r}");
        assert_eq!(r["failure"]["kind"]["kind"], kind, "{file}: {r}");
        let why = r["failure"]["kind"]["reason"].as_str().unwrap();
        assert!(
            why.contains(reason) && why.contains("hosts/effect.ts:"),
            "{file}: {why}"
        );
        assert_eq!(r["twice"]["same"], true, "{file}: {}", r["twice"]);
    }
}

/// A pure effectHost whose act only logs through Effect.logInfo passes on Bun: the engine's first
/// timezone and date work must not trip the native CLOCK_REALTIME watch.
#[test]
fn effect_host_logging_passes_on_bun() {
    let p = node_project();
    let (code, r) = tear(
        p.path(),
        &["test", "node/effect-log.system.ts", "--runs", "1"],
    );
    assert_eq!((code, r["status"].as_str()), (0, Some("pass")), "{r}");
}

/// A pure effectHost passes on Bun when its act uses Intl formatters, Temporal zoned conversions
/// and changes process.env.TZ mid-turn.
#[test]
fn effect_host_intl_temporal_and_tz_changes_pass_on_bun() {
    let p = node_project();
    let (code, r) = tear(
        p.path(),
        &["test", "node/effect-intl.system.ts", "--runs", "1"],
    );
    assert_eq!((code, r["status"].as_str()), (0, Some("pass")), "{r}");
}

/// The same Intl and mid-turn TZ cases pass on Node.js.
#[cfg(unix)]
#[test]
fn effect_host_intl_and_tz_changes_pass_on_node() {
    let p = node_project();
    let (code, r) = tear(
        p.path(),
        &["test", "node/effect-intl-node.system.ts", "--runs", "1"],
    );
    assert_eq!((code, r["status"].as_str()), (0, Some("pass")), "{r}");
}

/// A fake ZonedDateTime is not branded, so a native clock read in its getter still fails the watch.
#[test]
fn effect_host_rejects_clock_read_in_fake_zoned_date_time_argument() {
    let p = node_project();
    let (code, r) = tear(
        p.path(),
        &["test", "node/effect-intl-escape.system.ts", "--runs", "1"],
    );
    assert_ne!(code, 0, "{r}");
    assert_eq!(r["status"], "fail", "{r}");
    assert_eq!(r["failure"]["kind"]["kind"], "unhookedTime", "{r}");
}

/// Date newTarget, real ZonedDateTime zone getter, and patched brand getters must not hide clock reads.
#[test]
fn effect_host_rejects_clock_read_in_second_review_escape_probes() {
    let p = node_project();
    for file in [
        "node/effect-intl-escape-date-newtarget.system.ts",
        "node/effect-intl-escape-zdt-zone-getter.system.ts",
        "node/effect-intl-escape-brand-patch.system.ts",
        "node/effect-intl-escape-primitive-options.system.ts",
        "node/effect-intl-escape-primitive-rtf-options.system.ts",
        "node/effect-intl-escape-wrong-duration.system.ts",
        "node/effect-intl-escape-wrong-plaintime.system.ts",
        "node/effect-intl-escape-equals-bag.system.ts",
        "node/effect-intl-escape-hebrew-era.system.ts",
        "node/effect-intl-escape-duration-round-options.system.ts",
        "node/effect-intl-escape-duration-compare-relativeTo.system.ts",
        "node/effect-intl-escape-plain-locale-options.system.ts",
        "node/effect-intl-escape-zdt-plaintime-getter.system.ts",
        "node/effect-intl-escape-duration-locale-options.system.ts",
        "node/effect-intl-escape-duration-relativeTo-bag.system.ts",
        "node/effect-intl-escape-duration-compare-bag.system.ts",
        "node/effect-intl-escape-duration-compare-bag-second.system.ts",
        "node/effect-intl-escape-plain-from-bag.system.ts",
        "node/effect-intl-escape-plain-from-overflow.system.ts",
        "node/effect-intl-escape-plain-from-own-day.system.ts",
    ] {
        let (code, r) = tear(p.path(), &["test", file, "--runs", "1"]);
        assert_ne!(code, 0, "{file}: {r}");
        assert_eq!(r["status"], "fail", "{file}: {r}");
        assert_eq!(r["failure"]["kind"]["kind"], "unhookedTime", "{file}: {r}");
    }
}

/// Patched WeakMap/Array primordials are not invoked inside authorization.
#[test]
fn effect_host_intl_ignores_patched_depth_counter_primordials() {
    let p = node_project();
    let (code, r) = tear(
        p.path(),
        &[
            "test",
            "node/effect-intl-patch-safe.system.ts",
            "--runs",
            "1",
        ],
    );
    assert_eq!((code, r["status"].as_str()), (0, Some("pass")), "{r}");
}

/// On macOS, a TEAR_NODE that is a `#!/bin/sh` script loses DYLD_INSERT_LIBRARIES (SIP drops it
/// through /bin/sh), so its host would run on the real clock: the open fails, naming the cause.
/// The node binary itself loads the shim and the same system passes --twice; TEAR_DET=0, the way
/// out the error names, opens through the script.
#[cfg(target_os = "macos")]
#[test]
fn a_host_started_through_a_sh_script_fails_at_open_on_macos() {
    use std::os::unix::fs::PermissionsExt;
    let p = node_project();
    let effect = std::fs::read_to_string(p.path().join("node/hosts/effect.ts")).unwrap();
    assert!(
        effect.contains("dateNow: Date.now()"),
        "the fixture host changed: the mixed host must reply with the clock"
    );
    let real = Command::new("sh")
        .args(["-c", "command -v node"])
        .output()
        .unwrap();
    let real = String::from_utf8_lossy(&real.stdout).trim().to_owned();
    assert!(!real.is_empty(), "these tests need node on PATH");
    let script = p.path().join("node-script");
    std::fs::write(&script, format!("#!/bin/sh\nexec '{real}' \"$@\"\n")).unwrap();
    std::fs::set_permissions(&script, std::fs::Permissions::from_mode(0o755)).unwrap();
    let run = |node: &Path, extra: &[&str], det: Option<&str>| -> Value {
        let mut cmd = Command::new(TEAR_BIN);
        cmd.args(["--json", "test", "node/effect-mixed.system.ts"])
            .args(extra)
            .current_dir(p.path())
            .env("TEAR_NODE", node)
            // SIP disabled keeps DYLD_* through /bin/sh; the shim then strips it itself.
            .env("TEAR_SIMULATE_SIP_SHELL_STRIP", "1")
            .env_remove("TEAR_DET");
        if let Some(det) = det {
            cmd.env("TEAR_DET", det);
        }
        let out = cmd.output().unwrap();
        serde_json::from_slice(&out.stdout)
            .unwrap_or_else(|e| panic!("{e}: {}", String::from_utf8_lossy(&out.stderr)))
    };

    let r = run(&script, &["--runs", "1"], None);
    assert_eq!(r["status"], "fail", "{r}");
    assert_eq!(r["totalSteps"], 0, "it fails at open, before any step: {r}");
    let error = r["failure"]["kind"]["error"].as_str().unwrap_or_default();
    assert!(
        error.contains("host app (open id 1)")
            && error.contains("the determinism shim didn't load")
            && error.contains("node-script")
            && error.contains("/bin/sh"),
        "{r}"
    );

    let r = run(
        Path::new(&real),
        &["--schedule", "pct", "--runs", "6", "--twice"],
        None,
    );
    assert_eq!(r["status"], "pass", "{r}");
    assert_eq!(r["twice"]["same"], true, "{}", r["twice"]);

    let r = run(&script, &["--runs", "1"], Some("0"));
    assert_eq!(r["status"], "pass", "{r}");

    // The same through TEAR_BUN, for the Bun hosts, though a Bun host also loads the library
    // late itself (sqlite's loadExtension), which interposes nothing and must not count.
    let bun = Command::new("sh")
        .args(["-c", "command -v bun"])
        .output()
        .unwrap();
    let bun = String::from_utf8_lossy(&bun.stdout).trim().to_owned();
    let bun_script = p.path().join("bun-script");
    std::fs::write(&bun_script, format!("#!/bin/sh\nexec '{bun}' \"$@\"\n")).unwrap();
    std::fs::set_permissions(&bun_script, std::fs::Permissions::from_mode(0o755)).unwrap();
    let out = Command::new(TEAR_BIN)
        .args(["--json", "test", "chat/chat.system.ts", "--runs", "1"])
        .current_dir(p.path())
        .env("TEAR_BUN", &bun_script)
        .env("TEAR_SIMULATE_SIP_SHELL_STRIP", "1")
        .env_remove("TEAR_DET")
        .output()
        .unwrap();
    let r: Value = serde_json::from_slice(&out.stdout)
        .unwrap_or_else(|e| panic!("{e}: {}", String::from_utf8_lossy(&out.stderr)));
    assert_eq!(r["status"], "fail", "{r}");
    let error = r["failure"]["kind"]["error"].as_str().unwrap_or_default();
    assert!(
        error.contains("the determinism shim didn't load") && error.contains("bun-script"),
        "{r}"
    );
}

/// A missing node is a clear error naming TEAR_NODE, before any host starts.
#[test]
fn a_missing_node_is_reported_naming_tear_node() {
    let p = node_project();
    let out = Command::new(TEAR_BIN)
        .args(["test", "node/pure.system.ts", "--runs", "1"])
        .current_dir(p.path())
        .env("TEAR_NODE", p.path().join("no-such-node"))
        .output()
        .unwrap();
    let err = String::from_utf8_lossy(&out.stderr);
    assert_eq!(out.status.code(), Some(3), "{err}");
    assert!(
        err.contains("a js({ engine: \"node\" }) host needs node") && err.contains("TEAR_NODE"),
        "{err}"
    );
}

/// On Node, an app's main and the ./state.ts it imports load afresh every trial (the count starts
/// from zero), unless the host keeps its modules (the second trial counts on, and fails).
#[test]
fn node_app_modules_load_afresh_every_trial_unless_kept() {
    let p = node_project();
    let (code, r) = tear(
        p.path(),
        &[
            "test",
            "node/count-fresh.system.ts",
            "--runs",
            "5",
            "--twice",
        ],
    );
    assert_eq!((code, r["status"].as_str()), (0, Some("pass")), "{r}");
    assert_eq!(r["twice"]["same"], true, "{}", r["twice"]);
    let (code, r) = tear(
        p.path(),
        &["test", "node/count-kept.system.ts", "--runs", "5"],
    );
    assert_ne!(code, 0, "{r}");
    assert_eq!(r["failure"]["kind"]["kind"], "assert", "{r}");
    assert_eq!(r["failure"]["kind"]["phase"], "check", "{r}");
    assert_eq!(r["failure"]["runIndex"], 1u64, "the second trial: {r}");

    // keepModules: true with --jobs > 1 is refused with a clear error.
    let (code, r) = tear(
        p.path(),
        &[
            "test",
            "node/count-kept.system.ts",
            "--runs",
            "2",
            "--jobs",
            "2",
        ],
    );
    assert_ne!(code, 0, "keepModules + --jobs 2 must be refused: {r}");
    let err_msg = r["error"].as_str().unwrap_or("");
    assert!(
        err_msg.contains("keepModules") && err_msg.contains("--jobs"),
        "expected keepModules/--jobs error, got {r}"
    );
}

/// A js() host's globals don't carry into the next trial: a failure in the second trial of a warm
/// host is the app's own, and its token fails again in a fresh process.
#[test]
fn a_failure_in_a_later_js_trial_replays() {
    let p = project_with("systems-trial-state");
    let leak = "chat/leak.system.ts";
    let (code, r) = tear(p.path(), &["test", leak, "--seed", "7", "--runs", "2"]);
    assert_eq!(
        (code, r["failure"]["runIndex"].as_u64()),
        (1, Some(1)),
        "{r}"
    );
    let token = r["failure"]["replayToken"].as_str().unwrap();
    let (code, r) = tear(p.path(), &["test", leak, "--replay", token]);
    assert_eq!(
        (code, r["reproducedFailure"].as_bool()),
        (1, Some(true)),
        "{r}"
    );
}

/// Effect v4 on Node (js({ engine: "node", runtime: effect({ patchBuiltins: true }) })): its
/// fibers, plain timers, clock and randomness the same in both runs of --twice.
#[test]
fn effect_on_node_runs_twice_the_same() {
    let p = node_project();
    let (code, r) = tear(
        p.path(),
        &["test", "node/fibers.system.ts", "--runs", "4", "--twice"],
    );
    assert_eq!((code, r["status"].as_str()), (0, Some("pass")), "{r}");
    assert_eq!(r["twice"]["same"], true, "{}", r["twice"]);
}

/// @tear/host and @tear/mbt copied (not linked) into a real node_modules, in a directory whose
/// path has # and %: Node loads their TypeScript through the node loader, with no warning on any
/// host's stderr.
#[test]
fn installed_tear_packages_load_on_node_from_a_real_node_modules() {
    let parent = tempfile::tempdir().unwrap();
    let dir = parent.path().join("my app #1 (100%)");
    std::fs::create_dir_all(dir.join(".git")).unwrap();
    let root = repo_root();
    for (pkg, from) in [("host", "hosts/typescript"), ("mbt", "mbt/typescript")] {
        let to = dir.join("node_modules/@tear").join(pkg);
        copy_dir(&root.join(from).join("src"), &to.join("src"));
        std::fs::copy(
            root.join(from).join("package.json"),
            to.join("package.json"),
        )
        .unwrap();
    }
    copy_dir(&fixture("systems-node"), &dir.join("node"));
    let out = Command::new(TEAR_BIN)
        .args([
            "--json",
            "test",
            "node/pure.system.ts",
            "--runs",
            "3",
            "--host-stderr",
        ])
        .current_dir(&dir)
        .output()
        .unwrap();
    let err = String::from_utf8_lossy(&out.stderr);
    let r: Value = serde_json::from_slice(&out.stdout).unwrap_or_else(|e| panic!("{e}: {err}"));
    assert_eq!(r["status"], "pass", "{r}\n{err}");
    assert!(
        !err.contains("ERR_UNSUPPORTED_NODE_MODULES_TYPE_STRIPPING"),
        "{err}"
    );
    assert!(!err.contains("[host "), "a host wrote to stderr: {err}");
}

/// The converted examples under examples/, run as a user runs them: the planted bug is found,
/// its printed identity and steps are the ones the README shows, the token replays it, and the
/// fixed app passes.
fn example(args: &[&str]) -> (i32, Value) {
    tear(&repo_root(), args)
}

fn replays_example(file: &str, bug: &str, token: &str, origin: &Value) {
    let (code, r) = example(&["test", file, "--bug-name", bug, "--replay", token]);
    assert_ne!(code, 0, "the replay passed: {r}");
    assert_eq!(r["operation"], "replay", "{r}");
    assert_eq!(&r["failure"]["origin"], origin, "{r}");
}

#[test]
fn the_two_host_race_effect_example_finds_stale_response_busy_and_passes_fixed() {
    let file = "examples/two-host-race-effect/chat.system.ts";
    let bug = "stale-response-busy";
    let (code, r) = example(&[
        "test",
        file,
        "--bug-name",
        bug,
        "--schedule",
        "random",
        "--runs",
        "200",
    ]);
    assert_eq!(code, 1, "{r}");
    let f = &r["failure"];
    assert_eq!(f["origin"]["operator"], "assert:busy-agrees", "{f}");
    assert_eq!(f["kind"]["phase"], "check", "{f}");
    assert_eq!(tags(f), ["client/submit"], "{f}");
    assert!(f["unshrunkSteps"].as_u64().unwrap() >= 3, "{f}");
    let token = f["replayToken"].as_str().unwrap();
    replays_example(file, bug, token, &f["origin"]);

    let (code, fixed) = example(&[
        "test",
        file,
        "--fixed",
        "--schedule",
        "random",
        "--runs",
        "20",
    ]);
    assert_eq!(
        (code, fixed["status"].as_str()),
        (0, Some("pass")),
        "{fixed}"
    );
}

#[test]
fn the_ws_race_example_finds_stale_presence_and_passes_fixed() {
    let file = "examples/ws-race/room.system.ts";
    let bug = "ws-stale-presence";
    let (code, r) = example(&[
        "test",
        file,
        "--plant-bug",
        "--schedule",
        "pct",
        "--runs",
        "200",
    ]);
    assert_eq!(code, 1, "{r}");
    let f = &r["failure"];
    assert_eq!(f["origin"]["operator"], "assert:presence-agrees", "{f}");
    assert_eq!(tags(f), ["client/join"], "{f}");
    let token = f["replayToken"].as_str().unwrap();
    replays_example(file, bug, token, &f["origin"]);

    let (code, fixed) = example(&["test", file, "--schedule", "pct", "--runs", "50"]);
    assert_eq!(
        (code, fixed["status"].as_str()),
        (0, Some("pass")),
        "{fixed}"
    );
}

#[test]
fn the_shell_runner_example_finds_the_leaked_timeout_and_passes_fixed() {
    let file = "examples/shell-runner/runner.system.ts";
    let bug = "leaked-timeout";
    let (code, r) = example(&["test", file, "--plant-bug", "--seed", "2"]);
    assert_eq!(code, 1, "{r}");
    let f = &r["failure"];
    assert_eq!(f["origin"]["operator"], "assert:job-j1-status", "{f}");
    assert_eq!(tags(f), ["runner/run", "shell", "env/advance"], "{f}");
    let token = f["replayToken"].as_str().unwrap();
    replays_example(file, bug, token, &f["origin"]);

    let (code, fixed) = example(&["test", file, "--runs", "50"]);
    assert_eq!(
        (code, fixed["status"].as_str()),
        (0, Some("pass")),
        "{fixed}"
    );
}

#[test]
fn the_seat_booking_example_finds_a_charge_off_its_hold_and_passes_fixed() {
    let file = "examples/seat-booking/booking.system.ts";
    let bug = "check-then-act-across-fetch";
    let (code, r) = example(&[
        "test",
        file,
        "--bug-name",
        bug,
        "--runs",
        "500",
        "--seed",
        "1",
        "--schedule",
        "random",
    ]);
    assert_eq!(code, 1, "{r}");
    let f = &r["failure"];
    assert_eq!(f["origin"]["operator"], "assert:held-while-charging", "{f}");
    assert_eq!(
        tags(f),
        ["client/hold", "client/pay", "client/cancel"],
        "{f}"
    );
    let token = f["replayToken"].as_str().unwrap();
    replays_example(file, bug, token, &f["origin"]);

    let (code, fixed) = example(&["test", file, "--runs", "50", "--schedule", "random"]);
    assert_eq!(
        (code, fixed["status"].as_str()),
        (0, Some("pass")),
        "{fixed}"
    );
}

#[test]
fn the_browser_chat_example_finds_a_duplicate_message_and_passes_fixed() {
    let file = "examples/browser-chat/chat.system.ts";
    let bug = "sse-duplicate";
    let (code, r) = example(&[
        "test",
        file,
        "--plant-bug",
        "--schedule",
        "pct",
        "--runs",
        "20",
    ]);
    assert_eq!(code, 1, "{r}");
    let f = &r["failure"];
    assert_eq!(f["origin"]["operator"], "assert:web-messages", "{f}");
    assert_eq!(tags(f), ["web/say"], "{f}");
    let token = f["replayToken"].as_str().unwrap();
    replays_example(file, bug, token, &f["origin"]);

    let (code, fixed) = example(&["test", file, "--schedule", "pct", "--runs", "4"]);
    assert_eq!(
        (code, fixed["status"].as_str()),
        (0, Some("pass")),
        "{fixed}"
    );
}

#[test]
fn node_http_race_example_is_found_replayed_twice_and_fixed() {
    let file = "examples/node-http-race/orders.system.ts";
    let bug = "response-clobbers-confirm";
    let (code, r) = example(&["test", file, "--plant-bug", "--schedule", "pct"]);
    assert_eq!(code, 1, "{r}");
    let f = &r["failure"];
    assert_eq!(
        f["origin"]["operator"], "assert:statuses@/0",
        "the documented identity: {f}"
    );
    assert_eq!(tags(f), ["client/place"], "{f}");
    assert_eq!(
        f["kind"]["expected"],
        serde_json::json!(["confirmed"]),
        "{f}"
    );
    assert_eq!(f["kind"]["observed"], serde_json::json!(["placed"]), "{f}");
    let token = f["replayToken"].as_str().unwrap();
    replays_example(file, bug, token, &f["origin"]);
    let (code, twice) = example(&[
        "test",
        file,
        "--bug-name",
        bug,
        "--replay",
        token,
        "--twice",
    ]);
    assert_ne!(code, 0, "{twice}");
    assert_eq!(twice["twice"]["same"], true, "{twice}");

    let (code, fixed) = example(&["test", file, "--schedule", "pct", "--runs", "50"]);
    assert_eq!(
        (code, fixed["status"].as_str()),
        (0, Some("pass")),
        "{fixed}"
    );
}

#[test]
fn the_two_host_race_example_finds_slow_idle_flush_and_passes_fixed() {
    let file = "examples/two-host-race/chat.system.ts";
    let bug = "slow-idle-flush";
    let (code, r) = example(&[
        "test",
        file,
        "--bug-name",
        bug,
        "--schedule",
        "pct",
        "--runs",
        "30",
    ]);
    assert_eq!(code, 1, "{r}");
    let f = &r["failure"];
    assert_eq!(f["origin"]["operator"], "assert:idle-reaches-client", "{f}");
    assert_eq!(f["kind"]["phase"], "check", "{f}");
    let token = f["replayToken"].as_str().unwrap();
    replays_example(file, bug, token, &f["origin"]);

    let (code, fixed) = example(&["test", file, "--schedule", "pct", "--runs", "20"]);
    assert_eq!(
        (code, fixed["status"].as_str()),
        (0, Some("pass")),
        "{fixed}"
    );
}

#[test]
fn the_two_host_race_example_finds_response_clobbers_sse_and_passes_fixed() {
    let file = "examples/two-host-race/chat.system.ts";
    let bug = "response-clobbers-sse";
    let (code, r) = example(&[
        "test",
        file,
        "--plant-bug",
        "--schedule",
        "pct",
        "--runs",
        "20",
    ]);
    assert_eq!(code, 1, "{r}");
    let f = &r["failure"];
    assert_eq!(f["origin"]["operator"], "assert:busy-agrees", "{f}");
    assert_eq!(tags(f), ["client/type"], "{f}");
    let token = f["replayToken"].as_str().unwrap();
    replays_example(file, bug, token, &f["origin"]);

    let (code, fixed) = example(&["test", file, "--schedule", "pct", "--runs", "10"]);
    assert_eq!(
        (code, fixed["status"].as_str()),
        (0, Some("pass")),
        "{fixed}"
    );
}
