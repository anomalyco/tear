//! An exploring batch run a trial at a time on hosts of their own, out of order and ahead of
//! the trials before them, reports exactly what `explore_system` does.

#[path = "support/chat.rs"]
mod chat;

use chat::{Chat, RESPONSE_CLOBBERS_SSE};
use std::sync::atomic::{AtomicUsize, Ordering};
use std::sync::Arc;
use tear_mbt_core::guided::StopCallback;
use tear_mbt_core::schedule::ScheduleSpec;
use tear_mbt_core::system::{
    drive_system, explore_system, explore_system_trial, finish_system_batch, BatchPoints,
    SystemBatch, SystemRunConfig,
};
use tear_mbt_core::SystemReport;

fn config(bug: Option<&str>, runs: usize, seed: u64, schedule: &str) -> SystemRunConfig<'static> {
    SystemRunConfig {
        runs,
        seed,
        max_steps: 8,
        schedule: ScheduleSpec::parse(schedule).unwrap(),
        bug: bug.map(str::to_owned),
        test_id: "chat".to_owned(),
        ..SystemRunConfig::default()
    }
}

/// The batch run `ahead` trials at a time, each trial first from the points known when it
/// starts, then again from the right ones if the batch won't take it.
fn in_waves(
    bug: Option<&str>,
    holds: bool,
    rc: &SystemRunConfig<'_>,
    ahead: usize,
) -> (SystemReport, usize) {
    let sys = chat::system();
    let mut batch = SystemBatch::new(rc);
    let mut ran = 0;
    while let Some(next) = batch.next_run() {
        let points: BatchPoints = batch.points();
        let wave: Vec<_> = (next..(next + ahead).min(batch.runs()))
            .rev()
            .map(|run| {
                ran += 1;
                drive_system(
                    explore_system_trial(&sys, rc, run, points.clone()),
                    &mut Chat::new(bug, holds),
                )
            })
            .collect();
        for t in wave.into_iter().rev() {
            if batch.next_run() != Some(t.run()) {
                break;
            }
            let t = if batch.takes(&t) {
                t
            } else {
                ran += 1;
                drive_system(
                    explore_system_trial(&sys, rc, t.run(), batch.points()),
                    &mut Chat::new(bug, holds),
                )
            };
            assert!(batch.takes(&t));
            batch.commit(t);
        }
    }
    let report = drive_system(
        finish_system_batch(&sys, rc, &batch),
        &mut Chat::new(bug, holds),
    );
    (report, ran)
}

fn failure_summary(r: &SystemReport) -> Vec<(usize, String, String, String, usize)> {
    r.failures
        .iter()
        .map(|f| {
            (
                f.run_index,
                f.origin.operator.clone(),
                f.replay_token.clone(),
                f.unshrunk_token.clone(),
                f.shrink_trials,
            )
        })
        .collect()
}

fn same(a: &SystemReport, b: &SystemReport) {
    assert_eq!(a.runs_executed, b.runs_executed);
    assert_eq!(a.total_steps, b.total_steps);
    assert_eq!(a.total_turns, b.total_turns);
    assert_eq!(a.masked, b.masked);
    assert_eq!(a.last_token, b.last_token);
    assert_eq!(a.failed_runs, b.failed_runs);
    assert_eq!(a.occurrences, b.occurrences);
    assert_eq!(failure_summary(a), failure_summary(b));
    assert_eq!(a.actions, b.actions);
    assert_eq!(a.actions_dropped, b.actions_dropped);
}

#[test]
fn a_batch_run_ahead_in_waves_reports_what_one_trial_after_another_does() {
    for schedule in ["pct", "random", "default"] {
        for (bug, runs) in [(None, 10), (Some(RESPONSE_CLOBBERS_SSE), 40)] {
            let rc = config(bug, runs, 1, schedule);
            let one = drive_system(
                explore_system(&chat::system(), &rc),
                &mut Chat::new(bug, false),
            );
            for ahead in [2, 4] {
                let (waves, ran) = in_waves(bug, false, &rc, ahead);
                same(&one, &waves);
                assert!(ran >= waves.runs_executed, "{schedule} {bug:?}: {ran}");
            }
            if bug.is_some() && schedule == "pct" {
                assert!(one.failure.is_some(), "pct finds the race");
            }
        }
    }
}

#[test]
fn a_stop_callback_ends_the_batch_before_its_last_trial() {
    let checks = Arc::new(AtomicUsize::new(0));
    let stop = StopCallback::new({
        let checks = Arc::clone(&checks);
        move || checks.fetch_add(1, Ordering::Relaxed) >= 2
    });
    let rc = SystemRunConfig {
        runs: 20,
        should_stop: Some(stop),
        ..config(None, 20, 1, "default")
    };
    let report = drive_system(
        explore_system(&chat::system(), &rc),
        &mut Chat::new(None, false),
    );
    assert_eq!(report.runs_executed, 2);
    assert!(report.stopped_early, "{:?}", report.failure);
    assert!(report.failure.is_none());
    let reference = drive_system(
        explore_system(&chat::system(), &config(None, 2, 1, "default")),
        &mut Chat::new(None, false),
    );
    assert_eq!(report.last_token, reference.last_token);
}

/// Non-PCT strategies carry no choice-point estimates, so every trial run ahead is taken; a
/// PCT batch may run one again when the points it started from differ, but reports the same.
#[test]
fn non_pct_strategies_carry_no_choice_points_and_pct_still_agrees() {
    for schedule in ["random", "runtime=random", "default"] {
        let rc = config(None, 8, 1, schedule);
        let (waves, ran) = in_waves(None, false, &rc, 4);
        assert_eq!(waves.runs_executed, 8);
        assert_eq!(ran, 8, "{schedule}: trials run again");
        let sys = chat::system();
        let mut batch = SystemBatch::new(&rc);
        while let Some(run) = batch.next_run() {
            let t = drive_system(
                explore_system_trial(&sys, &rc, run, batch.points()),
                &mut Chat::new(None, false),
            );
            batch.commit(t);
        }
        assert_eq!(batch.points(), BatchPoints::default(), "{schedule}");
    }

    let rc = config(None, 8, 1, "pct");
    let one = drive_system(
        explore_system(&chat::system(), &rc),
        &mut Chat::new(None, false),
    );
    let (waves, ran) = in_waves(None, false, &rc, 4);
    same(&one, &waves);
    assert!(ran >= waves.runs_executed);
}
/// Finishing a batch that still has a trial to take is a mistake of the caller's.
#[test]
#[should_panic(expected = "the batch still has trial Some(0) to take")]
fn a_batch_is_finished_only_once_every_trial_is_taken() {
    let rc = config(None, 3, 1, "pct");
    let sys = chat::system();
    let batch = SystemBatch::new(&rc);
    let _ = finish_system_batch(&sys, &rc, &batch);
}
