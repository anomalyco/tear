import Foundation

/// §4.6 canonical deduplication key: Swift's `Hashable` equality says `NaN != NaN`, so two
/// drawn NaNs would both enter `seen`; this key counts every NaN as one value (and `-0.0` as
/// `+0.0`).
///
/// The key recurses into arrays, sets and dictionaries, so a `NaN` inside a composite element or
/// key (`[Double.nan]`, `[Double.nan: Float.nan]`) is canonical too: `Array` and `Dictionary`
/// compare their floating-point elements with `==`, which says two NaNs differ. Other values keep
/// their own `Hashable` equality.
internal enum CanonicalDeduplicationKey: Hashable {
    case scalar(AnyHashable)
    case double(UInt64)
    case float(UInt32)
    case array([CanonicalDeduplicationKey])
    case set(Set<CanonicalDeduplicationKey>)
    case dictionary([CanonicalDeduplicationKey: CanonicalDeduplicationKey])
}

private let canonicalFloatNaNBits: UInt32 = 0x7FC0_0000

@inline(__always)
private func canonicalDoubleBits(_ value: Double) -> UInt64 {
    value == 0.0 ? 0 : f64ToCanonicalBits(value)
}

@inline(__always)
private func canonicalFloatBits(_ value: Float) -> UInt32 {
    if value.isNaN { return canonicalFloatNaNBits }
    if value == 0.0 { return 0 }
    return value.bitPattern
}

internal func canonicalDeduplicationKey<Element: Hashable>(_ element: Element) -> CanonicalDeduplicationKey {
    canonicalDeduplicationKey(any: element)
}

/// A value a composite's reflection surfaced that is not `Hashable` on its own (a custom
/// `CustomReflectable` collection, say): every box is its own key, so such a value never
/// deduplicates, keeping the behaviour the element's own equality had before.
private final class UnkeyableDeduplicationValue: Hashable {
    static func == (lhs: UnkeyableDeduplicationValue, rhs: UnkeyableDeduplicationValue) -> Bool {
        lhs === rhs
    }

    func hash(into hasher: inout Hasher) {
        hasher.combine(ObjectIdentifier(self))
    }
}

private func canonicalDeduplicationKey(any element: Any) -> CanonicalDeduplicationKey {
    if let value = element as? Double {
        return .double(canonicalDoubleBits(value))
    }
    if let value = element as? Float {
        return .float(canonicalFloatBits(value))
    }
    guard let hashable = element as? any Hashable else {
        return .scalar(AnyHashable(UnkeyableDeduplicationValue()))
    }
    let mirror = Mirror(reflecting: hashable)
    switch mirror.displayStyle {
    case .collection:
        return .array(mirror.children.map { canonicalDeduplicationKey(any: $0.value) })
    case .set:
        return .set(Set(mirror.children.map { canonicalDeduplicationKey(any: $0.value) }))
    case .dictionary:
        var pairs: [CanonicalDeduplicationKey: CanonicalDeduplicationKey] = [:]
        for child in mirror.children {
            let parts = Mirror(reflecting: child.value).children.map(\.value)
            if parts.count == 2 {
                pairs[canonicalDeduplicationKey(any: parts[0])] = canonicalDeduplicationKey(any: parts[1])
            }
        }
        return .dictionary(pairs)
    default:
        return .scalar(AnyHashable(hashable))
    }
}

/// Normative Collection Continuation Protocol (§4.6) shared by array, bytes, string, set, and dictionary.
internal func drawCollectionElements<Element, Key: Hashable>(
    from src: ChoiceSource,
    minLength: Int,
    maxLength: Int,
    uniqueKey: ((Element) -> Key)? = nil,
    drawElement: (ChoiceSource) throws -> Element
) throws -> [Element] {
    precondition(minLength >= 0 && minLength <= maxLength, "invalid collection bounds [\(minLength), \(maxLength)]")
    let colSpan = src.beginSpan(.collection)

    var pCont = 0.0
    var forceExtraOne = false
    var capLen = maxLength

    if src.isExploring && minLength < maxLength {
        if src.biasEnabled {
            let mode = src.rng!.below(16)
            if mode == 0 {
                pCont = 0.0
            } else if mode == 1 {
                forceExtraOne = true
            } else if mode == 2 {
                pCont = 0.95
                capLen = Swift.min(maxLength, minLength + 64)
            } else {
                let avg = Swift.min(8, maxLength - minLength)
                pCont = Double(avg) / Double(avg + 1)
            }
        } else {
            let avg = Swift.min(8, maxLength - minLength)
            pCont = Double(avg) / Double(avg + 1)
        }
    }

    var items: [Element] = []
    var seen = Set<Key>()
    var dupStreak = 0

    do {
        while items.count < maxLength {
            let labelMark = src.labels.count
            let val: Element
            if items.count < minLength {
                let elemSpan = src.beginSpan(.elem)
                do {
                    try src.drawAtom(width: 1, shrinkToward: 0)
                    val = try drawElement(src)
                } catch {
                    src.endSpan(elemSpan)
                    throw error
                }
                src.endSpan(elemSpan)
            } else if src.isExploring {
                let cont: UInt64
                if forceExtraOne {
                    cont = items.count == minLength ? 1 : 0
                } else if items.count >= capLen {
                    cont = 0
                } else {
                    cont = src.rng!.chance(pCont) ? 1 : 0
                }
                if cont == 0 {
                    try src.recordExploredAtom(value: 0, width: 2, shrinkToward: 0)
                    break
                }
                let elemSpan = src.beginSpan(.elem)
                do {
                    try src.recordExploredAtom(value: 1, width: 2, shrinkToward: 0)
                    val = try drawElement(src)
                } catch {
                    src.endSpan(elemSpan)
                    throw error
                }
                src.endSpan(elemSpan)
            } else {
                let elemStartAtom = UInt32(src.output.atoms.count)
                let elemSpanIdx = src.output.spans.count
                let cont = try src.drawAtom(width: 2, shrinkToward: 0)
                if cont == 0 {
                    break
                }
                let elemHandle = src.insertOpenSpanAt(elemSpanIdx, kind: .elem, start: elemStartAtom)
                do {
                    val = try drawElement(src)
                } catch {
                    src.endSpan(elemHandle)
                    throw error
                }
                src.endSpan(elemHandle)
            }

            if let keyFn = uniqueKey {
                let k = keyFn(val)
                if !seen.insert(k).inserted {
                    // A rejected duplicate's labels go with it, as a rejected filter attempt's do.
                    src.labels.removeSubrange(labelMark...)
                    dupStreak += 1
                    if dupStreak >= 16 {
                        if items.count < minLength {
                            throw ChoiceError.filterRejected("set/dictionary uniqueness retries exhausted")
                        }
                        break
                    }
                    continue
                }
                dupStreak = 0
            }
            items.append(val)
        }
    } catch {
        src.endSpan(colSpan)
        throw error
    }

    src.endSpan(colSpan)
    return items
}

private let byteEdgeConstants: [Int64] = [0, 255, 1, 127, 128]

// MARK: - Public Primitive & Collection Factories on Gen

extension Gen where Value == Bool {
    /// A boolean that is true with probability `p` (§4.2). `p` must be in 0.0...1.0.
    public static func bool(p: Double = 0.5) -> Gen<Bool> {
        precondition(
            !p.isNaN && p >= 0.0 && p <= 1.0,
            "Gen.bool probability p must be in [0.0, 1.0], got \(p)"
        )
        return Gen<Bool> { src in
            if p <= 0.0 {
                try src.drawAtom(width: 1, shrinkToward: 0)
                return false
            }
            if p >= 1.0 {
                try src.drawAtom(width: 1, shrinkToward: 0)
                return true
            }
            if p == 0.5 || !src.isExploring {
                return try src.drawAtom(width: 2, shrinkToward: 0) == 1
            }
            let b: UInt64 = src.rng!.chance(p) ? 1 : 0
            try src.recordExploredAtom(value: b, width: 2, shrinkToward: 0)
            return b == 1
        }
    }
}

extension Gen where Value == Int {
    public static func int(in range: ClosedRange<Int>, origin: Int? = nil) -> Gen<Int> {
        let lo = Int64(range.lowerBound)
        let hi = Int64(range.upperBound)
        let orig = origin.map(Int64.init)
        return Gen<Int> { src in
            Int(try drawSignedInt64(from: src, min: lo, max: hi, origin: orig))
        }
    }

    public static func int(min: Int, max: Int, origin: Int? = nil) -> Gen<Int> {
        int(in: min...max, origin: origin)
    }
}

extension Gen where Value == Int64 {
    public static func int64(
        in range: ClosedRange<Int64> = Int64.min...Int64.max,
        origin: Int64? = nil
    ) -> Gen<Int64> {
        Gen<Int64> { src in
            try drawSignedInt64(from: src, min: range.lowerBound, max: range.upperBound, origin: origin)
        }
    }
}

extension Gen where Value == UInt64 {
    public static func uint64(
        in range: ClosedRange<UInt64> = UInt64.min...UInt64.max,
        origin: UInt64? = nil
    ) -> Gen<UInt64> {
        Gen<UInt64> { src in
            try drawUnsignedInt64(from: src, min: range.lowerBound, max: range.upperBound, origin: origin)
        }
    }
}

extension Gen where Value == Double {
    public static func float64(
        in range: ClosedRange<Double> = -Double.greatestFiniteMagnitude...Double.greatestFiniteMagnitude,
        allowNaN: Bool = false,
        allowInfinity: Bool = false,
        allowNegativeZero: Bool = true
    ) -> Gen<Double> {
        Gen<Double> { src in
            try drawFloat64(
                from: src,
                min: range.lowerBound,
                max: range.upperBound,
                allowNaN: allowNaN,
                allowInfinity: allowInfinity,
                allowNegativeZero: allowNegativeZero
            )
        }
    }
}

extension Gen where Value == Int8 {
    public static func int8(
        in range: ClosedRange<Int8> = Int8.min...Int8.max,
        origin: Int8? = nil
    ) -> Gen<Int8> {
        Gen<Int8> { src in
            Int8(try drawSignedInt64(
                from: src,
                min: Int64(range.lowerBound),
                max: Int64(range.upperBound),
                origin: origin.map(Int64.init)
            ))
        }
    }
}

extension Gen where Value == Int16 {
    public static func int16(
        in range: ClosedRange<Int16> = Int16.min...Int16.max,
        origin: Int16? = nil
    ) -> Gen<Int16> {
        Gen<Int16> { src in
            Int16(try drawSignedInt64(
                from: src,
                min: Int64(range.lowerBound),
                max: Int64(range.upperBound),
                origin: origin.map(Int64.init)
            ))
        }
    }
}

extension Gen where Value == Int32 {
    public static func int32(
        in range: ClosedRange<Int32> = Int32.min...Int32.max,
        origin: Int32? = nil
    ) -> Gen<Int32> {
        Gen<Int32> { src in
            Int32(try drawSignedInt64(
                from: src,
                min: Int64(range.lowerBound),
                max: Int64(range.upperBound),
                origin: origin.map(Int64.init)
            ))
        }
    }
}

extension Gen where Value == UInt {
    public static func uint(
        in range: ClosedRange<UInt> = UInt.min...UInt.max,
        origin: UInt? = nil
    ) -> Gen<UInt> {
        Gen<UInt> { src in
            UInt(try drawUnsignedInt64(
                from: src,
                min: UInt64(range.lowerBound),
                max: UInt64(range.upperBound),
                origin: origin.map(UInt64.init)
            ))
        }
    }
}

extension Gen where Value == UInt8 {
    public static func uint8(
        in range: ClosedRange<UInt8> = UInt8.min...UInt8.max,
        origin: UInt8? = nil
    ) -> Gen<UInt8> {
        Gen<UInt8> { src in
            UInt8(try drawUnsignedInt64(
                from: src,
                min: UInt64(range.lowerBound),
                max: UInt64(range.upperBound),
                origin: origin.map(UInt64.init)
            ))
        }
    }
}

extension Gen where Value == UInt16 {
    public static func uint16(
        in range: ClosedRange<UInt16> = UInt16.min...UInt16.max,
        origin: UInt16? = nil
    ) -> Gen<UInt16> {
        Gen<UInt16> { src in
            UInt16(try drawUnsignedInt64(
                from: src,
                min: UInt64(range.lowerBound),
                max: UInt64(range.upperBound),
                origin: origin.map(UInt64.init)
            ))
        }
    }
}

extension Gen where Value == UInt32 {
    public static func uint32(
        in range: ClosedRange<UInt32> = UInt32.min...UInt32.max,
        origin: UInt32? = nil
    ) -> Gen<UInt32> {
        Gen<UInt32> { src in
            UInt32(try drawUnsignedInt64(
                from: src,
                min: UInt64(range.lowerBound),
                max: UInt64(range.upperBound),
                origin: origin.map(UInt64.init)
            ))
        }
    }
}

extension Gen where Value == Float {
    /// §4.4.1: a binary32 draw with binary32 constants, never a binary64 value narrowed to Float
    /// (a tiny negative binary64 draw underflows to `-0.0`, which `allowNegativeZero: false`
    /// forbids, and the decomposition's buckets are binary32's).
    public static func float32(
        in range: ClosedRange<Float> = -Float.greatestFiniteMagnitude...Float.greatestFiniteMagnitude,
        allowNaN: Bool = false,
        allowInfinity: Bool = false,
        allowNegativeZero: Bool = true
    ) -> Gen<Float> {
        Gen<Float> { src in
            try drawFloat32(
                from: src,
                min: range.lowerBound,
                max: range.upperBound,
                allowNaN: allowNaN,
                allowInfinity: allowInfinity,
                allowNegativeZero: allowNegativeZero
            )
        }
    }
}

extension Gen where Value == Data {
    public static func bytes(minLength: Int = 0, maxLength: Int = 64) -> Gen<Data> {
        Gen<Data> { src in
            let NoUnique: ((UInt8) -> Int)? = nil
            let raw = try drawCollectionElements(
                from: src,
                minLength: minLength,
                maxLength: maxLength,
                uniqueKey: NoUnique
            ) { s in
                UInt8(try drawSignedInt64(from: s, min: 0, max: 255, origin: 0, edgeConstants: byteEdgeConstants))
            }
            return Data(raw)
        }
    }
}

/// One character of `Gen.string`: a rank atom over the charset's table, with the same 1-in-8
/// edge bias and shrink target (rank 0) as `Gen.character` and `gen::char_from` (§4.5).
internal func drawCharacter(from src: ChoiceSource, charset: StringCharset) throws -> Unicode.Scalar {
    let size = CharTable.size(of: charset)
    let edges = CharTable.edgeRanks(of: charset)
    if src.isExploring && src.biasEnabled && !edges.isEmpty && src.rng!.below(8) == 0 {
        let rk = edges[Int(src.rng!.below(UInt64(edges.count)))]
        try src.recordExploredAtom(value: rk, width: size, shrinkToward: 0)
        return CharTable.rankToScalar(charset: charset, rank: rk)
    }
    let rk = try src.drawAtom(width: size, shrinkToward: 0)
    return CharTable.rankToScalar(charset: charset, rank: rk)
}

extension Gen where Value == String {
    public static func string(
        minLength: Int = 0,
        maxLength: Int = 64,
        charset: StringCharset = .unicode
    ) -> Gen<String> {
        Gen<String> { src in
            let noUnique: ((Unicode.Scalar) -> Int)? = nil
            let scalars = try drawCollectionElements(
                from: src,
                minLength: minLength,
                maxLength: maxLength,
                uniqueKey: noUnique
            ) { s in
                try drawCharacter(from: s, charset: charset)
            }
            var str = String.UnicodeScalarView()
            str.reserveCapacity(scalars.count)
            str.append(contentsOf: scalars)
            return String(str)
        }
    }

    /// A string drawn from `character` between `minLength` and `maxLength` Characters, following the
    /// §4.6 collection continuation protocol: it shrinks to fewer Characters first, then each
    /// Character to its own simplest value. The bounds count drawn Characters; a `String` joins
    /// adjacent grapheme clusters (`"a"` then a combining accent become one Character), so the
    /// result's own `count` can be smaller.
    public static func string(
        of character: Gen<Character>,
        minLength: Int = 0,
        maxLength: Int = 64
    ) -> Gen<String> {
        Gen<String> { src in
            let noUnique: ((Character) -> Int)? = nil
            let chars = try drawCollectionElements(
                from: src,
                minLength: minLength,
                maxLength: maxLength,
                uniqueKey: noUnique,
                drawElement: character.generate
            )
            return String(chars)
        }
    }
}

extension Gen where Value == Unicode.Scalar {
    /// A single Unicode scalar from `charset`, matching Rust's `gen::char_from`: the charset's rank
    /// table, the 1-in-8 edge bias and shrink target rank 0 (§4.5).
    public static func unicodeScalar(charset: StringCharset = .unicode) -> Gen<Unicode.Scalar> {
        Gen<Unicode.Scalar> { src in
            try drawCharacter(from: src, charset: charset)
        }
    }
}

extension Gen where Value == Character {
    /// A single Character holding one Unicode scalar from `charset` (`Gen.unicodeScalar`): a
    /// supplementary scalar is one Character holding two UTF-16 code units.
    public static func character(charset: StringCharset = .unicode) -> Gen<Character> {
        Gen<Character> { src in
            Character(try drawCharacter(from: src, charset: charset))
        }
    }
}

extension Gen {
    public static func array<Element>(
        _ element: Gen<Element>,
        minLength: Int = 0,
        maxLength: Int = 32
    ) -> Gen<[Element]> where Value == [Element] {
        Gen<[Element]> { src in
            let noUnique: ((Element) -> Int)? = nil
            return try drawCollectionElements(
                from: src,
                minLength: minLength,
                maxLength: maxLength,
                uniqueKey: noUnique,
                drawElement: element.generate
            )
        }
    }

    public static func set<Element: Hashable & Sendable>(
        _ element: Gen<Element>,
        minLength: Int = 0,
        maxLength: Int = 32
    ) -> Gen<Set<Element>> where Value == Set<Element> {
        Gen<Set<Element>> { src in
            let elems = try drawCollectionElements(
                from: src,
                minLength: minLength,
                maxLength: maxLength,
                uniqueKey: { canonicalDeduplicationKey($0) },
                drawElement: element.generate
            )
            return Set(elems)
        }
    }

    /// Ordered unique array of `Hashable` elements, deduplicated by the elements themselves
    /// with the same §4.6 canonical key as `Gen.set` and `Gen.dictionary`: every NaN is one
    /// element and `-0.0` equals `+0.0`.
    public static func uniqueArray<Element: Hashable & Sendable>(
        _ element: Gen<Element>,
        minLength: Int = 0,
        maxLength: Int = 32
    ) -> Gen<[Element]> where Value == [Element] {
        uniqueArray(element, minLength: minLength, maxLength: maxLength, by: { $0 })
    }

    /// Ordered unique array following exact §4.6 set continuation & deduplication semantics:
    /// keys are deduplicated with the same canonical key as `Gen.set` and `Gen.dictionary`:
    /// every floating-point `NaN` is one key — a scalar key or one inside an array, set or
    /// dictionary — `-0.0` equals `+0.0`, and every other key keeps its own equality.
    public static func uniqueArray<Element, Key: Hashable & Sendable>(
        _ element: Gen<Element>,
        minLength: Int = 0,
        maxLength: Int = 32,
        by key: @escaping @Sendable (Element) -> Key
    ) -> Gen<[Element]> where Value == [Element] {
        Gen<[Element]> { src in
            try drawCollectionElements(
                from: src,
                minLength: minLength,
                maxLength: maxLength,
                uniqueKey: { canonicalDeduplicationKey(key($0)) },
                drawElement: element.generate
            )
        }
    }

    public static func dictionary<Key: Hashable & Sendable, Val>(
        keys: Gen<Key>,
        values: Gen<Val>,
        minLength: Int = 0,
        maxLength: Int = 32
    ) -> Gen<[Key: Val]> where Value == [Key: Val] {
        Gen<[Key: Val]> { src in
            let pairs = try drawCollectionElements(
                from: src,
                minLength: minLength,
                maxLength: maxLength,
                uniqueKey: { canonicalDeduplicationKey($0.0) }
            ) { s in
                let k = try keys.generate(s)
                let v = try values.generate(s)
                return (k, v)
            }
            var dict: [Key: Val] = [:]
            dict.reserveCapacity(pairs.count)
            for (k, v) in pairs {
                dict[k] = v
            }
            return dict
        }
    }
}

// MARK: - Standard Arbitrary Conformances

extension Bool: Arbitrary {
    public static var arbitrary: Gen<Bool> { .bool() }
}

extension Int: Arbitrary {
    public static var arbitrary: Gen<Int> { .int(in: Int.min...Int.max) }
}

extension Int8: Arbitrary {
    public static var arbitrary: Gen<Int8> { .int8() }
}

extension Int16: Arbitrary {
    public static var arbitrary: Gen<Int16> { .int16() }
}

extension Int32: Arbitrary {
    public static var arbitrary: Gen<Int32> { .int32() }
}

extension Int64: Arbitrary {
    public static var arbitrary: Gen<Int64> { .int64() }
}

extension UInt: Arbitrary {
    public static var arbitrary: Gen<UInt> { .uint() }
}

extension UInt8: Arbitrary {
    public static var arbitrary: Gen<UInt8> { .uint8() }
}

extension UInt16: Arbitrary {
    public static var arbitrary: Gen<UInt16> { .uint16() }
}

extension UInt32: Arbitrary {
    public static var arbitrary: Gen<UInt32> { .uint32() }
}

extension UInt64: Arbitrary {
    public static var arbitrary: Gen<UInt64> { .uint64() }
}

extension Float: Arbitrary {
    public static var arbitrary: Gen<Float> { .float32() }
}

extension Double: Arbitrary {
    public static var arbitrary: Gen<Double> { .float64() }
}

extension String: Arbitrary {
    public static var arbitrary: Gen<String> { .string() }
}

extension Character: Arbitrary {
    public static var arbitrary: Gen<Character> { .character() }
}

extension Unicode.Scalar: Arbitrary {
    public static var arbitrary: Gen<Unicode.Scalar> { .unicodeScalar() }
}

extension Data: Arbitrary {
    public static var arbitrary: Gen<Data> { .bytes() }
}

extension Array: Arbitrary where Element: Arbitrary {
    public static var arbitrary: Gen<[Element]> { .array(Element.arbitrary) }
}

extension Set: Arbitrary where Element: Arbitrary {
    public static var arbitrary: Gen<Set<Element>> { .set(Element.arbitrary) }
}

extension Dictionary: Arbitrary where Key: Arbitrary, Value: Arbitrary {
    public static var arbitrary: Gen<[Key: Value]> { .dictionary(keys: Key.arbitrary, values: Value.arbitrary) }
}

extension Optional: Arbitrary where Wrapped: Arbitrary {
    public static var arbitrary: Gen<Optional<Wrapped>> { .option(Wrapped.arbitrary) }
}
