import Foundation

/// A history entry the app recorded with `Ctx.emit`. The library stamps it with tear's clock
/// when it reports it.
public struct HostEvent: Sendable, Equatable {
    public var name: String
    public var data: JSONValue

    public init(name: String, data: JSONValue = .null) {
        self.name = name
        self.data = data
    }
}

/// What tear's `open` tells a host about the trial.
public struct OpenRequest: Sendable, Equatable {
    public var seed: UInt64
    /// The stand-in services' base URLs, by name.
    public var services: [String: String]
    /// The planted bug to turn on, if any.
    public var bug: String?
    /// tear's clock at the start of the trial, in Unix-epoch nanoseconds.
    public var nowNs: UInt64
    /// A directory the app may keep files in (empty when tear gives it none).
    public var dataDir: String
    /// In a system, the directory every host of the trial shares (`<trial>/shared`), kept across
    /// `env.restart`; `nil` outside a system.
    public var sharedDir: String?
    /// Where the host may write a recording of the trial (`tear test --record <DIR>`: `<DIR>/<host>`),
    /// kept across `env.restart`; `nil` when tear isn't recording.
    public var recordDir: String?
    /// Which test to open, when the host serves more than one (empty when the host serves one).
    public var test: String

    public init(
        seed: UInt64, services: [String: String] = [:], bug: String? = nil, nowNs: UInt64 = 0, dataDir: String = "",
        sharedDir: String? = nil, recordDir: String? = nil, test: String = ""
    ) {
        self.seed = seed
        self.services = services
        self.bug = bug
        self.nowNs = nowNs
        self.dataDir = dataDir
        self.sharedDir = sharedDir
        self.recordDir = recordDir
        self.test = test
    }
}

/// Deterministic SplitMix64 PRNG for Swift hosts (seeded from the trial seed and step).
public struct HostRNG: RandomNumberGenerator, Sendable, Equatable {
    private var state: UInt64

    public init(seed: UInt64) {
        self.state = seed
    }

    public mutating func next() -> UInt64 {
        state = state &+ 0x9E37_79B9_7F4A_7C15
        var z = state
        z = (z ^ (z >> 30)) &* 0xBF58_476D_1CE4_E5B9
        z = (z ^ (z >> 27)) &* 0x94D0_49BB_1331_11EB
        return z ^ (z >> 31)
    }
}

/// Structured host error kinds matching `tear-protocol`.
public enum HostErrorKind: String, Sendable, Equatable {
    case defect = "defect"
    case noQuiet = "no-quiet"
    case unhookedTime = "unhooked-time"
    case unhookedTraffic = "unhooked-traffic"
    case `protocol` = "protocol"
    /// An assertion or known-bug failure; the reply's `failure` says which.
    case assert = "assert"
}

public struct HostError: Error, Sendable, Equatable {
    public var kind: HostErrorKind
    public var message: String

    public init(_ message: String, kind: HostErrorKind = .defect) {
        self.kind = kind
        self.message = message
    }

    public static func unhookedTime(_ message: String) -> HostError {
        HostError(message, kind: .unhookedTime)
    }

    public static func unhookedTraffic(_ message: String) -> HostError {
        HostError(message, kind: .unhookedTraffic)
    }
}

/// A request tear's host would refuse; `id` when it had a usable one.
public struct ProtocolError: Error, Sendable, Equatable {
    public var message: String
    public var id: Int?

    public init(_ message: String, id: Int? = nil) {
        self.message = message
        self.id = id
    }
}

// MARK: - Tests and the calls they open

/// One coverage requirement a test declares, as `describe` lists it.
public struct CoverRequirement: Sendable, Equatable, Encodable {
    public var label: String
    public var minPercent: Double

    public init(label: String, minPercent: Double) {
        self.label = label
        self.minPercent = minPercent
    }

    private enum CodingKeys: String, CodingKey {
        case label, minPercent
    }

    public func encode(to encoder: Encoder) throws {
        var c = encoder.container(keyedBy: CodingKeys.self)
        try c.encode(label, forKey: .label)
        try c.encode(minPercent, forKey: .minPercent)
    }
}

/// A test a host serves, as `describe` lists it.
public struct TestInfo: Sendable, Equatable, Encodable {
    public var id: String
    public var description: String?
    public var maxSteps: Int?
    /// The planted bug's name, when the test has one.
    public var bug: String?
    /// The service routes the test declares.
    public var services: [String]?
    /// Every host the test composes, in declaration order.
    public var hosts: [String]
    /// Actions drawn per step when at least two; nil when the test draws one.
    public var concurrency: Int?
    /// Sends still pending at trial end are OK.
    public var allowPending: Bool?
    /// The processes a run of this test holds: this host process plus any it declares beside
    /// itself (an owned database server, say). Nil is one.
    public var processes: Int?
    /// Coverage requirements on labels collected in category "events".
    public var cover: [CoverRequirement]?

    public init(
        id: String, description: String? = nil, maxSteps: Int? = nil, bug: String? = nil,
        services: [String]? = nil, hosts: [String] = [], concurrency: Int? = nil,
        allowPending: Bool? = nil, processes: Int? = nil, cover: [CoverRequirement]? = nil
    ) {
        self.id = id
        self.description = description
        self.maxSteps = maxSteps
        self.bug = bug
        self.services = services
        self.hosts = hosts
        self.concurrency = concurrency
        self.allowPending = allowPending
        self.processes = processes
        self.cover = cover
    }

    private enum CodingKeys: String, CodingKey {
        case id, description, maxSteps, bug, services, hosts, concurrency, allowPending, processes, cover
    }

    public func encode(to encoder: Encoder) throws {
        var c = encoder.container(keyedBy: CodingKeys.self)
        guard !id.isEmpty else {
            throw EncodingError.invalidValue(
                id, EncodingError.Context(codingPath: c.codingPath, debugDescription: "a test's 'id' must not be empty")
            )
        }
        try c.encode(id, forKey: .id)
        try c.encodeIfPresent(description, forKey: .description)
        if let maxSteps {
            guard maxSteps >= 1, maxSteps <= 0xffff_ffff else {
                throw EncodingError.invalidValue(
                    maxSteps,
                    EncodingError.Context(codingPath: c.codingPath, debugDescription: "'maxSteps' must be 1..4294967295")
                )
            }
            try c.encode(maxSteps, forKey: .maxSteps)
        }
        if let bug {
            guard !bug.isEmpty else {
                throw EncodingError.invalidValue(
                    bug, EncodingError.Context(codingPath: c.codingPath, debugDescription: "a test's 'bug' must not be empty")
                )
            }
            try c.encode(bug, forKey: .bug)
        }
        if let services {
            guard services.allSatisfy({ !$0.isEmpty }) else {
                throw EncodingError.invalidValue(
                    services, EncodingError.Context(codingPath: c.codingPath, debugDescription: "a test's services must not be empty")
                )
            }
            try c.encode(services, forKey: .services)
        }
        guard !hosts.isEmpty, hosts.allSatisfy({ !$0.isEmpty }) else {
            throw EncodingError.invalidValue(
                hosts,
                EncodingError.Context(codingPath: c.codingPath, debugDescription: "a test's hosts must be non-empty names")
            )
        }
        guard Set(hosts).count == hosts.count else {
            throw EncodingError.invalidValue(
                hosts,
                EncodingError.Context(codingPath: c.codingPath, debugDescription: "a test's hosts must be unique")
            )
        }
        try c.encode(hosts, forKey: .hosts)
        if let concurrency {
            guard concurrency >= 2, concurrency <= 0xffff_ffff else {
                throw EncodingError.invalidValue(
                    concurrency,
                    EncodingError.Context(codingPath: c.codingPath, debugDescription: "'concurrency' must be at least 2")
                )
            }
            try c.encode(concurrency, forKey: .concurrency)
        }
        if let allowPending {
            try c.encode(allowPending, forKey: .allowPending)
        }
        if let processes {
            guard processes >= 1, processes <= 0xffff_ffff else {
                throw EncodingError.invalidValue(
                    processes,
                    EncodingError.Context(codingPath: c.codingPath, debugDescription: "'processes' must be 1..4294967295")
                )
            }
            try c.encode(processes, forKey: .processes)
        }
        if let cover, !cover.isEmpty {
            var labels = Set<String>()
            for requirement in cover {
                guard !requirement.label.isEmpty, requirement.label.utf8.count <= 1024 else {
                    throw EncodingError.invalidValue(
                        requirement.label,
                        EncodingError.Context(
                            codingPath: c.codingPath,
                            debugDescription: "a cover label must be a non-empty string of at most 1024 bytes"
                        )
                    )
                }
                guard labels.insert(requirement.label).inserted else {
                    throw EncodingError.invalidValue(
                        requirement.label,
                        EncodingError.Context(
                            codingPath: c.codingPath,
                            debugDescription: "cover labels must be unique"
                        )
                    )
                }
                guard requirement.minPercent.isFinite,
                      requirement.minPercent >= 0, requirement.minPercent <= 100 else {
                    throw EncodingError.invalidValue(
                        requirement.minPercent,
                        EncodingError.Context(
                            codingPath: c.codingPath,
                            debugDescription: "a cover requirement's 'minPercent' must be finite and 0...100"
                        )
                    )
                }
            }
            try c.encode(cover, forKey: .cover)
        }
    }
}

/// One choice the open test offers: an exact action, or a named generator.
public enum ChoiceWire: Sendable, Equatable, Encodable {
    case exact(action: JSONValue, weight: Int? = nil)
    case generated(name: String, gen: JSONValue, weight: Int? = nil)

    private enum CodingKeys: String, CodingKey {
        case weight, action, name, gen
    }

    private static func checkWeight(_ weight: Int, _ codingPath: [CodingKey]) throws {
        guard weight >= 1, weight <= 0xffff_ffff else {
            throw EncodingError.invalidValue(
                weight,
                EncodingError.Context(codingPath: codingPath, debugDescription: "a choice's 'weight' must be 1..4294967295")
            )
        }
    }

    public func encode(to encoder: Encoder) throws {
        var c = encoder.container(keyedBy: CodingKeys.self)
        switch self {
        case .exact(let action, let weight):
            if let weight {
                try Self.checkWeight(weight, c.codingPath)
                try c.encode(weight, forKey: .weight)
            }
            try c.encode(action, forKey: .action)
        case .generated(let name, let gen, let weight):
            if let weight {
                try Self.checkWeight(weight, c.codingPath)
                try c.encode(weight, forKey: .weight)
            }
            guard !name.isEmpty else {
                throw EncodingError.invalidValue(
                    name, EncodingError.Context(codingPath: c.codingPath, debugDescription: "a generated choice's 'name' must not be empty")
                )
            }
            guard case .object = gen else {
                throw EncodingError.invalidValue(
                    gen, EncodingError.Context(codingPath: c.codingPath, debugDescription: "a generated choice's 'gen' must be an object")
                )
            }
            try c.encode(name, forKey: .name)
            try c.encode(gen, forKey: .gen)
        }
    }
}

extension ChoiceWire: Decodable {
    public init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        for key in c.allKeys where ![.weight, .action, .name, .gen].contains(key) {
            throw DecodingError.dataCorrupted(
                DecodingError.Context(codingPath: c.codingPath, debugDescription: "unknown field '\(key.stringValue)'")
            )
        }
        let weight = try c.decodeIfPresent(Int.self, forKey: .weight)
        if let weight {
            guard weight >= 1, weight <= 0xffff_ffff else {
                throw DecodingError.dataCorrupted(
                    DecodingError.Context(codingPath: c.codingPath, debugDescription: "a choice's 'weight' must be 1..4294967295")
                )
            }
        }
        let hasAction = c.contains(.action)
        let hasGen = c.contains(.name) || c.contains(.gen)
        if hasAction && hasGen {
            throw DecodingError.dataCorrupted(
                DecodingError.Context(codingPath: c.codingPath, debugDescription: "a choice has 'action' or 'name' and 'gen', not both")
            )
        }
        if hasAction {
            self = .exact(action: try c.decode(JSONValue.self, forKey: .action), weight: weight)
            return
        }
        guard hasGen else {
            throw DecodingError.dataCorrupted(
                DecodingError.Context(codingPath: c.codingPath, debugDescription: "a choice needs 'action', or 'name' and 'gen'")
            )
        }
        let name = try c.decode(String.self, forKey: .name)
        guard !name.isEmpty else {
            throw DecodingError.dataCorrupted(
                DecodingError.Context(codingPath: c.codingPath, debugDescription: "a generated choice's 'name' must not be empty")
            )
        }
        let gen = try c.decode(JSONValue.self, forKey: .gen)
        guard case .object = gen else {
            throw DecodingError.dataCorrupted(
                DecodingError.Context(codingPath: c.codingPath, debugDescription: "a generated choice's 'gen' must be an object")
            )
        }
        self = .generated(name: name, gen: gen, weight: weight)
    }
}

/// A test failure as the host reports it.
public struct FailureWire: Sendable, Equatable, Encodable {
    /// The assertion's name; the engine defaults it from the step when absent.
    public var name: String?
    public var message: String
    public var expected: JSONValue?
    public var observed: JSONValue?
    /// The deep partial the observed value had to match.
    public var pattern: JSONValue?
    /// Set when the test raised a known bug.
    public var knownBug: Bool
    /// The issue tracking a known bug, when the test gave one.
    public var issue: String? = nil

    public init(
        name: String? = nil, message: String, expected: JSONValue? = nil, observed: JSONValue? = nil,
        pattern: JSONValue? = nil, knownBug: Bool = false, issue: String? = nil
    ) {
        self.name = name
        self.message = message
        self.expected = expected
        self.observed = observed
        self.pattern = pattern
        self.knownBug = knownBug
        self.issue = issue
    }

    private enum CodingKeys: String, CodingKey {
        case name, message, expected, observed, pattern, knownBug, issue
    }

    public func encode(to encoder: Encoder) throws {
        var c = encoder.container(keyedBy: CodingKeys.self)
        if let name {
            guard !name.isEmpty else {
                throw EncodingError.invalidValue(
                    name, EncodingError.Context(codingPath: c.codingPath, debugDescription: "a failure's 'name' must not be empty")
                )
            }
            try c.encode(name, forKey: .name)
        }
        try c.encode(message, forKey: .message)
        try c.encodeIfPresent(expected, forKey: .expected)
        try c.encodeIfPresent(observed, forKey: .observed)
        try c.encodeIfPresent(pattern, forKey: .pattern)
        if knownBug {
            try c.encode(true, forKey: .knownBug)
        }
        if let issue {
            guard !issue.isEmpty else {
                throw EncodingError.invalidValue(
                    issue, EncodingError.Context(codingPath: c.codingPath, debugDescription: "a failure's 'issue' must not be empty")
                )
            }
            try c.encode(issue, forKey: .issue)
        }
    }
}

/// A header's values, in the order they were sent: a string when sent once, several strings when
/// sent more than once.
public enum HeaderValue: Sendable, Equatable {
    case one(String)
    case many([String])
}

extension HeaderValue: Codable {
    public init(from decoder: Decoder) throws {
        let c = try decoder.singleValueContainer()
        if let text = try? c.decode(String.self) {
            self = .one(text)
            return
        }
        let values = try c.decode([String].self)
        guard values.count >= 2 else {
            throw DecodingError.dataCorruptedError(
                in: c, debugDescription: "a repeated header needs an array of two or more strings"
            )
        }
        self = .many(values)
    }

    public func encode(to encoder: Encoder) throws {
        var c = encoder.singleValueContainer()
        switch self {
        case .one(let text):
            try c.encode(text)
        case .many(let values):
            guard values.count >= 2 else {
                throw EncodingError.invalidValue(
                    values,
                    EncodingError.Context(codingPath: c.codingPath, debugDescription: "a repeated header needs two or more strings")
                )
            }
            try c.encode(values)
        }
    }
}

/// One call an app made to a stand-in service. `id` is the engine's, in arrival order (`llm#1`,
/// `llm#2`, …); `started` says the app sent its first byte.
public struct OpenCall: Sendable, Equatable {
    public var id: String
    public var service: String
    public var method: String
    public var path: String
    public var headers: [String: HeaderValue]
    /// Null when empty; parsed JSON or a string when the host could decode it; else `{ bytes }`.
    public var body: JSONValue
    public var started: Bool

    public init(
        id: String, service: String, method: String, path: String, headers: [String: HeaderValue] = [:],
        body: JSONValue = .null, started: Bool = false
    ) {
        self.id = id
        self.service = service
        self.method = method
        self.path = path
        self.headers = headers
        self.body = body
        self.started = started
    }

    init(json: JSONValue, field: String, id requestID: Int) throws {
        guard case .object(let obj) = json else {
            throw ProtocolError("\(field) must be an object", id: requestID)
        }
        for key in obj.keys where !["id", "service", "method", "path", "headers", "body", "started"].contains(key) {
            throw ProtocolError("\(field): unknown field '\(key)'", id: requestID)
        }
        id = try nonEmptyString(obj["id"], "\(field).id", id: requestID)
        service = try nonEmptyString(obj["service"], "\(field).service", id: requestID)
        method = try nonEmptyString(obj["method"], "\(field).method", id: requestID)
        path = try nonEmptyString(obj["path"], "\(field).path", id: requestID)
        headers = try headerMap(obj["headers"], "\(field).headers", id: requestID)
        guard let body = obj["body"] else {
            throw ProtocolError("\(field): missing field 'body'", id: requestID)
        }
        self.body = body
        guard case .bool(let started)? = obj["started"] else {
            throw ProtocolError("\(field): 'started' must be a boolean", id: requestID)
        }
        self.started = started
    }
}

/// The host protocol's version, sent as `v` in every frame.
let protocolVersion = 4

/// A request from tear (the host protocol, one format for every host).
enum Request: Sendable, Equatable {
    /// Lists the tests this host serves; allowed before `open`, with no node or clock.
    case describe
    case open(OpenRequest, nodes: [String])
    /// `schedule`: the runtime schedule (including round `calls` count) for this act, if any.
    case act(node: String, nowNs: UInt64, action: JSONValue, schedule: Schedule?)
    /// Runs the node until it's quiet (`deliver`: it carries a message instead, which a
    /// single-node host doesn't take).
    case turn(node: String, nowNs: UInt64, deliver: Bool)
    case settle(node: String, nowNs: UInt64)
    case evict(node: String, nowNs: UInt64)
    /// Lists the open test's choices for the next step, reading the app and the calls it made.
    case choices(nowNs: UInt64, calls: [OpenCall])
    /// Runs the open test's checks against the app.
    case check(nowNs: UInt64, calls: [OpenCall])
    /// Delivers the replies the last act's sends received, running the test's reply hook.
    case reply(node: String, nowNs: UInt64, calls: [OpenCall])
    case close

    var op: String {
        switch self {
        case .describe: "describe"
        case .open: "open"
        case .act: "act"
        case .turn: "turn"
        case .settle: "settle"
        case .evict: "evict"
        case .choices: "choices"
        case .check: "check"
        case .reply: "reply"
        case .close: "close"
        }
    }
}

/// A strict u64 decimal string: digits only, no sign, no leading zeros.
private func decimal(_ value: JSONValue?, _ field: String, id: Int) throws -> UInt64 {
    guard case .string(let text)? = value, !text.isEmpty, text.allSatisfy({ $0.isASCII && $0.isNumber }),
          text == "0" || !text.hasPrefix("0"), let n = UInt64(text)
    else {
        throw ProtocolError("'\(field)' must be a decimal u64 string", id: id)
    }
    return n
}

private func string(_ value: JSONValue?, _ field: String, id: Int) throws -> String {
    guard case .string(let text)? = value else {
        throw ProtocolError("missing or non-string '\(field)'", id: id)
    }
    return text
}

private func nonEmptyString(_ value: JSONValue?, _ field: String, id: Int) throws -> String {
    let text = try string(value, field, id: id)
    guard !text.isEmpty else { throw ProtocolError("'\(field)' must not be empty", id: id) }
    return text
}

private func headerMap(_ value: JSONValue?, _ field: String, id: Int) throws -> [String: HeaderValue] {
    guard case .object(let raw)? = value else {
        throw ProtocolError("'\(field)' must be an object", id: id)
    }
    var headers: [String: HeaderValue] = [:]
    for (name, value) in raw {
        guard !name.isEmpty else {
            throw ProtocolError("'\(field)' has an empty header name", id: id)
        }
        switch value {
        case .string(let text):
            headers[name] = .one(text)
        case .array(let items) where items.count >= 2:
            var values: [String] = []
            for item in items {
                guard case .string(let text) = item else {
                    throw ProtocolError("'\(field).\(name)' must be a string or an array of strings", id: id)
                }
                values.append(text)
            }
            headers[name] = .many(values)
        default:
            throw ProtocolError("'\(field).\(name)' must be a string or an array of two or more strings", id: id)
        }
    }
    return headers
}

private func openCalls(_ value: JSONValue?, _ field: String, id: Int) throws -> [OpenCall] {
    guard case .array(let items)? = value else {
        throw ProtocolError("'\(field)' must be an array of open calls", id: id)
    }
    var calls: [OpenCall] = []
    var seen = Set<String>()
    for (index, item) in items.enumerated() {
        let call = try OpenCall(json: item, field: "\(field)[\(index)]", id: id)
        guard seen.insert(call.id).inserted else {
            throw ProtocolError("'\(field)' has open call id '\(call.id)' twice", id: id)
        }
        calls.append(call)
    }
    return calls
}

private func strings(_ value: JSONValue?, _ field: String, id: Int) throws -> [String] {
    guard case .array(let items)? = value else {
        throw ProtocolError("'\(field)' must be an array of strings", id: id)
    }
    return try items.map { item in
        guard case .string(let s) = item else { throw ProtocolError("'\(field)' must be an array of strings", id: id) }
        return s
    }
}

/// Decodes one request line: the fields each op takes, and no others. The line is checked by
/// `validateStrictJSON` first: Foundation's parser would accept depth, duplicate keys and
/// negative zero that tear itself refuses.
func decodeRequest(_ line: String) throws -> (id: Int, request: Request) {
    let bytes = Array(line.utf8)
    try validateStrictJSON(bytes)
    let value: JSONValue
    do {
        value = try JSONDecoder().decode(JSONValue.self, from: Data(bytes))
    } catch {
        throw ProtocolError("invalid JSON: \(error)")
    }
    guard case .object(let obj) = value else {
        throw ProtocolError("request must be a JSON object")
    }
    guard let id = obj["id"]?.intValue, id >= 0 else {
        throw ProtocolError("missing or invalid id")
    }
    guard obj["v"]?.intValue == protocolVersion else {
        throw ProtocolError("unsupported protocol version: \(obj["v"].map { "\($0)" } ?? "none") (expected \(protocolVersion))", id: id)
    }
    guard case .string(let op)? = obj["op"] else {
        throw ProtocolError("missing or non-string op", id: id)
    }
    func only(_ keys: [String]) throws {
        for key in obj.keys where !(["v", "id", "op"] + keys).contains(key) {
            throw ProtocolError("\(op) request: unknown field '\(key)'", id: id)
        }
    }
    func node() throws -> String {
        let n = try string(obj["node"], "node", id: id)
        guard !n.isEmpty else { throw ProtocolError("\(op) request: 'node' must not be empty", id: id) }
        return n
    }
    /// Decodes and strictly validates one schedule object (platform or runtime).
    func decodeSchedule(_ raw: JSONValue, field: String) throws -> Schedule {
        guard case .object(let s) = raw else {
            throw ProtocolError("\(op) request: '\(field)' must be an object", id: id)
        }
        let calls: Int?
        if let c = s["calls"] {
            guard let n = c.intValue, n >= 1 else {
                throw ProtocolError("\(op) request: '\(field).calls' must be at least 1", id: id)
            }
            calls = n
        } else {
            calls = nil
        }
        if let stratVal = s["strategy"] {
            for key in s.keys where !["strategy", "seed", "depth", "points", "calls"].contains(key) {
                throw ProtocolError("\(op) request: unknown field '\(field).\(key)'", id: id)
            }
            guard case .string(let stratName) = stratVal, let kind = ScheduleKind(rawValue: stratName) else {
                throw ProtocolError("\(op) request: invalid '\(field).strategy'", id: id)
            }
            let seed = try decimal(s["seed"], "\(field).seed", id: id)
            let depth: Int?
            if let dv = s["depth"] {
                guard let n = dv.intValue, n >= 1 else {
                    throw ProtocolError("\(op) request: '\(field).depth' must be at least 1", id: id)
                }
                guard n <= maxPctDepth else {
                    throw ProtocolError("\(op) request: '\(field).depth' must be at most \(maxPctDepth)", id: id)
                }
                depth = n
            } else {
                depth = nil
            }
            let points: Int?
            if let pv = s["points"] {
                guard let n = pv.intValue, n >= 1 else {
                    throw ProtocolError("\(op) request: '\(field).points' must be at least 1", id: id)
                }
                points = n
            } else {
                points = nil
            }
            return .strategy(kind: kind, seed: seed, depth: depth, points: points, calls: calls)
        } else if let replayVal = s["replay"] {
            for key in s.keys where !["replay", "calls"].contains(key) {
                throw ProtocolError("\(op) request: unknown field '\(field).\(key)'", id: id)
            }
            guard case .array(let items) = replayVal else {
                throw ProtocolError("\(op) request: '\(field).replay' must be an array", id: id)
            }
            var decs: [ReplayDecision] = []
            for item in items {
                guard case .object(let rec) = item else {
                    throw ProtocolError("\(op) request: '\(field).replay' entries must be objects", id: id)
                }
                for key in rec.keys where !["at", "pick", "among", "nth"].contains(key) {
                    throw ProtocolError("\(op) request: unknown field '\(field).replay.\(key)'", id: id)
                }
                guard let at = rec["at"]?.intValue, at >= 0,
                      let pick = rec["pick"]?.intValue, pick >= 0 else {
                    throw ProtocolError("\(op) request: '\(field).replay' needs non-negative 'at' and 'pick'", id: id)
                }
                let among: [String]?
                if let av = rec["among"] {
                    among = try strings(av, "\(field).replay.among", id: id)
                } else {
                    among = nil
                }
                let nth: Int?
                if let nv = rec["nth"] {
                    guard let n = nv.intValue, n >= 1 else {
                        throw ProtocolError("\(op) request: '\(field).replay.nth' must be at least 1", id: id)
                    }
                    nth = n
                } else {
                    nth = nil
                }
                decs.append(ReplayDecision(at: at, pick: pick, among: among, nth: nth))
            }
            return .replay(decisions: decs, calls: calls)
        } else {
            throw ProtocolError("\(op) request: '\(field)' needs 'strategy' or 'replay'", id: id)
        }
    }

    /// The schedules, checked to be an object with only `platform`, `runtime` and `db`; returns
    /// the decoded runtime schedule, if any. A database schedule is a host-side stream this
    /// helper has no gates for, so it is validated and then ignored.
    @discardableResult
    func schedules() throws -> Schedule? {
        guard case .object(let schedules)? = obj["schedules"] else {
            throw ProtocolError("\(op) request: missing field 'schedules'", id: id)
        }
        for key in schedules.keys where !["platform", "runtime", "db"].contains(key) {
            throw ProtocolError("\(op) request: unknown schedule stream '\(key)'", id: id)
        }
        if let platform = schedules["platform"] {
            _ = try decodeSchedule(platform, field: "schedules.platform")
        }
        if let db = schedules["db"] {
            _ = try decodeSchedule(db, field: "schedules.db")
        }
        guard let runtime = schedules["runtime"] else {
            return nil
        }
        return try decodeSchedule(runtime, field: "schedules.runtime")
    }

    switch op {
    case "describe":
        try only([])
        return (id, .describe)

    case "open":
        try only(["test", "seed", "nowNs", "nodes", "urls", "dataDir", "sharedDir", "recordDir", "bug", "restart"])
        guard case .object(let rawUrls)? = obj["urls"] else {
            throw ProtocolError("'urls' must be an object of strings", id: id)
        }
        var services: [String: String] = [:]
        for (name, url) in rawUrls {
            guard case .string(let s) = url else { throw ProtocolError("'urls' must be an object of strings", id: id) }
            services[name] = s
        }
        let bug: String?
        switch obj["bug"] {
        case .null?: bug = nil
        case .string(let s)?: bug = s
        default: throw ProtocolError("'bug' must be a string or null", id: id)
        }
        guard case .bool? = obj["restart"] else { throw ProtocolError("'restart' must be a boolean", id: id) }
        let test = try obj["test"].map { try nonEmptyString($0, "test", id: id) } ?? ""
        let open = OpenRequest(
            seed: try decimal(obj["seed"], "seed", id: id),
            services: services,
            bug: bug,
            nowNs: try decimal(obj["nowNs"], "nowNs", id: id),
            dataDir: try string(obj["dataDir"], "dataDir", id: id),
            sharedDir: try obj["sharedDir"].map { try string($0, "sharedDir", id: id) },
            recordDir: try obj["recordDir"].map { try string($0, "recordDir", id: id) },
            test: test
        )
        let nodes = try strings(obj["nodes"], "nodes", id: id)
        guard Set(nodes).count == nodes.count else {
            throw ProtocolError("open request: 'nodes' has duplicates", id: id)
        }
        return (id, .open(open, nodes: nodes))

    case "act":
        try only(["node", "nowNs", "action", "schedules"])
        let sched = try schedules()
        guard let action = obj["action"] else { throw ProtocolError("act request: missing field 'action'", id: id) }
        return (id, .act(node: try node(), nowNs: try decimal(obj["nowNs"], "nowNs", id: id), action: action, schedule: sched))

    case "turn":
        try only(["node", "nowNs", "deliver", "timers", "schedules"])
        try schedules()
        let deliver = obj["deliver"] != nil
        if deliver == (obj["timers"] != nil) {
            throw ProtocolError("turn request: a turn has exactly one of 'deliver' or 'timers'", id: id)
        }
        if !deliver, obj["timers"] != .bool(true) {
            throw ProtocolError("turn request: 'timers' must be true", id: id)
        }
        return (id, .turn(node: try node(), nowNs: try decimal(obj["nowNs"], "nowNs", id: id), deliver: deliver))

    case "choices":
        try only(["nowNs", "calls"])
        return (id, .choices(
            nowNs: try decimal(obj["nowNs"], "nowNs", id: id),
            calls: try openCalls(obj["calls"], "calls", id: id)
        ))

    case "check":
        try only(["nowNs", "calls"])
        return (id, .check(
            nowNs: try decimal(obj["nowNs"], "nowNs", id: id),
            calls: try openCalls(obj["calls"], "calls", id: id)
        ))

    case "reply":
        try only(["node", "nowNs", "calls"])
        return (id, .reply(
            node: try node(),
            nowNs: try decimal(obj["nowNs"], "nowNs", id: id),
            calls: try openCalls(obj["calls"], "calls", id: id)
        ))

    case "settle", "evict":
        try only(["node", "nowNs"])
        let (n, now) = (try node(), try decimal(obj["nowNs"], "nowNs", id: id))
        return (id, op == "settle" ? .settle(node: n, nowNs: now) : .evict(node: n, nowNs: now))

    case "close":
        try only([])
        return (id, .close)

    default:
        throw ProtocolError("unknown op: \(op)", id: id)
    }
}

/// A host's hello: the first line it sends after dialing tear's `TEAR_SOCKET`.
public struct TearHello: Sendable, Equatable {
    public var name: String
    /// The run's secret (`TEAR_SOCKET_TOKEN`), which a `--listen` listener requires.
    public var token: String?

    public init(name: String, token: String? = nil) {
        self.name = name
        self.token = token
    }
}

/// Decodes a host hello line (`{"v":4,"hello":"host","name":"...","token":"..."}`), strictly.
/// The token is optional on the wire; a listener that requires one refuses a hello without it.
public func decodeHello(_ line: String) throws -> TearHello {
    let bytes = Array(line.utf8)
    try validateStrictJSON(bytes)
    let value: JSONValue
    do {
        value = try JSONDecoder().decode(JSONValue.self, from: Data(bytes))
    } catch {
        throw ProtocolError("invalid JSON: \(error)")
    }
    guard case .object(let obj) = value else {
        throw ProtocolError("hello must be a JSON object")
    }
    for key in obj.keys where !["v", "hello", "name", "token"].contains(key) {
        throw ProtocolError("hello: unknown field '\(key)'")
    }
    guard obj["v"]?.intValue == protocolVersion else {
        throw ProtocolError("hello: unsupported protocol version (expected \(protocolVersion))")
    }
    guard case .string(let hello)? = obj["hello"], hello == "host" else {
        throw ProtocolError("hello: 'hello' must be \"host\"")
    }
    guard case .string(let name)? = obj["name"], !name.isEmpty else {
        throw ProtocolError("hello: 'name' must be a non-empty string")
    }
    var token: String?
    if let raw = obj["token"] {
        guard case .string(let given) = raw, !given.isEmpty else {
            throw ProtocolError("hello: 'token' must be a non-empty string")
        }
        token = given
    }
    return TearHello(name: name, token: token)
}

/// What a test's act recorded for tear to perform before it settles.
public enum Command: Sendable, Equatable {
    case send(host: String, action: JSONValue, id: String)
    case serviceReply(service: String, call: String, part: JSONValue)
    case env(action: JSONValue)
}

private func commandJSON(_ command: Command) -> String {
    switch command {
    case .send(let host, let action, let id):
        return "{\"send\":{\"host\":" + json(host) + ",\"action\":" + json(action) + ",\"id\":" + json(id) + "}}"
    case .serviceReply(let service, let call, let part):
        return "{\"serviceReply\":{\"service\":" + json(service) + ",\"call\":" + json(call) + ",\"part\":" + json(part) + "}}"
    case .env(let action):
        return "{\"env\":" + json(action) + "}"
    }
}

/// How a reply ended.
enum Outcome {
    case plain
    case result(JSONValue)
    /// A `describe`'s tests.
    case tests([TestInfo])
    /// A `choices` request's choices.
    case choices([ChoiceWire])
    case failed(kind: String, message: String)
    /// A test failure: kind `assert`, with the assertion it carries (`message` is the error's,
    /// often the assertion's name).
    case assertion(message: String, failure: FailureWire, stack: String?)
}

/// An event as a reply carries it: its node, and tear's clock when it was reported.
struct WireEvent {
    var node: String
    var name: String
    var tNs: UInt64
    var data: JSONValue
}

/// A label a check collected, as a reply carries it. The category is nil for "events".
struct CollectLabel: Sendable, Equatable {
    var tag: String
    var category: String?

    init(tag: String, category: String? = nil) {
        self.tag = tag
        self.category = category
    }
}

private func labelJSON(_ label: CollectLabel) -> String {
    var text = "{\"tag\":" + json(label.tag)
    if let category = label.category {
        text += ",\"category\":" + json(category)
    }
    return text + "}"
}

private func json<T: Encodable>(_ value: T) -> String {
    guard let data = try? makeJSONEncoder().encode(value), let text = String(data: data, encoding: .utf8) else {
        return "null"
    }
    return text
}

/// Encodes a reply as one line, fields in the order every host writes them.
func encodeReply(
    id: Int,
    node: String?,
    outcome: Outcome,
    events: [WireEvent] = [],
    nextTimerNs: UInt64? = nil,
    runtimeLog: ScheduleLog = ScheduleLog(),
    commands: [Command] = [],
    labels: [CollectLabel] = [],
    state: JSONValue? = nil
) -> String {
    var head = "{\"v\":\(protocolVersion),\"id\":\(id)"
    switch outcome {
    case .plain:
        head += ",\"ok\":true"
    case .result(let value):
        head += ",\"ok\":true,\"result\":" + json(value)
    case .tests(let tests):
        head += ",\"ok\":true,\"result\":{\"tests\":" + json(tests) + "}"
    case .choices(let choices):
        head += ",\"ok\":true,\"result\":{\"choices\":" + json(choices) + "}"
    case .failed(let kind, let message):
        head += ",\"ok\":false,\"error\":{\"kind\":" + json(kind) + ",\"message\":" + json(message) + "}"
    case .assertion(let message, let failure, let stack):
        var error = "{\"kind\":\"assert\",\"message\":" + json(message)
        if let stack {
            error += ",\"stack\":" + json(stack)
        }
        error += ",\"failure\":" + json(failure) + "}"
        head += ",\"ok\":false,\"error\":" + error
    }
    let nextTimerJSON = nextTimerNs.map { "\"\($0)\"" } ?? "null"
    let timers = node.map { "{" + json($0) + ":" + nextTimerJSON + "}" } ?? "{}"
    let wireEvents = events.map { e in
        "{\"node\":" + json(e.node) + ",\"name\":" + json(e.name) + ",\"tNs\":\"\(e.tNs)\",\"data\":" + json(e.data) + "}"
    }
    let empty = "{\"decisions\":[],\"forced\":0}"
    let runtimeJSON: String
    if runtimeLog.decisions.isEmpty && runtimeLog.labels.isEmpty && runtimeLog.forced == 0 {
        runtimeJSON = empty
    } else {
        let decs = runtimeLog.decisions.map { d in
            "{\"pick\":\(d.pick),\"runnable\":" + json(d.runnable) + "}"
        }.joined(separator: ",")
        let labelsPart = runtimeLog.labels.isEmpty ? "" : ",\"labels\":" + json(runtimeLog.labels)
        runtimeJSON = "{\"decisions\":[" + decs + "]" + labelsPart + ",\"forced\":\(runtimeLog.forced)}"
    }
    var tail = head + ",\"idle\":true,\"out\":[],\"nextTimerNs\":" + nextTimerJSON + ",\"timers\":" + timers
        + ",\"events\":[" + wireEvents.joined(separator: ",") + "],\"done\":[],\"decisions\":{\"platform\":" + empty
        + ",\"runtime\":" + runtimeJSON + "},\"nodes\":[]"
    if !commands.isEmpty {
        tail += ",\"commands\":[" + commands.map(commandJSON).joined(separator: ",") + "]"
    }
    if let state {
        tail += ",\"state\":" + json(state)
    }
    if !labels.isEmpty {
        tail += ",\"labels\":[" + labels.map(labelJSON).joined(separator: ",") + "]"
    }
    return tail + "}\n"
}

// MARK: - Frame chunking (T28): >1 MiB frames split into {"v":4,"chunk":{...}} lines

public let maxFrameBytes = 1_048_576
public let defaultMaxReassembledBytes = 64 * 1024 * 1024
public let maxChunksPerFrame = 4096
public let maxInFlightStreams = 16
private let chunkEnvelopeOverhead = 128
private let maxChunkId: UInt64 = (1 << 53) - 1

private func isValidStrictBase64(_ s: String) -> Bool {
    let bytes = Array(s.utf8)
    if bytes.count % 4 != 0 { return false }
    if bytes.isEmpty { return true }
    var padCount = 0
    for i in 0..<bytes.count {
        let b = bytes[i]
        if b == UInt8(ascii: "=") {
            padCount += 1
            if i < bytes.count - 2 || padCount > 2 { return false }
        } else {
            if padCount > 0 { return false }
            let ok = (b >= UInt8(ascii: "A") && b <= UInt8(ascii: "Z"))
                || (b >= UInt8(ascii: "a") && b <= UInt8(ascii: "z"))
                || (b >= UInt8(ascii: "0") && b <= UInt8(ascii: "9"))
                || b == UInt8(ascii: "+")
                || b == UInt8(ascii: "/")
            if !ok { return false }
        }
    }
    return true
}

/// Splits an encoded JSON-line `frame` into one or more wire lines, each `<= maxFrameBytes`.
/// Frames that already fit in `maxFrameBytes` are returned unchanged as a single element.
public func encodeChunkedFrame(
    _ frame: String,
    streamId: UInt64,
    maxFrameBytes limit: Int = maxFrameBytes
) throws -> [String] {
    let byteCount = frame.utf8.count
    guard byteCount > limit else {
        return [frame]
    }
    let raw = Array(frame.utf8)
    guard limit > chunkEnvelopeOverhead + 4 else {
        throw ProtocolError("frame too large: \(byteCount) bytes exceeds limit \(limit)")
    }
    let maxB64 = limit - chunkEnvelopeOverhead
    let rawPerChunk = (maxB64 / 4) * 3
    guard rawPerChunk > 0 else {
        throw ProtocolError("frame too large: \(byteCount) bytes exceeds limit \(limit)")
    }
    let total = (raw.count + rawPerChunk - 1) / rawPerChunk
    guard total <= Int(UInt32.max) else {
        throw ProtocolError("frame requires too many chunks")
    }
    var lines: [String] = []
    lines.reserveCapacity(total)
    for seq in 0..<total {
        let start = seq * rawPerChunk
        let end = min(start + rawPerChunk, raw.count)
        let b64 = Data(raw[start..<end]).base64EncodedString()
        let line = "{\"v\":\(protocolVersion),\"chunk\":{\"id\":\"\(streamId)\",\"seq\":\(seq),\"total\":\(total),\"data\":\"\(b64)\"}}\n"
        if line.utf8.count > limit {
            throw ProtocolError("frame too large: \(line.utf8.count) bytes exceeds limit \(limit)")
        }
        lines.append(line)
    }
    return lines
}

/// Pure, I/O-free reassembler for chunked host-protocol frames (T28).
public struct FrameReassembler: Sendable {
    private struct PartialFrame: Sendable {
        let total: Int
        var received: Int
        var bytes: Int
        var parts: [Data?]
    }

    private let maxFrameBytesLimit: Int
    private let maxReassembledBytes: Int
    private var totalInFlightBytes: Int = 0
    private var inFlight: [UInt64: PartialFrame] = [:]

    public init(
        maxFrameBytes limit: Int = maxFrameBytes,
        maxReassembledBytes: Int = defaultMaxReassembledBytes
    ) {
        self.maxFrameBytesLimit = limit
        self.maxReassembledBytes = maxReassembledBytes
    }

    public var inFlightCount: Int {
        inFlight.count
    }

    @discardableResult
    private mutating func removeStream(_ id: UInt64) -> PartialFrame? {
        guard let removed = inFlight.removeValue(forKey: id) else { return nil }
        totalInFlightBytes = max(0, totalInFlightBytes - removed.bytes)
        return removed
    }

    /// Feeds one raw line (with or without trailing newline).
    /// Returns the complete frame string when ready, or `nil` when more chunks are needed.
    public mutating func pushLine(_ line: String) throws -> String? {
        let byteLen = line.utf8.count
        if byteLen > maxFrameBytesLimit {
            throw ProtocolError("frame too large: \(byteLen) bytes exceeds limit \(maxFrameBytesLimit)")
        }
        let trimmed = line.trimmingCharacters(in: .whitespacesAndNewlines)
        guard trimmed.hasPrefix("{"), trimmed.contains("\"chunk\"") else {
            return line
        }
        guard let data = trimmed.data(using: .utf8),
              let parsed = try? JSONDecoder().decode(JSONValue.self, from: data),
              case .object(let env) = parsed,
              let chunkVal = env["chunk"]
        else {
            return line
        }
        for k in env.keys where k != "v" && k != "chunk" {
            throw ProtocolError("chunk: unknown envelope field '\(k)'")
        }
        guard case .int(let v) = env["v"], v == protocolVersion else {
            throw ProtocolError("unsupported protocol version (expected \(protocolVersion))")
        }
        guard case .object(let c) = chunkVal else {
            throw ProtocolError("chunk: 'chunk' must be an object")
        }
        for k in c.keys where k != "id" && k != "seq" && k != "total" && k != "data" {
            throw ProtocolError("chunk: unknown field '\(k)'")
        }
        guard case .string(let idStr) = c["id"],
              !idStr.isEmpty,
              idStr.allSatisfy({ $0 >= "0" && $0 <= "9" }),
              (idStr.count == 1 || !idStr.hasPrefix("0")),
              let id = UInt64(idStr)
        else {
            throw ProtocolError("chunk: 'id' must be a decimal u64 string")
        }
        if id > maxChunkId {
            throw ProtocolError("chunk: id \(id) exceeds MAX_ID")
        }
        guard case .int(let total64) = c["total"], total64 >= 1 else {
            throw ProtocolError("chunk: 'total' must be at least 1")
        }
        let maxChunks = min(maxChunksPerFrame, max(1, maxReassembledBytes))
        if total64 > Int64(maxChunks) {
            throw ProtocolError("chunk: 'total' \(total64) exceeds limit \(maxChunks)")
        }
        let total = Int(total64)
        guard case .int(let seq64) = c["seq"], seq64 >= 0, seq64 < total64 else {
            throw ProtocolError("chunk: seq is out of range for total \(total)")
        }
        let seq = Int(seq64)
        guard case .string(let dataStr) = c["data"],
              isValidStrictBase64(dataStr),
              let decoded = Data(base64Encoded: dataStr)
        else {
            throw ProtocolError("chunk: invalid base64 payload")
        }
        if total > 1 && decoded.isEmpty {
            throw ProtocolError("chunk: empty payload in multi-chunk frame")
        }
        if inFlight[id] == nil && inFlight.count >= maxInFlightStreams {
            throw ProtocolError("chunk: too many concurrent in-flight streams (limit \(maxInFlightStreams))")
        }
        if let existing = inFlight[id] {
            if existing.total != total {
                let prevTotal = existing.total
                removeStream(id)
                throw ProtocolError("chunk: stream \(id) changed total from \(prevTotal) to \(total)")
            }
            if existing.parts[seq] != nil {
                removeStream(id)
                throw ProtocolError("chunk: duplicate seq \(seq) for stream \(id)")
            }
        }
        let nextTotalBytes = totalInFlightBytes + decoded.count
        if nextTotalBytes > maxReassembledBytes {
            removeStream(id)
            throw ProtocolError("frame too large: \(nextTotalBytes) bytes exceeds limit \(maxReassembledBytes)")
        }
        var entry = inFlight[id] ?? PartialFrame(
            total: total,
            received: 0,
            bytes: 0,
            parts: Array(repeating: nil, count: total)
        )
        entry.bytes += decoded.count
        totalInFlightBytes = nextTotalBytes
        entry.parts[seq] = decoded
        entry.received += 1
        inFlight[id] = entry
        if entry.received < entry.total {
            return nil
        }
        let finished = removeStream(id)!
        var out = Data(capacity: finished.bytes)
        for part in finished.parts {
            if let p = part { out.append(p) }
        }
        guard let text = String(data: out, encoding: .utf8) else {
            throw ProtocolError("chunk: reassembled frame is not valid UTF-8")
        }
        return text
    }

    /// Fails loudly if any chunked frame was truncated at EOF.
    public func finish() throws {
        if !inFlight.isEmpty {
            throw ProtocolError("truncated chunked frame at EOF (\(inFlight.count) incomplete stream(s))")
        }
    }
}
