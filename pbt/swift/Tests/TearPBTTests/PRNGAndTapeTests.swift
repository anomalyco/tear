import Testing
@testable import TearPBT

@Suite("PRNG and Choice Tape")
struct PRNGAndTapeTests {
    @Test("SplitMix64 worked check vector for seed 0")
    func splitMix64WorkedVector() {
        var rng = SplitMix64(seed: 0)
        #expect(rng.nextUInt64() == 0xE220_A839_7B1D_CDAF)
        #expect(rng.state == 0x9E37_79B9_7F4A_7C15)
        #expect(rng.nextUInt64() == 0x6E78_9E6A_A1B9_65F4)
        #expect(rng.state == 0x3C6E_F372_FE94_F82A)
        #expect(rng.nextUInt64() == 0x06C4_5D18_8009_454F)
        #expect(rng.state == 0xDAA6_6D2C_7DDF_743F)
    }

    @Test("below(1) consumes zero PRNG steps and below(0) draws full 64-bit")
    func belowSentinels() {
        var rng = SplitMix64(seed: 123)
        let initial = rng.state
        #expect(rng.below(1) == 0)
        #expect(rng.state == initial)
        let full = rng.below(0)
        var rng2 = SplitMix64(seed: 123)
        #expect(full == rng2.nextUInt64())
    }

    @Test("atomRank and rankToValue bijection on worked example and u64 boundaries")
    func rankBijection() {
        let expected: [(UInt64, UInt64)] = [(4, 0), (5, 1), (3, 2), (2, 3), (1, 4), (0, 5)]
        for (val, rk) in expected {
            #expect(atomRank(value: val, width: 6, shrinkToward: 4) == rk)
            #expect(rankToValue(rank: rk, width: 6, shrinkToward: 4) == val)
        }
        // Full 2^64 width (width == 0) boundary checks
        let anchors: [UInt64] = [0, 1, 1 << 63, UInt64.max - 1, UInt64.max]
        let probes: [UInt64] = [0, 1, 2, (1 << 63) - 1, 1 << 63, UInt64.max - 1, UInt64.max]
        for z in anchors {
            for v in probes {
                let r = atomRank(value: v, width: 0, shrinkToward: z)
                #expect(rankToValue(rank: r, width: 0, shrinkToward: z) == v)
            }
        }
    }

    @Test("ChoiceSource clamping, under-run truncation, and over-run zeroing")
    func choiceSourceRules() throws {
        let recorded = PlainTape(
            atoms: [
                ChoiceAtom(value: 99, width: 100, shrinkToward: 0),
                ChoiceAtom(value: 5, width: 10, shrinkToward: 0),
            ],
            spans: []
        )
        // Replay clamping + under-run
        let src1 = ChoiceSource(replayTape: recorded)
        let sp = src1.beginSpan(.arg)
        let clamped = try src1.drawAtom(width: 10, shrinkToward: 0)
        src1.endSpan(sp)
        #expect(clamped == 9)
        #expect(src1.output.atoms.count == 1)
        #expect(src1.output.spans == [Span(kind: .arg, start: 0, end: 1)])

        // Over-run defaults to shrinkToward (rank 0)
        let empty = ChoiceSource(replayTape: PlainTape())
        let over = try empty.drawAtom(width: 50, shrinkToward: 17)
        #expect(over == 17)
    }

    @Test("Inserting a span does not invalidate open handles")
    func insertingSpanDoesNotInvalidateOpenHandles() throws {
        let src = ChoiceSource(rng: SplitMix64(seed: 0), biasEnabled: true)
        let parent = src.beginSpan(.arg)
        try src.drawAtom(width: 10, shrinkToward: 0)
        // A pre-order span reserved before the child, as the collection replay path does.
        let reserved = src.output.spans.count
        let child = src.beginSpan(.elem)
        try src.drawAtom(width: 10, shrinkToward: 0)

        let inserted = src.insertOpenSpanAt(reserved, kind: .custom, start: 1)
        src.endSpan(inserted)
        src.endSpan(child)
        src.endSpan(parent)

        let spans = src.output.spans
        #expect(spans.count == 3)
        #expect(spans[0] == Span(kind: .arg, start: 0, end: 2))
        #expect(spans[1] == Span(kind: .custom, start: 1, end: 2))
        #expect(spans[2] == Span(kind: .elem, start: 1, end: 2))
    }
}
