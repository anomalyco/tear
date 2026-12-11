//! `property_async`: an async body gets the same draws, shrink and report as a sync one (§5.1,
//! §12.3).

use std::cell::{Cell, RefCell};
use std::future::Future;
use std::pin::Pin;
use std::task::{Context, Poll};

use tear_pbt::prelude::*;

/// Returns Pending once (waking itself), then Ready, so a body really suspends at its await.
struct YieldOnce(bool);

impl Future for YieldOnce {
    type Output = bool;

    fn poll(mut self: Pin<&mut Self>, cx: &mut Context<'_>) -> Poll<bool> {
        if self.0 {
            Poll::Ready(true)
        } else {
            self.0 = true;
            cx.waker().wake_by_ref();
            Poll::Pending
        }
    }
}

fn yield_once() -> YieldOnce {
    YieldOnce(false)
}

#[test]
fn every_trial_awaits_its_body_before_the_next_starts() {
    let trials = &Cell::new(0usize);
    let report = property_async(gen::u8_range(0..=255), |mut cx, n| async move {
        trials.set(trials.get() + 1);
        cx.collect(if n == 0 { "zero" } else { "nonzero" });
        assert!(yield_once().await, "the body must resume after its await");
    })
    .seed(7)
    .runs(25)
    .failure_dir("none")
    .check();

    assert_eq!(report.runs, 25);
    assert_eq!(trials.get(), 25, "every trial awaits its body once");
    let hits: usize = report.statistics.iter().map(|entry| entry.runs).sum();
    assert_eq!(hits, 25, "the async body's collect calls reach the report");
}

fn assert_send<T: Send>(_: &T) {}

#[test]
fn async_runs_are_send_when_their_parts_are() {
    // The futures property_async documents for a caller's own executor must reach
    // tokio::spawn and other multi-threaded executors when nothing they hold is !Send.
    let check = property_async(gen::u8_range(0..=9), |_cx, n| async move {
        assert!(n <= 9);
    })
    .seed(1)
    .runs(4)
    .failure_dir("none")
    .check_async();
    assert_send(&check);
    assert_eq!(tear_pbt::block_on(check).runs, 4);

    let run = property_async(gen::u8_range(0..=9), |_cx, n| async move {
        assert!(n <= 9);
    })
    .seed(2)
    .runs(4)
    .failure_dir("none")
    .run_async();
    assert_send(&run);
    assert_eq!(
        tear_pbt::block_on(run).expect("the property passes").runs,
        4
    );
}

#[test]
fn blocking_check_and_run_work_in_any_environment() {
    // BlockOnAsyncProperty is generic over the environment, so a property moved with
    // in_env::<NoEnv>() still has blocking check() and run().
    let report = property_async(gen::u8_range(0..=9), |_cx, n| async move {
        assert!(n <= 9);
    })
    .seed(4)
    .runs(5)
    .in_env::<tear_pbt::NoEnv>()
    .check();
    assert_eq!(report.runs, 5);

    let failure = property_async(gen::i32_range(0..=100), |_cx, v| async move {
        prop_assert!(v < 10);
    })
    .seed(3)
    .runs(50)
    .in_env::<tear_pbt::NoEnv>()
    .run()
    .expect_err("the planted failure must fail");
    assert_eq!(failure.minimal_counterexample.as_deref(), Some("10"));

    // The trait also brings the &mut dyn RunEnv forms, whatever the property's own E.
    let in_env = property_async(gen::constant(1u8), |_cx, _| async move {})
        .seed(1)
        .runs(1)
        .check_in(&mut tear_pbt::NoEnv);
    assert_eq!(in_env.runs, 1);
}

#[test]
fn check_async_and_run_async_await_the_run() {
    let report = tear_pbt::block_on(
        property_async(gen::u8_range(0..=10), |_cx, n| async move {
            assert!(n <= 10);
        })
        .seed(3)
        .runs(12)
        .failure_dir("none")
        .check_async(),
    );
    assert_eq!(report.runs, 12);

    let failure = tear_pbt::block_on(
        property_async(gen::i32_range(0..=100), |_cx, v| async move {
            let _ = yield_once().await;
            prop_assert!(v < 10, "v={v}");
        })
        .seed(3)
        .runs(50)
        .failure_dir("none")
        .run_async(),
    )
    .expect_err("the planted failure must fail");
    assert_eq!(failure.minimal_counterexample.as_deref(), Some("10"));
    assert!(failure.message.contains("v=10"), "{}", failure.message);
}

#[test]
fn sync_work_before_the_async_block_is_also_a_trial_verdict() {
    // `check_fn(cx, val)` runs before the future it returns exists: `assume!`, `prop_assert!`,
    // `cx.filter`, `cx.target` usage errors and plain panics there must still be verdicts, even
    // in `run()`, which never panics.
    let rejected = property_async(gen::bool(), |_cx, ok| {
        assume!(ok);
        async move {}
    })
    .seed(5)
    .runs(20)
    .failure_dir("none")
    .check();
    assert!(rejected.rejected > 0, "assume!(false) rejects a trial");
    assert_eq!(rejected.runs, 20, "rejections don't count as valid runs");

    let filtered = property_async(gen::bool(), |cx, ok| {
        cx.filter(ok);
        async move {}
    })
    .seed(5)
    .runs(20)
    .failure_dir("none")
    .check();
    assert!(filtered.rejected > 0, "cx.filter(false) rejects a trial");
    assert_eq!(filtered.runs, 20, "filter rejections don't count either");

    let failed = property_async(gen::i32_range(0..=100), |_cx, v| {
        prop_assert!(v < 10, "v={v}");
        async move {}
    })
    .seed(3)
    .runs(50)
    .failure_dir("none")
    .run()
    .expect_err("the planted failure must fail");
    assert_eq!(failed.outcome_label, "AssertionFailed");
    assert_eq!(failed.minimal_counterexample.as_deref(), Some("10"));
    assert!(failed.message.contains("v=10"), "{}", failed.message);

    let usage = property_async(gen::constant(1u8), |mut cx, _| {
        cx.target(f64::NAN, "score");
        async move {}
    })
    .seed(1)
    .runs(1)
    .failure_dir("none")
    .run()
    .expect_err("target(NaN) is a usage error");
    assert_eq!(usage.outcome_label, "UsageError");

    let panicked = property_async(gen::constant(1u8), |_cx, _| {
        assert_eq!(1, 2, "plain panic before the async block");
        async move {}
    })
    .seed(1)
    .runs(1)
    .failure_dir("none")
    .run()
    .expect_err("a panic is a failure");
    assert_eq!(panicked.outcome_label, "AssertionFailed");
    assert!(
        panicked
            .message
            .contains("plain panic before the async block"),
        "{}",
        panicked.message
    );
}

#[test]
fn assume_and_panics_in_an_async_body_are_trial_verdicts() {
    let rejected = property_async(gen::bool(), |_cx, ok| async move {
        let _ = yield_once().await;
        assume!(ok);
    })
    .seed(5)
    .runs(20)
    .failure_dir("none")
    .check();
    assert!(rejected.rejected > 0, "assume!(false) rejects a trial");
    assert_eq!(rejected.runs, 20, "rejections don't count as valid runs");

    let panic = property_async(gen::constant(1u8), |_cx, _| async move {
        let _ = yield_once().await;
        assert_eq!(1, 2, "plain assert after an await");
    })
    .seed(5)
    .runs(1)
    .failure_dir("none")
    .run()
    .expect_err("a panic is a failure");
    assert_eq!(panic.outcome_label, "AssertionFailed");
    assert!(
        panic.message.contains("plain assert after an await"),
        "{}",
        panic.message
    );
}

#[test]
fn pinned_examples_and_coverage_apply_to_async_properties() {
    let seen = &RefCell::new(Vec::new());
    let report = property_async(gen::u8_range(0..=9), |_cx, n| async move {
        seen.borrow_mut().push(n);
    })
    .seed(11)
    .runs(5)
    .example(42)
    .cover("seen", 100.0)
    .failure_dir("none")
    .run()
    .expect_err("no collect under the covered label");
    assert_eq!(
        report.outcome_label, "InsufficientCoverage",
        "cover() applies to an async property"
    );
    assert_eq!(
        seen.borrow().first().copied(),
        Some(42),
        "the pinned example runs first, without a draw"
    );
}

#[test]
fn targets_from_an_async_body_reach_the_guided_search() {
    let report = property_async(gen::u8_range(0..=9), |mut cx, n| async move {
        cx.target(f64::from(n), "n");
    })
    .seed(13)
    .runs(10)
    .target_steps(20)
    .failure_dir("none")
    .check();
    let best = report
        .targets
        .iter()
        .find(|entry| entry.label == "n")
        .expect("the async body's target label");
    assert_eq!(best.score, 9.0, "Phase 4 climbs to the largest value");
}

fn xs() -> Gen<Vec<u16>> {
    gen::vec(gen::u16_range(0..=20), 0..=5)
}

fn collect_len(cx: &mut PropCx<'_>, xs: &[u16]) {
    cx.collect(if xs.is_empty() { "empty" } else { "non-empty" });
}

/// The same property, once with a sync body and once with an async one that awaits before it
/// asserts, both on ~seed~: whatever it takes for the sum to exceed ~limit~.
fn both_bodies(
    seed: u64,
    limit: u32,
) -> (
    Result<PropertyReport, Box<FailureReport>>,
    Result<PropertyReport, Box<FailureReport>>,
) {
    let over = move |xs: &[u16]| xs.iter().map(|&x| u32::from(x)).sum::<u32>() > limit;
    let sync = property(xs(), move |cx, xs| {
        collect_len(cx, &xs);
        prop_assert!(!over(&xs), "sum over {limit}: {xs:?}");
    })
    .id("async-equivalence-sync")
    .seed(seed)
    .runs(40)
    .failure_dir("none")
    .run();
    let an_async = tear_pbt::block_on(
        property_async(xs(), move |mut cx, xs| async move {
            collect_len(&mut cx, &xs);
            let _ = yield_once().await;
            prop_assert!(!over(&xs), "sum over {limit}: {xs:?}");
        })
        .id("async-equivalence-async")
        .seed(seed)
        .runs(40)
        .failure_dir("none")
        .run_async(),
    );
    (sync, an_async)
}

/// The guard property: for any seed, an async body that awaits before asserting finds the same
/// failure — same minimal counterexample, token, seed and statistics — as the sync one, and the
/// same pass the rest of the time.
#[test]
fn async_body_reports_the_same_failure_as_the_sync_body_for_any_seed() {
    property(gen::u64_range(0..=u64::MAX), |cx, seed| {
        cx.collect("seed");
        // A rule 40 draws almost always break, so the failure path is really compared, and one
        // nothing can break, for the passing reports.
        let failing = both_bodies(seed, 30);
        prop_assert!(
            failing.0.is_err() && failing.1.is_err(),
            "the comparison must see a failure (seed {seed})"
        );
        let passing = both_bodies(seed, 10_000);
        for (sync, an_async) in [failing, passing] {
            match (sync, an_async) {
                (Ok(sync), Ok(an_async)) => {
                    prop_assert_eq!(an_async.runs, sync.runs, "passing runs (seed {seed})");
                    prop_assert_eq!(an_async.seed, sync.seed, "passing seed");
                    prop_assert_eq!(
                        an_async.statistics.clone(),
                        sync.statistics.clone(),
                        "passing statistics (seed {seed})"
                    );
                }
                (Err(sync), Err(an_async)) => {
                    prop_assert_eq!(
                        an_async.master_seed,
                        sync.master_seed,
                        "master seed (seed {seed})"
                    );
                    // The tokens carry each property's own identity, so compare the tape they
                    // encode rather than the token strings (§7.1.1).
                    let sync_tape = tear_pbt::decode_token(sync.token.as_deref().unwrap())
                        .unwrap()
                        .tape;
                    let async_tape = tear_pbt::decode_token(an_async.token.as_deref().unwrap())
                        .unwrap()
                        .tape;
                    prop_assert_eq!(async_tape, sync_tape, "minimal tape (seed {seed})");
                    prop_assert_eq!(
                        an_async.minimal_counterexample.clone(),
                        sync.minimal_counterexample.clone(),
                        "minimal counterexample (seed {seed})"
                    );
                    prop_assert_eq!(
                        an_async.shrink_trials,
                        sync.shrink_trials,
                        "shrink trials (seed {seed})"
                    );
                    let stats = |report: &FailureReport| {
                        report
                            .property_report
                            .as_ref()
                            .map(|report| report.statistics.clone())
                    };
                    prop_assert_eq!(
                        stats(&an_async),
                        stats(&sync),
                        "failure statistics (seed {seed})"
                    );
                }
                _ => prop_assert!(
                    false,
                    "one body failed where the other passed (seed {seed})"
                ),
            }
        }
    })
    .seed(20261207)
    .runs(6)
    .failure_dir("none")
    .check();
}
