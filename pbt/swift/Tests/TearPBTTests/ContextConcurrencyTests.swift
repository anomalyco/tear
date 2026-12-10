import Foundation
import Testing
import TearPBT

@Suite("PropertyContext from child tasks")
struct ContextConcurrencyTests {
    @Test("collect and target from many threads at once keep every call")
    func contextKeepsConcurrentCalls() throws {
        let cx = PropertyContext()
        DispatchQueue.concurrentPerform(iterations: 4_000) { i in
            cx.collect("t\(i % 7)")
            try? cx.target(Double(i), label: "l\(i)")
        }
        #expect(cx.recordedTargetScores.count == 4_000)
    }

    @Test("child tasks of an async property can call collect and target")
    func childTasksRecordInsideCheckPropertyAsync() async throws {
        let profile = Profile(name: "ctx", maxRuns: 20, targetSteps: 0, slowCaseMs: nil)
        let cfg = PropertyConfig(profile: profile, seed: 5, environment: ["PBT_FAILURE_DIR": "none"])
        let report = try await checkPropertyAsync(Gen.int(in: 0...9), config: cfg) { cx, _ in
            await withTaskGroup(of: Void.self) { group in
                for i in 0..<500 {
                    group.addTask {
                        cx.collect(i % 2 == 0 ? "even" : "odd", category: "parity")
                        try? cx.target(Double(i), label: "l\(i)")
                    }
                }
            }
            try cx.assert(cx.recordedTargetScores.count == 500, "lost target calls")
        }
        let parity = report.statistics.filter { $0.category == "parity" }
        #expect(Set(parity.map(\.tag)) == ["even", "odd"])
        // Every call counts: 250 of each tag per trial.
        #expect(parity.allSatisfy { $0.runs == report.runs && $0.hits == 250 * report.runs })
    }
}
