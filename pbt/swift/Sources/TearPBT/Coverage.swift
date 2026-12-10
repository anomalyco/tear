import Foundation

/// Coverage requirements (§8.4). tear-pbt-core decides them; this is what a run reports.
public enum Coverage {
    public enum Status: String, Sendable, Equatable {
        case met
        case insufficient
        case undecided
    }
}

/// Require `label` (from `Gen.label` or `cx.collect`) in at least `minPercent`% of valid runs (§8.4);
/// `0` means "at least once".
public struct CoverageRequirement: Sendable, Equatable {
    public let label: String
    public let minPercent: Double

    public init(_ label: String, _ minPercent: Double) {
        precondition(minPercent.isFinite && (0...100).contains(minPercent), "cover() needs a percentage in [0, 100], got \(minPercent)")
        self.label = label
        self.minPercent = minPercent
    }
}

/// A declared requirement and how the run met it (§8.4, §12.4).
public struct CoverageResult: Sendable, Equatable {
    public let label: String
    public let minPercent: Double
    /// Valid runs in which the label appeared.
    public let runs: Int
    /// `runs` as a percentage of all valid runs.
    public let percent: Double
    public let status: Coverage.Status
}

extension PropertyConfig {
    /// Adds (or replaces) a coverage requirement (§8.4).
    public func cover(_ label: String, _ minPercent: Double) -> PropertyConfig {
        var copy = self
        let req = CoverageRequirement(label, minPercent)
        if let i = copy.coverage.firstIndex(where: { $0.label == label }) {
            copy.coverage[i] = req
        } else {
            copy.coverage.append(req)
        }
        return copy
    }
}
