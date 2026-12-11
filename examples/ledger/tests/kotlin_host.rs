#![cfg(unix)]
//! The ledger's Kotlin host run by the real `tear`: a planted bug is found, shrunk and replayed,
//! and the fixed app passes — including with a chatty host that prints to stdout.
//!
//! The JVM host is a process host: `./gradlew installDist` builds
//! `build/install/ledger-kotlin/bin/ledger-kotlin` once per test binary, and `tear test --host`
//! starts it exactly as a user would. Set `TEAR_SKIP_KOTLIN_HOST=1` to skip the whole file (for
//! machines without a JVM or a warm Gradle cache); a missing `java`, and a Gradle build that
//! can't run offline, also skip with the reason.

use serde_json::Value;
use std::path::{Path, PathBuf};
use std::process::{Command, Output, Stdio};
use std::sync::OnceLock;

fn repo_root() -> PathBuf {
    Path::new(env!("CARGO_MANIFEST_DIR"))
        .parent()
        .unwrap()
        .parent()
        .unwrap()
        .to_path_buf()
}

/// The `tear` binary under test: `TEAR_BIN`, a repository build, or PATH.
fn tear_bin() -> Option<PathBuf> {
    static TEAR: OnceLock<Option<PathBuf>> = OnceLock::new();
    TEAR.get_or_init(|| {
        if let Some(raw) = std::env::var_os("TEAR_BIN") {
            let path = PathBuf::from(raw);
            assert!(
                path.is_file(),
                "TEAR_BIN points at {}, which is not a file",
                path.display()
            );
            return Some(path);
        }
        for candidate in ["target/debug/tear", "target/release/tear"] {
            let path = repo_root().join(candidate);
            if path.is_file() {
                return Some(path);
            }
        }
        let path = std::env::var_os("PATH")?;
        std::env::split_paths(&path)
            .map(|dir| dir.join("tear"))
            .find(|candidate| candidate.is_file())
    })
    .clone()
}

fn java_works() -> bool {
    Command::new("java")
        .arg("-version")
        .stdout(Stdio::null())
        .stderr(Stdio::null())
        .status()
        .is_ok_and(|status| status.success())
}

/// The installed launcher, built at most once per test binary and only when its inputs changed.
fn kotlin_host() -> Option<PathBuf> {
    static HOST: OnceLock<Option<PathBuf>> = OnceLock::new();
    HOST.get_or_init(|| {
        if std::env::var("TEAR_SKIP_KOTLIN_HOST").is_ok_and(|v| !v.is_empty() && v != "0") {
            eprintln!("skipping the Kotlin ledger host: TEAR_SKIP_KOTLIN_HOST is set");
            return None;
        }
        if tear_bin().is_none() {
            eprintln!("skipping the Kotlin ledger host: no tear binary (set TEAR_BIN)");
            return None;
        }
        if !java_works() {
            eprintln!("skipping the Kotlin ledger host: java is not installed");
            return None;
        }
        let dir = repo_root().join("examples/ledger/hosts/kotlin");
        let bin = dir.join("build/install/ledger-kotlin/bin/ledger-kotlin");
        if !fresh(&dir, &bin) && !build(&dir) {
            return None;
        }
        Some(bin)
    })
    .clone()
}

/// True when the launcher exists and is at least as new as every input of the build.
fn fresh(dir: &Path, bin: &Path) -> bool {
    let Ok(built) = std::fs::metadata(bin).and_then(|m| m.modified()) else {
        return false;
    };
    let helper = repo_root().join("hosts/kotlin");
    let mut inputs = vec![
        dir.join("build.gradle.kts"),
        dir.join("settings.gradle.kts"),
        dir.join("gradle.properties"),
        dir.join("gradle/wrapper/gradle-wrapper.properties"),
        // The launcher links the helper from the repository's hosts/kotlin as an included build.
        helper.join("settings.gradle.kts"),
        helper.join("gradle/libs.versions.toml"),
        helper.join("tear-host/build.gradle.kts"),
    ];
    roots(&dir.join("src"), &mut inputs);
    roots(&helper.join("tear-host/src"), &mut inputs);
    inputs.iter().all(|input| {
        std::fs::metadata(input)
            .and_then(|m| m.modified())
            .map(|modified| modified <= built)
            .unwrap_or(false)
    })
}

fn roots(dir: &Path, out: &mut Vec<PathBuf>) {
    let Ok(entries) = std::fs::read_dir(dir) else {
        return;
    };
    for entry in entries.flatten() {
        let path = entry.path();
        if path.is_dir() {
            roots(&path, out);
        } else if path.extension().is_some_and(|ext| ext == "kt") {
            out.push(path);
        }
    }
}

/// Builds the launcher offline. A build that can't run (a cold Gradle cache or distribution, a
/// broken JDK) skips the tests with the reason rather than failing them: this suite is part of
/// the repository's local checks, and it must not need the network to pass.
fn build(dir: &Path) -> bool {
    let out = match Command::new(dir.join("gradlew"))
        .args([
            "--offline",
            "--no-daemon",
            "--console=plain",
            "-q",
            "installDist",
        ])
        .current_dir(dir)
        .output()
    {
        Ok(out) => out,
        Err(e) => {
            eprintln!("skipping the Kotlin ledger host: can't run the Gradle wrapper: {e}");
            return false;
        }
    };
    if !out.status.success() {
        eprintln!(
            "skipping the Kotlin ledger host: ./gradlew --offline installDist failed (a cold Gradle \
             cache needs one online build; set TEAR_SKIP_KOTLIN_HOST=1 to skip silently):\n{}\n{}",
            String::from_utf8_lossy(&out.stdout),
            String::from_utf8_lossy(&out.stderr)
        );
        return false;
    }
    true
}

/// `tear --json test --host '<launcher>' <args...>` from the repository root.
fn tear_test(host: &Path, args: &[&str]) -> (i32, Value, String) {
    let quoted = format!("'{}'", host.display());
    let out: Output = Command::new(tear_bin().expect("a tear binary"))
        .arg("--json")
        .arg("test")
        .arg("--host")
        .arg(&quoted)
        .args(args)
        .current_dir(repo_root())
        .output()
        .expect("run tear test");
    let stdout = String::from_utf8_lossy(&out.stdout);
    let json = serde_json::from_str(&stdout).unwrap_or_else(|e| {
        panic!(
            "{e}: {stdout}\nstderr: {}",
            String::from_utf8_lossy(&out.stderr)
        )
    });
    (
        out.status.code().unwrap_or(-1),
        json,
        String::from_utf8_lossy(&out.stderr).into_owned(),
    )
}

/// The chatty run: the host prints its log on stdout, and `--host-stderr` echoes it on tear's.
fn tear_test_chatty(host: &Path, args: &[&str]) -> (i32, Value, String) {
    let quoted = format!("'{}'", host.display());
    let out = Command::new(tear_bin().expect("a tear binary"))
        .arg("--json")
        .arg("test")
        .arg("--host")
        .arg(&quoted)
        .arg("--host-stderr")
        .args(args)
        .env("LEDGER_CHATTY", "1")
        .current_dir(repo_root())
        .output()
        .expect("run tear test");
    let stdout = String::from_utf8_lossy(&out.stdout);
    let json = serde_json::from_str(&stdout).unwrap_or_else(|e| {
        panic!(
            "{e}: {stdout}\nstderr: {}",
            String::from_utf8_lossy(&out.stderr)
        )
    });
    (
        out.status.code().unwrap_or(-1),
        json,
        String::from_utf8_lossy(&out.stderr).into_owned(),
    )
}

fn operator(report: &Value) -> &str {
    report["failure"]["origin"]["operator"]
        .as_str()
        .unwrap_or("")
}

fn steps(report: &Value) -> Vec<Value> {
    report["failure"]["steps"]
        .as_array()
        .expect("failure steps")
        .iter()
        .map(|step| step["step"].clone())
        .collect()
}

/// Replays the failure with the bug flags it was found with: the same identity, reproduced.
fn assert_replays(host: &Path, bug_args: &[&str], report: &Value) {
    let tape = report["failure"]["replayToken"]
        .as_str()
        .expect("a replay token")
        .to_owned();
    let mut args = bug_args.to_vec();
    args.extend(["--replay", &tape]);
    let (code, replayed, stderr) = tear_test(host, &args);
    assert_eq!(code, 1, "the replay passed: {replayed}\n{stderr}");
    assert_eq!(replayed["reproducedFailure"], true, "{replayed}");
    assert_eq!(
        replayed["failure"]["origin"], report["failure"]["origin"],
        "{replayed}"
    );
}

#[test]
fn kotlin_ledger_clean_app_passes() {
    let Some(host) = kotlin_host() else { return };
    let (code, report, stderr) = tear_test(&host, &["--runs", "50"]);
    assert_eq!(code, 0, "the fixed ledger passes: {report}\n{stderr}");
    assert_eq!(report["status"], "pass", "{report}");
    assert_eq!(report["passed"], 50, "{report}");
    assert_eq!(report["failure"], Value::Null, "{report}");
}

#[test]
fn kotlin_ledger_withdraw_bug_is_a_reply_mismatch() {
    let Some(host) = kotlin_host() else { return };
    let bug = ["--bug-name", "withdraw"];
    let (code, report, stderr) = tear_test(&host, &["--bug-name", "withdraw", "--runs", "100"]);
    assert_eq!(code, 1, "{report}\n{stderr}");
    assert!(
        operator(&report).starts_with("assert:reply"),
        "a reply mismatch: {report}"
    );
    assert_eq!(report["failure"]["kind"]["phase"], "reply", "{report}");
    assert_eq!(report["failure"]["kind"]["name"], "reply", "{report}");
    let steps = steps(&report);
    assert_eq!(steps.len(), 2, "deposit then withdraw: {report}");
    assert!(steps[0].get("Deposit").is_some(), "{report}");
    assert!(steps[1].get("Withdraw").is_some(), "{report}");
    assert_eq!(
        report["failure"]["kind"]["expected"],
        serde_json::json!({ "Ok": { "balance": 0 } }),
        "{report}"
    );
    assert_eq!(
        report["failure"]["kind"]["observed"],
        serde_json::json!({ "Insufficient": { "balance": 1 } }),
        "{report}"
    );
    assert_replays(&host, &bug, &report);
    let (code, fixed, stderr) = tear_test(&host, &["--runs", "50"]);
    assert_eq!(code, 0, "the fixed ledger passes: {fixed}\n{stderr}");
}

#[test]
fn kotlin_ledger_race_bug_is_found_in_a_round_and_replays() {
    let Some(host) = kotlin_host() else { return };
    let bug = ["--bug-name", "race"];
    let (code, report, stderr) = tear_test(&host, &["--bug-name", "race", "--runs", "100"]);
    assert_eq!(code, 1, "{report}\n{stderr}");
    assert_eq!(operator(&report), "assert:balance-agrees", "{report}");
    assert_eq!(report["failure"]["kind"]["phase"], "check", "{report}");
    let steps = steps(&report);
    assert_eq!(steps.len(), 1, "shrunk to one round: {report}");
    assert_eq!(
        steps[0],
        serde_json::json!({ "round": [{ "Deposit": { "n": 1 } }, { "Deposit": { "n": 1 } }] }),
        "{report}"
    );
    let unshrunk = report["failure"]["unshrunkSteps"]
        .as_u64()
        .expect("unshrunkSteps");
    assert!(unshrunk > steps.len() as u64, "it shrank: {report}");
    assert_replays(&host, &bug, &report);
    let (code, fixed, stderr) = tear_test(&host, &["--runs", "50"]);
    assert_eq!(code, 0, "the fixed ledger passes: {fixed}\n{stderr}");
}

#[test]
fn kotlin_ledger_audit_bug_is_an_audit_mismatch() {
    let Some(host) = kotlin_host() else { return };
    let bug = ["--bug-name", "audit"];
    let (code, report, stderr) = tear_test(&host, &["--bug-name", "audit", "--runs", "100"]);
    assert_eq!(code, 1, "{report}\n{stderr}");
    assert_eq!(operator(&report), "assert:audit-agrees", "{report}");
    assert_eq!(report["failure"]["kind"]["phase"], "check", "{report}");
    assert_eq!(
        steps(&report),
        vec![
            serde_json::json!({ "Deposit": { "n": 41 } }),
            serde_json::json!({ "Withdraw": { "n": 41 } }),
        ],
        "{report}"
    );
    assert_eq!(report["failure"]["kind"]["expected"], 0, "{report}");
    assert_eq!(report["failure"]["kind"]["observed"], 41, "{report}");
    assert_replays(&host, &bug, &report);
}

#[test]
fn kotlin_ledger_event_bug_emits_overdrawn() {
    let Some(host) = kotlin_host() else { return };
    let bug = ["--bug-name", "event"];
    let (code, report, stderr) = tear_test(&host, &["--bug-name", "event", "--runs", "100"]);
    assert_eq!(code, 1, "{report}\n{stderr}");
    assert_eq!(operator(&report), "assert:no-overdrawn", "{report}");
    assert_eq!(report["failure"]["kind"]["phase"], "check", "{report}");
    assert_eq!(
        steps(&report),
        vec![
            serde_json::json!({ "Deposit": { "n": 1 } }),
            serde_json::json!({ "Withdraw": { "n": 1 } }),
        ],
        "{report}"
    );
    assert_replays(&host, &bug, &report);
}

#[test]
fn kotlin_ledger_chatty_stdout_keeps_the_channel() {
    let Some(host) = kotlin_host() else { return };
    let (code, report, stderr) = tear_test_chatty(&host, &["--runs", "20"]);
    assert_eq!(code, 0, "a chatty host still passes: {report}\n{stderr}");
    assert_eq!(report["passed"], 20, "{report}");
    let echoed = stderr
        .lines()
        .find(|line| line.starts_with("[host ledger-kotlin] ledger:"));
    assert!(
        echoed.is_some(),
        "the host's stdout lines reach tear's stderr behind the host prefix:\n{stderr}"
    );

    // The noise must change neither the channel nor a failure's identity.
    let (code, report, stderr) = tear_test_chatty(&host, &["--bug-name", "race", "--runs", "100"]);
    assert_eq!(code, 1, "{report}\n{stderr}");
    assert_eq!(operator(&report), "assert:balance-agrees", "{report}");
}
