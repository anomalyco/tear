//! A draw that records more spans than `MAX_TAPE_SPANS` aborts as `DataTooLarge` instead of
//! panicking when its tape is encoded, including a draw that crosses the cap on its last span.

use std::sync::atomic::{AtomicUsize, Ordering};
use std::sync::Arc;
use tear_pbt_core::{gen, property, regenerate, sample, HealthCheck, SampleError};

fn over_span_gen() -> tear_pbt_core::Gen<Vec<(u32, u32)>> {
    gen::vec(gen::tuple((gen::constant(0), gen::constant(0))), 40_000)
}

#[test]
fn sample_past_the_span_cap_is_data_too_large_not_a_panic() {
    assert_eq!(
        sample(&over_span_gen(), 1, 1).unwrap_err(),
        SampleError::DataTooLarge
    );
}

#[test]
fn sample_at_the_span_cap_still_works() {
    // Arg + Collection + 2 spans per element: 32,767 elements is exactly 65,536 spans.
    let g = gen::vec(gen::tuple((gen::constant(0), gen::constant(0))), 32_767);
    let drawn = sample(&g, 1, 1).expect("at the cap still samples");
    assert_eq!(drawn[0].value.len(), 32_767);
}

#[test]
fn a_failing_property_past_the_span_cap_reports_data_too_large() {
    let err = property(over_span_gen(), |_cx, xs| {
        assert!(xs.is_empty(), "the body must not run for an over-cap draw");
    })
    .seed(1)
    .runs(1)
    .run()
    .expect_err("an over-span draw must not run the body");
    assert_eq!(err.health_check, Some(HealthCheck::DataTooLarge));
}

#[test]
fn a_passing_property_past_the_span_cap_reports_data_too_large() {
    let err = property(over_span_gen(), |_cx, _xs| {})
        .seed(1)
        .runs(1)
        .run()
        .expect_err("an over-span draw must not silently pass");
    assert_eq!(err.health_check, Some(HealthCheck::DataTooLarge));
}

#[test]
fn a_draw_crossing_the_cap_on_its_last_span_is_data_too_large() {
    // The crossing span is the last operation of the draw: no atom follows it. This does not
    // isolate draw_arg, though: sample re-checks the overflow flag itself after draw_arg
    // returns, and the runner does the same. The regenerate test below is the one that
    // isolates draw_arg. The inner vector alone is exactly at the cap (32,767 elements),
    // and the trailing tuple adds the spans that cross it.
    let g = gen::tuple((
        gen::vec(gen::tuple((gen::constant(0), gen::constant(0))), 32_767),
        gen::constant(()),
    ));
    assert_eq!(sample(&g, 1, 1).unwrap_err(), SampleError::DataTooLarge);
}

#[test]
fn a_zero_atom_filter_stops_at_the_span_cap_and_reports_data_too_large() {
    // constant(0) draws no atoms, so only the span cap can stop the retry loop: 1 Arg + one Alt
    // per attempt. Overflow must win over the FilterRejected the exhausted loop would return,
    // and the loop must not keep opening spans or calling the predicate past the cap.
    let calls = Arc::new(AtomicUsize::new(0));
    let counted = Arc::clone(&calls);
    let never = gen::constant(0u32).filter_with_tries(70_000, move |_| {
        counted.fetch_add(1, Ordering::Relaxed);
        false
    });
    let err = property(never, |_cx, _v| {})
        .seed(1)
        .runs(1)
        .run()
        .expect_err("an over-span filter must report DataTooLarge, not FilterRejected");
    assert_eq!(err.health_check, Some(HealthCheck::DataTooLarge));
    // 1 Arg span, then an Alt per attempt: the 65,536th span (attempt 65,535) is the crossing
    // one, and its predicate is never called.
    assert_eq!(calls.load(Ordering::Relaxed), 65_535);
}

#[test]
fn regenerate_crossing_the_cap_on_its_last_span_is_data_too_large() {
    // The outer tuple adds spans but no atoms, so the replayed atoms still match the token
    // tape exactly. regenerate does not re-check the overflow flag itself, so only the
    // completion check in draw_arg can turn this into DataTooLarge; without that check
    // regenerate would return the value instead.
    let at_cap = gen::vec(gen::tuple((gen::constant(0), gen::constant(0))), 32_767);
    let token = sample(&at_cap, 1, 1).expect("at the cap still samples")[0]
        .token
        .clone();
    let wider = gen::tuple((
        gen::vec(gen::tuple((gen::constant(0), gen::constant(0))), 32_767),
        gen::constant(()),
    ));
    assert_eq!(
        regenerate(&wider, &token).unwrap_err(),
        SampleError::DataTooLarge
    );
}
