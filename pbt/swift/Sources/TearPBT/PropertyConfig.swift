import Foundation

/// Hook letting framework adapters (TearPBTSwiftTesting, TearPBTXCTest) record reports directly.
public typealias FailureReportSink = @Sendable (PropertyFailureReport) -> Void

/// Configuration errors raised for invalid PBT_* environment variables (§12.1).
public enum PropertyConfigurationError: Error, Sendable, Equatable, CustomStringConvertible {
    case unknownProfile(String)
    case invalidSeed(String)
    case invalidMaxValueChars(String)
    case invalidMaxRuns(String)
    case missingReplayToken
    case replayAlreadyClaimed(String)

    public var description: String {
        switch self {
        case .unknownProfile(let p):
            return "unknown PBT_PROFILE '\(p)' (expected 'pr', 'nightly', 'replay', or a registered custom profile)"
        case .invalidSeed(let s):
            return "invalid PBT_SEED '\(s)' (expected decimal u64 or 0x-prefixed hex u64)"
        case .invalidMaxRuns(let s):
            return "invalid PBT_MAX_RUNS '\(s)' (expected a positive decimal integer up to \(UInt32.max))"
        case .missingReplayToken:
            return "profile 'replay' requires PBT_REPLAY=tpbt2_... to be set"
        case .replayAlreadyClaimed(let message):
            return message
        case .invalidMaxValueChars(let s):
            return "invalid PBT_MAX_VALUE_CHARS '\(s)' (expected a non-negative decimal integer, 0 = no limit)"
        }
    }
}

/// Explicit deterministic regression example executed in Phase 1 before random exploration (§5.1, API.md §1).
public struct ExampleCase<Value>: Sendable where Value: Sendable {
    public let value: Value
    public let isExpectedFailure: Bool

    public init(value: Value, isExpectedFailure: Bool = false) {
        self.value = value
        self.isExpectedFailure = isExpectedFailure
    }

    /// Pinned example expected to pass (API.md: examples: [.case(x)]).
    public static func `case`(_ value: Value) -> ExampleCase<Value> {
        ExampleCase(value: value, isExpectedFailure: false)
    }

    /// Synonym for .case(value) avoiding keyword escaping when desired.
    public static func value(_ value: Value) -> ExampleCase<Value> {
        ExampleCase(value: value, isExpectedFailure: false)
    }

    /// Expected-failure guard: fails with UnexpectedPass if the example succeeds (§5.1, §8.2).
    public static func xfail(_ value: Value) -> ExampleCase<Value> {
        ExampleCase(value: value, isExpectedFailure: true)
    }
}

/// The property each PBT_REPLAY token has already replayed in this process (§7.5).
private let replayClaimsLock = NSLock()
nonisolated(unsafe) private var replayClaims: [String: String] = [:]

/// Claims a process-wide replay token for one property: a second, different property fails
/// instead of replaying a tape it may not own (§7.5).
func claimReplayToken(_ token: String, testId: String) throws {
    replayClaimsLock.lock()
    defer { replayClaimsLock.unlock() }
    if let first = replayClaims[token], first != testId {
        throw PropertyConfigurationError.replayAlreadyClaimed(
            "PBT_REPLAY: replay one property at a time; use -t/--filter: this token already replayed '\(first)', and this run tried '\(testId)'"
        )
    }
    replayClaims[token] = testId
}

/// For tests: forget every claim in this process.
func resetReplayClaims() {
    replayClaimsLock.lock()
    defer { replayClaimsLock.unlock() }
    replayClaims.removeAll()
}

/// Thread-safe registry for custom named profiles referenced via PBT_PROFILE (§5.2, §12.1).
public enum ProfileRegistry {
    private static let lock = NSLock()
    nonisolated(unsafe) private static var customProfiles: [String: Profile] = [:]

    public static func register(_ profile: Profile) {
        lock.lock()
        defer { lock.unlock() }
        customProfiles[profile.name] = profile
    }

    public static func lookup(_ name: String) -> Profile? {
        if let builtin = Profile.named(name) {
            return builtin
        }
        lock.lock()
        defer { lock.unlock() }
        return customProfiles[name]
    }
}

/// Ambient defaults injected by framework adapter traits such as TearPBTSwiftTesting's .tearProperty(...) (§12).
public struct AmbientTraitOverrides: Sendable {
    public let profile: Profile?
    public let seed: UInt64?
    public let maxRuns: Int?
    public let showStats: Bool
    public let testName: String?

    public init(
        profile: Profile? = nil,
        seed: UInt64? = nil,
        maxRuns: Int? = nil,
        showStats: Bool = false,
        testName: String? = nil
    ) {
        self.profile = profile
        self.seed = seed
        self.maxRuns = maxRuns
        self.showStats = showStats
        self.testName = testName
    }
}

extension PBT {
    @TaskLocal public static var ambientTraitOverrides: AmbientTraitOverrides?
}

/// Per-property options resolved with PBT_* environment overrides (§5.2, §12.1).
///
/// The budget options override the configured profile's values for this property alone;
/// `PBT_PROFILE` replaces that profile (and its budgets), and `PBT_MAX_RUNS` and
/// `PBT_MAX_VALUE_CHARS` still win over them.
public struct PropertyConfig: Sendable {
    public var testId: String?
    public var title: String?
    public var profile: Profile
    public var seed: UInt64?
    public var suppressHealthChecks: Set<SuppressibleHealthCheck>
    public var showStats: Bool
    public var replayCommand: String?
    /// Where failures are saved (§8.1.2); `"none"` turns saving off. A `PBT_FAILURE_DIR` in the
    /// environment still wins over it.
    public var failureDir: String?
    /// Replaces the process environment for this run's `PBT_*` lookups. Leave `nil` (the default)
    /// so the shell's variables still apply; a dictionary isolates the run from them.
    public var environment: [String: String]?
    public var failureSink: FailureReportSink?
    /// Run count for this property, over the profile's; `PBT_PROFILE` replaces the profile and
    /// `PBT_MAX_RUNS` the count (a replay still runs once).
    public var maxRuns: Int?
    public var targetSteps: Int?
    public var maxShrinkTrials: Int?
    public var maxShrinkStalls: Int?
    /// Slow-case threshold for this property: `nil` keeps the profile's, `.some(nil)` removes the limit.
    public var slowCaseMs: Int??
    /// Characters printed per counterexample value; `PBT_MAX_VALUE_CHARS` overrides it, and
    /// `defaultMaxValueChars` applies when neither is set.
    public var maxValueChars: Int?
    /// Coverage requirements (§8.4), in declaration order; see `cover(_:_:)`.
    public var coverage: [CoverageRequirement] = []

    public init(
        testId: String? = nil,
        title: String? = nil,
        profile: Profile = .pr,
        seed: UInt64? = nil,
        suppressHealthChecks: Set<SuppressibleHealthCheck> = [],
        showStats: Bool = false,
        replayCommand: String? = nil,
        failureDir: String? = nil,
        environment: [String: String]? = nil,
        failureSink: FailureReportSink? = nil,
        maxRuns: Int? = nil,
        targetSteps: Int? = nil,
        maxShrinkTrials: Int? = nil,
        maxShrinkStalls: Int? = nil,
        slowCaseMs: Int?? = nil,
        maxValueChars: Int? = nil
    ) {
        self.testId = testId
        self.title = title
        self.profile = profile
        self.seed = seed
        self.suppressHealthChecks = suppressHealthChecks
        self.showStats = showStats
        self.replayCommand = replayCommand
        self.failureDir = failureDir
        self.environment = environment
        self.failureSink = failureSink
        self.maxRuns = maxRuns
        self.targetSteps = targetSteps
        self.maxShrinkTrials = maxShrinkTrials
        self.maxShrinkStalls = maxShrinkStalls
        self.slowCaseMs = slowCaseMs
        self.maxValueChars = maxValueChars
    }
}

internal struct ResolvedRunSettings {
    let testId: String
    /// The test file's identity spelling (#fileID), when the host knows it (§7.1.1).
    let testFile: String?
    let title: String
    let profile: Profile
    let masterSeed: UInt64
    let replayTokenString: String?
    let failureDB: FailureDatabase
    let showStats: Bool
    let replayCommand: String
    let maxValueChars: Int
}

/// Parses `PBT_MAX_RUNS` (§12.1): a positive decimal integer that fits the core's `u32` run
/// count; `nil` when unset or blank.
public func parseMaxRunsEnv(_ raw: String?) throws -> Int? {
    guard let raw else { return nil }
    let trimmed = raw.trimmingCharacters(in: .whitespacesAndNewlines)
    if trimmed.isEmpty { return nil }
    guard trimmed.utf8.allSatisfy({ $0 >= 0x30 && $0 <= 0x39 }), let n = UInt32(trimmed), n >= 1 else {
        throw PropertyConfigurationError.invalidMaxRuns(raw)
    }
    return Int(n)
}

internal func parseSeedString(_ raw: String) throws -> UInt64 {
    let trimmed = raw.trimmingCharacters(in: .whitespacesAndNewlines)
    guard !trimmed.isEmpty else {
        throw PropertyConfigurationError.invalidSeed(raw)
    }
    if trimmed.hasPrefix("0x") || trimmed.hasPrefix("0X") {
        let hex = trimmed.dropFirst(2)
        let isHexDigits = !hex.isEmpty && hex.utf8.allSatisfy { b in
            (b >= 0x30 && b <= 0x39) || (b >= 0x41 && b <= 0x46) || (b >= 0x61 && b <= 0x66)
        }
        guard isHexDigits, let v = UInt64(hex, radix: 16) else {
            throw PropertyConfigurationError.invalidSeed(raw)
        }
        return v
    }
    let isDecDigits = trimmed.utf8.allSatisfy { b in b >= 0x30 && b <= 0x39 }
    guard isDecDigits, let v = UInt64(trimmed, radix: 10) else {
        throw PropertyConfigurationError.invalidSeed(raw)
    }
    return v
}

internal func deriveDefaultTestId(fileID: String, function: String) -> String {
    let filePart = fileID.split(separator: "/").last.map(String.init) ?? fileID
    let fileStem = filePart.hasSuffix(".swift") ? String(filePart.dropLast(6)) : filePart
    let fnStem = function.split(separator: "(").first.map(String.init) ?? function
    return "\(fileStem).\(fnStem)"
}
