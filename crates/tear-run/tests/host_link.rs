//! LinkHost over a real host process and over a host that dials in: one warm process for every
//! trial, the planted bug found, shrunk and replayed, service calls addressed by id, assert
//! identities, and a TypeScript test served by @tear/mbt's CLI.
#![cfg(unix)]

use std::path::{Path, PathBuf};
use std::process::{Command, Stdio};
use std::sync::OnceLock;
use tear_mbt_core::GuidedConfig;
use tear_run::test::{BatchConfig, LiveTest, SingleTest};
use tear_run::HostCommand;

fn repo() -> &'static Path {
    Path::new(env!("CARGO_MANIFEST_DIR"))
        .parent()
        .unwrap()
        .parent()
        .unwrap()
}

fn bun() -> String {
    std::env::var("TEAR_BUN")
        .ok()
        .filter(|s| !s.is_empty())
        .unwrap_or_else(|| "bun".to_owned())
}

/// The fixture host crate, built once with a target dir of its own (the outer cargo holds
/// this build's).
fn fixture_host() -> &'static Path {
    static BIN: OnceLock<PathBuf> = OnceLock::new();
    BIN.get_or_init(|| {
        let manifest = repo().join("crates/tear-run/tests/fixtures/host/Cargo.toml");
        let target = std::env::var_os("TEAR_FIXTURE_TARGET_DIR")
            .map(PathBuf::from)
            .unwrap_or_else(|| std::env::temp_dir().join("tear-run-fixture-target"));
        let out = Command::new(env!("CARGO"))
            .args(["build", "--quiet", "--offline", "--manifest-path"])
            .arg(&manifest)
            .arg("--target-dir")
            .arg(&target)
            .output()
            .expect("cargo builds the fixture host");
        assert!(
            out.status.success(),
            "fixture host build failed:\n{}\n{}",
            String::from_utf8_lossy(&out.stdout),
            String::from_utf8_lossy(&out.stderr)
        );
        target.join("debug/tear-test-fixture-host")
    })
}

struct Dialer(std::process::Child);

impl Drop for Dialer {
    fn drop(&mut self) {
        let _ = self.0.kill();
        let _ = self.0.wait();
    }
}

fn host_command() -> HostCommand {
    HostCommand::new(fixture_host())
}

fn counter_batch() -> BatchConfig<'static> {
    BatchConfig {
        test: Some("counter".to_owned()),
        seed: 7,
        runs: 40,
        max_steps: 12,
        bug: Some("skip".to_owned()),
        ..BatchConfig::default()
    }
}

#[test]
fn a_planted_bug_is_found_shrunk_and_replayed() {
    let mut test = SingleTest::process(host_command());
    let report = test.run(&counter_batch());
    let failure = report.failure.clone().expect("the planted bug is found");
    assert_eq!(failure.origin.operator, "assert:count-agrees");
    assert_eq!(failure.origin.verdict, "assert");
    assert!(
        failure.steps.len() < failure.unshrunk_steps,
        "shrunk {} of {} steps",
        failure.steps.len(),
        failure.unshrunk_steps
    );
    assert!(!failure.replay_token.is_empty());
    assert_eq!(report.test_id, "counter");

    let replay = test
        .replay(&counter_batch(), &failure.replay_token, true)
        .expect("the token replays");
    let replayed = replay.report.failure.clone().expect("it still fails");
    assert_eq!(replayed.origin, failure.origin);
    assert_eq!(replayed.steps.len(), failure.steps.len());
    assert_eq!(replay.identical, Some(true), "both replays answered alike");

    let shrunk = test
        .shrink(&counter_batch(), &failure.replay_token)
        .expect("a token")
        .expect("the trial fails");
    assert_eq!(shrunk.origin, failure.origin);
    assert_eq!(shrunk.steps.len(), failure.steps.len());

    let fixed = test.run(&BatchConfig {
        bug: None,
        ..counter_batch()
    });
    assert!(fixed.is_ok(), "{:?}", fixed.failure);
    assert_eq!(
        test.host().link().spawns(),
        1,
        "one warm host process for every trial"
    );
}

/// A relative recordDir is resolved where tear runs, not where the host process does: the host
/// writes into the directory tear made, even when its command sets another working directory.
#[test]
fn a_relative_record_dir_is_resolved_from_where_tear_runs() {
    let cwd = std::env::current_dir().unwrap();
    let tmp = tempfile::Builder::new()
        .prefix(".tear-record-dir-")
        .tempdir_in(&cwd)
        .unwrap();
    let rel = tmp.path().strip_prefix(&cwd).unwrap().join("rec/host");
    let child = tempfile::tempdir().unwrap();
    let mut test = SingleTest::process(host_command().cwd(child.path())).with_record_dir(&rel);
    let report = test.run(&BatchConfig {
        test: Some("record".to_owned()),
        seed: 1,
        ..BatchConfig::default()
    });
    assert!(report.is_ok(), "{:?}", report.failure);
    let dir = std::fs::canonicalize(cwd.join(&rel)).unwrap();
    assert_eq!(
        std::fs::read_to_string(dir.join("opened.txt")).unwrap(),
        dir.to_string_lossy().into_owned(),
        "the host writes into the directory tear made"
    );
    assert!(
        !child.path().join(&rel).exists(),
        "the host never writes under its own working directory"
    );
    drop(test);
}

#[test]
fn an_assert_names_the_field_that_differs() {
    let mut test = SingleTest::process(host_command());
    let report = test.run(&BatchConfig {
        test: Some("identity".to_owned()),
        seed: 1,
        max_steps: 2,
        ..BatchConfig::default()
    });
    let failure = report.failure.expect("the nested assert fails at open");
    assert_eq!(failure.origin.operator, "assert:count@/count");
}

#[test]
fn a_service_step_answers_the_open_call_by_id() {
    let mut test = SingleTest::process(host_command());
    let report = test.run(&BatchConfig {
        test: Some("service".to_owned()),
        seed: 1,
        max_steps: 6,
        ..BatchConfig::default()
    });
    assert!(report.is_ok(), "{:?}", report.failure);
    assert_eq!(report.total_steps, 2, "a request, then its call answered");
    let steps = test.service_steps();
    assert_eq!(steps.len(), 1);
    assert_eq!(steps[0].call, "llm#1");
    assert_eq!(steps[0].service, "llm");
    assert_eq!(steps[0].method, "POST");
    assert_eq!(steps[0].path, "/v1/chat");
}

#[test]
fn a_call_whose_peer_closed_is_not_listed() {
    let mut test = SingleTest::process(host_command());
    let report = test.run(&BatchConfig {
        test: Some("peer-closed".to_owned()),
        seed: 1,
        max_steps: 3,
        ..BatchConfig::default()
    });
    assert!(report.is_ok(), "{:?}", report.failure);
}

#[test]
fn concurrent_rounds_are_sent_together() {
    let mut test = SingleTest::process(host_command());
    let report = test.run(&BatchConfig {
        test: Some("rounds".to_owned()),
        seed: 4,
        runs: 5,
        max_steps: 6,
        concurrency: 2,
        ..BatchConfig::default()
    });
    assert!(report.is_ok(), "{:?}", report.failure);
    assert!(report.total_steps >= 3, "the rounds ran some acts");
}

#[test]
fn frames_over_the_chunk_limit_round_trip() {
    let mut test = SingleTest::process(host_command());
    let report = test.run(&BatchConfig {
        test: Some("big".to_owned()),
        seed: 1,
        max_steps: 1,
        ..BatchConfig::default()
    });
    assert!(report.is_ok(), "{:?}", report.failure);
    assert_eq!(report.total_steps, 1);
}

#[test]
fn the_live_stepper_boots_steps_and_rewinds_on_the_warm_host() {
    let mut test = SingleTest::process(host_command());
    let cfg = GuidedConfig::new().with_test("counter");
    let mut live = LiveTest::new(test.host_mut(), &cfg, 3);
    let boot = live.boot().expect("boots");
    assert!(boot.failure.is_none());
    assert_eq!(boot.choices.len(), 2, "inc and noop");
    let first = live.step(0).expect("steps");
    assert!(first.failure.is_none());
    assert_eq!(live.frames().len(), 1);
    let second = live.step(0).expect("steps again");
    assert!(second.failure.is_none());
    assert_eq!(live.frames().len(), 2);
    let back = live.rewind(1).expect("rewinds by replaying one frame");
    assert_eq!(live.frames().len(), 1);
    assert!(back.failure.is_none());
    assert_eq!(back.choices.len(), 2);
    drop(live);
    let report = test.run(&BatchConfig {
        test: Some("counter".to_owned()),
        seed: 1,
        runs: 1,
        max_steps: 4,
        ..BatchConfig::default()
    });
    assert!(report.is_ok(), "{:?}", report.failure);
    assert_eq!(test.host().link().spawns(), 1, "the host stayed warm");
}

#[test]
fn a_host_that_dialed_in_runs_batches_replays_and_shrinks() {
    let dir = tempfile::tempdir().unwrap();
    let path = dir.path().join("tear.sock");
    let mut test = SingleTest::listen(&path).expect("listens");
    let token = test.host().link().token().to_owned();
    let child = Dialer(
        Command::new(fixture_host())
            .env("TEAR_SOCKET", &path)
            .env("TEAR_SOCKET_TOKEN", token)
            .env("TEAR_HOST", "main")
            .stdin(Stdio::null())
            .stdout(Stdio::inherit())
            .stderr(Stdio::inherit())
            .spawn()
            .expect("the host dials in"),
    );

    let report = test.run(&counter_batch());
    let failure = report.failure.clone().expect("the planted bug is found");
    assert_eq!(failure.origin.operator, "assert:count-agrees");
    assert!(
        failure.steps.len() < failure.unshrunk_steps,
        "shrunk {} of {} steps",
        failure.steps.len(),
        failure.unshrunk_steps
    );
    let replay = test
        .replay(&counter_batch(), &failure.replay_token, true)
        .expect("the token replays");
    assert_eq!(
        replay.report.failure.map(|f| f.origin),
        Some(failure.origin)
    );
    assert_eq!(replay.identical, Some(true));
    assert_eq!(
        test.host().link().accepted(),
        1,
        "every trial on one connection"
    );
    drop(test);
    drop(child);
    assert!(!path.exists(), "the socket file is removed");
}

#[test]
fn a_typescript_test_serves_over_the_mbt_cli() {
    let cli = repo().join("mbt/typescript/src/cli.ts");
    let fixture = repo().join("crates/tear-run/tests/fixtures/ts/upload.tear.ts");
    let command = HostCommand::new(bun())
        .arg(cli.to_string_lossy())
        .arg("host")
        .arg(fixture.to_string_lossy())
        .ring2_only();
    let mut test = SingleTest::process(command);
    let cfg = BatchConfig {
        test: Some("ts-upload".to_owned()),
        seed: 3,
        runs: 30,
        max_steps: 12,
        bug: Some("commit-drops".to_owned()),
        ..BatchConfig::default()
    };
    let report = test.run(&cfg);
    let failure = report.failure.clone().expect("the second commit drops");
    assert_eq!(failure.origin.operator, "assert:commits-agree");
    assert!(
        failure.steps.len() < failure.unshrunk_steps,
        "shrunk {} of {} steps",
        failure.steps.len(),
        failure.unshrunk_steps
    );
    let replay = test
        .replay(&cfg, &failure.replay_token, true)
        .expect("a token");
    assert!(replay.report.failure.is_some());
    assert_eq!(replay.identical, Some(true));
    assert_eq!(test.host().link().spawns(), 1, "one warm Bun host");
    assert!(
        test.run(&BatchConfig { bug: None, ..cfg }).is_ok(),
        "the fixed test passes"
    );
}
