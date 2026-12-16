import Foundation
import TearPBT

/// Type-safe JSON representation avoiding NSNumber/Bool ambiguity on Linux.
enum JSONValue: Sendable, Equatable, Codable {
    case null
    case bool(Bool)
    case int(Int64)
    case double(Double)
    case string(String)
    case array([JSONValue])
    case object([String: JSONValue])

    init(from decoder: Decoder) throws {
        let container = try decoder.singleValueContainer()
        if container.decodeNil() {
            self = .null
        } else if let b = try? container.decode(Bool.self) {
            self = .bool(b)
        } else if let i = try? container.decode(Int64.self) {
            self = .int(i)
        } else if let d = try? container.decode(Double.self) {
            self = .double(d)
        } else if let s = try? container.decode(String.self) {
            self = .string(s)
        } else if let arr = try? container.decode([JSONValue].self) {
            self = .array(arr)
        } else if let obj = try? container.decode([String: JSONValue].self) {
            self = .object(obj)
        } else {
            throw DecodingError.dataCorruptedError(in: container, debugDescription: "Unsupported JSON value")
        }
    }

    func encode(to encoder: Encoder) throws {
        var container = encoder.singleValueContainer()
        switch self {
        case .null:
            try container.encodeNil()
        case .bool(let b):
            try container.encode(b)
        case .int(let i):
            try container.encode(i)
        case .double(let d):
            try container.encode(d)
        case .string(let s):
            try container.encode(s)
        case .array(let arr):
            try container.encode(arr)
        case .object(let obj):
            try container.encode(obj)
        }
    }

    subscript(key: String) -> JSONValue? {
        guard case .object(let dict) = self else { return nil }
        return dict[key]
    }

    var stringValue: String? {
        if case .string(let s) = self { return s }
        return nil
    }

    var boolValue: Bool? {
        if case .bool(let b) = self { return b }
        return nil
    }

    var intValue: Int? {
        if case .int(let i) = self { return Int(i) }
        return nil
    }

    var int64Value: Int64? {
        switch self {
        case .int(let i): return i
        case .string(let s): return Int64(s)
        default: return nil
        }
    }

    var uint64Value: UInt64? {
        switch self {
        case .string(let s): return UInt64(s)
        case .int(let i) where i >= 0: return UInt64(i)
        default: return nil
        }
    }

    var doubleValue: Double? {
        switch self {
        case .double(let d): return d
        case .int(let i): return Double(i)
        default: return nil
        }
    }

    var arrayValue: [JSONValue]? {
        if case .array(let a) = self { return a }
        return nil
    }

    var objectValue: [String: JSONValue]? {
        if case .object(let o) = self { return o }
        return nil
    }
}

struct RunnerError: Error, CustomStringConvertible {
    let message: String
    init(_ message: String) { self.message = message }
    var description: String { message }
}

func requireString(_ obj: JSONValue, _ key: String) throws -> String {
    guard let s = obj[key]?.stringValue else {
        throw RunnerError("missing string field \(key)")
    }
    return s
}

func requireUInt64(_ obj: JSONValue, _ key: String) throws -> UInt64 {
    guard let u = obj[key]?.uint64Value else {
        throw RunnerError("missing u64 field \(key)")
    }
    return u
}

func requireInt(_ obj: JSONValue, _ key: String) throws -> Int {
    guard let i = obj[key]?.intValue else {
        throw RunnerError("missing int field \(key)")
    }
    return i
}

func parseDSLFloat(_ j: JSONValue, _ name: String) throws -> Double {
    if case .object(let dict) = j {
        if let tag = dict["$float"]?.stringValue {
            switch tag {
            case "-0.0": return -0.0
            case "+Inf": return .infinity
            case "-Inf": return -.infinity
            case "NaN": return Double(bitPattern: 0x7FF8_0000_0000_0000)
            default: throw RunnerError("unknown $float tag in \(name): \(tag)")
            }
        }
        if let hex = dict["$floatBits"]?.stringValue {
            guard let bits = UInt64(hex, radix: 16) else {
                throw RunnerError("invalid $floatBits in \(name)")
            }
            return Double(bitPattern: bits)
        }
    }
    guard let d = j.doubleValue else {
        throw RunnerError("invalid float field \(name)")
    }
    return d
}

func tapeToJSON(_ tape: PlainTape, includeKind: Bool = true) -> JSONValue {
    let atomsJSON: [JSONValue] = tape.atoms.map { a in
        .object([
            "value": .string(String(a.value)),
            "width": .string(String(a.width)),
            "shrinkToward": .string(String(a.shrinkToward)),
        ])
    }
    let spansJSON: [JSONValue] = tape.spans.map { s in
        .object([
            "kind": .string(s.kind.wireName),
            "start": .int(Int64(s.start)),
            "end": .int(Int64(s.end)),
        ])
    }
    var dict: [String: JSONValue] = [
        "atoms": .array(atomsJSON),
        "spans": .array(spansJSON),
    ]
    if includeKind {
        dict["kind"] = .string("plain")
    }
    return .object(dict)
}

func plainTapeFromJSON(_ json: JSONValue) throws -> PlainTape {
    guard let atomsArr = json["atoms"]?.arrayValue,
          let spansArr = json["spans"]?.arrayValue else {
        throw RunnerError("invalid plainTape JSON")
    }
    let atoms: [ChoiceAtom] = try atomsArr.map { item in
        let v = try requireUInt64(item, "value")
        let w = try requireUInt64(item, "width")
        let z = try requireUInt64(item, "shrinkToward")
        guard let atom = ChoiceAtom(validatingValue: v, width: w, shrinkToward: z) else {
            throw RunnerError("invalid ChoiceAtom in inputTape")
        }
        return atom
    }
    let spans: [Span] = try spansArr.map { item in
        let kindStr = try requireString(item, "kind")
        guard let kind = SpanKind(wireName: kindStr) else {
            throw RunnerError("invalid SpanKind \(kindStr)")
        }
        let start = try requireInt(item, "start")
        let end = try requireInt(item, "end")
        return Span(kind: kind, start: UInt32(start), end: UInt32(end))
    }
    return PlainTape(atoms: atoms, spans: spans)
}
func decodedTokenToJSON(_ dec: DecodedToken) -> JSONValue {
    let tapeJSON = tapeToJSON(dec.tape, includeKind: true)
    let identity: JSONValue = dec.identity.map { ident in
        .object([
            "id": .string(ident.id),
            "name": .string(ident.name),
            "file": ident.file.map { .string($0) } ?? .null,
        ])
    } ?? .null
    return .object([
        "version": .int(Int64(dec.version)),
        "seed": .string(String(dec.seed)),
        "identity": identity,
        "tape": tapeJSON,
    ])
}

func handleTokenCase(_ c: JSONValue) throws -> JSONValue {
    if c["mode"]?.stringValue == "campaign" {
        guard let campaign = c["campaign"] else {
            throw RunnerError("missing campaign object")
        }
        return try handleCampaignTokenCase(campaign)
    }
    if c["mode"]?.stringValue == "sample" {
        guard let spec = c["sample"], let genSpec = spec["generator"],
              let seed = UInt64(try requireString(spec, "seed")),
              let count = spec["count"]?.intValue, let index = spec["index"]?.intValue else {
            throw RunnerError("malformed sample case")
        }
        let gen = try buildDSLGen(genSpec)
        let picked = try gen.sample(seed: seed, count: count)[index]
        let again = try gen.regenerate(picked.token)
        guard encodeDSLValue(again) == encodeDSLValue(picked.value) else {
            throw RunnerError("regenerate returned a different value than sample")
        }
        return .object([
            "valid": .bool(true),
            "decoded": decodedTokenToJSON(try decodeToken(picked.token)),
            "reencoded": .string(picked.token),
        ])
    }
    if c["mode"]?.stringValue == "identity" {
        guard let seed = UInt64(try requireString(c, "seed")),
              let tapeJSON = c["tape"], let identity = c["identity"] else {
            throw RunnerError("malformed identity case")
        }
        let name = try requireString(identity, "name")
        let file = identity["file"]?.stringValue
        let tape = try plainTapeFromJSON(tapeJSON)
        let token = try encodeToken(
            seed: seed, tape: tape, identity: PropertyIdentity(name: name, file: file)
        )
        return .object(["valid": .bool(true), "token": .string(token), "reencoded": .string(token)])
    }
    let tok = try requireString(c, "token")
    do {
        let dec = try decodeToken(tok)
        return .object([
            "valid": .bool(true),
            "decoded": decodedTokenToJSON(dec),
            "reencoded": .string(reencodeToken(dec)),
        ])
    } catch {
        return .object([
            "valid": .bool(false),
        ])
    }
}
