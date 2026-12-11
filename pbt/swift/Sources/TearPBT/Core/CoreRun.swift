import TearPBTCore

/// What a property run is told before it starts (`RunConfig` in the core).
struct CoreRunConfig {
    var testId: String
    var testFile: String?
    var profile: Profile
    var seed: UInt64
    var replay: String?
    /// Per pinned example: whether it's an expected failure.
    var examples: [Bool]
    var coverage: [CoverageRequirement]
    var suppressed: Set<SuppressibleHealthCheck>
    var showStats: Bool
}

/// A trial the run asks for.
enum TrialCase {
    case example(Int)
    /// Fresh choices: the stream at `seed`, its first `words`, continuing at `next`.
    case explore(seed: UInt64, words: [UInt64], next: UInt64)
    /// The tape's atoms (as words), then the `fallback` stream (or each atom's simplest value).
    case replay(atoms: [UInt64], fallback: UInt64?)
}

enum CoreNeed {
    case trial(TrialCase)
    case loadFailures
    case saveFailures([FailureDBEntry])
    case timestamp
    case warn(String)
    case print(String)
    case done(CoreResult)
}

enum TrialOutcome {
    case passed
    case rejected
    case usage(String)
    case failed(FailureOrigin, String, UInt32)
    case filtered
    case tooLarge

    var code: UInt8 {
        switch self {
        case .passed: 0
        case .rejected: 1
        case .usage: 2
        case .failed: 3
        case .filtered: 4
        case .tooLarge: 5
        }
    }
}

struct TrialReport {
    var outcome: TrialOutcome
    var tape: PlainTape
    var labels: [String]
    var events: [(String, String)]
    var targets: [(String, Double)]
    var startedMs: UInt64
    var endedMs: UInt64
}

struct CoreSecondary {
    let origin: FailureOrigin
    let message: String
    let value: UInt32
    let token: String
}

struct CoreFailure {
    enum Kind { case property, health, usage }
    let kind: Kind
    let example: Int?
    let label: String
    let message: String
    let seed: UInt64
    let origin: FailureOrigin?
    let value: UInt32?
    let initialAtoms: Int
    let minimalAtoms: Int
    let shrinkTrials: Int
    let shrinkElapsedMs: UInt64
    let token: String?
    let secondary: [CoreSecondary]
    let savedTo: String?
    let statsTable: String?
}

struct CoreResult {
    let seed: UInt64
    let runs: Int
    let rejected: Int
    let statistics: [PropertyReport.StatisticsEntry]
    let targets: [PropertyReport.TargetBest]
    let coverage: [CoverageResult]
    let failure: CoreFailure?
}

private let healthCodes: [SuppressibleHealthCheck: UInt8] = [.filterTooMuch: 0, .dataTooLarge: 1, .tooSlow: 2]

/// A property run in tear-pbt-core (`PropertyRun`), driven one need at a time. The handle may be
/// used from any thread, so an async property's run survives a task hopping threads.
final class CoreRun {
    private var handle: UInt32

    init(_ cfg: CoreRunConfig) throws(CoreError) {
        var w = CoreWriter()
        let p = cfg.profile
        for (name, n) in [("maxRuns", p.maxRuns), ("targetSteps", p.targetSteps), ("maxShrinkTrials", p.maxShrinkTrials), ("maxShrinkStalls", p.maxShrinkStalls)] {
            guard n >= 0 && n <= Int(UInt32.max) else {
                throw CoreError(message: "Profile.\(name) must be an integer in [0, \(UInt32.max)], got \(n)")
            }
        }
        w.str(cfg.testId)
        w.optStr(cfg.testFile)
        w.str(p.name)
        w.count(p.maxRuns)
        w.count(p.targetSteps)
        w.count(p.maxShrinkTrials)
        w.count(p.maxShrinkStalls)
        w.optU64(p.slowCaseMs.map { UInt64(max(0, $0)) })
        w.optU64(p.totalGenerationTimeoutMs.map { UInt64(max(0, $0)) })
        w.u64(cfg.seed)
        w.optStr(cfg.replay)
        w.count(cfg.examples.count)
        for xfail in cfg.examples { w.bool(xfail) }
        w.count(cfg.coverage.count)
        for req in cfg.coverage {
            w.str(req.label)
            w.f64(req.minPercent)
        }
        let suppressed = cfg.suppressed.compactMap { healthCodes[$0] }.sorted()
        w.count(suppressed.count)
        for code in suppressed { w.u8(code) }
        w.bool(cfg.showStats)
        Core.send(w.bytes)
        handle = try Core.handle(tear_pbt_run_new(UInt32(w.bytes.count)))
    }

    deinit { free() }

    func free() {
        if handle != 0 { tear_pbt_run_free(handle) }
        handle = 0
    }

    /// Runs until the run needs something.
    func next() throws(CoreError) -> CoreNeed {
        let tag = try Core.check(tear_pbt_run_next(handle))
        let (words, msg) = Core.receive()
        switch tag {
        case 0:
            free()
            return .done(readResult(msg))
        case 1:
            switch msg.u8() {
            case 0:
                return .trial(.example(msg.count()))
            case 1:
                let seed = msg.u64()
                return .trial(.explore(seed: seed, words: words, next: msg.u64()))
            default:
                let hasFallback = msg.bool()
                let state = msg.u64()
                return .trial(.replay(atoms: words, fallback: hasFallback ? state : nil))
            }
        case 2: return .loadFailures
        case 3: return .saveFailures(readEntries(msg))
        case 4: return .timestamp
        case 5: return .warn(msg.str())
        default: return .print(msg.str())
        }
    }

    func reportTrial(_ t: TrialReport) throws(CoreError) {
        var w = CoreWriter()
        w.u8(t.outcome.code)
        switch t.outcome {
        case .usage(let message):
            w.str(message)
        case .failed(let origin, let message, let value):
            w.origin(origin)
            w.str(message)
            w.u32(value)
        default:
            break
        }
        w.spans(t.tape.spans)
        w.count(t.labels.count)
        for l in t.labels { w.str(l) }
        w.count(t.events.count)
        for (category, tag) in t.events {
            w.str(category)
            w.str(tag)
        }
        w.count(t.targets.count)
        for (label, score) in t.targets {
            w.str(label)
            w.f64(score)
        }
        w.u64(t.startedMs)
        w.u64(t.endedMs)
        let count = Core.send(w.bytes, words: t.tape.words)
        try Core.check(tear_pbt_run_report(handle, count, UInt32(w.bytes.count)))
    }

    func reportFailures(_ entries: [FailureDBEntry]?) throws(CoreError) {
        var w = CoreWriter()
        w.bool(entries != nil)
        if let entries {
            w.count(entries.count)
            for e in entries {
                w.str(e.testId)
                w.origin(e.origin)
                w.str(e.token)
                w.bool(e.flaky)
                w.str(e.recordedAt)
            }
        }
        try report(w)
    }

    func reportSaved(_ path: String?) throws(CoreError) {
        var w = CoreWriter()
        w.optStr(path)
        try report(w)
    }

    func reportTimestamp(_ iso: String) throws(CoreError) {
        var w = CoreWriter()
        w.str(iso)
        try report(w)
    }

    func reportDone() throws(CoreError) {
        try report(CoreWriter())
    }

    private func report(_ w: CoreWriter) throws(CoreError) {
        Core.send(w.bytes)
        try Core.check(tear_pbt_run_report(handle, 0, UInt32(w.bytes.count)))
    }
}

private func readEntries(_ r: CoreReader) -> [FailureDBEntry] {
    (0..<r.count()).map { _ in
        let testId = r.str()
        let origin = r.origin()
        let token = r.str()
        let flaky = r.bool()
        return FailureDBEntry(testId: testId, origin: origin, token: token, flaky: flaky, recordedAt: r.str())
    }
}

private func readResult(_ r: CoreReader) -> CoreResult {
    let seed = r.u64()
    let runs = r.count()
    let rejected = r.count()
    let statistics = (0..<r.count()).map { _ in
        let category = r.str()
        let tag = r.str()
        let runs = r.count()
        return PropertyReport.StatisticsEntry(category: category, tag: tag, runs: runs, hits: r.count())
    }
    let targets = (0..<r.count()).map { _ in
        let label = r.str()
        return PropertyReport.TargetBest(label: label, score: r.f64())
    }
    let coverage = (0..<r.count()).map { _ in
        let label = r.str()
        let minPercent = r.f64()
        let runs = r.count()
        let percent = r.f64()
        return CoverageResult(
            label: label, minPercent: minPercent, runs: runs, percent: percent,
            status: Coverage.Status(rawValue: r.str()) ?? .undecided
        )
    }
    var failure: CoreFailure?
    if r.bool() {
        let kind: CoreFailure.Kind = [.property, .health, .usage][Int(r.u8())]
        let example = r.optU32().map(Int.init)
        let label = r.str()
        let message = r.str()
        let fseed = r.u64()
        let origin = r.bool() ? r.origin() : nil
        let value = r.optU32()
        let initialAtoms = r.count()
        let minimalAtoms = r.count()
        let shrinkTrials = r.count()
        let elapsed = r.u64()
        let token = r.optStr()
        let secondary = (0..<r.count()).map { _ in
            let origin = r.origin()
            let message = r.str()
            let value = r.u32()
            return CoreSecondary(origin: origin, message: message, value: value, token: r.str())
        }
        let savedTo = r.optStr()
        failure = CoreFailure(
            kind: kind, example: example, label: label, message: message, seed: fseed, origin: origin,
            value: value, initialAtoms: initialAtoms, minimalAtoms: minimalAtoms, shrinkTrials: shrinkTrials,
            shrinkElapsedMs: elapsed, token: token, secondary: secondary, savedTo: savedTo, statsTable: r.optStr()
        )
    }
    return CoreResult(
        seed: seed, runs: runs, rejected: rejected, statistics: statistics, targets: targets,
        coverage: coverage, failure: failure
    )
}
