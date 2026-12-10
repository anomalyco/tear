import Foundation

/// What a plain property run did (§12.4): returned by `checkProperty`, and attached to its
/// `PropertyFailureError` as `propertyReport`.
public struct PropertyReport: Sendable, Equatable {
    public enum Status: String, Sendable, Equatable {
        case passed
        case failed
    }

    /// One `collect` / `Gen.label` tag's batch totals (§8.3).
    public struct StatisticsEntry: Sendable, Equatable {
        public let category: String
        public let tag: String
        /// Valid runs in which the tag appeared.
        public let runs: Int
        /// Total occurrences across valid runs.
        public let hits: Int
    }

    /// The best `target(score, label:)` score seen for one label (§5.4).
    public struct TargetBest: Sendable, Equatable {
        public let label: String
        public let score: Double
    }

    /// What failed, when `status` is `.failed`.
    public struct FailureSummary: Sendable, Equatable {
        /// The report's verdict: `AssertionFailed`, `FilterTooMuch`, `InsufficientCoverage`, ...
        public let verdict: String
        public let message: String
        /// The minimal counterexample as printed (`String(reflecting:)`), if there is one.
        public let counterexample: String?
        /// `tpbt1_` replay token of the minimal counterexample, if there is one.
        public let token: String?
    }

    public let status: Status
    /// Master seed of the run (the token's seed when replaying).
    public let seed: UInt64
    /// Valid Phase 3 runs.
    public let runs: Int
    /// Phase 3 attempts rejected by `assume` or filters.
    public let rejected: Int
    public let statistics: [StatisticsEntry]
    public let targets: [TargetBest]
    /// Each declared coverage requirement and how it was met, in declaration order (§8.4).
    public let coverage: [CoverageResult]
    /// Declared coverage labels that no valid run hit.
    public let neverHit: [String]
    public let failure: FailureSummary?
}
