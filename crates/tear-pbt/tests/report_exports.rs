//! `PropertyReport` is a prelude export, and every usage failure carries one (§12.4).

use tear_pbt::prelude::PropertyReport as PreludeReport;
use tear_pbt::{gen, property, FailureReport, PropertyReport, ReportStatus};

#[test]
fn the_property_report_is_a_prelude_export() {
    let report: PropertyReport = property(gen::constant(0i64), |_cx, v: i64| assert_eq!(v, 0))
        .failure_dir("none")
        .check();
    let prelude: PreludeReport = report;
    assert_eq!(prelude.status, ReportStatus::Passed);
}

#[test]
fn usage_failures_carry_a_property_report() {
    let failure: Box<FailureReport> = property(gen::constant(0i64), |cx, _v: i64| {
        cx.target(f64::NAN, "bad");
    })
    .failure_dir("none")
    .run()
    .expect_err("a non-finite target score is a usage failure");
    let report = failure
        .property_report
        .expect("usage failures carry the run's report");
    assert_eq!(report.status, ReportStatus::Failed);
    assert_eq!(report.failure.unwrap().verdict, "UsageError");
}
