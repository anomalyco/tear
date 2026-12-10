//! The report a plain property run returns (§12.4).

use crate::runner::coverage::CoverageResult;

/// Whether the run passed (§12.4).
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum ReportStatus {
    Passed,
    Failed,
}

/// One `collect` / `gen::label` tag's batch totals (§8.3).
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct StatisticsEntry {
    pub category: String,
    pub tag: String,
    /// Valid runs in which the tag appeared.
    pub runs: usize,
    /// Total occurrences across valid runs.
    pub hits: usize,
}

/// The best `target(score, label)` score seen for one label (§5.4).
#[derive(Clone, Debug, PartialEq)]
pub struct TargetBest {
    pub label: String,
    pub score: f64,
}

/// What failed, when the status is `Failed`.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct FailureSummary {
    /// The report's verdict: `AssertionFailed`, `FilterTooMuch`, `InsufficientCoverage`, ...
    pub verdict: String,
    pub message: String,
    /// The minimal counterexample as printed (`{:?}`), if there is one.
    pub counterexample: Option<String>,
    /// `tpbt1_` replay token of the minimal counterexample, if there is one.
    pub token: Option<String>,
}

/// What a plain property run did (§12.4). `Property::run` returns it on a pass; on a failure it is
/// `FailureReport::property_report`.
#[derive(Clone, Debug, PartialEq)]
pub struct PropertyReport {
    pub status: ReportStatus,
    /// Master seed of the run (the token's seed when replaying).
    pub seed: u64,
    /// Valid Phase 3 runs.
    pub runs: usize,
    /// Phase 3 attempts rejected by `assume` or filters.
    pub rejected: usize,
    pub statistics: Vec<StatisticsEntry>,
    pub targets: Vec<TargetBest>,
    /// Each declared `cover` requirement and how it was met, in declaration order (§8.4).
    pub coverage: Vec<CoverageResult>,
    /// Declared coverage labels that no valid run hit.
    pub never_hit: Vec<String>,
    pub failure: Option<FailureSummary>,
}
