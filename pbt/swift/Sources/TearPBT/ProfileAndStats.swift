import Foundation

/// Execution profile controlling trial counts, shrink budgets, and slow-case thresholds (§5.2).
public struct Profile: Sendable, Equatable {
    public var name: String
    public var maxRuns: Int
    public var targetSteps: Int
    public var maxShrinkTrials: Int
    public var maxShrinkStalls: Int
    public var slowCaseMs: Int?
    /// How long Phase 3 may take in all before `TooSlow` (§5.2, §8.2); `nil`: no limit.
    public var totalGenerationTimeoutMs: Int?

    public init(
        name: String = "custom",
        maxRuns: Int = 100,
        targetSteps: Int = 50,
        maxShrinkTrials: Int = 1_000,
        maxShrinkStalls: Int = 200,
        slowCaseMs: Int? = 2_000,
        totalGenerationTimeoutMs: Int? = nil
    ) {
        self.name = name
        self.maxRuns = maxRuns
        self.targetSteps = targetSteps
        self.maxShrinkTrials = maxShrinkTrials
        self.maxShrinkStalls = maxShrinkStalls
        self.slowCaseMs = slowCaseMs
        self.totalGenerationTimeoutMs = totalGenerationTimeoutMs
    }

    /// Built-in default PR profile for plain properties (§5.2).
    public static let pr = Profile(
        name: "pr",
        maxRuns: 100,
        targetSteps: 50,
        maxShrinkTrials: 1_000,
        maxShrinkStalls: 200,
        slowCaseMs: 2_000,
        totalGenerationTimeoutMs: 30_000
    )

    /// Built-in nightly profile for plain properties (§5.2).
    public static let nightly = Profile(
        name: "nightly",
        maxRuns: 1_000,
        targetSteps: 250,
        maxShrinkTrials: 5_000,
        maxShrinkStalls: 500,
        slowCaseMs: 10_000
    )

    /// Built-in replay-only profile (§5.2).
    public static let replay = Profile(
        name: "replay",
        maxRuns: 1,
        targetSteps: 0,
        maxShrinkTrials: 0,
        maxShrinkStalls: 0,
        slowCaseMs: nil
    )

    public static func named(_ name: String) -> Profile? {
        switch name {
        case "pr": return .pr
        case "nightly": return .nightly
        case "replay": return .replay
        default: return nil
        }
    }
}

/// Suppressible health check codes (§8.2).
public enum SuppressibleHealthCheck: String, Sendable, Equatable, Hashable {
    case filterTooMuch = "FilterTooMuch"
    case dataTooLarge = "DataTooLarge"
    case tooSlow = "TooSlow"
}

/// All health check codes including non-suppressible checks (§8.2).
public enum HealthCheckKind: String, Sendable, Equatable, Hashable {
    case filterTooMuch = "FilterTooMuch"
    case dataTooLarge = "DataTooLarge"
    case tooSlow = "TooSlow"
    case flakyFailure = "FlakyFailure"
    case unexpectedPass = "UnexpectedPass"
    case insufficientCoverage = "InsufficientCoverage"
}

/// Misuse error (e.g., NaN or -Infinity passed to target) (§5.4).
public enum PropertyUsageError: Error, Sendable, Equatable, CustomStringConvertible {
    case invalidTargetScore(Double)

    public var description: String {
        switch self {
        case .invalidTargetScore(let s):
            return "target(score:) requires a finite score (got \(s))"
        }
    }
}
