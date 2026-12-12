//! A Rust host that schedules its own tasks, started outside tear and dialing in on
//! `TEAR_SOCKET`: tear's schedule for each step goes over the socket, the host's decisions come
//! back, and the race is found, shrunk to its one deviation and replayed, every trial on the
//! host's one connection.

use std::path::Path;
use std::process::{Child, Command, Stdio};
use tear_mbt_core::schedule::tape_stats;
use tear_mbt_core::tape::{decode_token, Tape};
use tear_mbt_core::ScheduleStrategy;
use tear_run::test::{BatchConfig, SingleTest};

const HOST: &str = env!("CARGO_BIN_EXE_tear-example-fiber-race");

/// Starts the host the way a service started elsewhere would be, told to dial `sock` with the
/// run's token.
fn start_dialing(sock: &Path, token: &str) -> Child {
    Command::new(HOST)
        .env("TEAR_SOCKET", sock)
        .env("TEAR_SOCKET_TOKEN", token)
        .env("TEAR_FIBER_RACE_FIXED", "0")
        .stdout(Stdio::null())
        .spawn()
        .expect("start the wallet host")
}

fn deviations(token: &str) -> usize {
    match decode_token(token).expect("token").tape {
        Tape::Stateful(tape) => tape_stats(&tape).1,
        Tape::Plain(_) => panic!("expected a stateful token"),
    }
}

#[test]
fn a_rust_host_that_dials_in_takes_tears_schedules() {
    let dir = std::env::temp_dir().join(format!("tear-fiber-socket-{}", std::process::id()));
    std::fs::create_dir_all(&dir).unwrap();
    let sock = dir.join("wallet.sock");
    let mut test = SingleTest::listen(&sock).unwrap();
    let token = test.host().link().token().to_owned();
    let mut child = start_dialing(&sock, &token);

    let cfg = BatchConfig {
        test: Some("fiber-race-rust".to_owned()),
        seed: 1,
        runs: 40,
        max_steps: 6,
        schedule: Some(ScheduleStrategy::random()),
        bug: Some("lost-update".to_owned()),
        ..BatchConfig::default()
    };
    let rep = test.run(&cfg);
    let fail = rep.failure.expect("random schedules find the race");
    assert_eq!(fail.steps.len(), 2, "{:?}", fail.steps);
    assert_eq!(deviations(&fail.replay_token), 1, "shrunk to one deviation");

    let again = test
        .replay(&cfg, &fail.replay_token, true)
        .expect("token decodes");
    assert!(again.report.failure.is_some());
    assert_eq!(
        again.report.failure.map(|f| f.origin),
        Some(fail.origin.clone())
    );
    assert_eq!(
        test.host().link().accepted(),
        1,
        "every trial on one connection"
    );

    drop(test);
    assert!(
        child.wait().unwrap().success(),
        "the host exits when tear hangs up"
    );
}
