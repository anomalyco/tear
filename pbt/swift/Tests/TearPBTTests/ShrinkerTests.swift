import Testing
@testable import TearPBT

@Suite("Shrinker and Statistics")
struct ShrinkerTests {
    @Test("the core's shrinker reduces a failure and shrinks the secondary bug it harvests")
    func coupledAndSecondaryBugHarvesting() throws {
        let gen = Gen.int(in: -100...100)
        let primaryOrigin = FailureOrigin(property: "P_NEG", operatorPath: "neg", verdict: "assertionFailed")
        let secondaryOrigin = FailureOrigin(property: "P_POS", operatorPath: "pos", verdict: "assertionFailed")

        func eval(_ tape: PlainTape) -> (FailureOrigin?, PlainTape, Int?) {
            let src = ChoiceSource(replayTape: tape)
            guard let v = try? gen.drawRoot(from: src) else { return (nil, src.output, nil) }
            if v <= -50 { return (primaryOrigin, src.output, v) }
            if v >= 10 { return (secondaryOrigin, src.output, v) }
            return (nil, src.output, v)
        }

        // Start from -87
        let initSrc = ChoiceSource(rng: SplitMix64(seed: 1), biasEnabled: false)
        let sp = initSrc.beginSpan(.arg)
        _ = try initSrc.recordExploredAtom(value: UInt64(bitPattern: Int64(-87) - Int64(-100)), width: 201, shrinkToward: 100)
        initSrc.endSpan(sp)
        let (_, startTape, startVal) = eval(initSrc.output)
        let v0 = try #require(startVal)

        let res = try shrinkWithCore(
            initialTape: startTape,
            initialValue: v0,
            targetOrigin: primaryOrigin,
            maxTrials: 1_000,
            evaluate: eval
        )
        #expect(res.bestValue == -50)
        // The positive mirror +50 raised P_POS: harvested, then shrunk on its own.
        #expect(res.secondary.map(\.origin) == [secondaryOrigin])
        #expect(res.secondary.first?.value == 10)
    }

    @Test("the statistics table lists categories and tags in §8.3 order")
    func statisticsFormatting() throws {
        let gen = Gen.int(in: 0...99)
        var cfg = PropertyConfig(testId: "sql-prefix-bound", seed: 5, environment: ["PBT_FAILURE_DIR": "none"])
        cfg.profile.maxShrinkTrials = 0
        // Fails on the 60th trial, so the report carries the statistics of the 59 before it.
        nonisolated(unsafe) var calls = 0
        var failure: PropertyFailureError?
        do {
            try checkProperty(gen, config: cfg) { cx, n in
                calls += 1
                cx.collect(n % 5 == 0 ? "exact" : "extended")
                try cx.assert(calls < 60, "the 60th trial")
            }
        } catch let err as PropertyFailureError {
            failure = err
        }
        let err = try #require(failure)
        let table = try #require(err.report.statisticsSection)
        let report = try #require(err.propertyReport)
        #expect(report.runs == 59)
        let extended = try #require(report.statistics.first { $0.tag == "extended" })
        let exact = try #require(report.statistics.first { $0.tag == "exact" })
        #expect(extended.runs + exact.runs == 59)
        let pct = { (k: Int) in String(format: "%5.1f", Double(k) * 100.0 / 59.0) }
        #expect(table.hasPrefix("Statistics for \"sql-prefix-bound\" (59 valid runs, 0 rejected):\n  [events]\n"))
        #expect(table.contains("    extended : \(pct(extended.runs))% (\(extended.runs)/59 runs, \(extended.hits) hits)"))
        #expect(table.contains("    exact    : \(pct(exact.runs))% (\(exact.runs)/59 runs, \(exact.hits) hits)"))
    }
}
