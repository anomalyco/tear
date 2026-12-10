import Foundation
import TearPBT

/// §4.3.1 128-bit integer ranges and §4.3.2 NonZero integers, drawn on the host's choice
/// primitives (TearPBT has no range generator above 64 bits). The NonZero kinds of at most 64
/// bits go through TearPBT's own fixed-width generators; the 128-bit ones through the wide range
/// below.

private let intEdgeConstants: [Int128] = [
    1, -1, 127, -128, 255, 32767, -32768, 65535,
    2_147_483_647, -2_147_483_648, 4_294_967_295,
]

/// §4.3.1's extra edge candidates for a signed wide range.
private let wideInt128Edges: [Int128] = [
    Int128(Int64.max), Int128(Int64.min), Int128(UInt64.max),
    Int128(1) << 96, -(Int128(1) << 96), Int128.max, Int128.min,
]

/// §4.3.1's extra edge candidates for an unsigned range of any width.
private let wideUInt128Edges: [UInt128] = [
    1, 127, 255, 32767, 65535, UInt128(UInt64.max), UInt128(1) << 127, UInt128.max,
]

private func narrowWidth(_ span: UInt64) -> UInt64 {
    span == UInt64.max ? 0 : span + 1
}

/// §4.3's narrow draw: an edge coin, else one atom, at an offset from the range's minimum.
private func drawNarrowOffset(
    _ src: ChoiceSource,
    width: UInt64,
    z: UInt64,
    edges: [UInt64]
) throws -> UInt64 {
    if width == 1 {
        try src.drawAtom(width: 1, shrinkToward: 0)
        return 0
    }
    if !edges.isEmpty && src.isExploring && src.biasEnabled && src.rng!.below(8) == 0 {
        let chosen = edges[Int(src.rng!.below(UInt64(edges.count)))]
        try src.recordExploredAtom(value: chosen, width: width, shrinkToward: z)
        return chosen
    }
    return try src.drawAtom(width: width, shrinkToward: z)
}

private func wideHiWidth(_ hiMax: UInt64) -> UInt64 {
    hiMax == UInt64.max ? 0 : hiMax + 1
}

private func wideLoWidth(hiMax: UInt64, loMax: UInt64, hi: UInt64) -> UInt64 {
    hi < hiMax ? 0 : loMax &+ 1
}

/// The low atom's shrink target for a drawn high atom: a full width below the origin's bucket,
/// the origin's own low half inside it, and zero above it.
private func wideLoTarget(hi: UInt64, hiZ: UInt64, loZ: UInt64) -> UInt64 {
    if hi < hiZ { return UInt64.max }
    if hi == hiZ { return loZ }
    return 0
}

private func recordWideAtoms(
    _ src: ChoiceSource,
    hiMax: UInt64,
    loMax: UInt64,
    offset: UInt128,
    hiZ: UInt64,
    loZ: UInt64
) throws {
    let hi = UInt64(truncatingIfNeeded: offset >> 64)
    let lo = UInt64(truncatingIfNeeded: offset)
    try src.recordExploredAtom(value: hi, width: wideHiWidth(hiMax), shrinkToward: hiZ)
    try src.recordExploredAtom(
        value: lo,
        width: wideLoWidth(hiMax: hiMax, loMax: loMax, hi: hi),
        shrinkToward: wideLoTarget(hi: hi, hiZ: hiZ, loZ: loZ)
    )
}

/// §4.3.1's wide draw: one Custom span over a high and low atom. Exploration rejection-samples
/// the partial top bucket so it keeps its true weight; replay draws the two atoms at their widths
/// and per-bucket shrink targets.
private func drawWideOffset(
    _ src: ChoiceSource,
    span: UInt128,
    z: UInt128,
    edges: [UInt128]
) throws -> UInt128 {
    let sp = src.beginSpan(.custom)
    defer { src.endSpan(sp) }
    let hiMax = UInt64(truncatingIfNeeded: span >> 64)
    let loMax = UInt64(truncatingIfNeeded: span)
    let hiZ = UInt64(truncatingIfNeeded: z >> 64)
    let loZ = UInt64(truncatingIfNeeded: z)
    if !edges.isEmpty && src.isExploring && src.biasEnabled && src.rng!.below(8) == 0 {
        let chosen = edges[Int(src.rng!.below(UInt64(edges.count)))]
        try recordWideAtoms(src, hiMax: hiMax, loMax: loMax, offset: chosen, hiZ: hiZ, loZ: loZ)
        return chosen
    }
    if src.isExploring {
        let hiWidth = wideHiWidth(hiMax)
        var hi: UInt64 = 0
        var lo: UInt64 = 0
        while true {
            hi = src.rng!.below(hiWidth)
            lo = src.rng!.nextUInt64()
            if hi < hiMax || lo <= loMax {
                break
            }
        }
        try src.recordExploredAtom(value: hi, width: hiWidth, shrinkToward: hiZ)
        try src.recordExploredAtom(
            value: lo,
            width: wideLoWidth(hiMax: hiMax, loMax: loMax, hi: hi),
            shrinkToward: wideLoTarget(hi: hi, hiZ: hiZ, loZ: loZ)
        )
        return (UInt128(hi) << 64) | UInt128(lo)
    }
    let hi = try src.drawAtom(width: wideHiWidth(hiMax), shrinkToward: hiZ)
    let lo = try src.drawAtom(
        width: wideLoWidth(hiMax: hiMax, loMax: loMax, hi: hi),
        shrinkToward: wideLoTarget(hi: hi, hiZ: hiZ, loZ: loZ)
    )
    return (UInt128(hi) << 64) | UInt128(lo)
}

private func signedEdges(
    min minVal: Int128,
    max maxVal: Int128,
    origin orig: Int128,
    extra: [Int128]
) -> [Int128] {
    var rawCands: [Int128] = [orig, minVal, maxVal]
    if orig < Int128.max { rawCands.append(orig + 1) }
    if orig > Int128.min { rawCands.append(orig - 1) }
    rawCands.append(contentsOf: intEdgeConstants)
    rawCands.append(contentsOf: extra)
    var out: [Int128] = []
    var seen = Set<Int128>()
    for c in rawCands where minVal <= c && c <= maxVal {
        if seen.insert(c).inserted {
            out.append(c)
        }
    }
    return out
}

private func unsignedEdges(
    min minVal: UInt128,
    max maxVal: UInt128,
    origin orig: UInt128
) -> [UInt128] {
    var rawCands: [UInt128] = [orig, minVal, maxVal]
    if orig < UInt128.max { rawCands.append(orig + 1) }
    if orig > 0 { rawCands.append(orig - 1) }
    rawCands.append(contentsOf: wideUInt128Edges)
    var out: [UInt128] = []
    var seen = Set<UInt128>()
    for c in rawCands where minVal <= c && c <= maxVal {
        if seen.insert(c).inserted {
            out.append(c)
        }
    }
    return out
}

/// Draws a signed 128-bit range (§4.3.1) and returns the wrapped two's-complement value.
func drawInt128Range(
    from src: ChoiceSource,
    min minVal: Int128,
    max maxVal: Int128,
    origin: Int128? = nil
) throws -> Int128 {
    precondition(minVal <= maxVal, "int128 min \(minVal) > max \(maxVal)")
    let orig = origin ?? Swift.min(maxVal, Swift.max(minVal, 0))
    precondition(minVal <= orig && orig <= maxVal, "origin \(orig) outside [\(minVal), \(maxVal)]")
    let minBits = UInt128(bitPattern: minVal)
    let span = UInt128(bitPattern: maxVal) &- minBits
    let z = UInt128(bitPattern: orig) &- minBits
    if span <= UInt128(UInt64.max) {
        let edges = signedEdges(min: minVal, max: maxVal, origin: orig, extra: []).map {
            UInt64(truncatingIfNeeded: UInt128(bitPattern: $0) &- minBits)
        }
        let offset = try drawNarrowOffset(
            src,
            width: narrowWidth(UInt64(span)),
            z: UInt64(truncatingIfNeeded: z),
            edges: edges
        )
        return Int128(bitPattern: minBits &+ UInt128(offset))
    }
    let edges = signedEdges(min: minVal, max: maxVal, origin: orig, extra: wideInt128Edges).map {
        UInt128(bitPattern: $0) &- minBits
    }
    let offset = try drawWideOffset(src, span: span, z: z, edges: edges)
    return Int128(bitPattern: minBits &+ offset)
}

/// Draws an unsigned 128-bit range (§4.3.1); narrow ranges still use the §4.3.1 edge list.
func drawUInt128Range(
    from src: ChoiceSource,
    min minVal: UInt128,
    max maxVal: UInt128,
    origin: UInt128? = nil
) throws -> UInt128 {
    precondition(minVal <= maxVal, "uint128 min \(minVal) > max \(maxVal)")
    let orig = origin ?? Swift.min(maxVal, Swift.max(minVal, 0))
    precondition(minVal <= orig && orig <= maxVal, "origin \(orig) outside [\(minVal), \(maxVal)]")
    let span = maxVal - minVal
    let z = orig - minVal
    let edges = unsignedEdges(min: minVal, max: maxVal, origin: orig).map { $0 - minVal }
    if span <= UInt128(UInt64.max) {
        let offset = try drawNarrowOffset(
            src,
            width: narrowWidth(UInt64(span)),
            z: UInt64(truncatingIfNeeded: z),
            edges: edges.map { UInt64(truncatingIfNeeded: $0) }
        )
        return minVal + UInt128(offset)
    }
    return minVal + (try drawWideOffset(src, span: span, z: z, edges: edges))
}

/// The width and signedness of each NonZero integer kind (§4.3.2).
private let nonZeroWidths: [String: (width: Int, signed: Bool)] = [
    "nonZeroU8": (8, false),
    "nonZeroU16": (16, false),
    "nonZeroU32": (32, false),
    "nonZeroU64": (64, false),
    "nonZeroU128": (128, false),
    "nonZeroI8": (8, true),
    "nonZeroI16": (16, true),
    "nonZeroI32": (32, true),
    "nonZeroI64": (64, true),
    "nonZeroI128": (128, true),
]

/// §4.3.2: unsigned draws 1..=MAX; signed is one_of(the positive and negative halves) inside an
/// Alt span, with the branch atom choosing and the chosen range shrinking toward ±1.
func drawNonZeroKind(_ kind: String, from src: ChoiceSource) throws -> DSLValue {
    guard let spec = nonZeroWidths[kind] else {
        throw RunnerError("not a NonZero kind: \(kind)")
    }
    if !spec.signed {
        switch spec.width {
        case 8: return .uint64(UInt64(try Gen<UInt8>.uint8(in: 1...UInt8.max).draw(from: src)))
        case 16: return .uint64(UInt64(try Gen<UInt16>.uint16(in: 1...UInt16.max).draw(from: src)))
        case 32: return .uint64(UInt64(try Gen<UInt32>.uint32(in: 1...UInt32.max).draw(from: src)))
        case 64: return .uint64(try Gen<UInt64>.uint64(in: 1...UInt64.max).draw(from: src))
        default: return .uint128(try drawUInt128Range(from: src, min: 1, max: UInt128.max))
        }
    }
    let sp = src.beginSpan(.alt)
    defer { src.endSpan(sp) }
    let idx = try src.drawAtom(width: 2, shrinkToward: 0)
    if spec.width <= 64 {
        let half: UInt64 = UInt64(1) << UInt64(spec.width - 1)
        let top = Int64(bitPattern: half - 1)
        let bottom = Int64(bitPattern: 0 &- half)
        let gen: Gen<Int64> = idx == 0
            ? Gen<Int64>.int64(in: 1...top)
            : Gen<Int64>.int64(in: bottom...(-1))
        return .int64(try gen.draw(from: src))
    }
    let half = UInt128(1) << 127
    let top = Int128(bitPattern: half - 1)
    let bottom = Int128(bitPattern: 0 &- half)
    return .int128(try drawInt128Range(
        from: src,
        min: idx == 0 ? 1 : bottom,
        max: idx == 0 ? top : -1
    ))
}
