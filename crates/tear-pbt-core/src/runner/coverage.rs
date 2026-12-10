//! Coverage requirements: the sequential Wilson-score rule of §8.4.

use crate::stats::StatsCollector;

/// Two-sided normal quantile for a 10^-9 error rate (QuickCheck's `checkCoverage` certainty).
pub const COVERAGE_Z: f64 = 6.1094102;
/// A label counts as covered once its lower bound reaches this fraction of the requirement.
pub const COVERAGE_TOLERANCE: f64 = 0.9;
/// Extra valid runs per extension step while a requirement is undecided.
pub const COVERAGE_BATCH: usize = 100;
/// Extension stops at `max_runs * COVERAGE_CAP_FACTOR` valid runs.
pub const COVERAGE_CAP_FACTOR: usize = 100;

/// How one requirement stands (§8.4).
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum CoverageStatus {
    Met,
    Insufficient,
    Undecided,
}

impl CoverageStatus {
    pub const fn as_str(self) -> &'static str {
        match self {
            Self::Met => "met",
            Self::Insufficient => "insufficient",
            Self::Undecided => "undecided",
        }
    }
}

/// A declared requirement and how the run met it (§8.4, §12.4).
#[derive(Clone, Debug, PartialEq)]
pub struct CoverageResult {
    pub label: String,
    /// Required share of valid runs, in percent; `0` means "at least once".
    pub min_percent: f64,
    /// Valid runs in which the label appeared.
    pub runs: usize,
    /// `runs` as a percentage of all valid runs.
    pub percent: f64,
    pub status: CoverageStatus,
}

/// Wilson score bound for `k` of `n`; a negative `z` gives the lower bound.
pub fn wilson(k: usize, n: usize, z: f64) -> f64 {
    let nf = n as f64;
    let p = k as f64 / nf;
    (p + z * z / (2.0 * nf) + z * (p * (1.0 - p) / nf + z * z / (4.0 * nf * nf)).sqrt())
        / (1.0 + z * z / nf)
}

/// Decides one requirement after `runs` valid runs, `hits` of which carried the label (§8.4).
pub fn coverage_status(runs: usize, hits: usize, min_percent: f64) -> CoverageStatus {
    let q = min_percent / 100.0;
    if q == 0.0 {
        return if hits > 0 {
            CoverageStatus::Met
        } else {
            CoverageStatus::Undecided
        };
    }
    if wilson(hits, runs, -COVERAGE_Z) >= COVERAGE_TOLERANCE * q {
        CoverageStatus::Met
    } else if wilson(hits, runs, COVERAGE_Z) < q {
        CoverageStatus::Insufficient
    } else {
        CoverageStatus::Undecided
    }
}

pub(crate) fn evaluate_coverage(
    requirements: &[(String, f64)],
    valid_runs: usize,
    stats: &StatsCollector,
) -> Vec<CoverageResult> {
    requirements
        .iter()
        .map(|(label, min_percent)| {
            let runs = stats
                .categories()
                .get("events")
                .and_then(|tags| tags.get(label))
                .map_or(0, |s| s.runs_with_tag);
            CoverageResult {
                label: label.clone(),
                min_percent: *min_percent,
                runs,
                percent: if valid_runs > 0 {
                    runs as f64 / valid_runs as f64 * 100.0
                } else {
                    0.0
                },
                status: if valid_runs > 0 {
                    coverage_status(valid_runs, runs, *min_percent)
                } else {
                    CoverageStatus::Undecided
                },
            }
        })
        .collect()
}

/// True while extending Phase 3 could still change a verdict (§8.4).
pub(crate) fn coverage_needs_more_runs(results: &[CoverageResult]) -> bool {
    !results
        .iter()
        .any(|r| r.status == CoverageStatus::Insufficient)
        && results
            .iter()
            .any(|r| r.status == CoverageStatus::Undecided)
}

/// One line naming every unmet requirement, e.g. `rare in 2.0% of runs, needs 5% (insufficient)`.
pub(crate) fn format_coverage_failure(results: &[CoverageResult], valid_runs: usize) -> String {
    let unmet: Vec<String> = results
        .iter()
        .filter(|r| r.status != CoverageStatus::Met)
        .map(|r| {
            let why = if r.runs == 0 {
                "never hit"
            } else {
                r.status.as_str()
            };
            let need = if r.min_percent == 0.0 {
                "at least one".to_owned()
            } else {
                format!("{}%", r.min_percent)
            };
            format!(
                "{} in {:.1}% of runs, needs {need} ({why})",
                r.label, r.percent
            )
        })
        .collect();
    format!(
        "Coverage not met after {valid_runs} valid runs: {}",
        unmet.join("; ")
    )
}
