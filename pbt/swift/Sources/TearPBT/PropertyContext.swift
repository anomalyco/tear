import Foundation

/// Explicit failure thrown by cx.fail / cx.assert inside a property body.
public struct PropertyAssertionError: Error, Sendable, Equatable, CustomStringConvertible {
    public let message: String
    public let origin: FailureOrigin

    public init(
        _ message: String = "assertion failed",
        property: String = "default",
        operatorPath: String = "assertion",
        verdict: String = "assertionFailed"
    ) {
        self.message = message
        self.origin = FailureOrigin(property: property, operatorPath: operatorPath, verdict: verdict)
    }

    public var description: String { message }
}

/// Per-trial execution context passed to checkProperty closures and accessible via @TaskLocal PBT (§5.3, §5.4, §8.3).
/// Child tasks of an async property may call it concurrently: its records are behind a lock.
public final class PropertyContext: @unchecked Sendable {
    private let lock = NSLock()
    private var _events: [(String, String)] = []
    private var _targets: [(String, Double)] = []

    /// `collect` calls, as `(category, tag)`, for tear-pbt-core to keep or drop.
    internal var events: [(String, String)] { lock.withLock { _events } }
    /// `target` calls, as `(label, score)`.
    internal var targets: [(String, Double)] { lock.withLock { _targets } }

    public init() {}

    /// Snapshot of per-label maximum target scores recorded during this trial (§5.4).
    public var recordedTargetScores: [String: Double] {
        var best: [String: Double] = [:]
        for (label, score) in targets {
            let norm = score == 0.0 ? 0.0 : score
            if let cur = best[label], cur >= norm { continue }
            best[label] = norm
        }
        return best
    }

    /// Aborts the current trial as Invalid (FilterRejected) when condition is false (§5.3).
    public func assume(_ condition: Bool, _ message: String = "assume(false)") throws {
        if !condition {
            throw ChoiceError.filterRejected(message)
        }
    }

    /// Records a maximization score for Phase 4 guided hill-climbing (§5.4).
    public func target(_ score: Double, label: String = "default") throws {
        if !score.isFinite {
            throw PropertyUsageError.invalidTargetScore(score)
        }
        lock.withLock { _targets.append((label, score)) }
    }

    /// Records a categorical tag for §8.3 distribution statistics.
    public func collect(_ tag: String, category: String = "events") {
        lock.withLock { _events.append((category, tag)) }
    }

    /// Fails the trial with a structured PropertyAssertionError when condition is false.
    public func assert(
        _ condition: Bool,
        _ message: @autoclosure () -> String = "property assertion failed",
        property: String = "default",
        operatorPath: String = "assertion"
    ) throws {
        if !condition {
            throw PropertyAssertionError(message(), property: property, operatorPath: operatorPath)
        }
    }

    /// Unconditionally fails the current trial.
    public func fail(
        _ message: String = "property failed",
        property: String = "default",
        operatorPath: String = "assertion"
    ) throws -> Never {
        throw PropertyAssertionError(message, property: property, operatorPath: operatorPath)
    }
}

/// Ambient TaskLocal accessors matching API.md §1 (PBT.target, PBT.collect, assume).
public enum PBT {
    @TaskLocal internal static var currentContext: PropertyContext?

    public static func assume(_ condition: Bool, _ message: String = "assume(false)") throws {
        if let cx = currentContext {
            try cx.assume(condition, message)
        } else if !condition {
            throw ChoiceError.filterRejected(message)
        }
    }

    public static func target(_ score: Double, label: String = "default") throws {
        if !score.isFinite {
            throw PropertyUsageError.invalidTargetScore(score)
        }
        try currentContext?.target(score, label: label)
    }

    public static func collect(_ tag: String, category: String = "events") {
        currentContext?.collect(tag, category: category)
    }

    public static func assert(
        _ condition: Bool,
        _ message: @autoclosure () -> String = "property assertion failed"
    ) throws {
        if !condition {
            throw PropertyAssertionError(message())
        }
    }
}

/// Top-level precondition filter per API.md §1: try assume(cond).
public func assume(_ condition: Bool, _ message: String = "assume(false)") throws {
    try PBT.assume(condition, message)
}
