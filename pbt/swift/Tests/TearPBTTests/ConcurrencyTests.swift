import Foundation
import Testing
import TearPBT

/// The thread a call runs on.
private func threadID() -> UInt {
    UInt(bitPattern: Unmanaged.passUnretained(Thread.current).toOpaque())
}

private final class Threads: @unchecked Sendable {
    private let lock = NSLock()
    private var seen = Set<UInt>()
    func record() {
        lock.lock()
        seen.insert(threadID())
        lock.unlock()
    }
    var count: Int {
        lock.lock()
        defer { lock.unlock() }
        return seen.count
    }
}

private final class TrialCounter: @unchecked Sendable {
    private let lock = NSLock()
    private var value = 0
    func increment() {
        lock.lock()
        value += 1
        lock.unlock()
    }
    var count: Int {
        lock.lock()
        defer { lock.unlock() }
        return value
    }
}

/// One generated body that throws `CancellationError` for the values in
/// `threshold...100` on its own, without the run being cancelled.
private struct CancellationSubsetScenario: Sendable {
    let threshold: Int
    let innerSeed: UInt64
    let maxRuns: Int
}

private let cancellationSubsetScenarioGen: Gen<CancellationSubsetScenario> = Gen.tuple(
    Gen.int(in: 0...50),
    Gen.uint64(),
    Gen.int(in: 250...450)
).map { fields in
    CancellationSubsetScenario(threshold: fields.0, innerSeed: fields.1, maxRuns: fields.2)
}

@Suite("Async properties across threads")
struct ConcurrencyTests {
    @Test("an async property's run continues when its task resumes on another thread")
    func runsSurviveThreadHops() async throws {
        let threads = Threads()
        let gen = Gen.array(Gen.int(in: 0...1_000), minLength: 0, maxLength: 8)
        let cfg = PropertyConfig(seed: 11, environment: ["PBT_FAILURE_DIR": "none"])
        // Eight runs at once on the cooperative pool, each awaiting work on other tasks in every
        // trial, so their tasks resume on whatever thread is free.
        let failures = try await withThrowingTaskGroup(of: String?.self) { group in
            for _ in 0..<8 {
                group.addTask {
                    do {
                        try await checkPropertyAsync(gen, config: cfg) { cx, xs in
                            threads.record()
                            await Task.yield()
                            let sum = await Task.detached { xs.reduce(0, +) }.value
                            threads.record()
                            try cx.assert(sum < 2_000, "sum \(sum)")
                        }
                        return nil
                    } catch let err as PropertyFailureError {
                        return err.report.counterexampleDescription
                    }
                }
            }
            var out: [String?] = []
            for try await f in group { out.append(f) }
            return out
        }
        // Whether a continuation lands on another thread is up to the scheduler: under a loaded,
        // parallel test run it can stay on one. The shrink results below are what must hold.
        withKnownIssue("the scheduler may keep every continuation on one thread", isIntermittent: true) {
            #expect(threads.count > 1, "the runs resumed on more than one thread")
        }
        // Every run shrinks to the same counterexample as the synchronous engine does.
        var sync: String?
        do {
            try checkProperty(gen, config: cfg) { cx, xs in
                try cx.assert(xs.reduce(0, +) < 2_000, "sum")
            }
        } catch let err as PropertyFailureError {
            sync = err.report.counterexampleDescription
        }
        #expect(sync != nil)
        #expect(failures.allSatisfy { $0 == sync })
    }

    @Test("cancelling a run rethrows CancellationError instead of shrinking it as a defect")
    func cancellationIsNotAPropertyFailure() async throws {
        let cfg = PropertyConfig(seed: 13, environment: ["PBT_FAILURE_DIR": "none"])
        let trials = TrialCounter()
        let task = Task {
            try await checkPropertyAsync(Gen.int(in: 0...1_000), config: cfg) { _, _ in
                trials.increment()
                // Cancelling the run lands in this await. It must propagate, not become a
                // counterexample and a shrink loop.
                try await Task.sleep(for: .seconds(60))
            }
        }
        for _ in 0..<10_000 {
            if trials.count > 0 { break }
            await Task.yield()
        }
        task.cancel()
        do {
            _ = try await task.value
            Issue.record("the run returned a report after being cancelled")
        } catch is CancellationError {
            // Expected.
        } catch {
            Issue.record("cancellation was reported as \(type(of: error)): \(error)")
        }
        #expect(trials.count == 1)
    }

    @Test("a CancellationError the body throws on its own is a defect, not a cancelled run")
    func bodyCancellationErrorIsADefect() async throws {
        let cfg = PropertyConfig(seed: 19, environment: ["PBT_FAILURE_DIR": "none"])
        do {
            try await checkPropertyAsync(Gen.int(in: 0...100), config: cfg) { _, _ in
                throw CancellationError()
            }
            Issue.record("a body that threw CancellationError passed")
        } catch let err as PropertyFailureError {
            #expect(err.report.outcomeLabel == "Defect", "\(err.report.outcomeLabel)")
            #expect(err.report.detailMessage?.contains("CancellationError") == true)
        }
    }

    @Test("a cancelled run stops before its next trial even when the body ignores cancellation")
    func cancellationStopsBetweenTrials() async throws {
        let cfg = PropertyConfig(seed: 17, environment: ["PBT_FAILURE_DIR": "none"])
        let trials = TrialCounter()
        let task = Task {
            try await checkPropertyAsync(Gen.int(in: 0...1_000), config: cfg) { _, _ in
                trials.increment()
                // Wait for the cancel, then return normally: the driver must still stop before
                // drawing the next trial.
                while !Task.isCancelled {
                    await Task.yield()
                }
            }
        }
        for _ in 0..<10_000 {
            if trials.count > 0 { break }
            await Task.yield()
        }
        task.cancel()
        do {
            _ = try await task.value
            Issue.record("the run returned a report after being cancelled")
        } catch is CancellationError {
            // Expected.
        } catch {
            Issue.record("cancellation was reported as \(type(of: error)): \(error)")
        }
        #expect(trials.count == 1)
    }

    @Test("a body's own CancellationError is a Defect that shrinks into its subset, on every run")
    func bodyCancellationErrorProperty() async throws {
        var cfg = PropertyConfig(seed: 20_261_207)
        cfg.profile = Profile(name: "cancellation-guard", maxRuns: 20, targetSteps: 0, slowCaseMs: nil)
        cfg.environment = ["PBT_FAILURE_DIR": "none"]
        try await checkPropertyAsync(cancellationSubsetScenarioGen, config: cfg) { cx, scenario in
            let gen = Gen.int(in: 0...100)
            var inner = PropertyConfig(seed: scenario.innerSeed)
            inner.profile = Profile(
                name: "cancel-subset",
                maxRuns: scenario.maxRuns,
                targetSteps: 0,
                maxShrinkTrials: 500,
                maxShrinkStalls: 100,
                slowCaseMs: nil
            )
            inner.environment = ["PBT_FAILURE_DIR": "none"]
            do {
                try await checkPropertyAsync(gen, config: inner) { _, value in
                    if value >= scenario.threshold { throw CancellationError() }
                }
                try cx.fail("no value in [\(scenario.threshold), 100] was drawn in \(scenario.maxRuns) runs")
            } catch is CancellationError {
                try cx.fail("an uncancelled run reported the body's CancellationError as a cancellation")
            } catch let error as PropertyFailureError {
                try cx.assert(error.report.outcomeLabel == "Defect", "outcome \(error.report.outcomeLabel)")
                try cx.assert(
                    error.report.detailMessage?.contains("CancellationError") == true,
                    "detail \(error.report.detailMessage ?? "nil")"
                )
                guard let token = error.report.replayToken else {
                    try cx.fail("the defect has no replay token")
                }
                let minimal = try gen.regenerate(token)
                // The minimal failing value is the subset's lower bound: an unshrunk draw only
                // satisfies `>= threshold`, which is what made this assertion vacuous.
                try cx.assert(
                    minimal == scenario.threshold,
                    "shrank to \(minimal), not the failing subset's bound \(scenario.threshold)"
                )
            }
        }
    }

    /// A MainActor-isolated property body only compiles when the async entry points carry
    /// SE-0420's `isolation:` parameter: without it the body closure and its state would cross
    /// into a nonisolated async function.
    @MainActor
    @Test("checkPropertyAsync runs a @MainActor test's body on the main actor")
    func asyncPropertyFromMainActor() async throws {
        var runs = 0
        var seen = Set<Int>()
        try await checkPropertyAsync(
            Gen.int(in: 0...50),
            config: PropertyConfig(seed: 7, environment: ["PBT_FAILURE_DIR": "none"])
        ) { _, value in
            // MainActor-isolated state: only legal while the body stays on the caller's actor.
            runs += 1
            seen.insert(value)
        }
        #expect(runs == 100)
        #expect(!seen.isEmpty)
    }
}
