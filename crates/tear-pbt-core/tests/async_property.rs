//! `property_async` with `NoEnv`: the core counterpart an embedded engine drives itself.

use std::future::Future;
use std::pin::Pin;
use std::task::{Context, Poll, Waker};

use tear_pbt_core::{gen, property, property_async, PropCx, ReportStatus};

/// Polls a self-waking future to completion: the engine's futures never wait on a reactor.
fn block_on<F: Future>(fut: F) -> F::Output {
    let mut fut = std::pin::pin!(fut);
    let mut cx = Context::from_waker(Waker::noop());
    loop {
        if let Poll::Ready(value) = fut.as_mut().poll(&mut cx) {
            return value;
        }
        std::thread::yield_now();
    }
}

/// Returns Pending once (waking itself), then Ready.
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

#[test]
fn no_env_runs_an_async_body_and_keeps_what_it_collects() {
    let report = block_on(
        property_async(gen::u8_range(0..=9), |mut cx, n| async move {
            cx.collect(if n == 0 { "zero" } else { "nonzero" });
            assert!(YieldOnce(false).await);
        })
        .id("no-env-async")
        .seed(4)
        .runs(20)
        .check_async(),
    );
    assert_eq!(report.status, ReportStatus::Passed);
    assert_eq!(report.runs, 20);
    let hits: usize = report.statistics.iter().map(|entry| entry.runs).sum();
    assert_eq!(hits, 20, "the async body's collect calls reach the report");
}

#[test]
fn no_env_reports_the_same_failure_as_the_sync_property() {
    let body = |cx: &mut PropCx<'_>, v: i32| {
        cx.collect("value");
        assert!(v < 10, "v={v}");
    };
    let sync = property(gen::i32_range(0..=100), body)
        .id("no-env-sync")
        .seed(9)
        .runs(50)
        .run()
        .expect_err("the planted failure must fail");
    let an_async = block_on(
        property_async(gen::i32_range(0..=100), |mut cx, v| async move {
            cx.collect("value");
            assert!(YieldOnce(false).await);
            assert!(v < 10, "v={v}");
        })
        .id("no-env-async-failure")
        .seed(9)
        .runs(50)
        .run_async(),
    )
    .expect_err("the planted failure must fail");

    assert_eq!(an_async.master_seed, sync.master_seed);
    assert_eq!(an_async.token, sync.token, "same minimal tape");
    assert_eq!(
        an_async.minimal_counterexample, sync.minimal_counterexample,
        "same minimal counterexample"
    );
}
