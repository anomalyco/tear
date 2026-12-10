//! The fiber-race wallet as a Rust host on tear_host::StepScheduler: the lost update is only
//! reachable when tear orders the charge and cashback fibers itself, so it is found under
//! random or PCT schedules, shrunk to one deviation, and replayed from its token.

use tear_mbt_core::schedule::tape_stats;
use tear_mbt_core::tape::{decode_token, Tape};
use tear_mbt_core::GuidedFailureKind;
use tear_run::test::{BatchConfig, SingleTest};
use tear_run::HostCommand;

const HOST: &str = env!("CARGO_BIN_EXE_tear-example-fiber-race");
const RUNS: usize = 40;

type Test = SingleTest<tear_run::ProcessLink>;

fn host() -> Test {
    SingleTest::process(HostCommand::new(HOST))
}

fn batch(
    schedule: Option<tear_mbt_core::ScheduleStrategy>,
    bug: Option<&str>,
) -> BatchConfig<'static> {
    BatchConfig {
        test: Some("fiber-race-rust".to_owned()),
        seed: 1,
        runs: RUNS,
        max_steps: 6,
        schedule,
        bug: bug.map(str::to_owned),
        ..BatchConfig::default()
    }
}

fn deviations(token: &str) -> usize {
    match decode_token(token).expect("token").tape {
        Tape::Stateful(tape) => tape_stats(&tape).1,
        Tape::Plain(_) => panic!("expected a stateful token"),
    }
}

#[test]
fn default_order_never_shows_the_lost_update() {
    let mut test = host();
    let rep = test.run(&batch(None, Some("lost-update")));
    assert!(
        rep.is_ok(),
        "default order: {:?}",
        rep.failure.map(|f| f.kind)
    );
    assert_eq!(rep.runs_executed, RUNS);
}

#[test]
fn random_schedule_finds_shrinks_and_replays_the_lost_update() {
    let mut test = host();
    let cfg = batch(
        Some(tear_mbt_core::ScheduleStrategy::random()),
        Some("lost-update"),
    );
    let rep = test.run(&cfg);
    let fail = rep.failure.expect("random schedules find the race");
    assert!(
        matches!(&fail.kind, GuidedFailureKind::Assert { phase, .. } if phase == "check"),
        "{:?}",
        fail.kind
    );
    assert_eq!(fail.steps.len(), 2, "{:?}", fail.steps);
    assert_eq!(deviations(&fail.replay_token), 1);
    eprintln!("witness: {}", fail.origin.operator);

    let again = test
        .replay(&cfg, &fail.replay_token, true)
        .expect("token decodes");
    let replayed = again.report.failure.expect("the token reproduces the race");
    assert_eq!(replayed.origin, fail.origin);
    assert_eq!(again.identical, Some(true), "every request answered alike");
}

#[test]
fn pct_finds_the_lost_update_and_the_fixed_wallet_passes() {
    let mut test = host();
    let rep = test.run(&batch(
        Some(tear_mbt_core::ScheduleStrategy::pct(2)),
        Some("lost-update"),
    ));
    assert!(rep.failure.is_some(), "pct finds the race");

    let mut fixed = host();
    for strategy in [
        tear_mbt_core::ScheduleStrategy::random(),
        tear_mbt_core::ScheduleStrategy::pct(2),
        tear_mbt_core::ScheduleStrategy::pct(3),
    ] {
        let rep = fixed.run(&batch(Some(strategy), None));
        assert!(
            rep.is_ok(),
            "fixed wallet: {:?}",
            rep.failure.map(|f| f.kind)
        );
    }
}
