import Foundation

/// A JSON value. Whole numbers that fit `Int64` or `UInt64` decode as `.int` or `.uint` and keep
/// every digit; other numbers decode as `.number`. Numbers compare by value, so `.number(5)`
/// equals `.int(5)`.
public enum JSONValue: Sendable, Equatable, Codable {
    case null
    case bool(Bool)
    case int(Int64)
    case uint(UInt64)
    case number(Double)
    case string(String)
    case array([JSONValue])
    case object([String: JSONValue])

    public var intValue: Int? {
        switch self {
        case .int(let value):
            return Int(exactly: value)
        case .uint(let value):
            return Int(exactly: value)
        case .number(let value):
            return Int(exactly: value)
        default:
            return nil
        }
    }

    public init(from decoder: Decoder) throws {
        let container = try decoder.singleValueContainer()
        if container.decodeNil() {
            self = .null
        } else if let value = try? container.decode(Bool.self) {
            self = .bool(value)
        } else if let value = try? container.decode(Int64.self) {
            self = .int(value)
        } else if let value = try? container.decode(UInt64.self) {
            self = .uint(value)
        } else if let value = try? container.decode(Double.self) {
            self = .number(value)
        } else if let value = try? container.decode(String.self) {
            self = .string(value)
        } else if let value = try? container.decode([JSONValue].self) {
            self = .array(value)
        } else if let value = try? container.decode([String: JSONValue].self) {
            self = .object(value)
        } else {
            throw DecodingError.dataCorruptedError(
                in: container,
                debugDescription: "Unsupported JSON value"
            )
        }
    }

    public func encode(to encoder: Encoder) throws {
        var container = encoder.singleValueContainer()
        switch self {
        case .null:
            try container.encodeNil()
        case .bool(let value):
            try container.encode(value)
        case .int(let value):
            try container.encode(value)
        case .uint(let value):
            try container.encode(value)
        case .number(let value):
            if let intValue = Int64(exactly: value) {
                try container.encode(intValue)
            } else if let uintValue = UInt64(exactly: value) {
                try container.encode(uintValue)
            } else {
                try container.encode(value)
            }
        case .string(let value):
            try container.encode(value)
        case .array(let value):
            try container.encode(value)
        case .object(let value):
            try container.encode(value)
        }
    }

    public static func == (lhs: JSONValue, rhs: JSONValue) -> Bool {
        switch (lhs, rhs) {
        case (.null, .null):
            return true
        case (.bool(let a), .bool(let b)):
            return a == b
        case (.string(let a), .string(let b)):
            return a == b
        case (.array(let a), .array(let b)):
            return a == b
        case (.object(let a), .object(let b)):
            return a == b
        case (.int(let a), .int(let b)):
            return a == b
        case (.uint(let a), .uint(let b)):
            return a == b
        case (.number(let a), .number(let b)):
            return a == b
        case (.int(let a), .uint(let b)), (.uint(let b), .int(let a)):
            return a >= 0 && UInt64(a) == b
        case (.int(let a), .number(let b)), (.number(let b), .int(let a)):
            return Int64(exactly: b) == a
        case (.uint(let a), .number(let b)), (.number(let b), .uint(let a)):
            return UInt64(exactly: b) == a
        default:
            return false
        }
    }
}

func makeJSONEncoder() -> JSONEncoder {
    let encoder = JSONEncoder()
    encoder.outputFormatting = [.withoutEscapingSlashes, .sortedKeys]
    return encoder
}

// MARK: - Strict validation

/// Rejects the JSON this protocol refuses before Foundation's tolerant parser sees it: nesting
/// deeper than `maxDepth`, a duplicate key in one object, a `__proto__` object key, and negative
/// zero (`-0`, `-0.0`, `-0e0`). Scans raw UTF-8 bytes; strings are skipped, except object keys,
/// which are decoded so that differently escaped duplicates still compare equal.
func validateStrictJSON(_ bytes: [UInt8], maxDepth: Int = 64) throws {
    var scanner = StrictJSONScanner(bytes: bytes, maxDepth: maxDepth)
    try scanner.scan()
}

private struct StrictJSONScanner {
    private let bytes: [UInt8]
    private let maxDepth: Int
    private var i = 0

    private static let proto = Array("__proto__".utf8)

    init(bytes: [UInt8], maxDepth: Int) {
        self.bytes = bytes
        self.maxDepth = maxDepth
    }

    private func invalid(_ message: String) -> ProtocolError {
        ProtocolError("invalid JSON: \(message)")
    }

    mutating func scan() throws {
        skipWhitespace()
        guard i < bytes.count else { throw invalid("empty input") }
        try value(depth: 0)
        skipWhitespace()
        guard i == bytes.count else { throw invalid("trailing bytes after the value") }
    }

    private mutating func skipWhitespace() {
        while i < bytes.count {
            switch bytes[i] {
            case 0x20, 0x09, 0x0A, 0x0D:
                i += 1
            default:
                return
            }
        }
    }

    private mutating func value(depth: Int) throws {
        guard i < bytes.count else { throw invalid("unexpected end of input") }
        switch bytes[i] {
        case UInt8(ascii: "{"):
            try object(depth: depth + 1)
        case UInt8(ascii: "["):
            try array(depth: depth + 1)
        case UInt8(ascii: "\""):
            try string()
        case UInt8(ascii: "t"):
            try literal("true")
        case UInt8(ascii: "f"):
            try literal("false")
        case UInt8(ascii: "n"):
            try literal("null")
        case UInt8(ascii: "-"):
            try number()
        default:
            guard bytes[i] >= UInt8(ascii: "0"), bytes[i] <= UInt8(ascii: "9") else {
                throw invalid("unexpected character")
            }
            try number()
        }
    }

    private mutating func array(depth: Int) throws {
        guard depth <= maxDepth else { throw invalid("nesting deeper than \(maxDepth)") }
        i += 1
        skipWhitespace()
        if i < bytes.count && bytes[i] == UInt8(ascii: "]") {
            i += 1
            return
        }
        while true {
            skipWhitespace()
            try value(depth: depth)
            skipWhitespace()
            guard i < bytes.count else { throw invalid("unterminated array") }
            if bytes[i] == UInt8(ascii: ",") {
                i += 1
                continue
            }
            if bytes[i] == UInt8(ascii: "]") {
                i += 1
                return
            }
            throw invalid("expected ',' or ']'")
        }
    }

    private mutating func object(depth: Int) throws {
        guard depth <= maxDepth else { throw invalid("nesting deeper than \(maxDepth)") }
        i += 1
        skipWhitespace()
        if i < bytes.count && bytes[i] == UInt8(ascii: "}") {
            i += 1
            return
        }
        var keys = Set<String>()
        while true {
            skipWhitespace()
            guard i < bytes.count, bytes[i] == UInt8(ascii: "\"") else {
                throw invalid("expected a string key")
            }
            let key = try stringKey()
            guard key != Self.proto else { throw invalid("a \"__proto__\" object key") }
            guard keys.insert(String(decoding: key, as: UTF8.self)).inserted else {
                throw invalid("duplicate object key \"\(String(decoding: key, as: UTF8.self))\"")
            }
            skipWhitespace()
            guard i < bytes.count, bytes[i] == UInt8(ascii: ":") else {
                throw invalid("expected ':' after an object key")
            }
            i += 1
            skipWhitespace()
            try value(depth: depth)
            skipWhitespace()
            guard i < bytes.count else { throw invalid("unterminated object") }
            if bytes[i] == UInt8(ascii: ",") {
                i += 1
                continue
            }
            if bytes[i] == UInt8(ascii: "}") {
                i += 1
                return
            }
            throw invalid("expected ',' or '}'")
        }
    }

    /// Skips a string whose contents don't matter.
    private mutating func string() throws {
        i += 1
        while i < bytes.count {
            let b = bytes[i]
            if b == UInt8(ascii: "\"") {
                i += 1
                return
            }
            if b == UInt8(ascii: "\\") {
                guard i + 1 < bytes.count else { throw invalid("unterminated string") }
                i += 2
                continue
            }
            guard b >= 0x20 else { throw invalid("control character in a string") }
            i += 1
        }
        throw invalid("unterminated string")
    }

    /// Decodes an object key's UTF-8 bytes, resolving escapes.
    private mutating func stringKey() throws -> [UInt8] {
        var out: [UInt8] = []
        i += 1
        while i < bytes.count {
            let b = bytes[i]
            if b == UInt8(ascii: "\"") {
                i += 1
                return out
            }
            guard b == UInt8(ascii: "\\") else {
                guard b >= 0x20 else { throw invalid("control character in a string") }
                out.append(b)
                i += 1
                continue
            }
            guard i + 1 < bytes.count else { throw invalid("unterminated string") }
            let escape = bytes[i + 1]
            i += 2
            switch escape {
            case UInt8(ascii: "\""): out.append(UInt8(ascii: "\""))
            case UInt8(ascii: "\\"): out.append(UInt8(ascii: "\\"))
            case UInt8(ascii: "/"): out.append(UInt8(ascii: "/"))
            case UInt8(ascii: "b"): out.append(0x08)
            case UInt8(ascii: "f"): out.append(0x0C)
            case UInt8(ascii: "n"): out.append(0x0A)
            case UInt8(ascii: "r"): out.append(0x0D)
            case UInt8(ascii: "t"): out.append(0x09)
            case UInt8(ascii: "u"):
                guard i + 4 <= bytes.count, let high = Self.hex(bytes, i) else {
                    throw invalid("bad \\u escape")
                }
                i += 4
                var scalar = high
                if high >= 0xD800, high <= 0xDBFF,
                   i + 6 <= bytes.count, bytes[i] == UInt8(ascii: "\\"),
                   bytes[i + 1] == UInt8(ascii: "u"),
                   let low = Self.hex(bytes, i + 2), low >= 0xDC00, low <= 0xDFFF {
                    scalar = 0x10000 + ((high - 0xD800) << 10) + (low - 0xDC00)
                    i += 6
                }
                Self.appendUTF8(scalar, to: &out)
            default:
                throw invalid("bad escape")
            }
        }
        throw invalid("unterminated string")
    }

    private mutating func literal(_ text: String) throws {
        let word = Array(text.utf8)
        guard i + word.count <= bytes.count else { throw invalid("bad literal") }
        for offset in 0..<word.count where bytes[i + offset] != word[offset] {
            throw invalid("bad literal")
        }
        i += word.count
    }

    private mutating func number() throws {
        var negative = false
        if bytes[i] == UInt8(ascii: "-") {
            negative = true
            i += 1
        }
        guard i < bytes.count else { throw invalid("bad number") }
        var nonZero = false
        if bytes[i] == UInt8(ascii: "0") {
            i += 1
        } else if bytes[i] >= UInt8(ascii: "1"), bytes[i] <= UInt8(ascii: "9") {
            nonZero = true
            i += 1
            while i < bytes.count, bytes[i] >= UInt8(ascii: "0"), bytes[i] <= UInt8(ascii: "9") {
                i += 1
            }
        } else {
            throw invalid("bad number")
        }
        if i < bytes.count && bytes[i] == UInt8(ascii: ".") {
            i += 1
            var digits = 0
            while i < bytes.count, bytes[i] >= UInt8(ascii: "0"), bytes[i] <= UInt8(ascii: "9") {
                if bytes[i] != UInt8(ascii: "0") { nonZero = true }
                digits += 1
                i += 1
            }
            guard digits > 0 else { throw invalid("bad number") }
        }
        if i < bytes.count && (bytes[i] == UInt8(ascii: "e") || bytes[i] == UInt8(ascii: "E")) {
            i += 1
            if i < bytes.count && (bytes[i] == UInt8(ascii: "+") || bytes[i] == UInt8(ascii: "-")) {
                i += 1
            }
            var digits = 0
            while i < bytes.count, bytes[i] >= UInt8(ascii: "0"), bytes[i] <= UInt8(ascii: "9") {
                digits += 1
                i += 1
            }
            guard digits > 0 else { throw invalid("bad number") }
        }
        if negative && !nonZero {
            throw invalid("negative zero")
        }
    }

    private static func hex(_ bytes: [UInt8], _ start: Int) -> UInt32? {
        var value: UInt32 = 0
        for offset in 0..<4 {
            let b = bytes[start + offset]
            let digit: UInt32
            switch b {
            case UInt8(ascii: "0")...UInt8(ascii: "9"): digit = UInt32(b - UInt8(ascii: "0"))
            case UInt8(ascii: "a")...UInt8(ascii: "f"): digit = UInt32(b - UInt8(ascii: "a")) + 10
            case UInt8(ascii: "A")...UInt8(ascii: "F"): digit = UInt32(b - UInt8(ascii: "A")) + 10
            default: return nil
            }
            value = value << 4 | digit
        }
        return value
    }

    private static func appendUTF8(_ scalar: UInt32, to out: inout [UInt8]) {
        if scalar < 0x80 {
            out.append(UInt8(scalar))
        } else if scalar < 0x800 {
            out.append(UInt8(0xC0 | (scalar >> 6)))
            out.append(UInt8(0x80 | (scalar & 0x3F)))
        } else if scalar < 0x1_0000 {
            out.append(UInt8(0xE0 | (scalar >> 12)))
            out.append(UInt8(0x80 | ((scalar >> 6) & 0x3F)))
            out.append(UInt8(0x80 | (scalar & 0x3F)))
        } else {
            out.append(UInt8(0xF0 | (scalar >> 18)))
            out.append(UInt8(0x80 | ((scalar >> 12) & 0x3F)))
            out.append(UInt8(0x80 | ((scalar >> 6) & 0x3F)))
            out.append(UInt8(0x80 | (scalar & 0x3F)))
        }
    }
}
