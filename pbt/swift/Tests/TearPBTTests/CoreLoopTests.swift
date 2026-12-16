import Foundation
import Testing
import TearPBT

/// Behaviour the shared run loop settled (D30), where Swift's own engine used to differ
/// (`docs/architecture/pbt-bindings.md` §6).
@Suite("The shared run loop (D30)")
struct CoreLoopTests {
    let noFiles = ["PBT_FAILURE_DIR": "none"]

    func failure(_ run: () throws -> Void) -> PropertyFailureError? {
        do {
            try run()
        } catch let err as PropertyFailureError {
            return err
        } catch {
            Issue.record("unexpected error: \(error)")
        }
        return nil
    }

    func tempDir() -> URL {
        FileManager.default.temporaryDirectory.appendingPathComponent("tear-pbt-loop-\(UUID().uuidString)")
    }

    /// Writes saved failures as `.tear-failures/<test>.jsonl` lines.
    func save(_ dir: URL, _ testId: String, _ entries: [(op: String, token: String)]) throws {
        try FileManager.default.createDirectory(at: dir, withIntermediateDirectories: true)
        let lines = entries.map {
            #"{"v":1,"testId":"\#(testId)","origin":{"property":"default","operator":"\#($0.op)","verdict":"assertionFailed"},"token":"\#($0.token)","flaky":false,"recordedAt":""}"#
        }
        try (lines.joined(separator: "\n") + "\n").write(
            to: dir.appendingPathComponent(sanitizeTestId(testId) + ".jsonl"), atomically: true, encoding: .utf8
        )
    }

    func token(_ values: [UInt64], width: UInt64 = 1_001) -> String {
        try! encodeToken(seed: 3, plainTape: PlainTape(atoms: values.map { ChoiceAtom(value: $0, width: width) }))
    }

    func savedValues(_ dir: URL, _ testId: String) throws -> [String: UInt64] {
        var out: [String: UInt64] = [:]
        for e in FailureDatabase(directory: dir).loadEntries(testId: testId) {
            out[e.origin.operatorPath] = try decodeToken(e.token).tape.atoms.first?.value
        }
        return out
    }

    @Test("saved failures replay across CRLF lines and a truncated last row")
    func savedFailureLines() throws {
        let dir = tempDir()
        defer { try? FileManager.default.removeItem(at: dir) }
        let id = "saved-lines"
        let path = dir.appendingPathComponent(id + ".jsonl")
        for crlf in [true, false] {
            try save(dir, id, [("old", token([3])), ("assertion", token([731]))])
            if crlf {
                let text = try String(contentsOf: path, encoding: .utf8)
                try text.replacingOccurrences(of: "\n", with: "\r\n").write(to: path, atomically: true, encoding: .utf8)
            } else {
                // An interrupted write in the middle of a multibyte UTF-8 scalar.
                var data = try Data(contentsOf: path)
                data.append(contentsOf: [0x7B, 0x22, 0xC3])
                try data.write(to: path)
            }

            let error = failure {
                try checkProperty(
                    Gen.int(in: 0...1000),
                    config: PropertyConfig(testId: id, seed: 1, environment: ["PBT_FAILURE_DIR": dir.path, "PBT_MAX_RUNS": "1"])
                ) { cx, n in
                    try cx.assert(n != 731)
                }
            }
            #expect(error?.report.replayToken != nil, "the saved witness was skipped (CRLF: \(crlf))")
        }
    }

    @Test("1. a saved token that no longer decodes is pruned once the run passes")
    func undecodableTokenPruned() throws {
        let dir = tempDir()
        defer { try? FileManager.default.removeItem(at: dir) }
        try save(dir, "loop-corrupt", [("corrupt", "tpbt1_not-a-token")])
        try checkProperty(Gen.int(in: 0...9), config: PropertyConfig(testId: "loop-corrupt", seed: 1, environment: ["PBT_FAILURE_DIR": dir.path])) { _, _ in }
        #expect(FailureDatabase(directory: dir).loadEntries(testId: "loop-corrupt").isEmpty)
    }

    @Test("3. slow rejected trials count toward TooSlow")
    func slowRejectedTrials() {
        var calls = 0
        let err = failure {
            try checkProperty(
                Gen.int(in: 0...9),
                config: PropertyConfig(profile: Profile(name: "slow", maxRuns: 20, slowCaseMs: 5), seed: 1, environment: noFiles)
            ) { cx, _ in
                calls += 1
                if calls <= 3 {
                    Thread.sleep(forTimeInterval: 0.025)
                    try cx.assume(false)
                }
            }
        }
        #expect(err?.healthCheck == .tooSlow)
    }

    @Test("5. a failing replay reports the token of the choices it used")
    func failingReplayToken() {
        let input = token([7], width: 101)
        let err = failure {
            try checkProperty(Gen.int(in: 0...100), config: PropertyConfig(environment: ["PBT_FAILURE_DIR": "none", "PBT_REPLAY": input])) { cx, _ in
                try cx.fail("always")
            }
        }
        let tok = err?.report.replayToken
        #expect(tok != nil && tok != input)
        #expect(tok.flatMap { try? decodeToken($0).tape.atoms.map(\.value) } == [7])
    }

    @Test("6. a passing replay keeps its collect and label statistics")
    func passingReplayStatistics() throws {
        let report = try checkProperty(
            Gen.int(in: 0...100).label("drawn"),
            config: PropertyConfig(environment: ["PBT_FAILURE_DIR": "none", "PBT_REPLAY": token([7], width: 101)])
        ) { cx, n in
            cx.collect(n == 7 ? "seven" : "other")
        }
        #expect(report.runs == 1)
        #expect(report.statistics.map(\.tag).sorted() == ["drawn", "seven"])
    }

    @Test("7. a replay whose draw aborts fails with ReplayRejected")
    func replayRejected() {
        var thrown: Error?
        do {
            try checkProperty(
                Gen.int(in: 0...9).filter { $0 != 5 },
                config: PropertyConfig(environment: ["PBT_FAILURE_DIR": "none", "PBT_REPLAY": token(Array(repeating: 5, count: 16), width: 10)])
            ) { _, _ in }
        } catch {
            thrown = error
        }
        #expect((thrown as? PropertyFailureError)?.report.outcomeLabel == "ReplayRejected")
    }

    @Test("8. a narrowed bug replaces the saved witness that now passes")
    func narrowedBug() throws {
        let dir = tempDir()
        defer { try? FileManager.default.removeItem(at: dir) }
        func run(_ bound: Int, _ seed: UInt64) -> PropertyFailureError? {
            failure {
                try checkProperty(Gen.int(in: 0...1_000), config: PropertyConfig(testId: "loop-narrow", seed: seed, environment: ["PBT_FAILURE_DIR": dir.path])) { cx, x in
                    try cx.assert(x < bound, "x=\(x)")
                }
            }
        }
        #expect(run(42, 7)?.report.counterexampleDescription == "42")
        #expect(run(80, 99_999)?.report.counterexampleDescription == "80")
        #expect(try savedValues(dir, "loop-narrow") == ["assertion": 80])
    }

    @Test("8. a saved failure with a shifted origin keeps the other origin's simpler witness")
    func shiftedOrigin() throws {
        let dir = tempDir()
        defer { try? FileManager.default.removeItem(at: dir) }
        try save(dir, "loop-shift", [("a", token([500])), ("b", token([10]))])
        var cfg = PropertyConfig(testId: "loop-shift", seed: 1, environment: ["PBT_FAILURE_DIR": dir.path])
        cfg.profile.maxShrinkTrials = 0
        let err = failure {
            try checkProperty(Gen.int(in: 0...1_000), config: cfg) { cx, x in
                if x >= 10 { try cx.fail("big", operatorPath: "b") }
            }
        }
        #expect(err?.report.counterexampleDescription == "500")
        #expect(try savedValues(dir, "loop-shift") == ["a": 500, "b": 10])
    }
}
