import Foundation
import Testing
import TearPBT

@Suite("Data generation: edges, labels, sampling, reports and coverage")
struct DataGenerationTests {
    static let edgeValues: Set<Int> = [0, 1, 127, 255, 32_767, 65_535, 1_000_000]

    func edgeHits(_ gen: Gen<Int>, seeds: UInt64) throws -> Int {
        var hits = 0
        for s in 0..<seeds {
            let src = ChoiceSource(rng: SplitMix64(seed: s))
            if Self.edgeValues.contains(try gen.draw(from: src)) { hits += 1 }
        }
        return hits
    }

    @Test("edges are on by default and edges(false) removes them")
    func edgesDefaultAndOff() throws {
        let count = Gen.int(in: 0...1_000_000)
        #expect(try edgeHits(count, seeds: 400) > 20)
        #expect(try edgeHits(count.edges(false), seeds: 400) == 0)
        #expect(try edgeHits(Gen.edges(count, false), seeds: 400) == 0)
    }

    @Test("the innermost edges wins and the outer setting is restored")
    func edgesNesting() throws {
        let count = Gen.int(in: 0...1_000_000)
        let pair = Gen.tuple(count.edges(true), count).edges(false)
        var inner = 0
        var outer = 0
        for s in 0..<UInt64(400) {
            let (a, b) = try pair.draw(from: ChoiceSource(rng: SplitMix64(seed: s)))
            if Self.edgeValues.contains(a) { inner += 1 }
            if Self.edgeValues.contains(b) { outer += 1 }
        }
        #expect(inner > 20)
        #expect(outer == 0)
    }

    static let tool: Gen<String> = Gen.oneOf([
        Gen.int(in: 0...3).map { "read \($0)" }.label("tool:read"),
        Gen.int(in: 10...99).map { "shell \($0)" }.label("tool:shell"),
    ])
    static let noDB = PropertyConfig(environment: ["PBT_FAILURE_DIR": "none"])

    @Test("sample is deterministic")
    func sampleDeterministic() throws {
        let a = try Self.tool.sample(seed: 42, count: 20)
        let b = try Self.tool.sample(seed: 42, count: 20)
        #expect(a.count == 20)
        #expect(a.map(\.value) == b.map(\.value))
        #expect(a.map(\.token) == b.map(\.token))
        #expect(try Self.tool.sample(seed: 43, count: 20).map(\.value) != a.map(\.value))
    }

    @Test("sample draws the same values as the property's Phase 3 with the same seed")
    func sampleMatchesPhase3() throws {
        var seen: [String] = []
        var cfg = Self.noDB
        cfg.seed = 7
        cfg.profile = Profile(name: "thirty", maxRuns: 30)
        try checkProperty(Self.tool, config: cfg) { _, v in seen.append(v) }
        #expect(try Self.tool.sample(seed: 7, count: 30).map(\.value) == seen)
    }

    @Test("tokens regenerate their values; other generators' tokens are refused")
    func regenerateRoundTrip() throws {
        for s in try Self.tool.sample(seed: 1, count: 25) {
            #expect(try Self.tool.regenerate(s.token) == s.value)
            #expect(s.labels == [s.value.hasPrefix("read") ? "tool:read" : "tool:shell"])
        }
        let other = Gen.array(Gen.int(in: 0...1000), minLength: 3, maxLength: 8)
        let bad = try other.sample(seed: 1, count: 1)[0]
        #expect(throws: SampleError.self) { _ = try Self.tool.regenerate(bad.token) }
    }

    @Test("regenerate maps an over-long draw to SampleError.dataTooLarge, like sample")
    func regenerateDataTooLarge() throws {
        // The empty tape lets the generator draw past the tape; 70,000 minimum elements exceed
        // ChoiceSource.maxTapeAtoms (65,536), which the raw ChoiceError would otherwise leak.
        let g = Gen.array(Gen.constant(0), minLength: 70_000, maxLength: 70_000)
        let token = try encodeToken(seed: 1, plainTape: PlainTape())
        do {
            _ = try g.regenerate(token)
            Issue.record("expected SampleError.dataTooLarge")
        } catch let error as SampleError {
            #expect(error == .dataTooLarge)
        }
    }

    @Test("a draw past the span cap is SampleError.dataTooLarge in sample and a DataTooLarge health check in a property")
    func spanCapSampleAndProperty() throws {
        // Each element draws one Elem span and one tuple Custom span, plus Arg and Collection,
        // so 40,000 elements cross the span cap while staying under the atom cap, and
        // 32,767 elements is exactly at it.
        let overSpan = Gen.array(Gen.tuple(Gen.constant(0), Gen.constant(0)), minLength: 40_000, maxLength: 40_000)
        do {
            _ = try overSpan.sample(seed: 1, count: 1)
            Issue.record("expected SampleError.dataTooLarge")
        } catch let error as SampleError {
            #expect(error == .dataTooLarge)
        }
        var cfg = Self.noDB
        cfg.seed = 1
        cfg.profile = Profile(name: "one", maxRuns: 1)
        do {
            try checkProperty(overSpan, config: cfg) { _, _ in }
            Issue.record("expected a DataTooLarge health check")
        } catch let err as PropertyFailureError {
            #expect(err.healthCheck == .dataTooLarge)
        }
        let atCap = Gen.array(Gen.tuple(Gen.constant(0), Gen.constant(0)), minLength: 32_767, maxLength: 32_767)
        #expect(try atCap.sample(seed: 1, count: 1)[0].value.count == 32_767)
    }

    @Test("a zero-atom filter past the span cap is DataTooLarge, not a filter rejection")
    func filterSpanCapIsDataTooLarge() throws {
        // constant(0) draws no atoms, so only the span cap stops the retry loop: Arg + one Alt
        // per attempt. Overflow must win over the FilterRejected an exhausted loop would throw.
        let never = Gen.constant(0).filter(maxTries: 70_000) { _ in false }
        do {
            _ = try never.sample(seed: 1, count: 1)
            Issue.record("expected SampleError.dataTooLarge")
        } catch let error as SampleError {
            #expect(error == .dataTooLarge)
        }
        var cfg = Self.noDB
        cfg.seed = 1
        cfg.profile = Profile(name: "one", maxRuns: 1)
        do {
            try checkProperty(never, config: cfg) { _, _ in }
            Issue.record("expected a DataTooLarge health check")
        } catch let err as PropertyFailureError {
            #expect(err.healthCheck == .dataTooLarge)
        }
    }

    @Test("regenerate and drawRoot crossing the span cap on the last span are dataTooLarge")
    func regenerateSpanCapTrailingSpan() throws {
        // The outer tuple adds spans but no atoms, so the replayed atoms still match the
        // token tape exactly; only the completion check in drawRoot can catch the crossing,
        // which happens after the last atom.
        let atCap = Gen.array(Gen.tuple(Gen.constant(0), Gen.constant(0)), minLength: 32_767, maxLength: 32_767)
        let token = try atCap.sample(seed: 1, count: 1)[0].token
        let wider = Gen.tuple(atCap, Gen.constant(()))
        do {
            _ = try wider.regenerate(token)
            Issue.record("expected SampleError.dataTooLarge")
        } catch let error as SampleError {
            #expect(error == .dataTooLarge)
        }
        let tape = try decodeToken(token).tape
        do {
            _ = try wider.drawRoot(from: ChoiceSource(replayTape: tape))
            Issue.record("expected ChoiceError.dataTooLarge")
        } catch let error as ChoiceError {
            #expect(error == .dataTooLarge)
        }
    }

    @Test("sample skips filter rejections and gives up when nothing passes")
    func sampleFilters() throws {
        let even = Gen.int(in: 0...100).filter(maxTries: 1) { $0 % 2 == 0 }
        #expect(try even.sample(seed: 5, count: 10).allSatisfy { $0.value % 2 == 0 })
        let none = Gen.int(in: 0...100).filter(maxTries: 1) { _ in false }
        #expect(throws: SampleError.self) { _ = try none.sample(seed: 5, count: 3) }
    }

    @Test("a passing run reports runs, statistics with labels, and best targets")
    func passingReport() throws {
        var cfg = Self.noDB
        cfg.seed = 3
        cfg.profile = Profile(name: "fifty", maxRuns: 50)
        let g = Gen.oneOf([Gen.int(in: 0...100).label("n"), Gen.constant(-1).label("neg")])
        let report = try checkProperty(g, config: cfg) { cx, v in
            cx.collect(v % 2 == 0 ? "even" : "odd", category: "parity")
            try cx.target(Double(v), label: "big")
        }
        #expect(report.status == .passed)
        #expect(report.failure == nil)
        #expect(report.seed == 3 && report.runs == 50 && report.rejected == 0)
        let events = report.statistics.filter { $0.category == "events" }
        #expect(events.map(\.tag).sorted() == ["n", "neg"])
        #expect(events.map(\.runs).reduce(0, +) == 50)
        #expect(report.statistics.filter { $0.category == "parity" }.map(\.runs).reduce(0, +) == 50)
        #expect(report.targets.count == 1 && report.targets[0].label == "big" && report.targets[0].score >= 90)
    }

    @Test("a failure carries the counterexample and token in its report")
    func failingReport() throws {
        var cfg = Self.noDB
        cfg.seed = 3
        let n = Gen.int(in: 0...100)
        do {
            try checkProperty(n, config: cfg) { cx, v in
                if v >= 10 { try cx.fail("planted: too big") }
            }
            Issue.record("expected the planted bug to fail")
        } catch let err as PropertyFailureError {
            #expect(err.description.contains("PBT_REPLAY="))
            let report = try #require(err.propertyReport)
            #expect(report.status == .failed)
            let f = try #require(report.failure)
            #expect(f.message.contains("planted"))
            #expect(f.counterexample == "10")
            #expect(try n.regenerate(try #require(f.token)) == 10)
        }
    }

    /// About 10% of values are "rare"; "common" is everything else.
    static let kind = Gen.frequency([
        (9, Gen.int(in: 0...100).label("common")),
        (1, Gen.int(in: 0...100).label("rare")),
    ])

    func config(runs: Int) -> PropertyConfig {
        var cfg = Self.noDB
        cfg.seed = 11
        cfg.profile = Profile(name: "custom", maxRuns: runs)
        return cfg
    }

    @Test("met coverage passes without extra runs")
    func coverageMet() throws {
        let report = try checkProperty(Self.kind, config: config(runs: 200).cover("common", 50).cover("rare", 1)) { _, _ in }
        #expect(report.runs == 200)
        #expect(report.coverage.map(\.label) == ["common", "rare"])
        #expect(report.coverage.allSatisfy { $0.status == .met })
        #expect(report.neverHit.isEmpty)
    }

    @Test("uncertain coverage extends Phase 3 in batches of 100")
    func coverageExtends() throws {
        let report = try checkProperty(Self.kind, config: config(runs: 100).cover("rare", 5)) { _, _ in }
        #expect(report.coverage[0].status == .met)
        #expect(report.runs > 100 && report.runs % 100 == 0)
    }

    @Test("a planted shortfall fails with InsufficientCoverage")
    func coverageShortfall() throws {
        do {
            try checkProperty(Self.kind, config: config(runs: 100).cover("rare", 30)) { _, _ in }
            Issue.record("expected InsufficientCoverage")
        } catch let err as PropertyFailureError {
            #expect(err.healthCheck == .insufficientCoverage)
            #expect(err.description.contains("InsufficientCoverage"))
            let report = try #require(err.propertyReport)
            #expect(report.failure?.verdict == "InsufficientCoverage")
            #expect(report.coverage[0].status == .insufficient)
        }
    }

    @Test("a declared label that is never hit fails and is listed in neverHit")
    func coverageNeverHit() throws {
        do {
            try checkProperty(Self.kind, config: config(runs: 20).cover("ghost", 0)) { _, _ in }
            Issue.record("expected InsufficientCoverage")
        } catch let err as PropertyFailureError {
            #expect(err.description.contains("never hit"))
            let report = try #require(err.propertyReport)
            #expect(report.neverHit == ["ghost"])
            #expect(report.coverage[0].status == .undecided)
            #expect(report.runs == 2_000)
        }
    }
}

@Suite("set and dictionary drop the labels of rejected duplicates (§4.6, §4.7 label)")
struct RejectedDuplicateLabelTests {
    /// Every key collides, so each entry after the first is a rejected duplicate.
    static let collidingMap = Gen.dictionary(
        keys: Gen.constant(true),
        values: Gen.oneOf([Gen.constant(0).label("zero"), Gen.constant(1).label("one")]),
        minLength: 0,
        maxLength: 8
    )
    /// Every element is equal; the branch that drew it names it.
    static let collidingSet = Gen.set(
        Gen.oneOf([Gen.constant(0).label("a"), Gen.constant(0).label("b")]),
        minLength: 0,
        maxLength: 8
    )

    func config() -> PropertyConfig {
        var cfg = PropertyConfig(environment: ["PBT_FAILURE_DIR": "none"])
        cfg.seed = 11
        cfg.profile = Profile(name: "three-hundred", maxRuns: 300)
        return cfg
    }

    @Test("sample labels only the entries that survive")
    func sampleLabels() throws {
        for s in try Self.collidingMap.sample(seed: 3, count: 200) {
            #expect(s.labels == s.value.values.map { $0 == 0 ? "zero" : "one" })
        }
        var nonempty = 0
        for s in try Self.collidingSet.sample(seed: 3, count: 200) {
            #expect(s.labels.count <= s.value.count)
            if !s.value.isEmpty { nonempty += 1 }
        }
        #expect(nonempty > 0)
    }

    @Test("cover counts only the entries that survive")
    func coverCounts() throws {
        var ones = 0
        let mapReport = try checkProperty(Self.collidingMap, config: config().cover("one", 0)) { _, m in
            if m.values.contains(1) { ones += 1 }
        }
        #expect(mapReport.coverage[0].runs == ones)

        var nonempty = 0
        let setReport = try checkProperty(Self.collidingSet, config: config().cover("a", 0).cover("b", 0)) { _, s in
            if !s.isEmpty { nonempty += 1 }
        }
        #expect(setReport.coverage[0].runs + setReport.coverage[1].runs == nonempty)
    }
}

private struct Scored: Sendable, Hashable {
    let score: Double
}

private struct FloatScored: Sendable, Hashable {
    let score: Float
}

@Suite("set and dictionary count every floating-point NaN as one value (§4.6)")
struct CanonicalFloatDeduplicationTests {
    @Test("a repeated NaN cannot satisfy a minimum set or dictionary length")
    func nanDuplicatesAreRejected() throws {
        let nanSet = Gen.set(Gen.constant(Double.nan), minLength: 2, maxLength: 8)
        #expect(throws: ChoiceError.self) {
            _ = try nanSet.draw(from: ChoiceSource(rng: SplitMix64(seed: 0)))
        }
        let nanMap = Gen.dictionary(
            keys: Gen.constant(Double.nan),
            values: Gen.int(in: 0...9),
            minLength: 2,
            maxLength: 8
        )
        #expect(throws: ChoiceError.self) {
            _ = try nanMap.draw(from: ChoiceSource(rng: SplitMix64(seed: 0)))
        }
    }

    @Test("allowNaN draws leave at most one NaN in a set or dictionary")
    func allowNaNCollectionsDeduplicate() throws {
        let sets = Gen.set(Gen.float64(allowNaN: true), minLength: 0, maxLength: 8)
        let maps = Gen.dictionary(
            keys: Gen.float64(allowNaN: true),
            values: Gen.int(in: 0...9),
            minLength: 0,
            maxLength: 8
        )
        var nanSets = 0
        var nanMaps = 0
        for seed in 0..<UInt64(500) {
            let set = try sets.draw(from: ChoiceSource(rng: SplitMix64(seed: seed)))
            #expect(set.filter { $0.isNaN }.count <= 1)
            if set.contains(where: { $0.isNaN }) { nanSets += 1 }
            let map = try maps.draw(from: ChoiceSource(rng: SplitMix64(seed: seed)))
            #expect(map.keys.filter { $0.isNaN }.count <= 1)
            if map.keys.contains(where: { $0.isNaN }) { nanMaps += 1 }
        }
        #expect(nanSets > 0)
        #expect(nanMaps > 0)
    }

    @Test("uniqueArray's Hashable overload counts NaNs and ±0 as one element")
    func uniqueArrayDefaultKeyIsCanonical() throws {
        // Two distinct NaNs (and 0.0 with -0.0) collapse, so a two-element minimum is unreachable.
        let nanArrays = Gen.uniqueArray(Gen.constant(Double.nan), minLength: 2, maxLength: 8)
        #expect(throws: ChoiceError.self) {
            _ = try nanArrays.draw(from: ChoiceSource(rng: SplitMix64(seed: 0)))
        }
        let zeroArrays = Gen.uniqueArray(
            Gen.oneOf([Gen.constant(0.0), Gen.constant(-0.0)]),
            minLength: 2,
            maxLength: 8
        )
        #expect(throws: ChoiceError.self) {
            _ = try zeroArrays.draw(from: ChoiceSource(rng: SplitMix64(seed: 0)))
        }

        let arrays = Gen.uniqueArray(Gen.float64(allowNaN: true), minLength: 0, maxLength: 8)
        var nanArraysDrawn = 0
        for seed in 0..<UInt64(500) {
            let array = try arrays.draw(from: ChoiceSource(rng: SplitMix64(seed: seed)))
            #expect(array.filter { $0.isNaN }.count <= 1)
            if array.contains(where: { $0.isNaN }) { nanArraysDrawn += 1 }
        }
        #expect(nanArraysDrawn > 0)
    }

    @Test("allowNaN Float draws leave at most one NaN in a set or dictionary")
    func allowNaNFloatCollectionsDeduplicate() throws {
        let sets = Gen.set(Gen.float32(allowNaN: true), minLength: 0, maxLength: 8)
        let maps = Gen.dictionary(
            keys: Gen.float32(allowNaN: true),
            values: Gen.int(in: 0...9),
            minLength: 0,
            maxLength: 8
        )
        var nanSets = 0
        var nanMaps = 0
        for seed in 0..<UInt64(500) {
            let set = try sets.draw(from: ChoiceSource(rng: SplitMix64(seed: seed)))
            #expect(set.filter { $0.isNaN }.count <= 1)
            if set.contains(where: { $0.isNaN }) { nanSets += 1 }
            let map = try maps.draw(from: ChoiceSource(rng: SplitMix64(seed: seed)))
            #expect(map.keys.filter { $0.isNaN }.count <= 1)
            if map.keys.contains(where: { $0.isNaN }) { nanMaps += 1 }
        }
        #expect(nanSets > 0)
        #expect(nanMaps > 0)
    }

    @Test("composite float elements and keys canonicalize NaNs and ±0 recursively")
    func compositeFloatContainersAreCanonical() throws {
        // Array, Set and Dictionary compare their floating-point contents with `==`, which says
        // two NaNs differ, so a repeated composite used to satisfy a two-element minimum. The key
        // now recurses into them, like TypeScript's `canonicalValueKey`.
        let nanArrays = Gen.uniqueArray(Gen.constant([Double.nan]), minLength: 2, maxLength: 8)
        #expect(throws: ChoiceError.self) {
            _ = try nanArrays.draw(from: ChoiceSource(rng: SplitMix64(seed: 0)))
        }
        let nanSets = Gen.set(Gen.constant(Set([Double.nan])), minLength: 2, maxLength: 8)
        #expect(throws: ChoiceError.self) {
            _ = try nanSets.draw(from: ChoiceSource(rng: SplitMix64(seed: 0)))
        }
        let nanDictionaryKeys = Gen.dictionary(
            keys: Gen.constant([Double.nan]),
            values: Gen.int(in: 0...9),
            minLength: 2,
            maxLength: 8
        )
        #expect(throws: ChoiceError.self) {
            _ = try nanDictionaryKeys.draw(from: ChoiceSource(rng: SplitMix64(seed: 0)))
        }
        let nanDictionaryValues = Gen.uniqueArray(
            Gen.constant(["n": Float.nan]), minLength: 2, maxLength: 8
        )
        #expect(throws: ChoiceError.self) {
            _ = try nanDictionaryValues.draw(from: ChoiceSource(rng: SplitMix64(seed: 0)))
        }
        let zeros = Gen.uniqueArray(
            Gen.oneOf([Gen.constant([0.0]), Gen.constant([-0.0])]),
            minLength: 2,
            maxLength: 8
        )
        #expect(throws: ChoiceError.self) {
            _ = try zeros.draw(from: ChoiceSource(rng: SplitMix64(seed: 0)))
        }
    }

    @Test("uniqueArray's key overload canonicalizes floating-point keys too")
    func uniqueArrayKeyedCanonical() throws {
        // A NaN is one key even though Swift says Double.nan != Double.nan, so a two-element
        // minimum is unreachable; the same holds for Float and for -0.0 against +0.0.
        let nanDouble = Gen.uniqueArray(
            Gen.constant(Scored(score: .nan)), minLength: 2, maxLength: 8, by: \.score
        )
        #expect(throws: ChoiceError.self) {
            _ = try nanDouble.draw(from: ChoiceSource(rng: SplitMix64(seed: 0)))
        }
        let nanFloat = Gen.uniqueArray(
            Gen.constant(FloatScored(score: .nan)), minLength: 2, maxLength: 8, by: \.score
        )
        #expect(throws: ChoiceError.self) {
            _ = try nanFloat.draw(from: ChoiceSource(rng: SplitMix64(seed: 0)))
        }
        let zeros = Gen.uniqueArray(
            Gen.oneOf([Gen.constant(Scored(score: 0.0)), Gen.constant(Scored(score: -0.0))]),
            minLength: 2,
            maxLength: 8,
            by: \.score
        )
        #expect(throws: ChoiceError.self) {
            _ = try zeros.draw(from: ChoiceSource(rng: SplitMix64(seed: 0)))
        }
    }
}

/// The §4.6 canonical key, written independently of the library: every NaN is one key and
/// -0.0 equals +0.0.
private func canonicalDoubleKey(_ value: Double) -> UInt64 {
    if value.isNaN { return 0x7FF8_0000_0000_0000 }
    return value == 0.0 ? 0 : value.bitPattern
}

private func canonicalFloatKey(_ value: Float) -> UInt32 {
    if value.isNaN { return 0x7FC0_0000 }
    return value == 0.0 ? 0 : value.bitPattern
}

/// One generated pool of Double and Float values plus the seed the four collection generators
/// draw with. The pools favour the values the canonical key exists for: NaN payloads, ±0 and
/// arbitrary bit patterns (some of which are NaN or infinite too).
private struct DedupScenario: Sendable {
    let doubles: [Double]
    let floats: [Float]
    let seed: UInt64
}

private let dedupScenarioGen: Gen<DedupScenario> = {
    let doubleElement: Gen<Double> = Gen.frequency([
        (2, Gen.constant(0.0)),
        (2, Gen.constant(-0.0)),
        (3, Gen.constant(Double(bitPattern: 0x7FF8_0000_0000_0001))),
        (3, Gen.constant(Double(bitPattern: 0xFFF8_0000_0000_0002))),
        (2, Gen.uint64().map { Double(bitPattern: $0) }),
    ])
    let floatElement: Gen<Float> = Gen.frequency([
        (2, Gen.constant(0.0)),
        (2, Gen.constant(-0.0)),
        (3, Gen.constant(Float(bitPattern: 0x7FC0_0001))),
        (3, Gen.constant(Float(bitPattern: 0xFFC0_0002))),
        (2, Gen.uint32().map { Float(bitPattern: $0) }),
    ])
    let doubles = Gen.array(doubleElement, minLength: 1, maxLength: 8)
    let floats = Gen.array(floatElement, minLength: 1, maxLength: 8)
    return Gen.tuple(doubles, floats, Gen.uint64()).map { fields in
        DedupScenario(doubles: fields.0, floats: fields.1, seed: fields.2)
    }
}()

private func checkDoubleDedupAgreement(cx: PropertyContext, pool: [Double], seed: UInt64) throws {
    let element = Gen.constantFrom(pool)
    let arrays = Gen.uniqueArray(element, minLength: 0, maxLength: 8)
    let keyed = Gen.uniqueArray(element, minLength: 0, maxLength: 8, by: { $0 })
    let sets = Gen.set(element, minLength: 0, maxLength: 8)
    let maps = Gen.dictionary(keys: element, values: Gen.constant(0), minLength: 0, maxLength: 8)

    let plain = try arrays.drawRoot(from: ChoiceSource(rng: SplitMix64(seed: seed)))
    let keyedArray = try keyed.drawRoot(from: ChoiceSource(rng: SplitMix64(seed: seed)))
    let set = try sets.drawRoot(from: ChoiceSource(rng: SplitMix64(seed: seed)))
    let map = try maps.drawRoot(from: ChoiceSource(rng: SplitMix64(seed: seed)))

    let plainKeys = plain.map(canonicalDoubleKey)
    let keyedKeys = keyedArray.map(canonicalDoubleKey)
    let setKeys = set.map(canonicalDoubleKey)
    let mapKeys = map.keys.map(canonicalDoubleKey)

    try cx.assert(Set(plainKeys).count == plainKeys.count, "uniqueArray has duplicate keys: \(plain)")
    try cx.assert(Set(keyedKeys).count == keyedKeys.count, "keyed uniqueArray has duplicate keys: \(keyedArray)")
    try cx.assert(Set(setKeys).count == setKeys.count, "set has duplicate keys: \(set)")
    try cx.assert(Set(mapKeys).count == mapKeys.count, "dictionary has duplicate keys: \(map.keys)")
    try cx.assert(plainKeys == keyedKeys, "uniqueArray overloads disagree: \(plain) vs \(keyedArray)")
    try cx.assert(
        plainKeys.count == setKeys.count && Set(plainKeys) == Set(setKeys),
        "set disagrees with uniqueArray: \(plain) vs \(set)"
    )
    try cx.assert(
        plainKeys.count == mapKeys.count && Set(plainKeys) == Set(mapKeys),
        "dictionary disagrees with uniqueArray: \(plain) vs \(map.keys)"
    )
}

private func checkFloatDedupAgreement(cx: PropertyContext, pool: [Float], seed: UInt64) throws {
    let element = Gen.constantFrom(pool)
    let arrays = Gen.uniqueArray(element, minLength: 0, maxLength: 8)
    let keyed = Gen.uniqueArray(element, minLength: 0, maxLength: 8, by: { $0 })
    let sets = Gen.set(element, minLength: 0, maxLength: 8)
    let maps = Gen.dictionary(keys: element, values: Gen.constant(0), minLength: 0, maxLength: 8)

    let plain = try arrays.drawRoot(from: ChoiceSource(rng: SplitMix64(seed: seed)))
    let keyedArray = try keyed.drawRoot(from: ChoiceSource(rng: SplitMix64(seed: seed)))
    let set = try sets.drawRoot(from: ChoiceSource(rng: SplitMix64(seed: seed)))
    let map = try maps.drawRoot(from: ChoiceSource(rng: SplitMix64(seed: seed)))

    let plainKeys = plain.map(canonicalFloatKey)
    let keyedKeys = keyedArray.map(canonicalFloatKey)
    let setKeys = set.map(canonicalFloatKey)
    let mapKeys = map.keys.map(canonicalFloatKey)

    try cx.assert(Set(plainKeys).count == plainKeys.count, "Float uniqueArray has duplicate keys: \(plain)")
    try cx.assert(Set(keyedKeys).count == keyedKeys.count, "Float keyed uniqueArray has duplicate keys: \(keyedArray)")
    try cx.assert(Set(setKeys).count == setKeys.count, "Float set has duplicate keys: \(set)")
    try cx.assert(Set(mapKeys).count == mapKeys.count, "Float dictionary has duplicate keys: \(map.keys)")
    try cx.assert(plainKeys == keyedKeys, "Float uniqueArray overloads disagree: \(plain) vs \(keyedArray)")
    try cx.assert(
        plainKeys.count == setKeys.count && Set(plainKeys) == Set(setKeys),
        "Float set disagrees with uniqueArray: \(plain) vs \(set)"
    )
    try cx.assert(
        plainKeys.count == mapKeys.count && Set(plainKeys) == Set(mapKeys),
        "Float dictionary disagrees with uniqueArray: \(plain) vs \(map.keys)"
    )
}

@Suite("uniqueArray, set and dictionary share one canonical floating-point key (§4.6)")
struct CanonicalDedupAgreementPropertyTests {
    @Test("arbitrary pools of NaNs, ±0 and other floats dedup identically in all four generators")
    func canonicalKeyAgreement() throws {
        var cfg = PropertyConfig(seed: 20_261_207)
        cfg.profile = Profile(name: "dedup-verify", maxRuns: 300, targetSteps: 0, slowCaseMs: nil)
        cfg.environment = ["PBT_FAILURE_DIR": "none"]
        try checkProperty(dedupScenarioGen, config: cfg) { cx, scenario in
            try checkDoubleDedupAgreement(cx: cx, pool: scenario.doubles, seed: scenario.seed)
            try checkFloatDedupAgreement(cx: cx, pool: scenario.floats, seed: scenario.seed &+ 1)
        }
    }
}
