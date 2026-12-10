//! The property report and its parts are exported at `tear_pbt_core`'s root (§12.4).

use tear_pbt_core::{
    gen, property, CoverageResult, CoverageStatus, FailureSummary, PropertyReport, ReportStatus,
    StatisticsEntry, TargetBest,
};

#[test]
fn report_types_are_root_exports() {
    let report: PropertyReport = property(gen::constant(1i64), |_cx, v: i64| {
        assert!(v > 0);
    })
    .failure_dir("none")
    .check();

    let status: ReportStatus = report.status;
    let statistics: &[StatisticsEntry] = &report.statistics;
    let targets: &[TargetBest] = &report.targets;
    let failure: Option<&FailureSummary> = report.failure.as_ref();
    let coverage: &[CoverageResult] = &report.coverage;
    let coverage_status: CoverageStatus = CoverageStatus::Met;

    assert_eq!(status, ReportStatus::Passed);
    assert!(statistics.is_empty());
    assert!(targets.is_empty());
    assert!(failure.is_none());
    assert!(coverage.is_empty());
    assert_eq!(coverage_status.as_str(), "met");
}
