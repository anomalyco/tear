import Foundation
import Testing
import TearPBT

@Suite("Plain Property API, Health Checks, and Self-Properties")
struct PropertyAPITests {
    @Test("PBT_MAX_RUNS replaces the run count from code and from the profile")
    func maxRunsEnvironmentOverride() throws {
        func runs(_ env: [String: String], profile: Profile = Profile(name: "thirty", maxRuns: 30)) throws -> Int {
            var count = 0
            try checkProperty(
                Gen.int(in: 0...100),
                config: PropertyConfig(profile: profile, environment: env.merging(["PBT_FAILURE_DIR": "none"]) { a, _ in a })
            ) { _, _ in count += 1 }
            return count
        }
        #expect(try runs(["PBT_MAX_RUNS": " 7 "]) == 7)
        #expect(try runs(["PBT_MAX_RUNS": "7", "PBT_PROFILE": "nightly"]) == 7)
        #expect(try runs(["PBT_MAX_RUNS": ""]) == 30)
        #expect(throws: PropertyConfigurationError.invalidMaxRuns("0")) { _ = try runs(["PBT_MAX_RUNS": "0"]) }
    }

    @Test("an error a generator throws propagates instead of counting as a filter rejection")
    func generatorErrorsAreNotFilterRejections() {
        var cfg = PropertyConfig(seed: 3, environment: ["PBT_FAILURE_DIR": "none"])
        cfg.profile = Profile(name: "five", maxRuns: 5)

        // A throwing `Gen.record` closure used to be caught as `.filtered` 50 times and reported
        // as a FilterTooMuch health check, losing the real error.
        let record: Gen<Int> = Gen.record { _ in
            throw DecodingError.dataCorrupted(.init(codingPath: [], debugDescription: "planted generator bug"))
        }
        #expect(throws: DecodingError.self) {
            _ = try checkProperty(record, config: cfg) { _, _ in }
        }

        let custom: Gen<Int> = Gen { _ in throw CancellationError() }
        #expect(throws: CancellationError.self) {
            _ = try checkProperty(custom, config: cfg) { _, _ in }
        }
    }

    @Test("withKnownIssue marks a whole property as an expected failure")
    func knownIssueProperty() {
        withKnownIssue("planted bug: sums past 100") {
            try checkProperty(
                Gen.tuple(Gen.int(in: 0...100), Gen.int(in: 0...100)),
                config: PropertyConfig(environment: ["PBT_FAILURE_DIR": "none"])
            ) { cx, pair in
                try cx.assert(pair.0 + pair.1 <= 100, "planted bug")
            }
        }
    }

    @Test("Gen.constantFrom shrinks toward its first value")
    func constantFromShrinksTowardFirst() throws {
        var caught: PropertyFailureError?
        do {
            try checkProperty(
                Gen.constantFrom("add", "delete", "update", "remove"),
                config: PropertyConfig(seed: 1, environment: ["PBT_FAILURE_DIR": "none"])
            ) { cx, k in
                try cx.assert(!k.contains("e"), "\(k) has an e")
            }
        } catch let err as PropertyFailureError {
            caught = err
        }
        let failure = try #require(caught)
        #expect(failure.report.counterexampleDescription == "\"delete\"")
    }

    @Test("counterexamples print nested values in full and truncate long ones (§12.2)")
    func counterexamplePrinting() throws {
        let nested = Gen.array(
            Gen.array(Gen.array(Gen.array(Gen.int(in: 5...5), minLength: 1, maxLength: 1), minLength: 1, maxLength: 1), minLength: 1, maxLength: 1),
            minLength: 1, maxLength: 1
        )
        var caught: PropertyFailureError?
        do {
            try checkProperty(nested, config: PropertyConfig(seed: 1, environment: ["PBT_FAILURE_DIR": "none"])) { cx, _ in
                try cx.assert(false, "always fails")
            }
        } catch let err as PropertyFailureError {
            caught = err
        }
        let failure = try #require(caught)
        #expect(failure.report.formatted().contains("[[[[5]]]]"))

        #expect(truncateValueText("abcdef", maxChars: 4) == "abcd… (2 more characters)")
        #expect(truncateValueText("abcde", maxChars: 4) == "abcd… (1 more character)")
        #expect(truncateValueText("abcd", maxChars: 4) == "abcd")
        #expect(truncateValueText("abcdef", maxChars: 0) == "abcdef")
        #expect(try parseMaxValueChars(" 250 ") == 250)
        #expect(try parseMaxValueChars("") == nil)
        #expect(throws: PropertyConfigurationError.self) { try parseMaxValueChars("-1") }
        #expect(throws: PropertyConfigurationError.self) {
            try checkProperty(Gen.int(in: 0...1), config: PropertyConfig(environment: ["PBT_FAILURE_DIR": "none", "PBT_MAX_VALUE_CHARS": "lots"])) { _, _ in }
        }
    }

    @Test("checkProperty runs examples, shrinks counterexample, persists DB, and replays token")
    func endToEndShrinkAndReplay() throws {
        let tmpDir = FileManager.default.temporaryDirectory
            .appendingPathComponent("tear-pbt-api-\(UUID().uuidString)")
        defer { try? FileManager.default.removeItem(at: tmpDir) }

        let env: [String: String] = [
            "PBT_FAILURE_DIR": tmpDir.path,
            "PBT_SEED": "0x2a",
        ]
        let cfg = PropertyConfig(
            testId: "reverse-challenge",
            title: "array reversal equals original",
            profile: .pr,
            replayCommand: "swift test --package-path pbt/swift --filter reverseChallenge",
            environment: env
        )

        var caughtError: PropertyFailureError?
        do {
            try checkProperty(
                Gen.array(Gen.int(in: 0...50), minLength: 0, maxLength: 16),
                examples: [.case([]), .case([7]), .xfail([1, 2])],
                config: cfg
            ) { cx, xs in
                cx.collect(xs.isEmpty ? "empty" : "non-empty")
                try cx.assert(Array(xs.reversed()) == xs, "reversed array differed from input")
            }
        } catch let err as PropertyFailureError {
            caughtError = err
        }

        let failure = try #require(caughtError)
        let report = failure.report
        #expect(report.counterexampleDescription == "[0, 1]")
        let token = try #require(report.replayToken)
        #expect(token.hasPrefix("tpbt1_"))
        let formatted = report.formatted()
        #expect(formatted.contains("✗ reverse-challenge › default \"array reversal equals original\""))
        #expect(formatted.contains("PBT_REPLAY=\(token)"))

        // Replay token reproduces exact minimal counterexample [0, 1] in 1 run with 0 shrink trials
        let replayCfg = PropertyConfig(
            testId: "reverse-challenge",
            title: "array reversal equals original",
            environment: [
                "PBT_FAILURE_DIR": "none",
                "PBT_REPLAY": token,
            ]
        )
        var replayedValues: [[Int]] = []
        #expect(throws: PropertyFailureError.self) {
            try checkProperty(
                Gen.array(Gen.int(in: 0...50), minLength: 0, maxLength: 16),
                config: replayCfg
            ) { cx, xs in
                replayedValues.append(xs)
                try cx.assert(Array(xs.reversed()) == xs)
            }
        }
        #expect(replayedValues == [[0, 1]])

        // Phase 2 DB pruning: once property passes, persisted .jsonl file is removed
        let dbFile = tmpDir.appendingPathComponent("reverse-challenge.jsonl")
        #expect(FileManager.default.fileExists(atPath: dbFile.path))
        try checkProperty(
            Gen.array(Gen.int(in: 0...50), minLength: 0, maxLength: 16),
            config: cfg
        ) { cx, xs in
            try cx.assert(Array(xs.reversed().reversed()) == xs)
        }
        #expect(!FileManager.default.fileExists(atPath: dbFile.path))
    }

    @Test("xfail example that passes triggers UnexpectedPass health check")
    func xfailUnexpectedPass() throws {
        var caught: PropertyFailureError?
        do {
            try checkProperty(
                Gen.int(in: 0...10),
                examples: [.xfail(5)],
                config: PropertyConfig(environment: ["PBT_FAILURE_DIR": "none"])
            ) { cx, x in
                try cx.assert(x >= 0)
            }
        } catch let err as PropertyFailureError {
            caught = err
        }
        #expect(caught?.healthCheck == .unexpectedPass)
    }

    @Test("FilterTooMuch health check triggers on >90% rejection")
    func filterTooMuchHealthCheck() throws {
        var caught: PropertyFailureError?
        do {
            try checkProperty(
                Gen.int(in: 0...1_000),
                config: PropertyConfig(seed: 1, environment: ["PBT_FAILURE_DIR": "none"])
            ) { _, x in
                try assume(x == 999_999) // always false -> trips early starvation at 50 attempts
            }
        } catch let err as PropertyFailureError {
            caught = err
        }
        #expect(caught?.healthCheck == .filterTooMuch)
    }

    @Test("FlakyFailure health check catches non-deterministic failures on confirmation replay")
    func flakyFailureDetection() throws {
        let tmpDir = FileManager.default.temporaryDirectory
            .appendingPathComponent("tear-pbt-flaky-\(UUID().uuidString)")
        defer { try? FileManager.default.removeItem(at: tmpDir) }

        nonisolated(unsafe) var calls = 0
        var caught: PropertyFailureError?
        do {
            try checkProperty(
                Gen.int(in: 0...100),
                config: PropertyConfig(
                    testId: "flaky-prop",
                    seed: 7,
                    environment: ["PBT_FAILURE_DIR": tmpDir.path]
                )
            ) { cx, _ in
                calls += 1
                try cx.assert(calls != 3, "transient external race")
            }
        } catch let err as PropertyFailureError {
            caught = err
        }
        let err = try #require(caught)
        #expect(err.healthCheck == .flakyFailure)
        #expect(err.report.formatted().contains("PBT_REPLAY=tpbt1_"))
        let entries = FailureDatabase(directory: tmpDir).loadEntries(testId: "flaky-prop")
        #expect(entries.first?.flaky == true)
    }

    @Test("target(score:) rejects NaN/+Inf/-Inf, guides hill-climbing, and stores mutSeed in Phase 4 tokens")
    func targetValidationAndGuidance() throws {
        for bad in [Double.nan, Double.infinity, -Double.infinity] {
            #expect(throws: PropertyUsageError.self) {
                try checkProperty(
                    Gen.int(in: 0...10),
                    config: PropertyConfig(environment: ["PBT_FAILURE_DIR": "none"])
                ) { cx, _ in
                    try cx.target(bad)
                }
            }
        }

        let needleProfile = Profile(name: "needle", maxRuns: 20, targetSteps: 40, slowCaseMs: nil)
        var phase4Err: PropertyFailureError?
        do {
            try checkProperty(
                Gen.int(in: 0...1_000),
                config: PropertyConfig(
                    profile: needleProfile,
                    seed: 12,
                    environment: ["PBT_FAILURE_DIR": "none"]
                )
            ) { cx, x in
                try cx.target(-Double(abs(x - 333)), label: "near-333")
                try cx.assert(x != 333)
            }
        } catch let err as PropertyFailureError {
            phase4Err = err
        }
        let found = try #require(phase4Err)
        #expect(found.report.counterexampleDescription == "333")
        let tok = try #require(found.report.replayToken)
        let dec = try decodeToken(tok)
        #expect(dec.seed == deriveSubseed(baseSeed: 12, index: 11, streamTag: SubseedTag.target))

        // Pass 6.3 full-width UInt64 lexicographic borrow shrinks (4, 1) -> (0, 500)
        var borrowErr: PropertyFailureError?
        do {
            try checkProperty(
                Gen.tuple(Gen.int(in: 0...5), Gen.uint64()),
                config: PropertyConfig(seed: 30, environment: ["PBT_FAILURE_DIR": "none"])
            ) { cx, pair in
                try cx.assert(pair.0 < 1 && pair.1 < 500)
            }
        } catch let err as PropertyFailureError {
            borrowErr = err
        }
        #expect(borrowErr?.report.counterexampleDescription == "(0, 500)")
    }

    @Test("Self-property: atomRank and rankToValue form a bijection across random u64 domains")
    func selfPropertyAtomRankBijection() throws {
        let domainGen = Gen.record { d -> (UInt64, UInt64, UInt64) in
            let fullWidth = try d.draw(Gen.bool(p: 0.2))
            if fullWidth {
                let v = try d.draw(Gen.uint64())
                let z = try d.draw(Gen.uint64())
                return (v, 0, z)
            } else {
                let w = try d.draw(Gen.uint64(in: 1...UInt64.max))
                let v = try d.draw(Gen.uint64(in: 0...(w - 1)))
                let z = try d.draw(Gen.uint64(in: 0...(w - 1)))
                return (v, w, z)
            }
        }

        try checkProperty(
            domainGen,
            config: PropertyConfig(seed: 2026, environment: ["PBT_FAILURE_DIR": "none"])
        ) { cx, triple in
            let (v, w, z) = triple
            let r = atomRank(value: v, width: w, shrinkToward: z)
            let roundtrip = rankToValue(rank: r, width: w, shrinkToward: z)
            try cx.assert(roundtrip == v, "expected \(v), got \(roundtrip)")
            try cx.assert(atomRank(value: z, width: w, shrinkToward: z) == 0)
        }
    }

    @Test("Self-property: Unicode string tapes round-trip through tpbt1_ tokens and replay identically")
    func selfPropertyTokenAndUnicodeReplay() throws {
        let seedGen = Gen.uint64()
        let strGen = Gen.string(minLength: 0, maxLength: 24, charset: .unicode)

        try checkProperty(
            seedGen,
            config: PropertyConfig(seed: 99, environment: ["PBT_FAILURE_DIR": "none"])
        ) { cx, trialSeed in
            let src = ChoiceSource(rng: SplitMix64(seed: trialSeed), biasEnabled: true)
            let generated = try strGen.drawRoot(from: src)
            let tok = encodeToken(seed: trialSeed, plainTape: src.output)
            let decoded = try decodeToken(tok)
            try cx.assert(encodeToken(seed: decoded.seed, tape: decoded.tape) == tok)
            let pt = decoded.tape
            let replaySrc = ChoiceSource(replayTape: pt)
            let replayed = try strGen.drawRoot(from: replaySrc)
            try cx.assert(replayed == generated)
            try cx.assert(replaySrc.output == pt)
        }
    }

    @Test("Opt-in demo failing property for CLI report & PBT_REPLAY verification")
    func demoPrefixBoundBugWhenEnabled() throws {
        guard ProcessInfo.processInfo.environment["TEAR_DEMO_FAIL"] == "1" else {
            return
        }
        let pairGen = Gen.tuple(
            Gen.string(minLength: 0, maxLength: 12, charset: .unicode),
            Gen.string(minLength: 0, maxLength: 12, charset: .unicode)
        )
        try checkProperty(
            pairGen,
            config: PropertyConfig(
                testId: "utf16-vs-scalar-order",
                title: "UTF-16 code unit order agrees with Unicode scalar order",
                seed: 42,
                showStats: true,
                replayCommand: "swift test --package-path pbt/swift --filter demoPrefixBoundBugWhenEnabled"
            )
        ) { cx, pair in
            let (a, b) = pair
            cx.collect(a.unicodeScalars.allSatisfy(\.isASCII) && b.unicodeScalars.allSatisfy(\.isASCII) ? "ascii" : "non-ascii")
            let scalarLess = a.unicodeScalars.lexicographicallyPrecedes(b.unicodeScalars)
            let utf16Less = a.utf16.lexicographicallyPrecedes(b.utf16)
            try cx.assert(
                scalarLess == utf16Less,
                "UTF-16 order (\(utf16Less)) != Unicode scalar order (\(scalarLess))"
            )
        }
    }
}
