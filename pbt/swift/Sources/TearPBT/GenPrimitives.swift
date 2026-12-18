import Foundation

enum FloatConstants {
    public static let canonicalNaNBits: UInt64 = 0x7FF8_0000_0000_0000
    public static let mantissaMask: UInt64 = (1 << 52) - 1
}

private let defaultSignedEdgeConstants: [Int64] = [
    1, -1, 127, -128, 255, 32767, -32768, 65535,
    2_147_483_647, -2_147_483_648, 4_294_967_295,
]

private let defaultUnsignedEdgeConstants: [UInt64] = [
    1, 127, 255, 32767, 65535, 2_147_483_647, 4_294_967_295,
]

struct ExpBucket: Equatable {
    let isZero: Bool
    let e: UInt64
    let mantLo: UInt64
    let mantHi: UInt64
}

private enum FloatClass: Equatable {
    case finite
    case negZero
    case posInf
    case negInf
    case nan
}

@inline(__always)
internal func f64ToCanonicalBits(_ x: Double) -> UInt64 {
    if x.isNaN {
        return FloatConstants.canonicalNaNBits
    }
    return x.bitPattern
}

/// One IEEE-754 binary format's fields and conversions, so §4.4's decomposition is written once
/// for both binary64 and binary32 (§4.4.1).
struct FloatFormat: Sendable {
    let mantissaBits: UInt64
    let mantissaMask: UInt64
    let signShift: UInt64
    let exponentBias: Int
    let canonicalNaNBits: UInt64
    let leastSubnormal: Double
    let leastNormal: Double
    let greatestFinite: Double
    let toBits: @Sendable (Double) -> UInt64
    let fromBits: @Sendable (UInt64) -> Double

    var magnitudeMask: UInt64 { (1 << signShift) - 1 }

    static let binary64 = FloatFormat(
        mantissaBits: 52,
        mantissaMask: (1 << 52) - 1,
        signShift: 63,
        exponentBias: 1023,
        canonicalNaNBits: FloatConstants.canonicalNaNBits,
        leastSubnormal: Double.leastNonzeroMagnitude,
        leastNormal: Double.leastNormalMagnitude,
        greatestFinite: Double.greatestFiniteMagnitude,
        toBits: { $0.isNaN ? FloatConstants.canonicalNaNBits : $0.bitPattern },
        fromBits: { Double(bitPattern: $0) }
    )

    /// binary32 values widen exactly to binary64 (§4.4.1); the draw itself stays in binary32.
    static let binary32 = FloatFormat(
        mantissaBits: 23,
        mantissaMask: (1 << 23) - 1,
        signShift: 31,
        exponentBias: 127,
        canonicalNaNBits: 0x7FC0_0000,
        leastSubnormal: Double(Float.leastNonzeroMagnitude),
        leastNormal: Double(Float.leastNormalMagnitude),
        greatestFinite: Double(Float.greatestFiniteMagnitude),
        toBits: { value in
            let f = Float(value)
            return f.isNaN ? 0x7FC0_0000 : UInt64(f.bitPattern)
        },
        fromBits: { Double(Float(bitPattern: UInt32(truncatingIfNeeded: $0))) }
    )
}

/// The exponent buckets of §4.4 step 2 for one magnitude interval, in simplicity order. ZERO comes
/// first when the interval holds +0.0. The normal exponents `normalLo...normalHi` follow, sorted by
/// `(|e - bias|, 1 if e < bias else 0)`. The subnormal exponent 0 comes last. A draw reads one
/// bucket by index (`bucket(at:)`) or finds the index of one exponent (`index(of:)`). Neither
/// builds or sorts the list.
struct ExpBuckets {
    let count: Int
    private let format: FloatFormat
    private let posLo: UInt64
    private let bitsHi: UInt64
    private let zero: Bool
    private let normalLo: Int
    private let normalHi: Int
    private let normalCount: Int

    init(magLo: Double, magHi: Double, format: FloatFormat) {
        let bitsLo = format.toBits((magLo == 0.0) ? 0.0 : magLo)
        self.format = format
        bitsHi = format.toBits((magHi == 0.0) ? 0.0 : magHi)
        posLo = Swift.max(bitsLo, 1)
        zero = bitsLo == 0
        let eMin = Int(posLo >> format.mantissaBits)
        normalLo = Swift.max(1, eMin)
        normalHi = Int(bitsHi >> format.mantissaBits)
        let hasPositive = bitsHi > 0
        normalCount = hasPositive && normalHi >= normalLo ? normalHi - normalLo + 1 : 0
        let subnormal = hasPositive && eMin == 0
        count = (zero ? 1 : 0) + normalCount + (subnormal ? 1 : 0)
    }

    private func isNormal(_ e: Int) -> Bool {
        normalCount > 0 && (normalLo...normalHi).contains(e)
    }

    /// How many normal exponents lie closer than `d` to the bias.
    private func closer(than d: Int) -> Int {
        if normalCount == 0 || d == 0 { return 0 }
        let lo = Swift.max(normalLo, format.exponentBias - (d - 1))
        let hi = Swift.min(normalHi, format.exponentBias + (d - 1))
        return hi >= lo ? hi - lo + 1 : 0
    }

    /// The normal exponent at position `k` (`k < normalCount`) of the sorted order.
    private func normal(at k: Int) -> Int {
        // `closer(than:)` never decreases. The search keeps `closer(than: d) <= k <
        // closer(than: past)` and stops at `past == d + 1`. Then position `k` holds an exponent at
        // distance `d`. At one distance, the exponent above the bias comes first.
        let bias = format.exponentBias
        var d = 0
        var past = Swift.max(abs(normalLo - bias), abs(normalHi - bias)) + 1
        while past - d > 1 {
            let mid = d + (past - d) / 2
            if closer(than: mid) <= k {
                d = mid
            } else {
                past = mid
            }
        }
        let above = bias + d
        return isNormal(above) && k == closer(than: d) ? above : bias - d
    }

    func bucket(at idx: Int) -> ExpBucket {
        precondition(idx >= 0 && idx < count, "bucket \(idx) out of range [0, \(count))")
        if zero && idx == 0 {
            return ExpBucket(isZero: true, e: 0, mantLo: 0, mantHi: 0)
        }
        let k = idx - (zero ? 1 : 0)
        let e = k < normalCount ? normal(at: k) : 0
        var mLo: UInt64 = (e == 0) ? 1 : 0
        var mHi: UInt64 = format.mantissaMask
        if e == Int(posLo >> format.mantissaBits) {
            mLo = Swift.max(mLo, posLo & format.mantissaMask)
        }
        if e == Int(bitsHi >> format.mantissaBits) {
            mHi = Swift.min(mHi, bitsHi & format.mantissaMask)
        }
        return ExpBucket(isZero: false, e: UInt64(e), mantLo: mLo, mantHi: mHi)
    }

    /// The index of the non-zero bucket with exponent `e`, which must be in the interval.
    func index(of e: Int) -> Int {
        assert((e == 0 && count > (zero ? 1 : 0) + normalCount) || isNormal(e), "exponent \(e) is not in the interval")
        if e == 0 { return count - 1 }
        let bias = format.exponentBias
        let d = abs(e - bias)
        let mirrorFirst = e < bias && isNormal(bias + d)
        return (zero ? 1 : 0) + closer(than: d) + (mirrorFirst ? 1 : 0)
    }
}

private func encodeFiniteFloatAtoms(
    val: Double,
    minVal: Double,
    maxVal: Double,
    classesLen: Int,
    format: FloatFormat
) -> [(UInt64, UInt64, UInt64)] {
    var atoms: [(UInt64, UInt64, UInt64)] = [(0, UInt64(classesLen), 0)]
    let bits = format.toBits(val)
    let sign = (bits >> format.signShift) & 1
    if minVal < 0.0 && maxVal >= 0.0 {
        atoms.append((sign, 2, 0))
    } else {
        atoms.append((0, 1, 0))
    }
    let magLo: Double = sign == 0 ? Swift.max(0.0, minVal) : Swift.max(format.leastSubnormal, -maxVal)
    let magHi: Double = sign == 0 ? maxVal : -minVal
    let buckets = ExpBuckets(magLo: magLo, magHi: magHi, format: format)
    let absBits = bits & format.magnitudeMask
    if absBits == 0 {
        atoms.append((0, UInt64(buckets.count), 0))
        atoms.append((0, 1, 0))
        return atoms
    }
    let mant = absBits & format.mantissaMask
    let bIdx = buckets.index(of: Int(absBits >> format.mantissaBits))
    let b = buckets.bucket(at: bIdx)
    atoms.append((UInt64(bIdx), UInt64(buckets.count), 0))
    let mWidth = b.mantHi - b.mantLo + 1
    let mc = mant - b.mantLo
    atoms.append((mc, mWidth, 0))
    return atoms
}

internal func drawSignedInt64(
    from src: ChoiceSource,
    min minVal: Int64,
    max maxVal: Int64,
    origin: Int64? = nil,
    edgeConstants: [Int64]? = nil
) throws -> Int64 {
    precondition(minVal <= maxVal, "int min \(minVal) > max \(maxVal)")
    let orig = origin ?? Swift.min(maxVal, Swift.max(minVal, 0))
    precondition(minVal <= orig && orig <= maxVal, "origin \(orig) outside [\(minVal), \(maxVal)]")
    let span = UInt64(bitPattern: maxVal) &- UInt64(bitPattern: minVal)
    let width: UInt64 = (span == UInt64.max) ? 0 : (span + 1)
    let z = UInt64(bitPattern: orig) &- UInt64(bitPattern: minVal)
    if width == 1 {
        try src.drawAtom(width: 1, shrinkToward: 0)
        return minVal
    }
    if src.isExploring && src.biasEnabled && src.rng!.below(8) == 0 {
        var rawCands: [Int64] = [orig, minVal, maxVal]
        if orig < Int64.max { rawCands.append(orig + 1) }
        if orig > Int64.min { rawCands.append(orig - 1) }
        rawCands.append(contentsOf: edgeConstants ?? defaultSignedEdgeConstants)
        var edges: [Int64] = []
        var seen = Set<Int64>()
        for c in rawCands where minVal <= c && c <= maxVal {
            if seen.insert(c).inserted {
                edges.append(c)
            }
        }
        let chosen = edges[Int(src.rng!.below(UInt64(edges.count)))]
        let offset = UInt64(bitPattern: chosen) &- UInt64(bitPattern: minVal)
        try src.recordExploredAtom(value: offset, width: width, shrinkToward: z)
        return chosen
    }
    let offset = try src.drawAtom(width: width, shrinkToward: z)
    return Int64(bitPattern: UInt64(bitPattern: minVal) &+ offset)
}

internal func drawUnsignedInt64(
    from src: ChoiceSource,
    min minVal: UInt64,
    max maxVal: UInt64,
    origin: UInt64? = nil
) throws -> UInt64 {
    precondition(minVal <= maxVal, "uint64 min \(minVal) > max \(maxVal)")
    let orig = origin ?? minVal
    precondition(minVal <= orig && orig <= maxVal, "origin \(orig) outside [\(minVal), \(maxVal)]")
    let span = maxVal - minVal
    let width: UInt64 = (span == UInt64.max) ? 0 : (span + 1)
    let z = orig - minVal
    if width == 1 {
        try src.drawAtom(width: 1, shrinkToward: 0)
        return minVal
    }
    if src.isExploring && src.biasEnabled && src.rng!.below(8) == 0 {
        var rawCands: [UInt64] = [orig, minVal, maxVal]
        if orig < UInt64.max { rawCands.append(orig + 1) }
        if orig > 0 { rawCands.append(orig - 1) }
        rawCands.append(contentsOf: defaultUnsignedEdgeConstants)
        var edges: [UInt64] = []
        var seen = Set<UInt64>()
        for c in rawCands where minVal <= c && c <= maxVal {
            if seen.insert(c).inserted {
                edges.append(c)
            }
        }
        let chosen = edges[Int(src.rng!.below(UInt64(edges.count)))]
        let offset = chosen - minVal
        try src.recordExploredAtom(value: offset, width: width, shrinkToward: z)
        return chosen
    }
    let offset = try src.drawAtom(width: width, shrinkToward: z)
    return minVal &+ offset
}

internal func drawFloat64(
    from src: ChoiceSource,
    min minVal: Double = -Double.greatestFiniteMagnitude,
    max maxVal: Double = Double.greatestFiniteMagnitude,
    allowNaN: Bool = false,
    allowInfinity: Bool = false,
    allowNegativeZero: Bool = true
) throws -> Double {
    try drawFloat(
        from: src,
        min: minVal,
        max: maxVal,
        allowNaN: allowNaN,
        allowInfinity: allowInfinity,
        allowNegativeZero: allowNegativeZero,
        format: .binary64
    )
}

/// §4.4.1: binary32 with the binary64 decomposition's algorithm and binary32 constants. Bounds
/// are finite binary32 values (already rounded by the caller); the result is an exact Float.
internal func drawFloat32(
    from src: ChoiceSource,
    min minVal: Float = -Float.greatestFiniteMagnitude,
    max maxVal: Float = Float.greatestFiniteMagnitude,
    allowNaN: Bool = false,
    allowInfinity: Bool = false,
    allowNegativeZero: Bool = true
) throws -> Float {
    let widened = try drawFloat(
        from: src,
        min: Double(minVal),
        max: Double(maxVal),
        allowNaN: allowNaN,
        allowInfinity: allowInfinity,
        allowNegativeZero: allowNegativeZero,
        format: .binary32
    )
    return Float(widened)
}

private func drawFloat(
    from src: ChoiceSource,
    min minVal: Double,
    max maxVal: Double,
    allowNaN: Bool,
    allowInfinity: Bool,
    allowNegativeZero: Bool,
    format: FloatFormat
) throws -> Double {
    precondition(
        minVal <= maxVal && minVal.isFinite && maxVal.isFinite,
        "float bounds must be finite with min <= max"
    )
    let sp = src.beginSpan(.custom)
    defer { src.endSpan(sp) }

    var classes: [FloatClass] = [.finite]
    if allowNegativeZero && minVal <= 0.0 && 0.0 <= maxVal {
        classes.append(.negZero)
    }
    if allowInfinity {
        classes.append(.posInf)
        classes.append(.negInf)
    }
    if allowNaN {
        classes.append(.nan)
    }

    if src.isExploring && src.biasEnabled && src.rng!.below(8) == 0 {
        var cands: [(FloatClass, Double)] = []
        var seenBits = Set<UInt64>()
        let finiteCandidates: [Double] = [
            0.0, 1.0, -1.0, 0.5, -0.5, minVal, maxVal,
            format.leastSubnormal, -format.leastSubnormal,
            format.leastNormal, -format.leastNormal,
            format.greatestFinite, -format.greatestFinite,
        ]
        for fv in finiteCandidates where minVal <= fv && fv <= maxVal {
            let norm = (fv == 0.0) ? 0.0 : fv
            let fb = format.toBits(norm)
            if seenBits.insert(fb).inserted {
                cands.append((.finite, norm))
            }
        }
        if classes.contains(.negZero) { cands.append((.negZero, -0.0)) }
        if classes.contains(.posInf) { cands.append((.posInf, .infinity)) }
        if classes.contains(.negInf) { cands.append((.negInf, -.infinity)) }
        if classes.contains(.nan) { cands.append((.nan, format.fromBits(format.canonicalNaNBits))) }

        let (ckind, cval) = cands[Int(src.rng!.below(UInt64(cands.count)))]
        if ckind != .finite {
            let cIdx = classes.firstIndex(of: ckind)!
            try src.recordExploredAtom(value: UInt64(cIdx), width: UInt64(classes.count), shrinkToward: 0)
            return cval
        }
        for (va, wa, za) in encodeFiniteFloatAtoms(
            val: cval, minVal: minVal, maxVal: maxVal, classesLen: classes.count, format: format
        ) {
            try src.recordExploredAtom(value: va, width: wa, shrinkToward: za)
        }
        return cval
    }

    let classIdx: Int
    if src.isExploring {
        if classes.count > 1 && src.rng!.below(16) == 0 {
            classIdx = 1 + Int(src.rng!.below(UInt64(classes.count - 1)))
        } else {
            classIdx = 0
        }
        try src.recordExploredAtom(value: UInt64(classIdx), width: UInt64(classes.count), shrinkToward: 0)
    } else {
        classIdx = Int(try src.drawAtom(width: UInt64(classes.count), shrinkToward: 0))
    }

    switch classes[classIdx] {
    case .negZero: return -0.0
    case .posInf: return .infinity
    case .negInf: return -.infinity
    case .nan: return format.fromBits(format.canonicalNaNBits)
    case .finite:
        let sign: UInt64
        if minVal < 0.0 && maxVal >= 0.0 {
            sign = try src.drawAtom(width: 2, shrinkToward: 0)
        } else if minVal >= 0.0 {
            try src.drawAtom(width: 1, shrinkToward: 0)
            sign = 0
        } else {
            try src.drawAtom(width: 1, shrinkToward: 0)
            sign = 1
        }
        let magLo: Double = sign == 0 ? Swift.max(0.0, minVal) : Swift.max(format.leastSubnormal, -maxVal)
        let magHi: Double = sign == 0 ? maxVal : -minVal
        let buckets = ExpBuckets(magLo: magLo, magHi: magHi, format: format)
        let b = buckets.bucket(at: Int(try src.drawAtom(width: UInt64(buckets.count), shrinkToward: 0)))
        if b.isZero {
            try src.drawAtom(width: 1, shrinkToward: 0)
            return 0.0
        }
        let mWidth = b.mantHi - b.mantLo + 1
        let mc = try src.drawAtom(width: mWidth, shrinkToward: 0)
        let mant = b.mantLo + mc
        let bits = (sign << format.signShift) | (b.e << format.mantissaBits) | mant
        return format.fromBits(bits)
    }
}
