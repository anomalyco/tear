import Foundation
import TearPBT

/// Untyped runtime value used exclusively by TearPBTConformance for the §13.2 fixture DSL.
enum DSLValue: Sendable, Equatable {
    case null
    case bool(Bool)
    case int64(Int64)
    case uint64(UInt64)
    case int128(Int128)
    case uint128(UInt128)
    case float64(Double)
    case bytes(Data)
    case string(String)
    case array([DSLValue])
    case object([(String, DSLValue)])

    static func == (lhs: DSLValue, rhs: DSLValue) -> Bool {
        lhs.canonicalKey == rhs.canonicalKey
    }

    var asInt64: Int64? {
        switch self {
        case .int64(let i): return i
        case .uint64(let u) where u <= UInt64(Int64.max): return Int64(u)
        case .int128(let i): return Int64(exactly: i)
        case .uint128(let u): return Int64(exactly: u)
        default: return nil
        }
    }

    var asDoubleInt: Double? {
        switch self {
        case .int64(let i): return Double(i)
        case .uint64(let u): return Double(u)
        case .int128(let i): return Double(i)
        case .uint128(let u): return Double(u)
        default: return nil
        }
    }

    func compareInt64(_ rhs: Int64) -> ComparisonResult? {
        switch self {
        case .int64(let i):
            if i < rhs { return .orderedAscending }
            if i > rhs { return .orderedDescending }
            return .orderedSame
        case .uint64(let u):
            if rhs < 0 { return .orderedDescending }
            let ru = UInt64(rhs)
            if u < ru { return .orderedAscending }
            if u > ru { return .orderedDescending }
            return .orderedSame
        case .int128(let i):
            let ri = Int128(rhs)
            if i < ri { return .orderedAscending }
            if i > ri { return .orderedDescending }
            return .orderedSame
        case .uint128(let u):
            if rhs < 0 { return .orderedDescending }
            let ru = UInt128(rhs)
            if u < ru { return .orderedAscending }
            if u > ru { return .orderedDescending }
            return .orderedSame
        default:
            return nil
        }
    }

    var canonicalKey: DSLKey {
        switch self {
        case .null:
            return .null
        case .bool(let b):
            return .bool(b)
        case .int64(let i):
            return .int64(i)
        case .uint64(let u):
            return .uint64(u)
        case .int128(let i):
            return .int128(i)
        case .uint128(let u):
            return .uint128(u)
        case .float64(let d):
            if d.isNaN { return .floatNaN }
            if d == 0.0 { return .floatBits(0) }
            return .floatBits(d.bitPattern)
        case .bytes(let data):
            return .bytes(data)
        case .string(let s):
            return .string(s)
        case .array(let arr):
            return .array(arr.map(\.canonicalKey))
        case .object(let fields):
            return .object(fields.map { DSLKeyField(key: $0.0, value: $0.1.canonicalKey) })
        }
    }

    func field(_ name: String) -> DSLValue? {
        guard case .object(let fields) = self else { return nil }
        return fields.first(where: { $0.0 == name })?.1
    }
}

struct DSLKeyField: Hashable, Sendable {
    let key: String
    let value: DSLKey
}

indirect enum DSLKey: Hashable, Sendable {
    case null
    case bool(Bool)
    case int64(Int64)
    case uint64(UInt64)
    case int128(Int128)
    case uint128(UInt128)
    case floatNaN
    case floatBits(UInt64)
    case bytes(Data)
    case string(String)
    case array([DSLKey])
    case object([DSLKeyField])
}

private let hexDigits: [Character] = Array("0123456789abcdef")

private func hexUInt64(_ v: UInt64) -> String {
    var chars: [Character] = []
    chars.reserveCapacity(16)
    for shift in stride(from: 60, through: 0, by: -4) {
        let nibble = Int((v >> shift) & 0xF)
        chars.append(hexDigits[nibble])
    }
    return String(chars)
}

private func hexBytes(_ data: Data) -> String {
    var chars: [Character] = []
    chars.reserveCapacity(data.count * 2)
    for b in data {
        chars.append(hexDigits[Int(b >> 4)])
        chars.append(hexDigits[Int(b & 0xF)])
    }
    return String(chars)
}

func jsonToDSLValue(_ j: JSONValue) -> DSLValue {
    switch j {
    case .null: return .null
    case .bool(let b): return .bool(b)
    case .int(let i): return .int64(i)
    case .double(let d): return .float64(d)
    case .string(let s): return .string(s)
    case .array(let arr): return .array(arr.map(jsonToDSLValue))
    case .object(let dict):
        let sorted = dict.keys.sorted().map { ($0, jsonToDSLValue(dict[$0]!)) }
        return .object(sorted)
    }
}

/// Root generator kinds whose value always encodes as `{"$int": "<decimal>"}` (§13.1.2).
private let wideRootKinds: Set<String> = [
    "int64", "uint64", "int128", "uint128", "nonZeroI128", "nonZeroU128",
]

func encodeDSLValue(_ v: DSLValue, genKind: String? = nil) -> JSONValue {
    let jsMaxSafe: Int64 = (1 << 53) - 1
    let jsMinSafe: Int64 = -(1 << 53) + 1
    switch v {
    case .null:
        return .null
    case .bool(let b):
        return .bool(b)
    case .int64(let i):
        if genKind == "int64" || genKind == "uint64" || i < jsMinSafe || i > jsMaxSafe {
            return .object(["$int": .string(String(i))])
        }
        return .int(i)
    case .uint64(let u):
        if genKind == "uint64" || genKind == "int64" || u > UInt64(jsMaxSafe) {
            return .object(["$int": .string(String(u))])
        }
        return .int(Int64(u))
    case .int128(let i):
        if wideRootKinds.contains(genKind ?? "") || i < Int128(jsMinSafe) || i > Int128(jsMaxSafe) {
            return .object(["$int": .string(String(i))])
        }
        return .int(Int64(i))
    case .uint128(let u):
        if wideRootKinds.contains(genKind ?? "") || u > UInt128(jsMaxSafe) {
            return .object(["$int": .string(String(u))])
        }
        return .int(Int64(u))
    case .float64(let d):
        if d.isNaN {
            return .object(["$float": .string("NaN")])
        }
        if d.isInfinite {
            return .object(["$float": .string(d > 0 ? "+Inf" : "-Inf")])
        }
        if d == 0.0 && d.sign == .minus {
            return .object(["$float": .string("-0.0")])
        }
        let norm = (d == 0.0) ? 0.0 : d
        return .object([
            "$floatBits": .string(hexUInt64(norm.bitPattern)),
            "approx": .double(norm),
        ])
    case .bytes(let data):
        return .object(["$bytes": .string(hexBytes(data))])
    case .string(let s):
        return .string(s)
    case .array(let arr):
        return .array(arr.map { encodeDSLValue($0) })
    case .object(let fields):
        var dict: [String: JSONValue] = [:]
        for (k, fv) in fields {
            dict[k] = encodeDSLValue(fv)
        }
        return .object(dict)
    }
}

private func evalSimpleFilter(_ val: DSLValue, pred: JSONValue) throws -> Bool {
    let op = try requireString(pred, "op")
    switch op {
    case "modEq":
        guard let v = val.asInt64,
              let mod = pred["mod"]?.int64Value,
              let rem = pred["rem"]?.int64Value else {
            throw RunnerError("invalid modEq filter")
        }
        let euclid = ((v % mod) + mod) % mod
        return euclid == rem
    case "nonEmpty":
        switch val {
        case .array(let a): return !a.isEmpty
        case .string(let s): return !s.unicodeScalars.isEmpty
        case .bytes(let d): return !d.isEmpty
        default: return false
        }
    case "ne":
        let target = jsonToDSLValue(pred["value"] ?? .null)
        return val != target
    default:
        throw RunnerError("unknown filter pred op: \(op)")
    }
}

func buildDSLGen(_ spec: JSONValue) throws -> Gen<DSLValue> {
    let kind = try requireString(spec, "kind")
    switch kind {
    case "constant":
        let v = jsonToDSLValue(spec["value"] ?? .null)
        return Gen.constant(v)

    case "constantFrom":
        guard let values = spec["values"]?.arrayValue, !values.isEmpty else {
            throw RunnerError("missing constantFrom values")
        }
        return Gen.constantFrom(values.map(jsonToDSLValue))

    case "bool":
        let p = spec["p"]?.doubleValue ?? 0.5
        return Gen.bool(p: p).map { .bool($0) }

    case "int", "int64":
        guard let lo = spec["min"]?.int64Value,
              let hi = spec["max"]?.int64Value else {
            throw RunnerError("missing int64 min/max")
        }
        let orig: Int64?
        if let oVal = spec["origin"], oVal != .null {
            orig = oVal.int64Value
        } else {
            orig = nil
        }
        return Gen.int64(in: lo...hi, origin: orig).map { .int64($0) }

    case "uint64":
        let lo = try requireUInt64(spec, "min")
        let hi = try requireUInt64(spec, "max")
        let orig: UInt64?
        if let oVal = spec["origin"], oVal != .null {
            orig = oVal.uint64Value
        } else {
            orig = nil
        }
        return Gen.uint64(in: lo...hi, origin: orig).map { .uint64($0) }

    case "int128":
        let lo = try parseInt128(spec["min"], "min")
        let hi = try parseInt128(spec["max"], "max")
        let orig: Int128?
        if let oVal = spec["origin"], oVal != .null {
            orig = try parseInt128(oVal, "origin")
        } else {
            orig = nil
        }
        return Gen<DSLValue> { src in
            .int128(try drawInt128Range(from: src, min: lo, max: hi, origin: orig))
        }

    case "uint128":
        let lo = try parseUInt128(spec["min"], "min")
        let hi = try parseUInt128(spec["max"], "max")
        let orig: UInt128?
        if let oVal = spec["origin"], oVal != .null {
            orig = try parseUInt128(oVal, "origin")
        } else {
            orig = nil
        }
        return Gen<DSLValue> { src in
            .uint128(try drawUInt128Range(from: src, min: lo, max: hi, origin: orig))
        }

    case "nonZeroU8", "nonZeroU16", "nonZeroU32", "nonZeroU64", "nonZeroU128",
         "nonZeroI8", "nonZeroI16", "nonZeroI32", "nonZeroI64", "nonZeroI128":
        return Gen<DSLValue> { src in
            try drawNonZeroKind(kind, from: src)
        }

    case "float32":
        let lo = try spec["min"].map { Float(try parseDSLFloat($0, "min")) } ?? -Float.greatestFiniteMagnitude
        let hi = try spec["max"].map { Float(try parseDSLFloat($0, "max")) } ?? Float.greatestFiniteMagnitude
        guard lo <= hi else {
            throw RunnerError("float32 min \(lo) > max \(hi) after rounding to binary32")
        }
        let allowNaN = spec["allowNan"]?.boolValue ?? false
        let allowInf = spec["allowInfinity"]?.boolValue ?? false
        let allowNegZero = spec["allowNegZero"]?.boolValue ?? true
        return Gen.float32(
            in: lo...hi,
            allowNaN: allowNaN,
            allowInfinity: allowInf,
            allowNegativeZero: allowNegZero
        ).map { .float64(Double($0)) }

    case "float64":
        let lo = try spec["min"].map { try parseDSLFloat($0, "min") } ?? -Double.greatestFiniteMagnitude
        let hi = try spec["max"].map { try parseDSLFloat($0, "max") } ?? Double.greatestFiniteMagnitude
        let allowNaN = spec["allowNan"]?.boolValue ?? false
        let allowInf = spec["allowInfinity"]?.boolValue ?? false
        let allowNegZero = spec["allowNegZero"]?.boolValue ?? true
        return Gen.float64(
            in: lo...hi,
            allowNaN: allowNaN,
            allowInfinity: allowInf,
            allowNegativeZero: allowNegZero
        ).map { .float64($0) }

    case "bytes":
        let minLen = spec["minLen"]?.intValue ?? 0
        let maxLen = spec["maxLen"]?.intValue ?? 64
        return Gen.bytes(minLength: minLen, maxLength: maxLen).map { .bytes($0) }

    case "string":
        let minLen = spec["minLen"]?.intValue ?? 0
        let maxLen = spec["maxLen"]?.intValue ?? 64
        let csStr = spec["charset"]?.stringValue ?? "unicode"
        guard let cs = StringCharset(rawValue: csStr) else {
            throw RunnerError("unknown charset \(csStr)")
        }
        return Gen.string(minLength: minLen, maxLength: maxLen, charset: cs).map { .string($0) }

    case "array":
        guard let elemSpec = spec["elem"] else {
            throw RunnerError("missing array elem")
        }
        let elemGen = try buildDSLGen(elemSpec)
        let minLen = spec["minLen"]?.intValue ?? 0
        let maxLen = spec["maxLen"]?.intValue ?? 32
        return Gen.array(elemGen, minLength: minLen, maxLength: maxLen).map { .array($0) }

    case "set":
        guard let elemSpec = spec["elem"] else {
            throw RunnerError("missing set elem")
        }
        let elemGen = try buildDSLGen(elemSpec)
        let minLen = spec["minLen"]?.intValue ?? 0
        let maxLen = spec["maxLen"]?.intValue ?? 32
        return Gen.uniqueArray(elemGen, minLength: minLen, maxLength: maxLen, by: \.canonicalKey)
            .map { .array($0) }

    case "tuple":
        guard let items = spec["items"]?.arrayValue else {
            throw RunnerError("missing tuple items")
        }
        let itemGens = try items.map(buildDSLGen)
        return Gen.record { rd in
            var vals: [DSLValue] = []
            vals.reserveCapacity(itemGens.count)
            for g in itemGens {
                vals.append(try rd.draw(g))
            }
            return .array(vals)
        }

    case "record":
        guard let fields = spec["fields"]?.arrayValue else {
            throw RunnerError("missing record fields")
        }
        let entries: [(String, Gen<DSLValue>)] = try fields.map { f in
            let name = try requireString(f, "name")
            guard let gSpec = f["gen"] else { throw RunnerError("missing field gen") }
            return (name, try buildDSLGen(gSpec))
        }
        return Gen.record { rd in
            var out: [(String, DSLValue)] = []
            out.reserveCapacity(entries.count)
            for (name, g) in entries {
                out.append((name, try rd.draw(g)))
            }
            return .object(out)
        }

    case "oneOf":
        guard let opts = spec["options"]?.arrayValue else {
            throw RunnerError("missing oneOf options")
        }
        return Gen.oneOf(try opts.map(buildDSLGen))

    case "frequency":
        guard let opts = spec["options"]?.arrayValue else {
            throw RunnerError("missing frequency options")
        }
        let weighted: [(Int, Gen<DSLValue>)] = try opts.map { wb in
            let w = try requireInt(wb, "weight")
            guard let gSpec = wb["gen"] else { throw RunnerError("missing frequency gen") }
            return (w, try buildDSLGen(gSpec))
        }
        return Gen.frequency(weighted)

    case "filter":
        guard let innerSpec = spec["gen"], let predSpec = spec["pred"] else {
            throw RunnerError("missing filter gen/pred")
        }
        let maxTries = spec["maxTries"]?.intValue ?? 16
        let innerGen = try buildDSLGen(innerSpec)
        return innerGen.filter(maxTries: maxTries) { v in
            (try? evalSimpleFilter(v, pred: predSpec)) ?? false
        }

    case "label":
        guard let innerSpec = spec["gen"], case .string(let name)? = spec["name"] else {
            throw RunnerError("missing label gen/name")
        }
        return try buildDSLGen(innerSpec).label(name)

    case "withLabels":
        guard let innerSpec = spec["gen"] else {
            throw RunnerError("missing withLabels gen")
        }
        let inner = try buildDSLGen(innerSpec)
        return Gen { src in
            let mark = src.labels.count
            let value = try inner.draw(from: src)
            let labels = src.labels[mark...].map { DSLValue.string($0) }
            return .object([("value", value), ("labels", .array(Array(labels)))])
        }

    case "edges":
        guard let innerSpec = spec["gen"], case .bool(let enabled)? = spec["enabled"] else {
            throw RunnerError("missing edges gen/enabled")
        }
        return try buildDSLGen(innerSpec).edges(enabled)

    case "flatMap":
        guard let headSpec = spec["gen"] else {
            throw RunnerError("missing flatMap gen")
        }
        let bindKind = try requireString(spec, "bind")
        let headGen = try buildDSLGen(headSpec)
        switch bindKind {
        case "repeatLen":
            guard let elemSpec = spec["elem"] else {
                throw RunnerError("missing repeatLen elem")
            }
            let elemGen = try buildDSLGen(elemSpec)
            return headGen.flatMap { head in
                let n = Int(head.asInt64 ?? 0)
                return Gen.array(elemGen, minLength: n, maxLength: n).map { items in
                    .object([("n", .int64(Int64(n))), ("items", .array(items))])
                }
            }
        case "rangeFromFirst":
            return headGen.flatMap { head in
                let lo = head.asInt64 ?? 0
                return Gen.int64(in: lo...(lo + 100)).map { hi in
                    .array([.int64(lo), .int64(hi)])
                }
            }
        default:
            throw RunnerError("unknown flatMap bind: \(bindKind)")
        }

    case "recursive":
        guard let baseSpec = spec["base"] else {
            throw RunnerError("missing recursive base")
        }
        let maxDepth = spec["maxDepth"]?.intValue ?? 5
        let baseGen = try buildDSLGen(baseSpec)
        return Gen.recursive(maxDepth: maxDepth, base: baseGen) { sub in
            Gen<DSLValue> { src in
                let left = try sub.draw(from: src)
                let right = try sub.draw(from: src)
                return .object([("branch", .array([left, right]))])
            }
        }

    default:
        throw RunnerError("unknown generator kind: \(kind)")
    }
}

func handleGeneratorCase(_ c: JSONValue) throws -> JSONValue {
    guard let gSpec = c["generator"] else {
        throw RunnerError("missing generator spec")
    }
    let genKind = try requireString(gSpec, "kind")
    let gen = try buildDSLGen(gSpec)
    let mode = try requireString(c, "mode")
    let src: ChoiceSource
    if mode == "seed" {
        let seed = try requireUInt64(c, "seed")
        let bias = c["bias"]?.boolValue ?? true
        src = ChoiceSource(rng: SplitMix64(seed: seed), biasEnabled: bias)
    } else {
        guard let inputTapeJSON = c["inputTape"] else {
            throw RunnerError("missing inputTape")
        }
        let inputTape = try plainTapeFromJSON(inputTapeJSON)
        src = ChoiceSource(replayTape: inputTape)
    }

    do {
        let val = try gen.drawRoot(from: src)
        return .object([
            "status": .string("ok"),
            "value": encodeDSLValue(val, genKind: genKind),
            "tape": tapeToJSON(src.output),
        ])
    } catch ChoiceError.filterRejected {
        return .object([
            "status": .string("rejected"),
        ])
    }
}

private func parseInt128(_ j: JSONValue?, _ name: String) throws -> Int128 {
    guard let j else { throw RunnerError("missing int128 field \(name)") }
    if let s = j.stringValue {
        guard let v = Int128(s) else { throw RunnerError("invalid int128 field \(name): \(s)") }
        return v
    }
    if case .int(let i) = j { return Int128(i) }
    throw RunnerError("invalid int128 field \(name)")
}

private func parseUInt128(_ j: JSONValue?, _ name: String) throws -> UInt128 {
    guard let j else { throw RunnerError("missing uint128 field \(name)") }
    if let s = j.stringValue {
        guard let v = UInt128(s) else { throw RunnerError("invalid uint128 field \(name): \(s)") }
        return v
    }
    if case .int(let i) = j, i >= 0 { return UInt128(i) }
    throw RunnerError("invalid uint128 field \(name)")
}
