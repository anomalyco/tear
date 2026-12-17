import Foundation

private func displayPath(_ path: String) -> String {
    let cwd = URL(fileURLWithPath: FileManager.default.currentDirectoryPath).standardizedFileURL.path
    let full = URL(fileURLWithPath: path).standardizedFileURL.path
    if full.hasPrefix(cwd + "/") {
        return String(full.dropFirst(cwd.count + 1))
    }
    return full
}

internal func resolveRunSettings(
    config: PropertyConfig,
    fileID: String,
    function: String
) throws -> ResolvedRunSettings {
    let env = config.environment ?? ProcessInfo.processInfo.environment

    let traitOverrides = PBT.ambientTraitOverrides
    let testId = config.testId ?? deriveDefaultTestId(fileID: fileID, function: function)
    let title = config.title ?? traitOverrides?.testName ?? testId
    let rawReplay = env["PBT_REPLAY"]?.trimmingCharacters(in: .whitespacesAndNewlines)
    let replayTokenString = (rawReplay?.isEmpty == false) ? rawReplay : nil
    // Claim a process-wide PBT_REPLAY for this property (§7.5). An explicit `environment` is a
    // caller's own isolated run (conformance, a nested property), not the process variable.
    if let token = replayTokenString, config.environment == nil {
        try claimReplayToken(token, testId: testId)
    }

    var baseProfile: Profile
    if config.profile == .pr, let traitProf = traitOverrides?.profile {
        baseProfile = traitProf
    } else {
        baseProfile = config.profile
    }
    // A per-property budget refines the profile in code, but `PBT_PROFILE` replaces that profile
    // and its budgets (§5.2); the `PBT_*` overrides are applied after it below.
    if let maxRuns = config.maxRuns ?? traitOverrides?.maxRuns { baseProfile.maxRuns = maxRuns }
    if let targetSteps = config.targetSteps { baseProfile.targetSteps = targetSteps }
    if let maxShrinkTrials = config.maxShrinkTrials { baseProfile.maxShrinkTrials = maxShrinkTrials }
    if let maxShrinkStalls = config.maxShrinkStalls { baseProfile.maxShrinkStalls = maxShrinkStalls }
    if let slowCaseMs = config.slowCaseMs { baseProfile.slowCaseMs = slowCaseMs }

    var profile: Profile
    if replayTokenString != nil {
        profile = .replay
    } else if let rawProf = env["PBT_PROFILE"]?.trimmingCharacters(in: .whitespacesAndNewlines), !rawProf.isEmpty {
        guard let resolved = ProfileRegistry.lookup(rawProf) else {
            throw PropertyConfigurationError.unknownProfile(rawProf)
        }
        profile = resolved
    } else {
        profile = baseProfile
    }

    let masterSeed: UInt64
    if replayTokenString != nil {
        masterSeed = 0
    } else if let rawSeed = env["PBT_SEED"], !rawSeed.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty {
        masterSeed = try parseSeedString(rawSeed)
    } else if let explicit = config.seed ?? traitOverrides?.seed {
        masterSeed = explicit
    } else {
        var sysRng = SystemRandomNumberGenerator()
        masterSeed = sysRng.next()
    }

    if replayTokenString == nil && profile.name == "replay" {
        throw PropertyConfigurationError.missingReplayToken
    }
    if replayTokenString == nil, let runs = try parseMaxRunsEnv(env["PBT_MAX_RUNS"]) {
        profile.maxRuns = runs
    }
    if let configuredMaxValueChars = config.maxValueChars, configuredMaxValueChars < 0 {
        throw PropertyConfigurationError.invalidMaxValueChars(String(configuredMaxValueChars))
    }
    // Resolve the §12.2 default here, from the run's own environment: a `config.environment`
    // that omits `PBT_MAX_VALUE_CHARS` isolates the run from the shell's value.
    let maxValueChars = try parseMaxValueChars(env["PBT_MAX_VALUE_CHARS"])
        ?? config.maxValueChars
        ?? defaultMaxValueChars
    let failureDB = FailureDatabase.resolve(environment: env, overrideDirectory: config.failureDir)
    let envStatsRaw = env["PBT_STATS"]?.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
    let envStats = (envStatsRaw == "1" || envStatsRaw == "true")
    let replayCmd = config.replayCommand ?? defaultReplayFrameworkCommand()

    return ResolvedRunSettings(
        testId: testId,
        testFile: fileID.isEmpty ? nil : fileID,
        title: title,
        profile: profile,
        masterSeed: masterSeed,
        replayTokenString: replayTokenString,
        failureDB: failureDB,
        showStats: config.showStats || (traitOverrides?.showStats == true) || envStats,
        replayCommand: replayCmd,
        maxValueChars: maxValueChars
    )
}

/// What a property body did, for tear-pbt-core.
private enum BodyResult {
    case passed
    case failed(Error)
}

/// Drives one property run in tear-pbt-core: draws each trial it asks for with the Swift
/// generators, runs the body, keeps the failing trials' values, reads and writes the failure
/// file, and turns the result into the report or the error `checkProperty` throws.
private final class PropertyDriver<Value: Sendable> {
    let gen: Gen<Value>
    let examples: [ExampleCase<Value>]
    let config: PropertyConfig
    let settings: ResolvedRunSettings
    let run: CoreRun
    /// Failing trials' values; the core refers to them by index.
    var kept: [Value] = []
    var usageError: Error?
    let start = ContinuousClock.now

    init(gen: Gen<Value>, examples: [ExampleCase<Value>], config: PropertyConfig, settings: ResolvedRunSettings) throws {
        self.gen = gen
        self.examples = examples
        self.config = config
        self.settings = settings
        run = try CoreRun(CoreRunConfig(
            testId: settings.testId,
            testFile: settings.testFile,
            profile: settings.profile,
            seed: settings.masterSeed,
            replay: settings.replayTokenString,
            examples: examples.map(\.isExpectedFailure),
            coverage: config.coverage,
            suppressed: config.suppressHealthChecks,
            showStats: settings.showStats
        ))
    }

    var nowMs: UInt64 {
        let c = (ContinuousClock.now - start).components
        return UInt64(max(0, c.seconds)) * 1_000 + UInt64(max(0, c.attoseconds) / 1_000_000_000_000_000)
    }

    /// A trial's value, or how drawing it stopped.
    enum Prepared {
        case value(Value, ChoiceSource?)
        case aborted(TrialOutcome, ChoiceSource)
    }

    /// Draws the trial's value. A rejected or oversized draw is a filter rejection or a
    /// `FilterTooMuch`/`TooLarge` outcome; any other error comes from the user's generator
    /// (`Gen.record`, a custom `Gen { src in ... }`) and belongs to the caller, as in TypeScript.
    func prepare(_ c: TrialCase) throws -> Prepared {
        let src: ChoiceSource
        switch c {
        case .example(let i):
            return .value(examples[i].value, nil)
        case .explore(let seed, let words, let next):
            src = ChoiceSource(rng: SplitMix64(seed: seed, words: words, next: next), biasEnabled: true)
        case .replay(let atoms, let fallback):
            src = ChoiceSource(replayTape: PlainTape(words: atoms), fallbackRng: fallback.map { SplitMix64(seed: $0) })
        }
        do {
            let drawn = try gen.drawRoot(from: src)
            if src.spansOverflowed {
                return .aborted(.tooLarge, src)
            }
            return .value(drawn, src)
        } catch ChoiceError.dataTooLarge {
            return .aborted(.tooLarge, src)
        } catch ChoiceError.filterRejected {
            // Overflow wins over the error that ended the draw: a filter that exhausted its
            // tries after crossing the span cap is too large, not merely filtered.
            return .aborted(src.spansOverflowed ? .tooLarge : .filtered, src)
        } catch {
            if src.spansOverflowed {
                return .aborted(.tooLarge, src)
            }
            throw error
        }
    }

    func outcome(of result: BodyResult, value: Value) -> TrialOutcome {
        guard case .failed(let error) = result else { return .passed }
        switch error {
        case is ChoiceError:
            return .rejected
        case let usage as PropertyUsageError:
            usageError = usage
            return .usage(usage.description)
        case let assertion as PropertyAssertionError:
            kept.append(value)
            return .failed(assertion.origin, assertion.message, UInt32(kept.count - 1))
        default:
            kept.append(value)
            let origin = FailureOrigin(property: "default", operatorPath: "defect", verdict: "defect")
            return .failed(origin, String(describing: error), UInt32(kept.count - 1))
        }
    }

    func report(_ outcome: TrialOutcome, src: ChoiceSource?, cx: PropertyContext?, startedMs: UInt64) throws {
        let targets = cx?.targets ?? []
        // The core reads a passing exploration trial's tape only for its target scores, so a trial
        // without scores reports no tape. Its labels still count toward statistics and coverage.
        var tape = src?.output ?? PlainTape()
        if case .passed = outcome, src?.isExploring == true, targets.isEmpty { tape = PlainTape() }
        try run.reportTrial(TrialReport(
            outcome: outcome,
            tape: tape,
            labels: src?.labels ?? [],
            events: cx?.events ?? [],
            targets: targets,
            startedMs: startedMs,
            endedMs: nowMs
        ))
    }

    /// Answers a need that isn't a trial.
    func answer(_ need: CoreNeed) throws {
        switch need {
        case .loadFailures:
            try run.reportFailures(settings.failureDB.directory == nil ? nil : settings.failureDB.loadEntries(testId: settings.testId))
        case .saveFailures(let entries):
            let url = try? settings.failureDB.save(testId: settings.testId, entries: entries)
            try run.reportSaved(url?.path)
        case .timestamp:
            try run.reportTimestamp(currentISO8601UTC())
        case .warn(let text):
            FileHandle.standardError.write(Data((text + "\n").utf8))
            try run.reportDone()
        case .print(let text):
            print(text.hasSuffix("\n") ? String(text.dropLast()) : text)
            try run.reportDone()
        case .trial, .done:
            preconditionFailure("answered elsewhere")
        }
    }

    func runSync(_ body: (PropertyContext, Value) throws -> Void) throws -> PropertyReport {
        defer { run.free() }
        while true {
            let need = try run.next()
            switch need {
            case .done(let result):
                return try finish(result)
            case .trial(let c):
                let startedMs = nowMs
                switch try prepare(c) {
                case .aborted(let outcome, let src):
                    try report(outcome, src: src, cx: nil, startedMs: startedMs)
                case .value(let value, let src):
                    let cx = PropertyContext()
                    let result: BodyResult
                    do {
                        try PBT.$currentContext.withValue(cx) { try body(cx, value) }
                        result = .passed
                    } catch {
                        result = .failed(error)
                    }
                    try report(outcome(of: result, value: value), src: src, cx: cx, startedMs: startedMs)
                }
            default:
                try answer(need)
            }
        }
    }

    func runAsync(
        _ body: (PropertyContext, Value) async throws -> Void,
        isolation: isolated (any Actor)? = #isolation
    ) async throws -> PropertyReport {
        defer { run.free() }
        while true {
            // Cancellation is not a property failure: stop before the next trial (shrinking draws
            // its trials through here too) instead of spending the shrink budget on it.
            try Task.checkCancellation()
            let need = try run.next()
            switch need {
            case .done(let result):
                return try finish(result)
            case .trial(let c):
                let startedMs = nowMs
                switch try prepare(c) {
                case .aborted(let outcome, let src):
                    try report(outcome, src: src, cx: nil, startedMs: startedMs)
                case .value(let value, let src):
                    let cx = PropertyContext()
                    let result: BodyResult
                    do {
                        try await PBT.$currentContext.withValue(cx) { try await body(cx, value) }
                        result = .passed
                    } catch {
                        // A cancelled run isn't a failed property: rethrow rather than classify it
                        // as a defect and shrink it. Only the run's own cancellation counts; a
                        // `CancellationError` the body leaked on its own is a defect.
                        try Task.checkCancellation()
                        result = .failed(error)
                    }
                    try report(outcome(of: result, value: value), src: src, cx: cx, startedMs: startedMs)
                }
            default:
                try answer(need)
            }
        }
    }

    func finish(_ result: CoreResult) throws -> PropertyReport {
        var report = PropertyReport(
            status: .passed,
            seed: result.seed,
            runs: result.runs,
            rejected: result.rejected,
            statistics: result.statistics,
            targets: result.targets,
            coverage: result.coverage,
            neverHit: result.coverage.filter { $0.runs == 0 }.map(\.label),
            failure: nil
        )
        guard let f = result.failure else { return report }
        if f.kind == .usage {
            if f.label == "InvalidReplayToken" { throw TokenDecodeError(f.message) }
            if let usageError { throw usageError }
        }
        let show: (Value) -> String = { String(reflecting: $0) }
        let counterexample = f.value.map { show(kept[Int($0)]) } ?? f.example.map { show(examples[$0].value) }
        // A replay and a health check (FlakyFailure among them) carry a token but weren't shrunk.
        let shrunk = f.kind == .property && f.example == nil && settings.replayTokenString == nil && f.token != nil
        let failureReport = PropertyFailureReport(
            testId: settings.testId,
            propertyId: f.origin?.property ?? "default",
            propertyTitle: settings.title,
            outcomeLabel: f.label,
            detailMessage: f.message,
            masterSeed: f.seed,
            initialAtomCount: shrunk ? f.initialAtoms : nil,
            minimalAtomCount: shrunk ? f.minimalAtoms : nil,
            shrinkTrials: f.shrinkTrials,
            shrinkElapsedSeconds: Double(f.shrinkElapsedMs) / 1_000.0,
            counterexampleDescription: counterexample,
            replayToken: f.token,
            secondaryBugs: f.secondary.map {
                SecondaryBugSummary(origin: $0.origin, counterexampleDescription: show(kept[Int($0.value)]), token: $0.token)
            },
            persistedPath: f.savedTo.map(displayPath),
            replayFrameworkCommand: settings.replayCommand,
            statisticsSection: f.statsTable.map { $0.hasSuffix("\n") ? String($0.dropLast()) : $0 },
            maxValueChars: settings.maxValueChars
        )
        report = PropertyReport(
            status: .failed,
            seed: report.seed,
            runs: report.runs,
            rejected: report.rejected,
            statistics: report.statistics,
            targets: report.targets,
            coverage: report.coverage,
            neverHit: report.neverHit,
            failure: .init(
                verdict: failureReport.outcomeLabel,
                message: failureReport.detailMessage ?? "",
                counterexample: failureReport.counterexampleDescription,
                token: failureReport.replayToken
            )
        )
        config.failureSink?(failureReport)
        var error = PropertyFailureError(report: failureReport, healthCheck: HealthCheckKind(rawValue: f.label))
        error.propertyReport = report
        throw error
    }
}

internal func runPropertyEngine<Value: Sendable>(
    gen: Gen<Value>,
    examples: [ExampleCase<Value>],
    config: PropertyConfig,
    fileID: String,
    function: String,
    body: (PropertyContext, Value) throws -> Void
) throws -> PropertyReport {
    let settings = try resolveRunSettings(config: config, fileID: fileID, function: function)
    return try PropertyDriver(gen: gen, examples: examples, config: config, settings: settings).runSync(body)
}

internal func runPropertyEngineAsync<Value: Sendable>(
    gen: Gen<Value>,
    examples: [ExampleCase<Value>],
    config: PropertyConfig,
    fileID: String,
    function: String,
    body: (PropertyContext, Value) async throws -> Void,
    isolation: isolated (any Actor)? = #isolation
) async throws -> PropertyReport {
    let settings = try resolveRunSettings(config: config, fileID: fileID, function: function)
    return try await PropertyDriver(gen: gen, examples: examples, config: config, settings: settings)
        .runAsync(body, isolation: isolation)
}

// MARK: - Public Plain-Property API (API.md §1)

/// Runs the 5-phase property-based test loop (Examples -> Failure DB -> Exploration -> Targeting -> Shrinking).
@discardableResult
public func checkProperty<Value: Sendable>(
    _ gen: Gen<Value>,
    examples: [ExampleCase<Value>] = [],
    config: PropertyConfig,
    fileID: String = #fileID,
    function: String = #function,
    _ body: (PropertyContext, Value) throws -> Void
) throws -> PropertyReport {
    try runPropertyEngine(
        gen: gen,
        examples: examples,
        config: config,
        fileID: fileID,
        function: function,
        body: body
    )
}

/// Primary ergonomic overload matching API.md §1: checkProperty(gen, examples: ...) { cx, val in ... }.
@discardableResult
public func checkProperty<Value: Sendable>(
    _ gen: Gen<Value>,
    testId: String? = nil,
    title: String? = nil,
    profile: Profile = .pr,
    seed: UInt64? = nil,
    maxRuns: Int? = nil,
    examples: [ExampleCase<Value>] = [],
    suppressHealthChecks: Set<SuppressibleHealthCheck> = [],
    showStats: Bool = false,
    failureDir: String? = nil,
    coverage: [CoverageRequirement] = [],
    fileID: String = #fileID,
    function: String = #function,
    _ body: (PropertyContext, Value) throws -> Void
) throws -> PropertyReport {
    var cfg = PropertyConfig(
        testId: testId,
        title: title,
        profile: profile,
        seed: seed,
        suppressHealthChecks: suppressHealthChecks,
        showStats: showStats,
        failureDir: failureDir,
        maxRuns: maxRuns
    )
    cfg.coverage = coverage
    return try runPropertyEngine(
        gen: gen,
        examples: examples,
        config: cfg,
        fileID: fileID,
        function: function,
        body: body
    )
}

/// Boolean-predicate overload for a `PropertyConfig`: returning false fails with AssertionFailed.
@discardableResult
public func checkProperty<Value: Sendable>(
    _ gen: Gen<Value>,
    examples: [ExampleCase<Value>] = [],
    config: PropertyConfig,
    fileID: String = #fileID,
    function: String = #function,
    _ predicate: (Value) throws -> Bool
) throws -> PropertyReport {
    try checkProperty(gen, examples: examples, config: config, fileID: fileID, function: function) { cx, val in
        if !(try predicate(val)) {
            try cx.fail("predicate returned false")
        }
    }
}

/// Boolean-predicate convenience overload: returning false fails with AssertionFailed.
@discardableResult
public func checkProperty<Value: Sendable>(
    _ gen: Gen<Value>,
    testId: String? = nil,
    title: String? = nil,
    profile: Profile = .pr,
    seed: UInt64? = nil,
    maxRuns: Int? = nil,
    examples: [ExampleCase<Value>] = [],
    suppressHealthChecks: Set<SuppressibleHealthCheck> = [],
    showStats: Bool = false,
    failureDir: String? = nil,
    coverage: [CoverageRequirement] = [],
    fileID: String = #fileID,
    function: String = #function,
    _ predicate: (Value) throws -> Bool
) throws -> PropertyReport {
    var cfg = PropertyConfig(
        testId: testId,
        title: title,
        profile: profile,
        seed: seed,
        suppressHealthChecks: suppressHealthChecks,
        showStats: showStats,
        failureDir: failureDir,
        maxRuns: maxRuns
    )
    cfg.coverage = coverage
    return try checkProperty(gen, examples: examples, config: cfg, fileID: fileID, function: function, predicate)
}

/// Runs the property with an `async` body: each case is awaited before the next starts, and the
/// run may resume on another thread after any `await` (§5.1).
@discardableResult
public func checkPropertyAsync<Value: Sendable>(
    _ gen: Gen<Value>,
    examples: [ExampleCase<Value>] = [],
    config: PropertyConfig,
    fileID: String = #fileID,
    function: String = #function,
    _ body: (PropertyContext, Value) async throws -> Void,
    isolation: isolated (any Actor)? = #isolation
) async throws -> PropertyReport {
    try await runPropertyEngineAsync(
        gen: gen,
        examples: examples,
        config: config,
        fileID: fileID,
        function: function,
        body: body,
        isolation: isolation
    )
}

/// `checkPropertyAsync` with the options `checkProperty` takes.
@discardableResult
public func checkPropertyAsync<Value: Sendable>(
    _ gen: Gen<Value>,
    testId: String? = nil,
    title: String? = nil,
    profile: Profile = .pr,
    seed: UInt64? = nil,
    maxRuns: Int? = nil,
    examples: [ExampleCase<Value>] = [],
    suppressHealthChecks: Set<SuppressibleHealthCheck> = [],
    showStats: Bool = false,
    failureDir: String? = nil,
    coverage: [CoverageRequirement] = [],
    fileID: String = #fileID,
    function: String = #function,
    _ body: (PropertyContext, Value) async throws -> Void,
    isolation: isolated (any Actor)? = #isolation
) async throws -> PropertyReport {
    var cfg = PropertyConfig(
        testId: testId,
        title: title,
        profile: profile,
        seed: seed,
        suppressHealthChecks: suppressHealthChecks,
        showStats: showStats,
        failureDir: failureDir,
        maxRuns: maxRuns
    )
    cfg.coverage = coverage
    return try await runPropertyEngineAsync(
        gen: gen,
        examples: examples,
        config: cfg,
        fileID: fileID,
        function: function,
        body: body,
        isolation: isolation
    )
}
