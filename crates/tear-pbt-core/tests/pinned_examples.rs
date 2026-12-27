use tear_pbt_core::{gen, property};

#[test]
fn assume_rejecting_an_xfail_example_fails_the_run() {
    let err = property(gen::u8_range(0..=5), |cx, n| cx.assume(n < 100))
        .example(101)
        .xfail_example(100)
        .runs(1)
        .run()
        .expect_err("the xfail example must reach the check");
    assert_eq!(err.outcome_label, "UsageError");
    assert_eq!(err.message, "assume rejected example #2 (xfail)");
    assert_eq!(err.minimal_counterexample.as_deref(), Some("100"));
    let report = err.property_report.unwrap();
    assert_eq!((report.runs, report.rejected), (0, 0));
}
