#![cfg(unix)]
//! The CLI's surface for scripts: help is human, errors are on stderr with exit 3, and the
//! commands and flags the unified design deleted say where they went.

mod support;

use serde_json::Value;
use std::process::{Command, Output};
use support::{said, tear_bin, Project};

fn run(args: &[&str]) -> Output {
    Command::new(tear_bin())
        .args(args)
        .current_dir(support::repo_root())
        .output()
        .unwrap()
}

fn help(args: &[&str]) -> String {
    let out = run(args);
    assert_eq!(out.status.code(), Some(0), "{args:?}: {}", said(&out));
    assert!(out.stderr.is_empty(), "{args:?} wrote to stderr");
    let text = String::from_utf8_lossy(&out.stdout).into_owned();
    assert!(text.contains("USAGE:"), "{args:?} -> {text}");
    assert!(
        serde_json::from_str::<Value>(&text).is_err(),
        "help must not be JSON: {text}"
    );
    text
}

#[test]
fn help_lists_the_commands_and_flags_the_cli_has() {
    let top = help(&["--help"]);
    for command in [
        "test", "export", "pin", "view", "det", "pbt", "doctor", "init", "skill",
    ] {
        assert!(top.contains(command), "missing {command} in:\n{top}");
    }
    assert!(top.contains("--kind test|pbt|host"), "{top}");
    assert!(!top.contains("tear mbt"), "{top}");

    let test = help(&["test", "--help"]);
    for flag in [
        "--runs",
        "--seed",
        "--seeds",
        "--max-steps",
        "--weight",
        "--schedule",
        "--concurrency",
        "--masks",
        "--keep-going",
        "--quiet-runs",
        "--no-shrink",
        "--max-trials",
        "--max-stalls",
        "--time",
        "--progress",
        "--plant-bug",
        "--bug-name",
        "--fixed",
        "--replay",
        "--shrink",
        "--twice",
        "--test",
        "--host-stderr",
        "--no-namespaces",
        "--no-build",
        "--record",
        "--jobs",
        "--listen",
        "--conditions",
        "--host",
    ] {
        assert!(test.contains(flag), "test --help missing {flag}:\n{test}");
    }
    let quiet_runs: String = test
        .lines()
        .skip_while(|line| !line.contains("--quiet-runs"))
        .take(2)
        .collect::<Vec<_>>()
        .join("\n");
    assert!(
        quiet_runs.contains("single-host") && quiet_runs.contains("system"),
        "test --help must say --quiet-runs is for single-host tests, not systems:\n{quiet_runs}"
    );
    for gone in [
        "--manifest",
        "--novelty",
        "--subsets",
        "--campaign",
        "--base",
        "mbt[",
    ] {
        assert!(
            !test.contains(gone),
            "test --help still shows {gone}:\n{test}"
        );
    }

    for (args, needle) in [
        (vec!["view", "--help"], "--explore"),
        (vec!["export", "--help"], "--from-record"),
        (vec!["pin", "--help"], "--test"),
        (vec!["init", "--help"], "--tear-path"),
        (vec!["doctor", "--help"], "tear doctor"),
        (vec!["skill", "--help"], "tear skill"),
    ] {
        let text = help(&args);
        assert!(text.contains(needle), "{args:?} missing {needle}:\n{text}");
    }

    let version = run(&["--version"]);
    assert_eq!(version.status.code(), Some(0));
    assert!(String::from_utf8_lossy(&version.stdout).starts_with("tear "));
}

#[test]
fn skill_prints_the_agent_skill_byte_for_byte() {
    let out = run(&["skill"]);
    assert_eq!(out.status.code(), Some(0), "{}", said(&out));
    assert!(out.stderr.is_empty(), "tear skill wrote to stderr");
    let expected = std::fs::read(support::repo_root().join("skills/tear/SKILL.md"))
        .expect("skills/tear/SKILL.md");
    assert!(
        out.stdout == expected,
        "tear skill's output must equal skills/tear/SKILL.md byte for byte ({} bytes vs {} bytes)",
        out.stdout.len(),
        expected.len()
    );

    let extra = run(&["skill", "extra"]);
    assert_eq!(extra.status.code(), Some(3), "{}", said(&extra));
    assert!(
        said(&extra).contains("unexpected arguments"),
        "{}",
        said(&extra)
    );
}

#[test]
fn deleted_commands_and_flags_say_where_they_went() {
    let gone = run(&["mbt", "list"]);
    assert_eq!(gone.status.code(), Some(3));
    assert!(gone.stdout.is_empty());
    let err = String::from_utf8_lossy(&gone.stderr);
    assert!(err.contains("'tear mbt' is gone"), "{err}");
    assert!(err.contains("tear test"), "{err}");

    let project = Project::new();
    project.install("counter.tear.ts", support::fixtures::COUNTER);
    project.install("list.tear.ts", support::fixtures::LIST);

    for (args, needle) in [
        (
            vec!["test", "counter.tear.ts", "--manifest", "counter.tear.ts"],
            "--manifest",
        ),
        (
            vec!["test", "counter.tear.ts", "--campaign", "c.json"],
            "--campaign",
        ),
        (vec!["test", "counter.tear.ts", "--novelty"], "--novelty"),
        (vec!["test", "counter.tear.ts", "--base", "3"], "--base"),
    ] {
        let out = project.tear(&args);
        assert_eq!(out.status.code(), Some(3), "{args:?}: {}", said(&out));
        assert!(
            said(&out).contains("unknown option") && said(&out).contains(needle),
            "{args:?}: {}",
            said(&out)
        );
    }

    // A token holds its own seed and steps.
    for (args, needle) in [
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
        (
            vec![
                "test",
                "counter.tear.ts",
                "--replay",
                "tpbt1_demo",
                "--seed",
                "1",
            ],
            "--seed",
        ),
        (
            vec![
                "test",
                "counter.tear.ts",
                "--shrink",
                "tpbt1_demo",
                "--runs",
                "5",
            ],
            "--runs",
        ),
    ] {
        let out = project.tear(&args);
        assert_eq!(out.status.code(), Some(3), "{args:?}: {}", said(&out));
        assert!(said(&out).contains(needle), "{args:?}: {}", said(&out));
        assert!(
            said(&out).contains("exploring runs") || said(&out).contains("token"),
            "{args:?}: {}",
            said(&out)
        );
    }

    let twice = project.tear(&["test", "counter.tear.ts", "--twice"]);
    assert_eq!(twice.status.code(), Some(3), "{}", said(&twice));
    assert!(said(&twice).contains("--twice"), "{}", said(&twice));

    let many = project.tear(&[
        "test",
        "counter.tear.ts",
        "list.tear.ts",
        "--replay",
        "tpbt1_demo",
    ]);
    assert_eq!(many.status.code(), Some(3), "{}", said(&many));
    assert!(said(&many).contains("--replay"), "{}", said(&many));

    let listen = project.tear(&[
        "test",
        "counter.tear.ts",
        "--listen",
        "/tmp/never.sock",
        "--host",
        "true",
    ]);
    assert_eq!(listen.status.code(), Some(3), "{}", said(&listen));
}

#[test]
fn errors_are_human_on_stderr_and_exit_3() {
    let project = Project::new();
    project.install("counter.tear.ts", support::fixtures::COUNTER);

    let unknown = run(&["unknown-subcommand"]);
    assert_eq!(unknown.status.code(), Some(3));
    assert!(unknown.stdout.is_empty());
    let err = String::from_utf8_lossy(&unknown.stderr);
    assert!(err.starts_with("error:"), "{err}");
    assert!(serde_json::from_str::<Value>(&err).is_err(), "{err}");

    let missing = project.tear(&["test", "counter.tear.ts", "nope"]);
    assert_eq!(missing.status.code(), Some(3), "{}", said(&missing));
    assert!(missing.stdout.is_empty(), "{}", said(&missing));
    assert!(said(&missing).contains("no test"), "{}", said(&missing));
}

#[test]
fn doctor_and_its_json_agree() {
    let human = run(&["doctor"]);
    assert_eq!(human.status.code(), Some(0), "{}", said(&human));
    let text = String::from_utf8_lossy(&human.stdout);
    assert!(text.starts_with("PASS tear doctor"), "{text}");
    assert!(serde_json::from_str::<Value>(&text).is_err(), "{text}");

    let out = run(&["--json", "doctor"]);
    assert_eq!(out.status.code(), Some(0));
    let doc: Value = serde_json::from_slice(&out.stdout).unwrap();
    assert_eq!(doc["operation"], "doctor");
    assert_eq!(doc["os"], std::env::consts::OS);
    assert_eq!(doc["arch"], std::env::consts::ARCH);
    for tool in ["cargo", "rustc", "bun", "node", "swift", "ffmpeg"] {
        assert!(
            doc["toolchains"][tool]["found"].is_boolean(),
            "missing {tool}: {doc}"
        );
    }
    assert_eq!(doc["toolchains"]["cargo"]["found"], true);
    assert_eq!(doc["toolchains"]["node"]["optional"], true);
    assert!(doc["toolchains"]["node"]["role"]
        .as_str()
        .unwrap()
        .contains("npm"));
    assert!(text.contains("Layers:"), "{text}");
    assert_eq!(doc["layers"]["rust_hosts"]["ready"], true);
    assert_eq!(
        doc["layers"]["rust_hosts"]["missing"],
        serde_json::json!([])
    );
    assert!(doc["layers"]["ts_property"]["ready"].is_boolean());
    assert!(doc["layers"]["ts_models"]["ready"].is_boolean());
}
