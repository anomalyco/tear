#![cfg(unix)]
//! New-shape `*.tear.tsx` component tests through `tear test`: one `test({ hosts: { ui: browser() } })`
//! with a `mount`, its planted bug found and replayed, its build failures and cache visible.

mod support;

use serde_json::Value;
use std::fs;
use std::path::Path;
use support::{fixtures, json, said, Project};

fn component_with_build(project: &Project, rel: &str, build: &str) {
    let source = fixtures::COMPONENT.replace(
        r#"["sh", "-c", "printf '<!doctype html><p>ok</p>' > \"$TEAR_OUT/index.html\""]"#,
        build,
    );
    assert_ne!(
        source,
        fixtures::COMPONENT,
        "the fixture's build line changed"
    );
    project.install(rel, &source);
}

#[test]
fn a_component_test_runs_and_its_planted_bug_is_found_and_replayed() {
    let project = Project::new();
    project.install("counter.tear.tsx", fixtures::COMPONENT);

    let passing = json(
        &project.tear(&["test", "counter.tear.tsx", "--runs", "2"]),
        0,
    );
    assert_eq!(passing["testId"], "component-counter", "{passing}");
    assert_eq!(passing["hosts"], serde_json::json!(["ui"]), "{passing}");
    assert_eq!(passing["runs"], 2, "{passing}");
    assert_eq!(passing["status"], "pass", "{passing}");

    let failing = json(
        &project.tear(&["test", "counter.tear.tsx", "--plant-bug", "--runs", "20"]),
        1,
    );
    assert_eq!(failing["testId"], "component-counter", "{failing}");
    assert_eq!(
        failing["failure"]["origin"]["operator"], "assert:count-agrees",
        "{failing}"
    );
    assert_eq!(failing["failure"]["kind"]["phase"], "check", "{failing}");
    let steps = failing["failure"]["steps"].as_array().unwrap();
    assert_eq!(steps.len(), 2, "{failing}");
    assert_eq!(
        steps[1]["action"],
        serde_json::json!({ "ui": "inc" }),
        "{failing}"
    );
    assert_eq!(steps[1]["tag"], "ui/inc", "{failing}");
    assert_eq!(steps[1]["route"], "ui", "{failing}");
    assert_eq!(
        steps[1]["state"],
        serde_json::json!({ "count": 2 }),
        "{failing}"
    );
    assert_eq!(
        steps[1]["snapshot"],
        serde_json::json!({ "ui": { "count": 1 } }),
        "{failing}"
    );
    let token = failing["failure"]["replayToken"]
        .as_str()
        .unwrap()
        .to_owned();

    let replayed = json(
        &project.tear(&[
            "test",
            "counter.tear.tsx",
            "--plant-bug",
            "--replay",
            &token,
        ]),
        1,
    );
    assert_eq!(replayed["operation"], "replay", "{replayed}");
    assert_eq!(
        replayed["failure"]["origin"]["operator"], "assert:count-agrees",
        "{replayed}"
    );
    assert_eq!(replayed["steps"], failing["failure"]["steps"], "{replayed}");

    let fixed = json(
        &project.tear(&["test", "counter.tear.tsx", "--replay", &token]),
        0,
    );
    assert_eq!(fixed["failure"], serde_json::Value::Null, "{fixed}");
}

#[test]
fn a_component_test_with_zero_time_runs_nothing_and_is_unknown() {
    let project = Project::new();
    project.install("counter.tear.tsx", fixtures::COMPONENT);

    let no_runs = json(
        &project.tear(&["test", "counter.tear.tsx", "--time", "0s"]),
        2,
    );
    assert_eq!(no_runs["status"], "unknown", "{no_runs}");
    assert_eq!(no_runs["runs"], 0, "{no_runs}");
}

#[test]
fn a_failing_component_build_exits_3_with_the_builds_output() {
    let project = Project::new();
    component_with_build(
        &project,
        "broken.tear.tsx",
        r#"["sh", "-c", "echo BUILD_STDOUT_MARKER; echo BUILD_STDERR_MARKER >&2; exit 42"]"#,
    );

    let out = project.tear(&["test", "broken.tear.tsx", "--runs", "1"]);
    assert_eq!(out.status.code(), Some(3), "{}", said(&out));
    let text = said(&out);
    assert!(text.contains("BUILD_STDOUT_MARKER"), "{text}");
    assert!(text.contains("BUILD_STDERR_MARKER"), "{text}");
}

#[test]
fn the_component_build_cache_hits_and_respects_its_escape_hatches() {
    let project = Project::new();
    let logs = tempfile::tempdir().unwrap();
    let log = logs.path().join("build-count.log");
    let build = format!(
        r#"["sh", "-c", "echo built >> '{}' && printf '<!doctype html><p>ok</p>' > \"$TEAR_OUT/index.html\""]"#,
        log.display()
    );
    component_with_build(&project, "cached.tear.tsx", &build);

    let run = |args: &[&str], env: &[(&str, &str)]| {
        let mut cmd = std::process::Command::new(support::tear_bin());
        cmd.args(args).current_dir(project.path());
        for (k, v) in env {
            cmd.env(k, v);
        }
        cmd.output().unwrap()
    };
    let args = ["test", "cached.tear.tsx", "--runs", "1"];

    let first = run(&args, &[]);
    assert!(first.status.success(), "1st: {}", said(&first));
    assert!(
        String::from_utf8_lossy(&first.stderr).contains("built "),
        "{}",
        said(&first)
    );
    assert_eq!(fs::read_to_string(&log).unwrap().lines().count(), 1);

    let second = run(&args, &[]);
    assert!(second.status.success(), "2nd: {}", said(&second));
    assert!(
        String::from_utf8_lossy(&second.stderr).contains("cached "),
        "{}",
        said(&second)
    );
    assert_eq!(fs::read_to_string(&log).unwrap().lines().count(), 1);

    let bypass = run(&args, &[("TEAR_NO_BUILD_CACHE", "1")]);
    assert!(bypass.status.success(), "3rd: {}", said(&bypass));
    assert!(
        String::from_utf8_lossy(&bypass.stderr).contains("built "),
        "{}",
        said(&bypass)
    );
    assert_eq!(fs::read_to_string(&log).unwrap().lines().count(), 2);

    let cached = run(
        &["test", "cached.tear.tsx", "--runs", "1", "--no-build"],
        &[],
    );
    assert!(cached.status.success(), "4th: {}", said(&cached));
    assert!(
        String::from_utf8_lossy(&cached.stderr).contains("--no-build"),
        "{}",
        said(&cached)
    );
    assert_eq!(fs::read_to_string(&log).unwrap().lines().count(), 2);
}

#[test]
fn a_component_needs_the_one_shape_and_a_mount() {
    let project = Project::new();
    let source = fixtures::COMPONENT;
    // The old three-export convention: a model and a host, no component default.
    project.install(
        "legacy.tear.tsx",
        "export const counter = { id: \"legacy\" };\nexport const host = {};\nexport function mount(root: HTMLElement) { root.textContent = \"ok\"; }\n",
    );
    let legacy = project.tear(&["test", "legacy.tear.tsx", "--runs", "1"]);
    assert_eq!(legacy.status.code(), Some(3), "{}", said(&legacy));
    assert!(
        said(&legacy).contains("export default test({ hosts: { ui: browser({...}) }, ... })"),
        "{}",
        said(&legacy)
    );

    // A component without its page entry.
    let no_mount = source
        .split("export function mount")
        .next()
        .unwrap()
        .to_owned();
    project.install("no-mount.tear.tsx", &no_mount);
    let missing = project.tear(&["test", "no-mount.tear.tsx", "--runs", "1"]);
    assert_eq!(missing.status.code(), Some(3), "{}", said(&missing));
    assert!(
        said(&missing).contains("export function mount"),
        "{}",
        said(&missing)
    );
}

#[test]
fn the_exported_component_entry_is_built_from_the_mount_entry() {
    let project = Project::new();
    project.install("counter.tear.tsx", fixtures::COMPONENT);
    let prepare = json(
        &project.tear(&[
            "export",
            "--prepare-component",
            "counter.tear.tsx",
            "--json",
        ]),
        0,
    );
    let host_entry = prepare["hostEntryPath"].as_str().unwrap();
    let text = fs::read_to_string(Path::new(host_entry)).unwrap();
    assert!(text.contains("export default test"), "{text}");
    assert!(!text.contains("export function mount"), "{text}");
    assert!(!text.contains("document."), "{text}");
}

/// The component-app example, run as a user runs it: each planted bug is found, its token
/// replays it, and the fixed build passes.
fn example(args: &[&str]) -> (i32, Value) {
    let out = std::process::Command::new(support::tear_bin())
        .arg("--json")
        .args(args)
        .current_dir(support::repo_root())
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

fn tags(failure: &Value) -> Vec<String> {
    failure["steps"]
        .as_array()
        .unwrap()
        .iter()
        .map(|s| s["tag"].as_str().unwrap().to_owned())
        .collect()
}

fn replays(file: &str, token: &str, origin: &Value) {
    let (code, replayed) = example(&["test", file, "--plant-bug", "--replay", token]);
    assert_eq!(code, 1, "the replay passed: {replayed}");
    assert_eq!(replayed["operation"], "replay", "{replayed}");
    assert_eq!(&replayed["failure"]["origin"], origin, "{replayed}");
}

#[test]
fn the_component_app_editor_finds_stale_dirty_and_passes_fixed() {
    let file = "examples/component-app/tests/editor.tear.tsx";
    let (code, rep) = example(&["test", file, "--plant-bug", "--runs", "20", "--seed", "1"]);
    assert_eq!(code, 1, "{rep}");
    let f = &rep["failure"];
    assert_eq!(f["origin"]["operator"], "assert:dirty-tracks-text", "{f}");
    assert_eq!(tags(f), ["ui/type", "ui/undo"], "{f}");
    let token = f["replayToken"].as_str().unwrap();
    replays(file, token, &f["origin"]);

    let (code, fixed) = example(&["test", file, "--runs", "10", "--seed", "1"]);
    assert_eq!(
        (code, fixed["status"].as_str()),
        (0, Some("pass")),
        "{fixed}"
    );
}

#[test]
fn the_component_app_combobox_finds_a_stale_response_and_passes_fixed() {
    let file = "examples/component-app/tests/combobox.tear.tsx";
    let (code, rep) = example(&["test", file, "--plant-bug", "--runs", "20", "--seed", "1"]);
    assert_eq!(code, 1, "{rep}");
    let f = &rep["failure"];
    assert_eq!(f["origin"]["operator"], "assert:shown-for", "{f}");
    assert_eq!(f["kind"]["phase"], "check", "{f}");
    assert!(tags(f).len() >= 2, "{f}");
    let token = f["replayToken"].as_str().unwrap();
    replays(file, token, &f["origin"]);

    let (code, fixed) = example(&["test", file, "--runs", "10", "--seed", "1"]);
    assert_eq!(
        (code, fixed["status"].as_str()),
        (0, Some("pass")),
        "{fixed}"
    );
}

#[test]
fn the_component_app_modal_finds_a_cancelled_submit_and_passes_fixed() {
    let file = "examples/component-app/tests/modal.tear.tsx";
    let (code, rep) = example(&["test", file, "--plant-bug", "--runs", "60", "--seed", "4"]);
    assert_eq!(code, 1, "{rep}");
    let f = &rep["failure"];
    assert_eq!(f["origin"]["operator"], "assert:items", "{f}");
    assert_eq!(f["kind"]["expected"], serde_json::json!([]), "{f}");
    assert_eq!(
        f["kind"]["observed"],
        serde_json::json!(["Plan · bo@notes.dev"]),
        "{f}"
    );
    let token = f["replayToken"].as_str().unwrap();
    replays(file, token, &f["origin"]);

    let (code, fixed) = example(&["test", file, "--runs", "10", "--seed", "1"]);
    assert_eq!(
        (code, fixed["status"].as_str()),
        (0, Some("pass")),
        "{fixed}"
    );
}
