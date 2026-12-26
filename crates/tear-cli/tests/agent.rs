#![cfg(unix)]
//! The CLI's surface for scripts: help is human, errors are on stderr with exit 3, and the
//! commands and flags the unified design deleted say where they went.

mod support;

use serde_json::Value;
use std::process::{Command, Output, Stdio};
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

    let pin_help = help(&["pin", "--help"]);
    let pin_help_flat = pin_help.split_whitespace().collect::<Vec<_>>().join(" ");
    assert!(
        pin_help_flat.contains(
            "explicit property overrides a --from recorded-verdict mismatch when the replay passes"
        ),
        "pin --help must describe the --kind property --from override:\n{pin_help}"
    );
    assert!(
        pin_help_flat.contains(
            "explicit --kind property bypasses a recorded-verdict mismatch when the replay passes, while a failing replay is still refused and manifest shape checks still apply"
        ),
        "pin --help must say --from still refuses a failing replay and validates manifest shape:\n{pin_help}"
    );

    let version = run(&["--version"]);
    assert_eq!(version.status.code(), Some(0));
    assert!(String::from_utf8_lossy(&version.stdout).starts_with("tear "));
}

#[test]
fn export_and_pin_help_document_tpbt1_tokens_only() {
    let top = help(&["--help"]);
    let export = help(&["export", "--help"]);
    let pin = help(&["pin", "--help"]);
    for (label, text) in [("top", &top), ("export", &export), ("pin", &pin)] {
        assert!(
            text.contains("tpbt1_"),
            "{label} help missing tpbt1_:\n{text}"
        );
        assert!(
            !text.contains("tpbt2_"),
            "{label} help claims tpbt2_:\n{text}"
        );
    }
    assert!(
        export.contains("--replay <TOKEN>") && export.contains("tpbt1_ replay token"),
        "{export}"
    );
    assert!(
        pin.contains("--replay <TOKEN>") && pin.contains("tpbt1_ replay token"),
        "{pin}"
    );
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
fn view_info_rejects_manifests_that_are_not_recordings() {
    let tmp = tempfile::tempdir().unwrap();
    let cases = [
        ("empty-object", "{}", "version"),
        (
            "version",
            r#"{"version":999,"testId":"t","steps":[]}"#,
            "version",
        ),
        ("array", "[]", "object"),
        ("string", "\"hello\"", "object"),
        ("null", "null", "object"),
        (
            "test-id",
            r#"{"version":1,"testId":123,"steps":[]}"#,
            "testId",
        ),
        (
            "steps-object",
            r#"{"version":1,"testId":"t","steps":{}}"#,
            "steps",
        ),
        (
            "steps-null",
            r#"{"version":1,"testId":"t","steps":null}"#,
            "steps",
        ),
    ];
    for (name, manifest, problem) in cases {
        let dir = tmp.path().join(name);
        std::fs::create_dir_all(&dir).unwrap();
        let path = dir.join("manifest.json");
        std::fs::write(&path, manifest).unwrap();
        for json_flag in [false, true] {
            let mut args = vec!["view", dir.to_str().unwrap(), "--info"];
            if json_flag {
                args.push("--json");
            }
            let out = run(&args);
            assert_eq!(
                out.status.code(),
                Some(3),
                "{name} {args:?}: {}",
                said(&out)
            );
            assert!(out.stdout.is_empty(), "{name}: {}", said(&out));
            let err = String::from_utf8_lossy(&out.stderr);
            assert!(err.starts_with("error:"), "{name}: {err}");
            assert!(err.contains(path.to_str().unwrap()), "{name}: {err}");
            assert!(err.contains(problem), "{name}: {err}");
        }
    }
}

#[test]
fn pbt_verify_refuses_a_mistyped_runner_or_family_as_a_usage_error() {
    let runners = "expected python-reference, typescript, rust, or swift\n";
    let families = "expected prng, generators, tokens, targeting, shrinking, or loop\n";
    // An empty value is a typo too, even next to a valid filter for the other flag.
    let cases: [(&[&str], String); 4] = [
        (
            &["--runner", "typescirpt"],
            format!("error: unknown --runner \"typescirpt\"; {runners}"),
        ),
        (
            &["--family", "shrinkng"],
            format!("error: unknown --family \"shrinkng\"; {families}"),
        ),
        (
            &["--runner", "", "--family", "loop"],
            format!("error: unknown --runner \"\"; {runners}"),
        ),
        (
            &["--family", "", "--runner", "typescript"],
            format!("error: unknown --family \"\"; {families}"),
        ),
    ];
    for (filters, expected) in &cases {
        for json in [false, true] {
            let mut args = vec!["pbt", "verify"];
            args.extend_from_slice(filters);
            if json {
                args.push("--json");
            }
            let out = run(&args);
            assert_eq!(out.status.code(), Some(3), "{args:?}: {}", said(&out));
            assert!(out.stdout.is_empty(), "{args:?}: {}", said(&out));
            assert_eq!(String::from_utf8_lossy(&out.stderr), *expected, "{args:?}");
        }

        // `bun run verify:pbt` runs the spec's harness without tear in front of it.
        let direct = Command::new("bun")
            .arg("pbt/spec/verify.ts")
            .args(*filters)
            .current_dir(support::repo_root())
            .output()
            .unwrap();
        assert_eq!(
            direct.status.code(),
            Some(3),
            "{filters:?}: {}",
            said(&direct)
        );
        assert!(direct.stdout.is_empty(), "{filters:?}: {}", said(&direct));
        assert_eq!(
            String::from_utf8_lossy(&direct.stderr),
            *expected,
            "{filters:?}"
        );
    }
}

#[test]
fn pbt_verify_passes_known_runners_and_families_through_to_the_spec_it_runs() {
    // A stand-in spec: its verify.ts echoes the arguments tear forwarded, and its
    // runners.json names a runner the repository's spec doesn't have.
    let spec = tempfile::tempdir().unwrap();
    std::fs::write(
        spec.path().join("verify.ts"),
        "console.log(JSON.stringify(process.argv.slice(2)));\n",
    )
    .unwrap();
    std::fs::write(
        spec.path().join("runners.json"),
        r#"{"version":1,"runners":[{"id":"kotlin"}]}"#,
    )
    .unwrap();
    let spec_dir = spec.path().to_str().unwrap();

    let known = run(&[
        "pbt",
        "verify",
        "--spec-dir",
        spec_dir,
        "--runner",
        "kotlin",
        "--family",
        "loop",
    ]);
    assert_eq!(known.status.code(), Some(0), "{}", said(&known));
    assert_eq!(
        String::from_utf8_lossy(&known.stdout),
        "[\"--runner\",\"kotlin\",\"--family\",\"loop\"]\n"
    );

    // Like verify.ts, the last of a repeated flag wins, and only that one is checked.
    let repeated = run(&[
        "pbt",
        "verify",
        "--spec-dir",
        spec_dir,
        "--runner",
        "typo",
        "--runner",
        "kotlin",
        "--family",
        "typo",
        "--family",
        "loop",
    ]);
    assert_eq!(repeated.status.code(), Some(0), "{}", said(&repeated));
    assert_eq!(
        String::from_utf8_lossy(&repeated.stdout),
        "[\"--runner\",\"kotlin\",\"--family\",\"loop\"]\n"
    );

    let other_spec = run(&["pbt", "verify", "--spec-dir", spec_dir, "--runner", "rust"]);
    assert_eq!(other_spec.status.code(), Some(3), "{}", said(&other_spec));
    assert_eq!(
        String::from_utf8_lossy(&other_spec.stderr),
        "error: unknown --runner \"rust\"; expected kotlin\n"
    );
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

#[cfg(target_os = "linux")]
#[test]
fn out_preflight_allows_piped_dev_stdout() {
    use std::os::unix::fs::MetadataExt;
    let before = std::fs::symlink_metadata("/dev/stdout").unwrap();
    assert!(before.file_type().is_symlink());

    let out = run(&["doctor", "--out", "/dev/stdout"]);
    assert_eq!(out.status.code(), Some(0), "{}", said(&out));
    assert!(out.stderr.is_empty(), "{}", said(&out));
    let text = String::from_utf8_lossy(&out.stdout);
    assert!(text.contains("\"operation\": \"doctor\""), "{text}");
    assert!(text.contains("PASS tear doctor"), "{text}");

    let after = std::fs::symlink_metadata("/dev/stdout").unwrap();
    assert!(after.file_type().is_symlink());
    assert_eq!(
        (after.dev(), after.ino()),
        (before.dev(), before.ino()),
        "/dev/stdout was replaced"
    );
}

#[cfg(target_os = "linux")]
#[test]
fn out_preflight_writes_redirected_dev_stdout_in_place() {
    use std::os::unix::fs::MetadataExt;
    let tmp = tempfile::tempdir().unwrap();
    let report = tmp.path().join("redirected-report.json");
    let file = std::fs::File::create(&report).unwrap();
    let before = std::fs::metadata(&report).unwrap();

    let out = Command::new(tear_bin())
        .args(["doctor", "--out", "/dev/stdout"])
        .stdout(Stdio::from(file))
        .stderr(Stdio::piped())
        .current_dir(support::repo_root())
        .output()
        .unwrap();

    assert_eq!(out.status.code(), Some(0), "{}", said(&out));
    assert!(
        out.stderr.is_empty(),
        "{}",
        String::from_utf8_lossy(&out.stderr)
    );
    let after = std::fs::metadata(&report).unwrap();
    assert_eq!(
        (after.dev(), after.ino()),
        (before.dev(), before.ino()),
        "redirected /dev/stdout write replaced the inode"
    );
    let text = std::fs::read_to_string(&report).unwrap();
    assert!(text.starts_with('{'), "{text}");
    assert!(text.contains("\"operation\": \"doctor\""), "{text}");
}

#[test]
fn implicit_help_forms_skip_out_preflight() {
    let tmp = tempfile::tempdir().unwrap();
    let unusable = tmp.path().join("report-dir");
    std::fs::create_dir(&unusable).unwrap();
    let out_path = unusable.to_str().unwrap();

    for args in [vec!["det"], vec!["det", "help"], vec!["pbt", "help"]] {
        let mut full = vec!["--out", out_path];
        full.extend(args.iter().copied());
        let out = run(&full);
        assert_eq!(out.status.code(), Some(0), "{full:?}: {}", said(&out));
        let text = String::from_utf8_lossy(&out.stdout);
        assert!(text.contains("USAGE:"), "{full:?}: {text}");
        assert!(out.stderr.is_empty(), "{full:?}: {}", said(&out));
    }

    let pbt_verify = run(&["--out", out_path, "pbt", "verify"]);
    assert_eq!(pbt_verify.status.code(), Some(3), "{}", said(&pbt_verify));
    assert!(
        said(&pbt_verify).contains("is a directory"),
        "{}",
        said(&pbt_verify)
    );
}

fn doctor_json_in(dir: &std::path::Path, envs: &[(&str, &str)]) -> Output {
    let mut command = Command::new(tear_bin());
    command
        .args(["doctor", "--json"])
        .current_dir(support::repo_root())
        .env("PATH", dir);
    for (key, value) in envs {
        command.env(key, value);
    }
    command.output().unwrap()
}

fn probe_script(dir: &std::path::Path, body: &str) -> std::path::PathBuf {
    use std::os::unix::fs::PermissionsExt;
    let path = dir.join("fake-bun");
    std::fs::write(&path, format!("#!/bin/sh\n{body}\n")).unwrap();
    let mut perms = std::fs::metadata(&path).unwrap().permissions();
    perms.set_mode(0o755);
    std::fs::set_permissions(&path, perms).unwrap();
    path
}

fn assert_recorded_child_is_gone(pid_file: &std::path::Path) {
    use std::time::{Duration, Instant};
    let text = std::fs::read_to_string(pid_file).expect("probe script should record its child pid");
    let pid: u32 = text.trim().parse().expect("pid file should hold a pid");
    let deadline = Instant::now() + Duration::from_secs(2);
    loop {
        if unsafe { libc::kill(pid as libc::pid_t, 0) } != 0 {
            return;
        }
        assert!(
            Instant::now() < deadline,
            "probe left background process {pid} running"
        );
        std::thread::sleep(Duration::from_millis(10));
    }
}

#[test]
fn doctor_probe_returns_when_a_grandchild_keeps_output_open() {
    use std::time::{Duration, Instant};
    let tmp = tempfile::tempdir().unwrap();
    let pid_file = tmp.path().join("child.pid");
    let script = probe_script(
        tmp.path(),
        &format!(
            "/bin/sleep 5 &\nchild=$!\necho \"$child\" > '{}'\necho 'fake-tool 1.2'",
            pid_file.display()
        ),
    );
    let start = Instant::now();
    let out = doctor_json_in(
        tmp.path(),
        &[
            ("TEAR_BUN", script.to_str().unwrap()),
            ("TEAR_DOCTOR_TIMEOUT_MS", "300"),
        ],
    );
    let elapsed = start.elapsed();

    assert_eq!(out.status.code(), Some(0), "{}", said(&out));
    let doc: Value = serde_json::from_slice(&out.stdout).unwrap();
    assert_eq!(doc["toolchains"]["bun"]["found"], true, "{doc}");
    assert_eq!(
        doc["toolchains"]["bun"]["version"], "fake-tool 1.2",
        "{doc}"
    );
    assert!(elapsed < Duration::from_secs(2), "doctor took {elapsed:?}");
    assert_recorded_child_is_gone(&pid_file);
}

#[test]
fn doctor_probe_failure_returns_when_a_grandchild_keeps_output_open() {
    use std::time::{Duration, Instant};
    let tmp = tempfile::tempdir().unwrap();
    let pid_file = tmp.path().join("child.pid");
    let script = probe_script(
        tmp.path(),
        &format!(
            "/bin/sleep 5 &\nchild=$!\necho \"$child\" > '{}'\necho 'probe failed' >&2\nexit 3",
            pid_file.display()
        ),
    );
    let start = Instant::now();
    let out = doctor_json_in(
        tmp.path(),
        &[
            ("TEAR_BUN", script.to_str().unwrap()),
            ("TEAR_DOCTOR_TIMEOUT_MS", "300"),
        ],
    );
    let elapsed = start.elapsed();

    assert_eq!(out.status.code(), Some(0), "{}", said(&out));
    let doc: Value = serde_json::from_slice(&out.stdout).unwrap();
    assert_eq!(doc["toolchains"]["bun"]["found"], false, "{doc}");
    assert!(elapsed < Duration::from_secs(2), "doctor took {elapsed:?}");
    assert_recorded_child_is_gone(&pid_file);
}

#[test]
fn doctor_probe_timeout_kills_grandchildren_and_returns() {
    use std::time::{Duration, Instant};
    let tmp = tempfile::tempdir().unwrap();
    let pid_file = tmp.path().join("child.pid");
    let script = probe_script(
        tmp.path(),
        &format!(
            "/bin/sleep 30 &\nchild=$!\necho \"$child\" > '{}'\n/bin/sleep 30",
            pid_file.display()
        ),
    );
    let start = Instant::now();
    let out = doctor_json_in(
        tmp.path(),
        &[
            ("TEAR_BUN", script.to_str().unwrap()),
            ("TEAR_DOCTOR_TIMEOUT_MS", "300"),
        ],
    );
    let elapsed = start.elapsed();

    assert_eq!(out.status.code(), Some(0), "{}", said(&out));
    let doc: Value = serde_json::from_slice(&out.stdout).unwrap();
    assert_eq!(doc["toolchains"]["bun"]["found"], false, "{doc}");
    assert!(elapsed < Duration::from_secs(2), "doctor took {elapsed:?}");
    assert_recorded_child_is_gone(&pid_file);
}
