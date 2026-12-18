import Foundation
import Testing
@testable import TearPBT

private struct CharTableJSON: Decodable {
    struct SegmentJSON: Decodable {
        let label: String
        let start: UInt32
        let end: UInt32
        let rank_offset: UInt64
        let count: UInt64
    }
    struct CharsetJSON: Decodable {
        let total: UInt64
        let segments: [SegmentJSON]
    }
    let edge_codepoints: [UInt32]
    let charsets: [String: CharsetJSON]
}

@Suite("Core Generators and CharTable")
struct GeneratorTests {
    @Test("CharTable matches pbt/spec/data/char_table.json exactly")
    func charTableMatchesNormativeJSON() throws {
        let fileURL = URL(fileURLWithPath: #filePath)
            .deletingLastPathComponent()
            .deletingLastPathComponent()
            .deletingLastPathComponent()
            .deletingLastPathComponent()
            .appendingPathComponent("spec/data/char_table.json")
        let data = try Data(contentsOf: fileURL)
        let parsed = try JSONDecoder().decode(CharTableJSON.self, from: data)
        #expect(CharTable.edgeCodepoints == parsed.edge_codepoints)
        for cs in StringCharset.allCases {
            let expected = try #require(parsed.charsets[cs.rawValue])
            #expect(CharTable.size(of: cs) == expected.total)
            let actualSegs = CharTable.segments(of: cs)
            #expect(actualSegs.count == expected.segments.count)
            for (act, exp) in zip(actualSegs, expected.segments) {
                #expect(act == CharSegment(
                    label: exp.label,
                    start: exp.start,
                    end: exp.end,
                    rankOffset: exp.rank_offset,
                    count: exp.count
                ))
            }
        }
        #expect(CharTable.rankToScalar(charset: .unicode, rank: 0) == "a")
        #expect(CharTable.rankToScalar(charset: .unicode, rank: CharTable.totalUnicodeScalars - 1).value == 0x10FFFA)
    }

    @Test("Empty-tape replay produces minimal rank-0 values across core generators")
    func emptyTapeProducesMinimalValues() throws {
        #expect(try Gen.bool().drawRoot(from: ChoiceSource(replayTape: PlainTape())) == false)
        #expect(try Gen.int(in: -50...50).drawRoot(from: ChoiceSource(replayTape: PlainTape())) == 0)
        #expect(try Gen.int(in: 10...500, origin: 100).drawRoot(from: ChoiceSource(replayTape: PlainTape())) == 100)
        #expect(try Gen.float64(in: -100...100).drawRoot(from: ChoiceSource(replayTape: PlainTape())) == 0.0)
        #expect(try Gen.string(minLength: 2, maxLength: 6).drawRoot(from: ChoiceSource(replayTape: PlainTape())) == "aa")
    }

    @Test("Gen.character and Gen.unicodeScalar draw one scalar from the charset, like Gen.string")
    func characterDrawsOneScalarOfItsCharset() throws {
        for cs in StringCharset.allCases {
            let edges = Set(CharTable.edgeRanks(of: cs))
            var edgeHits = 0
            for seed in 0..<UInt64(400) {
                let char = try Gen.character(charset: cs)
                    .drawRoot(from: ChoiceSource(rng: SplitMix64(seed: seed), biasEnabled: true))
                #expect(char.unicodeScalars.count == 1)
                let scalar = try #require(char.unicodeScalars.first)
                let rank = try #require(CharTable.scalarToRank(charset: cs, scalar: scalar))
                if edges.contains(rank) { edgeHits += 1 }

                let replayed = try Gen.unicodeScalar(charset: cs)
                    .drawRoot(from: ChoiceSource(rng: SplitMix64(seed: seed), biasEnabled: true))
                #expect(replayed == scalar)
            }
            if cs == .unicode {
                #expect(edgeHits > 20, "the 1-in-8 edge bias produced \(edgeHits) edges in 400 draws")
            }
        }

        // Rank 0 is "a" in every charset, and an empty tape replays the simplest character.
        #expect(try Gen.character().drawRoot(from: ChoiceSource(replayTape: PlainTape())) == "a")
        #expect(try Gen.character(charset: .asciiPrintable).drawRoot(from: ChoiceSource(replayTape: PlainTape())) == "a")
        #expect(try Gen.unicodeScalar().drawRoot(from: ChoiceSource(replayTape: PlainTape())) == "a")
        #expect(try Character.arbitrary.drawRoot(from: ChoiceSource(replayTape: PlainTape())) == "a")
        #expect(try Unicode.Scalar.arbitrary.drawRoot(from: ChoiceSource(replayTape: PlainTape())) == "a")
    }

    @Test("Gen.character records the same character atom as Gen.string's characters")
    func characterMatchesStringCharacters() throws {
        let charset = StringCharset.unicode
        let oneChar = Gen.string(minLength: 1, maxLength: 1, charset: charset)
        for seed in 0..<UInt64(100) {
            let src = ChoiceSource(rng: SplitMix64(seed: seed), biasEnabled: true)
            let char = try Gen.character(charset: charset).drawRoot(from: src)
            // Gen.string draws one mandatory-element atom before its first character.
            var tape = src.output
            tape.atoms.insert(ChoiceAtom(value: 0, width: 1), at: 0)
            tape.spans = []
            let replayed = try oneChar.drawRoot(from: ChoiceSource(replayTape: tape))
            #expect(replayed == String(char))
        }

        // Gen.string is Gen.string(of: Gen.character(charset:)), choices and spans included.
        for seed in 0..<UInt64(40) {
            let plain = ChoiceSource(rng: SplitMix64(seed: seed), biasEnabled: true)
            let viaCharacters = ChoiceSource(rng: SplitMix64(seed: seed), biasEnabled: true)
            let a = try Gen.string(minLength: 0, maxLength: 12, charset: .unicode).drawRoot(from: plain)
            let b = try Gen.string(of: Gen.character(charset: .unicode), maxLength: 12).drawRoot(from: viaCharacters)
            #expect(a == b)
            #expect(plain.output == viaCharacters.output)
        }
    }

    @Test("Gen.string(of:) counts Characters within its bounds and keeps a custom alphabet")
    func stringOfBoundsAndAlphabet() throws {
        let binary = Gen.string(of: Gen.constantFrom("a", "b"), minLength: 1, maxLength: 20)
        for seed in 0..<UInt64(100) {
            let s = try binary.drawRoot(from: ChoiceSource(rng: SplitMix64(seed: seed), biasEnabled: true))
            #expect((1...20).contains(s.count))
            #expect(s.allSatisfy { $0 == "a" || $0 == "b" }, "unexpected character in \(s.debugDescription)")
        }
        let bounded = Gen.string(of: Gen.character(charset: .alphanumeric), minLength: 3, maxLength: 5)
        for seed in 0..<UInt64(100) {
            let s = try bounded.drawRoot(from: ChoiceSource(rng: SplitMix64(seed: seed), biasEnabled: true))
            #expect((3...5).contains(s.count), "count \(s.count) outside 3...5")
            #expect(s.unicodeScalars.allSatisfy { $0.isASCII }, "unexpected non-ASCII scalar in \(s.debugDescription)")
        }
        #expect(try Gen.string(of: Gen.character(), minLength: 2, maxLength: 6)
            .drawRoot(from: ChoiceSource(replayTape: PlainTape())) == "aa")
    }

    @Test("Gen.string(of:) joins adjacent grapheme clusters, as String does")
    func stringOfJoinsGraphemes() throws {
        // Two Characters, "a" then a combining acute accent, are one Character in the String.
        let gen = Gen.string(of: Gen.constantFrom("a", "\u{0301}"), minLength: 2, maxLength: 2)
        var merged = false
        for seed in 0..<UInt64(200) {
            let s = try gen.drawRoot(from: ChoiceSource(rng: SplitMix64(seed: seed), biasEnabled: true))
            if s.count == 1 && s.unicodeScalars.count == 2 { merged = true }
        }
        #expect(merged)
        // So do CR and LF, which are both in the `.ascii` charset: UAX #29 GB3 makes them one
        // Character, so a string of two drawn Characters can have `count == 1`. A Character count
        // is not the requested length.
        #expect("\r\n".count == 1 && "\r\n".unicodeScalars.count == 2)
        let crlf = Gen.string(of: Gen.constantFrom("\r", "\n"), minLength: 2, maxLength: 2)
        var coalesced = false
        for seed in 0..<UInt64(200) {
            let s = try crlf.drawRoot(from: ChoiceSource(rng: SplitMix64(seed: seed), biasEnabled: true))
            if s == "\r\n" && s.count == 1 && s.unicodeScalars.count == 2 { coalesced = true }
        }
        #expect(coalesced)
    }

    @Test("Gen.string(of:) shrinks to the shortest failing string of its generator's simplest characters")
    func stringOfShrinksToShortest() throws {
        let gen = Gen.string(of: Gen.character(), minLength: 1, maxLength: 12)
        var cfg = PropertyConfig(seed: 11, environment: ["PBT_FAILURE_DIR": "none"])
        cfg.profile = Profile(name: "ten", maxRuns: 10)
        var failure: PropertyFailureError?
        do {
            try checkProperty(gen, config: cfg) { cx, s in
                try cx.assert(s.isEmpty, "planted: non-empty")
            }
        } catch let err as PropertyFailureError {
            failure = err
        }
        let summary = try #require(failure?.propertyReport?.failure)
        #expect(summary.counterexample == "\"a\"")
        #expect(try gen.regenerate(try #require(summary.token)) == "a")
    }

    @Test("Self-property: Gen.character draws one scalar of its charset; Gen.string(of:) stays in bounds and shrinks to the shortest")
    func selfPropertyCharacterAndStringOf() throws {
        struct Case: Sendable {
            let charset: StringCharset
            let textCharset: StringCharset
            let seed: UInt64
        }
        let caseGen = Gen.record { d in
            Case(
                charset: try d.draw(Gen.constantFrom(StringCharset.allCases)),
                // Only charsets whose scalars never merge into one Character: `.ascii` draws CR and
                // LF, which String coalesces into the single grapheme cluster "\r\n" (UAX #29 GB3),
                // so a Character-count bound is not a scalar-count bound there.
                textCharset: try d.draw(Gen.constantFrom(StringCharset.alphanumeric, .asciiPrintable)),
                seed: try d.draw(Gen.uint64())
            )
        }
        try checkProperty(
            caseGen,
            config: PropertyConfig(seed: 5, environment: ["PBT_FAILURE_DIR": "none"])
        ) { cx, c in
            let char = try Gen.character(charset: c.charset)
                .drawRoot(from: ChoiceSource(rng: SplitMix64(seed: c.seed), biasEnabled: true))
            try cx.assert(char.unicodeScalars.count == 1, "a Character held \(char.unicodeScalars.count) scalars")
            let scalar = try #require(char.unicodeScalars.first)
            try cx.assert(
                CharTable.scalarToRank(charset: c.charset, scalar: scalar) != nil,
                "\(scalar) is not in \(c.charset.rawValue)"
            )

            let gen = Gen.string(of: Gen.character(charset: c.textCharset), minLength: 2, maxLength: 6)
            let s = try gen.drawRoot(from: ChoiceSource(rng: SplitMix64(seed: c.seed), biasEnabled: true))
            try cx.assert(
                (2...6).contains(s.unicodeScalars.count),
                "scalar count \(s.unicodeScalars.count) outside 2...6"
            )
            // These charsets draw no adjacent scalars that merge, so the Character count matches.
            try cx.assert((2...6).contains(s.count), "count \(s.count) outside 2...6")

            var cfg = PropertyConfig(seed: c.seed, environment: ["PBT_FAILURE_DIR": "none"])
            cfg.profile = Profile(name: "three", maxRuns: 3)
            do {
                try checkProperty(gen, config: cfg) { inner, value in
                    try inner.assert(value.isEmpty, "planted: non-empty")
                }
                try cx.fail("the planted non-empty failure did not fail")
            } catch let err as PropertyFailureError {
                guard let token = err.propertyReport?.failure?.token else {
                    try cx.fail("the failure report had no replay token")
                    return
                }
                let minimal = try gen.regenerate(token)
                try cx.assert(minimal == "aa", "shrank to \(minimal.debugDescription) instead of \"aa\"")
            }
        }
    }

    @Test("Gen.bool(p:) accepts the boundary probabilities 0.0, 0.5 and 1.0")
    func boolBoundaryProbabilities() throws {
        // 0.0 and 1.0 are the constant-false and constant-true cases, in exploration and replay.
        for seed in [0, 1, 42] as [UInt64] {
            let src = ChoiceSource(rng: SplitMix64(seed: seed), biasEnabled: true)
            #expect(try Gen.bool(p: 0.0).drawRoot(from: src) == false)
            #expect(try Gen.bool(p: 1.0).drawRoot(from: src) == true)
            let replayed = try Gen.bool(p: 0.0).drawRoot(from: ChoiceSource(replayTape: src.output))
            #expect(replayed == false)
        }

        // 0.5 draws both values.
        var seen = Set<Bool>()
        for seed in 0..<16 as Range<UInt64> {
            let src = ChoiceSource(rng: SplitMix64(seed: seed), biasEnabled: true)
            seen.insert(try Gen.bool(p: 0.5).drawRoot(from: src))
        }
        #expect(seen == [true, false])
    }

    @Test("Gen.bool(p:) rejects probabilities outside [0.0, 1.0]")
    func boolRejectsProbabilityOutsideUnitInterval() async {
        await #expect(processExitsWith: .failure) {
            _ = Gen.bool(p: -0.1)
        }
        await #expect(processExitsWith: .failure) {
            _ = Gen.bool(p: 1.1)
        }
        await #expect(processExitsWith: .failure) {
            _ = Gen.bool(p: .nan)
        }
    }

    @Test("Gen.uniqueArray deduplicates Hashable elements without an explicit key")
    func uniqueArrayHashableConvenience() throws {
        let gen = Gen.uniqueArray(Gen.int(in: 0...3), minLength: 2, maxLength: 4)
        let src = ChoiceSource(rng: SplitMix64(seed: 42), biasEnabled: true)
        let val = try gen.drawRoot(from: src)
        #expect(val.count >= 2 && val.count <= 4)
        #expect(Set(val).count == val.count)

        let replayed = try gen.drawRoot(from: ChoiceSource(replayTape: src.output))
        #expect(replayed == val)
    }

    @Test("Gen.dictionary keeps first-seen key and respects uniqueness bounds")
    func dictionaryGeneratorUniqueness() throws {
        let dictGen = Gen.dictionary(
            keys: Gen.int(in: 0...4),
            values: Gen.string(minLength: 1, maxLength: 3, charset: .alphanumeric),
            minLength: 2,
            maxLength: 4
        )
        let src = ChoiceSource(rng: SplitMix64(seed: 42), biasEnabled: true)
        let val = try dictGen.drawRoot(from: src)
        #expect(val.count >= 2 && val.count <= 4)

        let replayed = try dictGen.drawRoot(from: ChoiceSource(replayTape: src.output))
        #expect(replayed == val)
    }

    @Test("tuple arities 5 through 8 draw every generator in order")
    func tupleHighAritiesDrawEveryElement() throws {
        let five = try Gen.tuple(
            Gen.constant(1), Gen.constant(2), Gen.constant(3), Gen.constant(4), Gen.constant(5)
        ).drawRoot(from: ChoiceSource(rng: SplitMix64(seed: 1)))
        #expect(five == (1, 2, 3, 4, 5))

        let six = try Gen.tuple(
            Gen.constant(1), Gen.constant(2), Gen.constant(3),
            Gen.constant(4), Gen.constant(5), Gen.constant(6)
        ).drawRoot(from: ChoiceSource(rng: SplitMix64(seed: 1)))
        #expect(six == (1, 2, 3, 4, 5, 6))

        // Swift only provides == for tuples up to arity 6.
        let seven = try Gen.tuple(
            Gen.constant(1), Gen.constant(2), Gen.constant(3), Gen.constant(4),
            Gen.constant(5), Gen.constant(6), Gen.constant(7)
        ).drawRoot(from: ChoiceSource(rng: SplitMix64(seed: 1)))
        #expect(seven.0 == 1 && seven.1 == 2 && seven.2 == 3 && seven.3 == 4)
        #expect(seven.4 == 5 && seven.5 == 6 && seven.6 == 7)

        let eight = try Gen.tuple(
            Gen.constant(1), Gen.constant(2), Gen.constant(3), Gen.constant(4),
            Gen.constant(5), Gen.constant(6), Gen.constant(7), Gen.constant(8)
        ).drawRoot(from: ChoiceSource(rng: SplitMix64(seed: 1)))
        #expect(eight.0 == 1 && eight.1 == 2 && eight.2 == 3 && eight.3 == 4)
        #expect(eight.4 == 5 && eight.5 == 6 && eight.6 == 7 && eight.7 == 8)
    }

    @Test("an 8-tuple draws each generator once and replays identically")
    func eightTupleReplay() throws {
        let gen = Gen.tuple(
            Gen.bool(),
            Gen.int(in: -100...100),
            Gen.int64(),
            Gen.uint64(),
            Gen.float64(in: -100...100),
            Gen.string(minLength: 1, maxLength: 6),
            Gen.array(Gen.int(in: 0...9), minLength: 1, maxLength: 4),
            Gen.bytes(minLength: 1, maxLength: 4)
        )
        let src = ChoiceSource(rng: SplitMix64(seed: 20261207))
        let drawn = try gen.drawRoot(from: src)

        let sequential = ChoiceSource(rng: SplitMix64(seed: 20261207))
        #expect(drawn.0 == (try Gen.bool().draw(from: sequential)))
        #expect(drawn.1 == (try Gen.int(in: -100...100).draw(from: sequential)))
        #expect(drawn.2 == (try Gen.int64().draw(from: sequential)))
        #expect(drawn.3 == (try Gen.uint64().draw(from: sequential)))
        #expect(drawn.4 == (try Gen.float64(in: -100...100).draw(from: sequential)))
        #expect(drawn.5 == (try Gen.string(minLength: 1, maxLength: 6).draw(from: sequential)))
        #expect(drawn.6 == (try Gen.array(Gen.int(in: 0...9), minLength: 1, maxLength: 4).draw(from: sequential)))
        #expect(drawn.7 == (try Gen.bytes(minLength: 1, maxLength: 4).draw(from: sequential)))

        let replayed = try gen.drawRoot(from: ChoiceSource(replayTape: src.output))
        #expect(String(reflecting: replayed) == String(reflecting: drawn))
    }

    @Test("an 8-tuple failure shrinks every element and replays its counterexample")
    func eightTupleShrinksAndReplays() throws {
        let gen = Gen.tuple(
            Gen.int(in: 0...1_000), Gen.int(in: 0...1_000),
            Gen.int(in: 0...1_000), Gen.int(in: 0...1_000),
            Gen.int(in: 0...1_000), Gen.int(in: 0...1_000),
            Gen.int(in: 0...1_000), Gen.int(in: 0...1_000)
        )
        var failure: PropertyFailureError?
        do {
            try checkProperty(
                gen,
                config: PropertyConfig(seed: 17, environment: ["PBT_FAILURE_DIR": "none"])
            ) { cx, _ in
                try cx.fail("always fails")
            }
        } catch let err as PropertyFailureError {
            failure = err
        }
        let report = try #require(failure).report
        #expect(report.counterexampleDescription == "(0, 0, 0, 0, 0, 0, 0, 0)")

        let token = try #require(report.replayToken)
        let decoded = try decodeToken(token)
        let replayed = try gen.drawRoot(from: ChoiceSource(replayTape: decoded.tape))
        #expect(String(reflecting: replayed) == "(0, 0, 0, 0, 0, 0, 0, 0)")
    }

    @Test("Float exponent buckets match §4.4 step 2's sorted list in binary64 and binary32")
    func floatExpBucketsMatchSortedList() throws {
        for format in [FloatFormat.binary64, FloatFormat.binary32] {
            let mant = Int(format.mantissaBits)
            let maxBits = format.toBits(format.greatestFinite)
            let maxExp = UInt64(maxBits >> format.mantissaBits)
            let bias = UInt64(format.exponentBias)
            // Bit patterns at every edge the order depends on: zero, the subnormal/normal
            // boundary, the exponents around the bias, partial mantissas and the largest finite.
            var edges: Set<UInt64> = [0, 1, 2, format.mantissaMask, maxBits, maxBits - 1]
            for e in [1, 2, 3, bias - 2, bias - 1, bias, bias + 1, bias + 2, maxExp - 1, maxExp] {
                for m in [0, 1, format.mantissaMask / 2, format.mantissaMask] {
                    edges.insert((e << UInt64(mant)) | m)
                }
            }
            let sorted = edges.sorted()
            for (i, lo) in sorted.enumerated() {
                for hi in sorted[i...] {
                    try expectSameBuckets(loBits: lo, hiBits: hi, format: format)
                }
            }
            // -0.0 endpoints count as +0.0.
            let negZero: UInt64 = 1 << format.signShift
            for hi in sorted {
                try expectSameBuckets(loBits: negZero, hiBits: hi, format: format)
            }
            try expectSameBuckets(loBits: 0, hiBits: negZero, format: format)
            var rng = SplitMix64(seed: 0x7EA2_F10A)
            for _ in 0..<500 {
                let a = rng.below(maxBits + 1)
                let b = rng.below(maxBits + 1)
                try expectSameBuckets(loBits: Swift.min(a, b), hiBits: Swift.max(a, b), format: format)
            }
        }
    }

    @Test("ExpBuckets rejects an index past the last bucket")
    func floatExpBucketsRejectIndexPastLastBucket() async {
        await #expect(processExitsWith: .failure) {
            // [1.0, 1.0] has one bucket: exponent 1023.
            _ = ExpBuckets(magLo: 1.0, magHi: 1.0, format: .binary64).bucket(at: 1)
        }
    }
}

/// §4.4 step 2 as written: sort the normal exponents, then build a bucket for each one.
private func bucketList(magLo: Double, magHi: Double, format: FloatFormat) -> [ExpBucket] {
    let bitsLo = format.toBits(magLo == 0.0 ? 0.0 : magLo)
    let bitsHi = format.toBits(magHi == 0.0 ? 0.0 : magHi)
    var buckets: [ExpBucket] = []
    if bitsLo == 0 {
        buckets.append(ExpBucket(isZero: true, e: 0, mantLo: 0, mantHi: 0))
    }
    if bitsHi > 0 {
        let posLo = Swift.max(bitsLo, 1)
        let eMin = Int(posLo >> format.mantissaBits)
        let eMax = Int(bitsHi >> format.mantissaBits)
        let bias = format.exponentBias
        var exps: [Int] = Swift.max(1, eMin) <= eMax ? Array(Swift.max(1, eMin)...eMax) : []
        exps.sort { (abs($0 - bias), $0 < bias ? 1 : 0) < (abs($1 - bias), $1 < bias ? 1 : 0) }
        if eMin == 0 {
            exps.append(0)
        }
        for e in exps {
            var mantLo: UInt64 = e == 0 ? 1 : 0
            var mantHi = format.mantissaMask
            if e == Int(posLo >> format.mantissaBits) {
                mantLo = Swift.max(mantLo, posLo & format.mantissaMask)
            }
            if e == eMax {
                mantHi = Swift.min(mantHi, bitsHi & format.mantissaMask)
            }
            buckets.append(ExpBucket(isZero: false, e: UInt64(e), mantLo: mantLo, mantHi: mantHi))
        }
    }
    return buckets
}

/// Stops at the first interval that differs, so that a failure reports one interval.
private func expectSameBuckets(loBits: UInt64, hiBits: UInt64, format: FloatFormat) throws {
    let (magLo, magHi) = (format.fromBits(loBits), format.fromBits(hiBits))
    let want = bucketList(magLo: magLo, magHi: magHi, format: format)
    let got = ExpBuckets(magLo: magLo, magHi: magHi, format: format)
    let gotList = (0..<got.count).map { got.bucket(at: $0) }
    let wantIndexes = want.indices.map { want[$0].isZero ? -1 : $0 }
    let gotIndexes = want.map { $0.isZero ? -1 : got.index(of: Int($0.e)) }
    let interval = "\(String(loBits, radix: 16))...\(String(hiBits, radix: 16))"
    // Require only the first difference, so that a failure stops the test and prints two values.
    try #require(gotList.count == want.count, "bucket count for \(interval)")
    if let idx = want.indices.first(where: { gotList[$0] != want[$0] }) {
        try #require(gotList[idx] == want[idx], "bucket \(idx) for \(interval)")
    }
    if let idx = want.indices.first(where: { gotIndexes[$0] != wantIndexes[$0] }) {
        try #require(gotIndexes[idx] == wantIndexes[idx], "index of e=\(want[idx].e) for \(interval)")
    }
}


/// One generated `Gen.float32` configuration: a finite range plus its allow flags.
private struct Float32DrawScenario: Sendable {
    let range: ClosedRange<Float>
    let allowNaN: Bool
    let allowInfinity: Bool
    let allowNegativeZero: Bool
}

private let float32DrawScenarioGen: Gen<Float32DrawScenario> = {
    // A random finite Float: 0x7F7F_FFFF is the largest finite bit pattern.
    let finiteFloat: Gen<Float> = Gen.tuple(Gen.uint32(), Gen.bool()).map { bits, negative in
        let magnitude = bits & 0x7F7F_FFFF
        return Float(bitPattern: negative ? (magnitude | 0x8000_0000) : magnitude)
    }
    // Subnormal Float bounds, converted at run time so the literals keep their Double spelling.
    let e40 = Float(1e-40 as Double)
    let e43 = Float(1e-43 as Double)
    let e44 = Float(1e-44 as Double)
    let e45 = Float(1e-45 as Double)
    let curated: [ClosedRange<Float>] = [
        -1...1,
        (-e40)...e40,
        -1...0,
        -0.5...0.25,
        -Float.greatestFiniteMagnitude...Float.greatestFiniteMagnitude,
        -1e-30...0,
        (-e44)...(-e45),
        (-e43)...(-e44),
        e45...e40,
        (-e45)...e45,
        -0.0...0.0,
    ]
    let range: Gen<ClosedRange<Float>> = Gen.oneOf([
        Gen.constantFrom(curated),
        Gen.tuple(finiteFloat, finiteFloat).map { a, b in a <= b ? (a...b) : (b...a) },
    ])
    return Gen.tuple(range, Gen.bool(), Gen.bool(), Gen.bool()).map { fields in
        Float32DrawScenario(
            range: fields.0,
            allowNaN: fields.1,
            allowInfinity: fields.2,
            allowNegativeZero: fields.3
        )
    }
}()

@Suite("Fixed-width integer, Float and Dictionary generators and Arbitrary")
struct FixedWidthGeneratorTests {
    func draws<T>(_ gen: Gen<T>, seeds: Range<UInt64> = 0..<200) throws -> [T] {
        try seeds.map { try gen.drawRoot(from: ChoiceSource(rng: SplitMix64(seed: $0))) }
    }

    @Test("fixed-width generators stay in range and reach both bounds")
    func fixedWidthRanges() throws {
        let i8 = try draws(Gen.int8(in: -5...5), seeds: 0..<1_000)
        #expect(i8.allSatisfy { (-5...5).contains($0) })
        #expect(i8.contains(-5) && i8.contains(5))

        let i16 = try draws(Gen.int16(in: -300...300), seeds: 0..<1_000)
        #expect(i16.allSatisfy { (-300...300).contains($0) })
        #expect(i16.contains(-300) && i16.contains(300))

        let i32 = try draws(Gen.int32(in: -70_000...70_000), seeds: 0..<1_000)
        #expect(i32.allSatisfy { (-70_000...70_000).contains($0) })
        #expect(i32.contains(-70_000) && i32.contains(70_000))

        let u = try draws(Gen.uint(in: 0...1_000_000), seeds: 0..<1_000)
        #expect(u.allSatisfy { (0...1_000_000).contains($0) })
        #expect(u.contains(0) && u.contains(1_000_000))

        let u8 = try draws(Gen.uint8(in: 10...20), seeds: 0..<1_000)
        #expect(u8.allSatisfy { (10...20).contains($0) })
        #expect(u8.contains(10) && u8.contains(20))

        let u16 = try draws(Gen.uint16(in: 500...600), seeds: 0..<1_000)
        #expect(u16.allSatisfy { (500...600).contains($0) })
        #expect(u16.contains(500) && u16.contains(600))

        let u32 = try draws(Gen.uint32(in: 10_000...20_000), seeds: 0..<1_000)
        #expect(u32.allSatisfy { (10_000...20_000).contains($0) })
        #expect(u32.contains(10_000) && u32.contains(20_000))
    }

    @Test("default fixed-width ranges cover the whole type")
    func fullRangeDefaults() throws {
        let i8 = try draws(Gen.int8(), seeds: 0..<400)
        #expect(i8.contains(Int8.min) && i8.contains(Int8.max))

        let i16 = try draws(Gen.int16(), seeds: 0..<400)
        #expect(i16.contains(Int16.min) && i16.contains(Int16.max))

        let i32 = try draws(Gen.int32(), seeds: 0..<400)
        #expect(i32.contains(Int32.min) && i32.contains(Int32.max))

        let u8 = try draws(Gen.uint8(), seeds: 0..<400)
        #expect(u8.contains(UInt8.max))

        let u16 = try draws(Gen.uint16(), seeds: 0..<400)
        #expect(u16.contains(UInt16.max))

        let u32 = try draws(Gen.uint32(), seeds: 0..<400)
        #expect(u32.contains(UInt32.max))

        let u = try draws(Gen.uint(), seeds: 0..<400)
        #expect(u.contains { $0 > UInt(UInt32.max) })
    }

    @Test("Int.arbitrary draws the whole Int range, shrinking toward 0")
    func intArbitraryFullRange() throws {
        let values = try draws(Int.arbitrary, seeds: 0..<2_000)
        #expect(values.contains(Int.min) && values.contains(Int.max))
        #expect(values.contains { $0 < -1_000_000 || $0 > 1_000_000 })
        #expect(try Int.arbitrary.drawRoot(from: ChoiceSource(replayTape: PlainTape())) == 0)

        var caught: PropertyFailureError?
        do {
            try checkProperty(
                Int.arbitrary,
                config: PropertyConfig(seed: 11, environment: ["PBT_FAILURE_DIR": "none"])
            ) { cx, value in
                try cx.assert(value > -1_000 && value < 1_000, "a failure shrinks toward 0")
            }
        } catch let err as PropertyFailureError {
            caught = err
        }
        #expect(try #require(caught).report.counterexampleDescription == "1000")
    }

    @Test("Int.arbitrary draws exactly Gen.int over the full range")
    func intArbitraryMatchesFullRangeDraw() throws {
        var cfg = PropertyConfig(seed: 90_240_117)
        cfg.profile = Profile(name: "int-arbitrary-full-range", maxRuns: 200, targetSteps: 0, slowCaseMs: nil)
        cfg.environment = ["PBT_FAILURE_DIR": "none"]
        try checkProperty(Gen.uint64(), config: cfg) { cx, seed in
            let fromArbitrary = try Int.arbitrary.drawRoot(from: ChoiceSource(rng: SplitMix64(seed: seed)))
            let fromRange = try Gen.int(in: Int.min...Int.max)
                .drawRoot(from: ChoiceSource(rng: SplitMix64(seed: seed)))
            try cx.assert(
                fromArbitrary == fromRange,
                "seed \(seed) drew \(fromArbitrary), full range drew \(fromRange)"
            )
        }
    }

    @Test("fixed-width generators shrink to their origin on an empty tape")
    func origins() throws {
        #expect(try Gen.int8(in: -50...50, origin: 7).drawRoot(from: ChoiceSource(replayTape: PlainTape())) == 7)
        #expect(try Gen.int16(in: -50...50, origin: -3).drawRoot(from: ChoiceSource(replayTape: PlainTape())) == -3)
        #expect(try Gen.int32(in: -500...500, origin: 123).drawRoot(from: ChoiceSource(replayTape: PlainTape())) == 123)
        #expect(try Gen.uint(in: 0...1_000, origin: 99).drawRoot(from: ChoiceSource(replayTape: PlainTape())) == 99)
        #expect(try Gen.uint8(in: 5...50, origin: 7).drawRoot(from: ChoiceSource(replayTape: PlainTape())) == 7)
        #expect(try Gen.uint16(in: 100...500, origin: 300).drawRoot(from: ChoiceSource(replayTape: PlainTape())) == 300)
        #expect(try Gen.uint32(in: 0...100_000, origin: 70_000).drawRoot(from: ChoiceSource(replayTape: PlainTape())) == 70_000)
    }

    @Test("float32 draws binary32 values, never a narrowed binary64 draw (§4.4.1)")
    func float32IsBinary32() throws {
        // [-1e-44, -0.0] holds +0.0 and the seven smallest negative subnormals, and §4.4.1's
        // binary32 buckets draw every one of them. A binary64 draw narrowed to Float lands around
        // -1e-44 / -0.0 only; seed 1 is the fixture's witness that it is not -Float.leastNonzeroMagnitude.
        let tiny = Float(1e-44 as Double)
        let minSubnormal = -Float.leastNonzeroMagnitude
        let witness = try Gen.float32(in: -tiny...(-0.0 as Float), allowNegativeZero: false)
            .drawRoot(from: ChoiceSource(rng: SplitMix64(seed: 1), biasEnabled: false))
        #expect(witness == minSubnormal, "got \(witness) (\(witness.bitPattern))")

        // Every draw in [-1e-44, 1e-44] is on the binary32 grid: 0 or ±k * 2^-149, k <= 7.
        var magnitudes = Set<UInt32>()
        var sawNegative = false
        var sawPositive = false
        for seed in 0..<UInt64(500) {
            let value = try Gen.float32(in: -tiny...tiny, allowNegativeZero: false)
                .drawRoot(from: ChoiceSource(rng: SplitMix64(seed: seed)))
            let bits = value.bitPattern
            magnitudes.insert(bits & 0x7FFF_FFFF)
            #expect(bits & 0x7FFF_FFFF <= 7, "seed \(seed) drew \(value), off the binary32 grid")
            if bits & 0x8000_0000 != 0 { sawNegative = true } else { sawPositive = true }
        }
        #expect(magnitudes.contains(1), "the smallest subnormal should be reachable")
        #expect(magnitudes.count > 1)
        #expect(sawNegative && sawPositive)

        // The same values are the exact widening of their binary32 bits.
        for seed in 0..<UInt64(64) {
            let value = try Gen.float32(in: -1_000...1_000)
                .drawRoot(from: ChoiceSource(rng: SplitMix64(seed: seed)))
            #expect(Float(Double(value)) == value)
            #expect((-1_000...1_000).contains(value))
        }
    }

    @Test("float32(allowNegativeZero: false) never draws -0.0")
    func float32NegativeZero() throws {
        // A tiny binary32 negative is the smallest subnormal, not -0.0; a binary64 draw narrowed
        // to Float underflows to -0.0 instead, which is not the zero the caller asked not to draw.
        for seed in 0..<UInt64(1_000) {
            let value = try Gen.float32(in: -1...1, allowNegativeZero: false)
                .drawRoot(from: ChoiceSource(rng: SplitMix64(seed: seed)))
            #expect(value.bitPattern != (-0.0 as Float).bitPattern, "seed \(seed) drew -0.0")
        }
        var sawNegativeZero = false
        for seed in 0..<UInt64(1_000) {
            let value = try Gen.float32(in: -1...1)
                .drawRoot(from: ChoiceSource(rng: SplitMix64(seed: seed)))
            if value.bitPattern == (-0.0 as Float).bitPattern { sawNegativeZero = true }
        }
        #expect(sawNegativeZero, "allowNegativeZero: true still draws -0.0")
    }

    @Test("float32 draws no -0.0 unless allowed, and NaN/infinity only when allowed, over arbitrary ranges")
    func float32DrawInvariantsProperty() throws {
        var cfg = PropertyConfig(seed: 20_261_207)
        cfg.profile = Profile(name: "float32-verify", maxRuns: 300, targetSteps: 0, slowCaseMs: nil)
        cfg.environment = ["PBT_FAILURE_DIR": "none"]
        try checkProperty(float32DrawScenarioGen, config: cfg) { cx, scenario in
            let gen = Gen.float32(
                in: scenario.range,
                allowNaN: scenario.allowNaN,
                allowInfinity: scenario.allowInfinity,
                allowNegativeZero: scenario.allowNegativeZero
            )
            for seed in 0..<UInt64(128) {
                let value = try gen.drawRoot(from: ChoiceSource(rng: SplitMix64(seed: seed)))
                if !scenario.allowNegativeZero {
                    // A tiny negative Double narrows to Float's -0.0, which was not allowed.
                    try cx.assert(
                        value.bitPattern != (-0.0 as Float).bitPattern,
                        "range \(scenario.range) drew -0.0 (seed \(seed))"
                    )
                }
                if !scenario.allowNaN {
                    try cx.assert(!value.isNaN, "range \(scenario.range) drew NaN (seed \(seed))")
                }
                if !scenario.allowInfinity {
                    try cx.assert(
                        !value.isInfinite,
                        "range \(scenario.range) drew infinity (seed \(seed))"
                    )
                }
                if value.isFinite {
                    try cx.assert(
                        scenario.range.contains(value),
                        "range \(scenario.range) drew \(value) (seed \(seed))"
                    )
                }
            }
        }
    }

    @Test("float32 passes allowNaN and allowInfinity draws through")
    func float32SpecialValues() throws {
        let gen = Gen.float32(allowNaN: true, allowInfinity: true, allowNegativeZero: false)
        var seen = Set<String>()
        for seed in 0..<UInt64(2_000) {
            let value = try gen.drawRoot(from: ChoiceSource(rng: SplitMix64(seed: seed)))
            if value.isNaN {
                seen.insert("nan")
            } else if value.isInfinite {
                seen.insert(value > 0 ? "+inf" : "-inf")
            }
        }
        #expect(seen == ["nan", "+inf", "-inf"])
    }

    func expectSame<T: Arbitrary & Equatable>(_ type: T.Type, _ gen: Gen<T>, seed: UInt64) throws {
        let fromArbitrary = try T.arbitrary.drawRoot(from: ChoiceSource(rng: SplitMix64(seed: seed)))
        let fromGenerator = try gen.drawRoot(from: ChoiceSource(rng: SplitMix64(seed: seed)))
        #expect(fromArbitrary == fromGenerator)
    }

    @Test("Arbitrary conformances use the full default generators")
    func arbitraryConformances() throws {
        for seed in 0..<UInt64(32) {
            try expectSame(Int.self, Gen.int(in: Int.min...Int.max), seed: seed)
            try expectSame(Int8.self, Gen.int8(), seed: seed)
            try expectSame(Int16.self, Gen.int16(), seed: seed)
            try expectSame(Int32.self, Gen.int32(), seed: seed)
            try expectSame(UInt.self, Gen.uint(), seed: seed)
            try expectSame(UInt8.self, Gen.uint8(), seed: seed)
            try expectSame(UInt16.self, Gen.uint16(), seed: seed)
            try expectSame(UInt32.self, Gen.uint32(), seed: seed)
            try expectSame(Float.self, Gen.float32(), seed: seed)
            try expectSame(Character.self, Gen.character(), seed: seed)
            try expectSame(Unicode.Scalar.self, Gen.unicodeScalar(), seed: seed)
        }

        let fromArbitrary = try Dictionary<Int8, UInt8>.arbitrary
            .drawRoot(from: ChoiceSource(rng: SplitMix64(seed: 3)))
        let fromGenerator = try Gen.dictionary(keys: Int8.arbitrary, values: UInt8.arbitrary)
            .drawRoot(from: ChoiceSource(rng: SplitMix64(seed: 3)))
        #expect(fromArbitrary == fromGenerator)
        #expect(fromArbitrary.count <= 32)
    }

    @Test("Gen.option draws nil once in five on one two-way choice, and replays")
    func optionDrawsNilOnceInFive() throws {
        let opt = Gen.option(Gen.int(in: 10...20))
        #expect(try opt.draw(from: ChoiceSource(replayTape: PlainTape())) == nil)

        func replay(_ branch: UInt64) throws -> Int? {
            try opt.draw(from: ChoiceSource(replayTape: PlainTape(
                atoms: [ChoiceAtom(value: branch, width: 2, shrinkToward: 0)],
                spans: []
            )))
        }
        #expect(try replay(0) == nil)
        #expect(try replay(1) == 10)

        var empties = 0
        let total = 2_000
        for seed in 0..<UInt64(total) {
            let src = ChoiceSource(rng: SplitMix64(seed: seed), biasEnabled: true)
            let value = try opt.draw(from: src)
            let atoms: Int
            switch value {
            case .none:
                empties += 1
                atoms = 1
            case .some(let v):
                #expect((10...20).contains(v), "seed \(seed) drew \(v) outside the inner domain")
                atoms = 2
            }
            // One Alt over the empty constant then inner, the same shape as Rust's gen::option.
            #expect(src.output.atoms.count == atoms, "seed \(seed)")
            #expect(src.output.spans == [Span(kind: .alt, start: 0, end: UInt32(atoms))], "seed \(seed)")
            #expect(try opt.draw(from: ChoiceSource(replayTape: src.output)) == value, "seed \(seed)")
        }
        // 1 empty : 4 values, so about a fifth of the draws are nil.
        #expect(empties > total * 17 / 100)
        #expect(empties < total * 23 / 100)
    }

    @Test("Optional and Wrapped's Arbitrary draw the same values as Gen.option")
    func optionalArbitrary() throws {
        for seed in 0..<UInt64(32) {
            let fromArbitrary = try Optional<Int8>.arbitrary
                .drawRoot(from: ChoiceSource(rng: SplitMix64(seed: seed)))
            let fromGenerator = try Gen.option(Gen.int8())
                .drawRoot(from: ChoiceSource(rng: SplitMix64(seed: seed)))
            #expect(fromArbitrary == fromGenerator, "seed \(seed)")
        }
    }

    @Test("option draws nil or an inner value, shrinking to nil or the inner minimum")
    func optionDomainAndShrinkMinimumProperty() throws {
        let boundsGen: Gen<(lower: Int, upper: Int)> = Gen.oneOf([
            Gen.tuple(Gen.int(in: -50...50), Gen.int(in: -50...50)),
            Gen.tuple(Gen.int(in: 1...50), Gen.int(in: 1...50)),
            Gen.tuple(Gen.int(in: -50...(-1)), Gen.int(in: -50...(-1))),
        ]).map { a, b in (lower: Swift.min(a, b), upper: Swift.max(a, b)) }

        func minimalValue(
            of gen: Gen<Int?>,
            fails: (Int?) -> Bool
        ) throws -> Int? {
            var caught: PropertyFailureError?
            do {
                try checkProperty(
                    gen,
                    config: PropertyConfig(seed: 5, environment: ["PBT_FAILURE_DIR": "none"], maxRuns: 50)
                ) { cx, value in
                    try cx.assert(!fails(value), "fails")
                }
            } catch let err as PropertyFailureError {
                caught = err
            }
            let failure = try #require(caught)
            let token = try #require(failure.report.replayToken)
            return try gen.drawRoot(from: ChoiceSource(replayTape: try decodeToken(token).tape))
        }

        var cfg = PropertyConfig(seed: 93)
        cfg.profile = Profile(name: "option-domain", maxRuns: 12, targetSteps: 0, slowCaseMs: nil)
        cfg.environment = ["PBT_FAILURE_DIR": "none"]
        try checkProperty(boundsGen, config: cfg) { cx, bounds in
            let (lower, upper) = bounds
            let opt = Gen.option(Gen.int(in: lower...upper))
            for seed in 0..<UInt64(24) {
                let value = try opt.drawRoot(from: ChoiceSource(rng: SplitMix64(seed: seed)))
                if let value {
                    try cx.assert(
                        (lower...upper).contains(value),
                        "option drew \(value) outside \(lower)...\(upper)"
                    )
                }
            }

            // The empty branch is the overall minimum: a property that always fails shrinks to nil.
            try cx.assert(try minimalValue(of: opt, fails: { _ in true }) == nil, "always failing did not shrink to nil")
            // A failure only on a value keeps that branch, then shrinks the value to inner's minimum.
            let origin = lower > 0 ? lower : (upper < 0 ? upper : 0)
            try cx.assert(
                try minimalValue(of: opt, fails: { $0 != nil }) == origin,
                "a non-nil failure did not shrink to the inner minimum \(origin)"
            )
        }
    }
}
