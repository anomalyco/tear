import Foundation

/// What a local host's hooks see of a trial: its seed, planted bug, service addresses and
/// directories. The world carries the step, clock, calls and events.
public struct HostCtx: Sendable, Equatable {
    public let seed: UInt64
    public let bug: String?
    public let services: [String: String]
    public let dataDir: String
    public let sharedDir: String?
    public let recordDir: String?

    public init(
        seed: UInt64, bug: String? = nil, services: [String: String] = [:], dataDir: String = "",
        sharedDir: String? = nil, recordDir: String? = nil
    ) {
        self.seed = seed
        self.bug = bug
        self.services = services
        self.dataDir = dataDir
        self.sharedDir = sharedDir
        self.recordDir = recordDir
    }
}

/// A local host: one real app this process starts and drives.
public protocol TearHostApp: AnyObject, Sendable {
    associatedtype Action: Codable & Sendable
    associatedtype Reply: Encodable & Sendable
    associatedtype Snap: Encodable & Sendable

    init(ctx: HostCtx) throws
    func act(_ action: Action, ctx: HostCtx) throws -> Reply
    func round(_ actions: [Action], ctx: HostCtx) throws -> [Reply]
    /// The app's snapshot at quiet, or nil when it has none.
    func observe(ctx: HostCtx) -> Snap?
    /// Awaits work tear can't see before the app counts as quiet.
    func settle(ctx: HostCtx) throws
    /// Ends a trial.
    func close(ctx: HostCtx) throws
    /// Earliest pending virtual timer on this host (Unix-epoch nanoseconds), if any.
    func nextTimerNs() -> UInt64?
}

public extension TearHostApp {
    func round(_ actions: [Action], ctx: HostCtx) throws -> [Reply] {
        try actions.map { try act($0, ctx: ctx) }
    }

    func observe(ctx: HostCtx) -> Snap? {
        nil
    }

    func settle(ctx: HostCtx) throws {}

    func close(ctx: HostCtx) throws {}

    func nextTimerNs() -> UInt64? {
        nil
    }
}

/// A host with its app type erased; a test holds its named hosts as these.
public struct AnyTearHost: @unchecked Sendable {
    private let maker: @Sendable (HostCtx) throws -> AnyObject
    private let actApp: @Sendable (AnyObject, JSONValue, HostCtx) throws -> JSONValue
    private let roundApps: @Sendable (AnyObject, [JSONValue], HostCtx) throws -> [JSONValue]
    private let observeApp: @Sendable (AnyObject, HostCtx) -> JSONValue?
    private let settleApp: @Sendable (AnyObject, HostCtx) throws -> Void
    private let closeApp: @Sendable (AnyObject, HostCtx) throws -> Void
    private let nextTimerApp: @Sendable (AnyObject) -> UInt64?

    public init<H: TearHostApp>(_ type: H.Type) {
        maker = { ctx in try H(ctx: ctx) }
        actApp = { app, action, ctx in
            let decoded = try decodeJSON(action, as: H.Action.self)
            return try encodeJSON((app as! H).act(decoded, ctx: ctx))
        }
        roundApps = { app, actions, ctx in
            let decoded = try actions.map { try decodeJSON($0, as: H.Action.self) }
            let replies = try (app as! H).round(decoded, ctx: ctx)
            guard replies.count == decoded.count else {
                throw HostError(
                    "the round returned \(replies.count) replies for \(decoded.count) actions",
                    kind: .defect
                )
            }
            return try replies.map { try encodeJSON($0) }
        }
        observeApp = { app, ctx in
            (app as! H).observe(ctx: ctx).flatMap { try? encodeJSON($0) }
        }
        settleApp = { app, ctx in try (app as! H).settle(ctx: ctx) }
        closeApp = { app, ctx in try (app as! H).close(ctx: ctx) }
        nextTimerApp = { app in (app as! H).nextTimerNs() }
    }

    func open(_ ctx: HostCtx) throws -> AnyObject {
        try maker(ctx)
    }

    func act(_ app: AnyObject, _ action: JSONValue, _ ctx: HostCtx) throws -> JSONValue {
        try actApp(app, action, ctx)
    }

    func round(_ app: AnyObject, _ actions: [JSONValue], _ ctx: HostCtx) throws -> [JSONValue] {
        try roundApps(app, actions, ctx)
    }

    func observe(_ app: AnyObject, _ ctx: HostCtx) -> JSONValue? {
        observeApp(app, ctx)
    }

    func settle(_ app: AnyObject, _ ctx: HostCtx) throws {
        try settleApp(app, ctx)
    }

    func close(_ app: AnyObject, _ ctx: HostCtx) throws {
        try closeApp(app, ctx)
    }

    func nextTimerNs(_ app: AnyObject) -> UInt64? {
        nextTimerApp(app)
    }
}

/// One send a test made, as its reply hook receives it.
public struct Sent: Sendable, Equatable {
    public var id: String
    public var step: Int
    public var host: String
    public var action: JSONValue

    public init(id: String, step: Int, host: String, action: JSONValue) {
        self.id = id
        self.step = step
        self.host = host
        self.action = action
    }

    public func decode<A: Decodable>(_ type: A.Type) throws -> A {
        try decodeJSON(action, as: type)
    }
}

enum Recorded {
    case send(host: String, action: JSONValue, id: String)
    case command(Command)
}

enum Mode {
    case idle
    case act
    case check
}

private struct LabelKey: Hashable {
    let category: String
    let tag: String
}

/// What one act recorded, shared by the world. Commands and events go through it.
final class Recorder: @unchecked Sendable {
    var mode: Mode = .idle
    var commands: [Recorded] = []
    var error: FailureWire?
    var defect: String?
    var sends: [String: Int] = [:]
    var events: [HostEvent] = []
    var reportedEvents = 0
    private var collected: [CollectLabel] = []
    private var collectedKeys: Set<LabelKey> = []

    func begin() {
        mode = .act
        commands.removeAll()
        error = nil
    }

    func end() {
        mode = .idle
    }

    func beginCheck() {
        mode = .check
        collected.removeAll()
        collectedKeys.removeAll()
    }

    func takeCheckLabels() -> [CollectLabel] {
        defer {
            collected.removeAll()
            collectedKeys.removeAll()
        }
        return collected
    }

    func collect(_ tag: String, category: String) {
        guard mode == .check else {
            failDefect("collect is only available in check")
            return
        }
        guard !tag.isEmpty, tag.utf8.count <= 1024 else {
            failDefect("collect: tag must be a non-empty string up to 1024 bytes")
            return
        }
        guard !category.isEmpty, category.utf8.count <= 256 else {
            failDefect("collect: category must be a non-empty string up to 256 bytes")
            return
        }
        let key = LabelKey(category: category, tag: tag)
        if collectedKeys.contains(key) { return }
        guard collected.count < 64 else {
            failDefect("collect: more than 64 labels in one check")
            return
        }
        collectedKeys.insert(key)
        collected.append(CollectLabel(tag: tag, category: category == "events" ? nil : category))
    }

    func fail(_ failure: FailureWire) {
        if error == nil { error = failure }
    }

    func failDefect(_ message: String) {
        if defect == nil { defect = message }
    }

    func actOnly(_ what: String) -> Bool {
        if mode == .act { return true }
        fail(FailureWire(name: "act", message: "\(what) is only for act"))
        return false
    }

    func takeEvents() -> [HostEvent] {
        defer { reportedEvents = events.count }
        return Array(events[reportedEvents...])
    }
}

/// The environment changes a test's act can record.
public struct EnvPort: Sendable {
    let recorder: Recorder

    public func hold(_ link: String) {
        record(.object(["kind": .string("hold"), "link": .string(link)]))
    }

    public func release(_ link: String) {
        record(.object(["kind": .string("release"), "link": .string(link)]))
    }

    public func advance(_ ms: UInt64) {
        record(.object(["kind": .string("advance"), "by": .object(["ms": .uint(ms)])]))
    }

    public func cut(_ link: String) {
        let parts = link.split(separator: ">", maxSplits: 1, omittingEmptySubsequences: false)
        let between: JSONValue = parts.count == 2
            ? .array([.string(String(parts[0])), .string(String(parts[1]))])
            : .array([.string(link), .string("")])
        record(.object(["kind": .string("cut"), "between": between]))
    }

    public func restart(_ host: String) {
        record(.object(["kind": .string("restart"), "host": .string(host)]))
    }

    public func evict(_ node: String) {
        record(.object(["kind": .string("evict"), "node": .string(node)]))
    }

    private func record(_ action: JSONValue) {
        guard recorder.actOnly("env") else { return }
        recorder.commands.append(.command(.env(action: action)))
    }
}

/// What a test sees of the trial: its state, step, seed, bug, clock, snapshots, apps, open
/// calls, this step's events, and the handles act records commands with.
public struct World<State> {
    public var state: State
    public let step: Int
    public let seed: UInt64
    public let bug: String?
    public let nowNs: UInt64
    public let snapshots: [String: JSONValue]
    public let apps: [String: AnyObject]
    public let calls: [OpenCall]
    let recorder: Recorder
    let services: Set<String>

    public var events: [HostEvent] {
        recorder.events
    }

    /// The live app a host opened, for read-only use in choices and check.
    public func app<A: AnyObject>(_ name: String, _ type: A.Type = A.self) -> A {
        guard let app = apps[name] as? A else {
            preconditionFailure("no host \(name) with that app in this trial")
        }
        return app
    }

    public func snapshot(_ host: String) -> JSONValue? {
        snapshots[host]
    }

    /// Records a history entry for the current step.
    public func emit(_ name: String, _ data: JSONValue = .null) {
        recorder.events.append(HostEvent(name: name, data: data))
    }

    /// Records a coverage label for the current check. Only available in check.
    public func collect(_ tag: String, category: String = "events") {
        recorder.collect(tag, category: category)
    }

    /// Sends action to host; the reply arrives in reply after the step's acts perform.
    public mutating func send<A: Encodable>(_ host: String, _ action: A) -> Sent {
        guard recorder.actOnly("send") else {
            return Sent(id: "", step: step, host: host, action: .null)
        }
        guard apps[host] != nil else {
            recorder.fail(FailureWire(name: "act", message: "send: no host \(host)"))
            return Sent(id: "", step: step, host: host, action: .null)
        }
        let value: JSONValue
        do {
            value = try encodeJSON(action)
        } catch {
            recorder.fail(FailureWire(name: "act", message: "send: the action isn't JSON: \(error)"))
            return Sent(id: "", step: step, host: host, action: .null)
        }
        let n = (recorder.sends[host] ?? 0) + 1
        recorder.sends[host] = n
        let sent = Sent(id: "\(host)#\(n)", step: step, host: host, action: value)
        recorder.commands.append(.send(host: host, action: value, id: sent.id))
        return sent
    }

    /// Answers the open stand-in call call with one reply part.
    public mutating func replyService(_ service: String, _ call: String, _ part: JSONValue) {
        guard recorder.actOnly("reply_service") else { return }
        guard services.contains(service) else {
            recorder.fail(FailureWire(name: "act", message: "reply_service: \(service) is not a declared service"))
            return
        }
        recorder.commands.append(.command(.serviceReply(service: service, call: call, part: part)))
    }

    /// The environment changes this act may record.
    public var env: EnvPort {
        EnvPort(recorder: recorder)
    }
}

/// A generator of action arguments, as the JSON description the engine draws from. It matches
/// the TypeScript `g.*` descriptions and the Rust `tear_host::g` builders.
public struct GenDesc: Sendable, Equatable, Encodable {
    public let value: JSONValue

    public init(_ value: JSONValue) {
        self.value = value
    }

    public func encode(to encoder: Encoder) throws {
        try value.encode(to: encoder)
    }
}

extension GenDesc: ExpressibleByStringLiteral {
    public init(stringLiteral value: String) {
        self.init(.object(["kind": .string("const"), "value": .string(value)]))
    }
}

extension GenDesc: ExpressibleByIntegerLiteral {
    public init(integerLiteral value: Int64) {
        self.init(.object(["kind": .string("const"), "value": .int(value)]))
    }
}

extension GenDesc: ExpressibleByFloatLiteral {
    public init(floatLiteral value: Double) {
        self.init(.object(["kind": .string("const"), "value": .number(value)]))
    }
}

extension GenDesc: ExpressibleByBooleanLiteral {
    public init(booleanLiteral value: Bool) {
        self.init(.object(["kind": .string("const"), "value": .bool(value)]))
    }
}

extension GenDesc: ExpressibleByNilLiteral {
    public init(nilLiteral: ()) {
        self.init(.object(["kind": .string("const"), "value": .null]))
    }
}

/// A string generator's characters.
public enum GenCharset: String, Sendable {
    case alphanumeric
    case ascii
    case asciiPrintable = "ascii_printable"
    case unicode
}

public func encodeJSON<T: Encodable>(_ value: T) throws -> JSONValue {
    try JSONDecoder().decode(JSONValue.self, from: makeJSONEncoder().encode(value))
}

public func decodeJSON<T: Decodable>(_ value: JSONValue, as type: T.Type) throws -> T {
    try JSONDecoder().decode(T.self, from: makeJSONEncoder().encode(value))
}

private func constJSON<T: Encodable>(_ value: T) -> JSONValue {
    do {
        return try encodeJSON(value)
    } catch {
        preconditionFailure("g: \(type(of: value)) isn't JSON: \(error)")
    }
}

/// Builders for `GenDesc`, named as the TypeScript `g.*` builders.
public enum g {
    public static func constant<T: Encodable>(_ value: T) -> GenDesc {
        GenDesc(.object(["kind": .string("const"), "value": constJSON(value)]))
    }

    public static func bool() -> GenDesc {
        GenDesc(.object(["kind": .string("bool")]))
    }

    public static func int(_ min: Int, _ max: Int) -> GenDesc {
        precondition(min <= max, "g.int: min \(min) is past max \(max)")
        return GenDesc(.object(["kind": .string("int"), "min": .int(Int64(min)), "max": .int(Int64(max))]))
    }

    public static func string(
        charset: GenCharset = .unicode, minLen: Int? = nil, maxLen: Int? = nil
    ) -> GenDesc {
        var desc: [String: JSONValue] = ["kind": .string("string"), "charset": .string(charset.rawValue)]
        if let minLen { desc["minLen"] = .int(Int64(minLen)) }
        if let maxLen { desc["maxLen"] = .int(Int64(maxLen)) }
        return GenDesc(.object(desc))
    }

    public static func alphanumeric(minLen: Int? = nil, maxLen: Int? = nil) -> GenDesc {
        string(charset: .alphanumeric, minLen: minLen, maxLen: maxLen)
    }

    public static func ascii(minLen: Int? = nil, maxLen: Int? = nil) -> GenDesc {
        string(charset: .ascii, minLen: minLen, maxLen: maxLen)
    }

    public static func asciiPrintable(minLen: Int? = nil, maxLen: Int? = nil) -> GenDesc {
        string(charset: .asciiPrintable, minLen: minLen, maxLen: maxLen)
    }

    public static func element<T: Encodable>(_ values: [T]) -> GenDesc {
        precondition(!values.isEmpty, "g.element needs at least one value to draw from")
        return GenDesc(.object(["kind": .string("element"), "values": .array(values.map(constJSON))]))
    }

    public static func oneOf(_ of: GenDesc...) -> GenDesc {
        precondition(!of.isEmpty, "g.oneOf needs at least one generator")
        return GenDesc(.object(["kind": .string("oneOf"), "of": .array(of.map(\.value))]))
    }

    public static func frequency(_ of: (Int, GenDesc)...) -> GenDesc {
        precondition(!of.isEmpty, "g.frequency needs at least one generator")
        let items: [JSONValue] = of.map { weight, gen in
            precondition(weight >= 1, "g.frequency: each weight must be a whole number >= 1")
            return .object(["weight": .int(Int64(weight)), "gen": gen.value])
        }
        return GenDesc(.object(["kind": .string("frequency"), "of": .array(items)]))
    }

    public static func option(_ of: GenDesc) -> GenDesc {
        GenDesc(.object(["kind": .string("option"), "of": of.value]))
    }

    public static func array(_ of: GenDesc, minLen: Int? = nil, maxLen: Int? = nil) -> GenDesc {
        var desc: [String: JSONValue] = ["kind": .string("array"), "of": of.value]
        if let minLen { desc["minLen"] = .int(Int64(minLen)) }
        if let maxLen { desc["maxLen"] = .int(Int64(maxLen)) }
        return GenDesc(.object(desc))
    }

    public static func tuple(_ of: GenDesc...) -> GenDesc {
        precondition(!of.isEmpty, "g.tuple needs at least one generator")
        return GenDesc(.object(["kind": .string("tuple"), "of": .array(of.map(\.value))]))
    }

    /// An object drawn field by field, in author order. Plain literal values become constants.
    public static func object(_ fields: KeyValuePairs<String, GenDesc>, order: [String]? = nil) -> GenDesc {
        var encoded: [String: JSONValue] = [:]
        var keys: [String] = []
        for (key, field) in fields {
            precondition(encoded[key] == nil, "g.object: duplicate field \"\(key)\"")
            encoded[key] = field.value
            keys.append(key)
        }
        precondition(!keys.isEmpty, "g.object needs at least one field")
        let resolved = order ?? keys
        precondition(resolved.count == keys.count, "g.object: order must list every field")
        precondition(Set(resolved) == Set(keys), "g.object: order names an unknown or missing field")
        return GenDesc(.object([
            "kind": .string("object"),
            "fields": .object(encoded),
            "order": .array(resolved.map { .string($0) }),
        ]))
    }
}

/// One choice a test offers for the next step: an exact action, or a named generator.
public enum Choice<Action: Sendable>: Sendable {
    case exact(Action, weight: Int? = nil)
    case generated(name: String, gen: GenDesc, weight: Int? = nil)

    /// Sets the choice's weight (1 or more).
    public func weight(_ weight: Int) -> Choice<Action> {
        switch self {
        case .exact(let action, _): .exact(action, weight: weight)
        case .generated(let name, let gen, _): .generated(name: name, gen: gen, weight: weight)
        }
    }
}

/// A test failure: an assertion, a mismatch with its expected and observed values, or a known bug.
public struct TestFailure: Error, Sendable, Equatable {
    public let failure: FailureWire

    public init(_ failure: FailureWire) {
        self.failure = failure
    }

    public var name: String? {
        failure.name
    }

    public var message: String {
        failure.message
    }

    /// Fails with an assertion named name.
    public static func assert(_ name: String, _ message: String? = nil) -> TestFailure {
        TestFailure(FailureWire(name: name, message: message ?? name))
    }

    /// Fails because observed isn't expected, under the assertion named name.
    public static func mismatch(
        _ name: String, expected: JSONValue, observed: JSONValue, message: String? = nil
    ) -> TestFailure {
        TestFailure(FailureWire(
            name: name, message: message ?? "\(observed) != \(expected)", expected: expected, observed: observed
        ))
    }

    /// Fails because observed isn't expected, with both encoded as JSON.
    public static func mismatch<E: Encodable, O: Encodable>(
        _ name: String, expected: E, observed: O, message: String? = nil
    ) -> TestFailure {
        TestFailure(FailureWire(
            name: name, message: message ?? "\(observed) != \(expected)",
            expected: try? encodeJSON(expected), observed: try? encodeJSON(observed)
        ))
    }

    /// Marks the step as a known bug: the engine skips or stops per --masks. The issue that
    /// tracks it rides along when given.
    public static func knownBug(_ name: String, issue: String? = nil) -> TestFailure {
        TestFailure(FailureWire(name: name, message: "known bug: \(name)", knownBug: true, issue: issue))
    }
}

/// Asserts on a value: try expect(reply, "reply").toEqual(.object(...)).
public struct Expectation<A: Encodable & Equatable> {
    public let actual: A
    public let name: String

    public func toEqual(_ expected: A) throws {
        guard actual != expected else { return }
        throw TestFailure.mismatch(name, expected: expected, observed: actual)
    }
}

public func expect<A: Encodable & Equatable>(_ actual: A, _ name: String) -> Expectation<A> {
    precondition(!name.isEmpty, "expect needs a non-empty name")
    return Expectation(actual: actual, name: name)
}

/// Asserts that cond holds; name is the failure's identity.
public func assert(_ cond: Bool, _ name: String, _ message: String? = nil) throws {
    precondition(!name.isEmpty, "assert needs a non-empty name")
    if !cond {
        throw TestFailure.assert(name, message)
    }
}

/// A test a Swift host serves: it composes named local hosts, offers choices, records sends and
/// service replies, receives each host's reply, and checks invariants.
public protocol TearTest: Sendable {
    associatedtype State: Sendable
    associatedtype Action: Codable & Sendable

    /// How tear lists and opens this test. hosts is filled from hosts().
    func info() -> TestInfo
    /// The local hosts this test composes, by name.
    func hosts() -> [String: AnyTearHost]
    /// The trial's initial state, made once at open.
    func state() -> State
    /// The choices for the next step; synchronous, and read-only.
    func choices(_ w: World<State>) -> [Choice<Action>]
    /// Records the sends, service replies and environment changes that carry action out.
    func act(_ w: inout World<State>, _ action: Action) throws
    /// One call per host reply; may update w.state and assert.
    func reply(_ w: inout World<State>, _ sent: Sent, _ reply: JSONValue) throws
    /// Read-only invariants at quiet after boot and every step.
    func check(_ w: World<State>) throws
}

public extension TearTest where State == Void {
    func state() {}
}

public extension TearTest {
    func act(_ w: inout World<State>, _ action: Action) throws {}

    func reply(_ w: inout World<State>, _ sent: Sent, _ reply: JSONValue) throws {}

    func check(_ w: World<State>) throws {}
}

// MARK: - Erasure

public struct AnyTearTest: @unchecked Sendable {
    public let info: TestInfo
    private let make: @Sendable (OpenRequest) throws -> any TearTrial

    public init<T: TearTest>(_ test: T) {
        var info = test.info()
        info.hosts = test.hosts().keys.sorted()
        self.info = info
        self.make = { request in try GenericTrial(test: test, request: request) }
    }

    func open(_ request: OpenRequest) throws -> any TearTrial {
        try make(request)
    }
}

struct ActOutcome {
    var result: JSONValue
    var commands: [Command]
}

protocol TearTrial: AnyObject {
    var stateJSON: JSONValue? { get }
    func choices(calls: [OpenCall], nowNs: UInt64, step: Int, beginStep: Bool) throws -> [ChoiceWire]
    func act(
        action: JSONValue, calls: [OpenCall], nowNs: UInt64, step: Int, beginStep: Bool
    ) throws -> ActOutcome
    func round(
        actions: [JSONValue], calls: [OpenCall], nowNs: UInt64, step: Int, beginStep: Bool
    ) throws -> [ActOutcome]
    func turn(calls: [OpenCall], nowNs: UInt64, step: Int) throws
    func settle(calls: [OpenCall], nowNs: UInt64, step: Int) throws -> JSONValue
    func reply(calls: [OpenCall], nowNs: UInt64, step: Int) throws
    func check(calls: [OpenCall], nowNs: UInt64, step: Int) throws -> [CollectLabel]
    func takeLabels() -> [CollectLabel]
    func takeEvents() -> [HostEvent]
    func nextTimerNs() -> UInt64?
    func close() throws
}

final class GenericTrial<T: TearTest>: TearTrial, @unchecked Sendable {
    private let test: T
    private var state: T.State
    private let ctx: HostCtx
    private let services: Set<String>
    private var hosts: [(name: String, host: AnyTearHost)] = []
    private var apps: [String: AnyObject] = [:]
    private var snapshots: [String: JSONValue] = [:]
    private var calls: [OpenCall] = []
    private var replies: [(Sent, JSONValue)] = []
    private var now: UInt64
    private let seed: UInt64
    private let bug: String?
    private let recorder = Recorder()
    private var lastCheckLabels: [CollectLabel] = []

    init(test: T, request: OpenRequest) throws {
        self.test = test
        self.state = test.state()
        self.seed = request.seed
        self.bug = request.bug
        self.now = request.nowNs
        self.calls = []
        self.ctx = HostCtx(
            seed: request.seed,
            bug: request.bug,
            services: request.services,
            dataDir: request.dataDir,
            sharedDir: request.sharedDir,
            recordDir: request.recordDir
        )
        var names = Set(request.services.keys)
        if let declared = test.info().services {
            names.formUnion(declared)
        }
        self.services = names
        let declared = test.hosts()
        guard !declared.isEmpty else {
            throw HostError("test \"\(test.info().id)\" has no hosts")
        }
        for name in declared.keys.sorted() {
            hosts.append((name, declared[name]!))
        }
        for (name, host) in hosts {
            apps[name] = try host.open(ctx)
        }
        try settleHosts()
        observeHosts()
        let request = RequestInfo(nowNs: now, step: 0, beginStep: true, calls: [])
        self.lastCheckLabels = try checkOn(request)
    }

    var stateJSON: JSONValue? {
        if T.State.self == Void.self { return nil }
        guard let encodable = state as? any Encodable else { return nil }
        return try? encodeJSON(encodable)
    }

    func choices(
        calls: [OpenCall], nowNs: UInt64, step: Int, beginStep: Bool
    ) throws -> [ChoiceWire] {
        prepare(calls: calls, nowNs: nowNs, step: step, beginStep: beginStep)
        recorder.end()
        let world = makeWorld(step: step)
        let choices = test.choices(world)
        if let defect = recorder.defect { throw HostError(defect, kind: .defect) }
        if let error = recorder.error { throw TestFailure(error) }
        return try choices.map { choice in
            switch choice {
            case .exact(let action, let weight):
                if let weight, weight < 1 {
                    throw TestFailure.assert("choices", "a choice's weight must be at least 1")
                }
                return .exact(action: try encodeJSON(action), weight: weight)
            case .generated(let name, let gen, let weight):
                if let weight, weight < 1 {
                    throw TestFailure.assert("choices", "a choice's weight must be at least 1")
                }
                if name.isEmpty {
                    throw TestFailure.assert("choices", "a generated choice's name must not be empty")
                }
                return .generated(name: name, gen: gen.value, weight: weight)
            }
        }
    }

    func act(
        action: JSONValue, calls: [OpenCall], nowNs: UInt64, step: Int, beginStep: Bool
    ) throws -> ActOutcome {
        prepare(calls: calls, nowNs: nowNs, step: step, beginStep: beginStep)
        let decoded = try decodeJSON(action, as: T.Action.self)
        recorder.begin()
        var world = makeWorld(step: step)
        do {
            try test.act(&world, decoded)
        } catch {
            state = world.state
            recorder.end()
            throw error
        }
        state = world.state
        recorder.end()
        if let defect = recorder.defect { throw HostError(defect, kind: .defect) }
        if let error = recorder.error { throw TestFailure(error) }
        let commands = recorder.commands
        try checkCommandOrder(commands, concurrent: false)
        var replies: [(Sent, JSONValue)] = []
        var wire: [Command] = []
        for item in commands {
            switch item {
            case .send(let host, let action, let id):
                let reply = try performAct(host: host, action: action)
                replies.append((Sent(id: id, step: step, host: host, action: action), reply))
            case .command(let command):
                wire.append(command)
            }
        }
        self.replies.append(contentsOf: replies)
        return ActOutcome(result: replies.count == 1 ? replies[0].1 : .null, commands: wire)
    }

    func round(
        actions: [JSONValue], calls: [OpenCall], nowNs: UInt64, step: Int, beginStep: Bool
    ) throws -> [ActOutcome] {
        prepare(calls: calls, nowNs: nowNs, step: step, beginStep: beginStep)
        var decoded: [T.Action] = []
        for action in actions {
            decoded.append(try decodeJSON(action, as: T.Action.self))
        }
        recorder.begin()
        var world = makeWorld(step: step)
        var ranges: [Range<Int>] = []
        do {
            for action in decoded {
                let start = recorder.commands.count
                try test.act(&world, action)
                ranges.append(start..<recorder.commands.count)
            }
        } catch {
            state = world.state
            recorder.end()
            throw error
        }
        state = world.state
        recorder.end()
        if let defect = recorder.defect { throw HostError(defect, kind: .defect) }
        if let error = recorder.error { throw TestFailure(error) }
        try checkCommandOrder(recorder.commands, concurrent: true)
        var sends: [(host: String, action: JSONValue, id: String, act: Int)] = []
        var wire: [Command] = []
        for (index, item) in recorder.commands.enumerated() {
            switch item {
            case .send(let host, let action, let id):
                let act = ranges.firstIndex(where: { $0.contains(index) }) ?? 0
                sends.append((host, action, id, act))
            case .command(let command):
                wire.append(command)
            }
        }
        var groups: [(host: String, indexes: [Int])] = []
        for (index, send) in sends.enumerated() {
            if let at = groups.firstIndex(where: { $0.host == send.host }) {
                groups[at].indexes.append(index)
            } else {
                groups.append((send.host, [index]))
            }
        }
        var replies: [(id: String, action: JSONValue, host: String, act: Int, reply: JSONValue)] = []
        for group in groups {
            guard let app = apps[group.host] else {
                throw HostError("send names no host \(group.host)")
            }
            let host = hosts.first { $0.name == group.host }!.host
            let raw = try group.indexes.map { try encodeJSON(sends[$0].action) }
            let out: [JSONValue]
            if raw.count > 1 {
                out = try host.round(app, raw, ctx)
            } else {
                out = [try host.act(app, raw[0], ctx)]
            }
            for (index, reply) in zip(group.indexes, out) {
                let send = sends[index]
                replies.append((send.id, send.action, group.host, send.act, reply))
            }
        }
        let order = Dictionary(uniqueKeysWithValues: sends.enumerated().map { ($1.id, $0) })
        replies.sort { (order[$0.id] ?? 0) < (order[$1.id] ?? 0) }
        var counts = Array(repeating: 0, count: actions.count)
        var outcomes = actions.map { _ in ActOutcome(result: .null, commands: []) }
        for reply in replies {
            outcomes[reply.act].result = reply.reply
            counts[reply.act] += 1
        }
        for index in outcomes.indices where counts[index] != 1 {
            outcomes[index].result = .null
        }
        if !outcomes.isEmpty { outcomes[0].commands = wire }
        self.replies.append(contentsOf: replies.map {
            (Sent(id: $0.id, step: step, host: $0.host, action: $0.action), $0.reply)
        })
        return outcomes
    }

    /// Refuses command orders a local host can't keep: a concurrent round can't mix host sends
    /// with service replies or environment changes, and a sequential step can't send after a
    /// service reply or an environment change it returns to tear.
    private func checkCommandOrder(_ recorded: [Recorded], concurrent: Bool) throws {
        let lastSend = recorded.lastIndex { item in
            if case .send = item { return true }
            return false
        }
        guard let lastSend else { return }
        if concurrent {
            let hasCommand = recorded.contains { item in
                if case .send = item { return false }
                return true
            }
            if hasCommand {
                throw HostError(
                    "act: a concurrent step can't mix host sends with service replies or environment changes",
                    kind: .defect
                )
            }
        }
        let firstReply = recorded.firstIndex { item in
            if case .command(.serviceReply) = item { return true }
            return false
        }
        if let firstReply, lastSend > firstReply {
            throw HostError(
                "act: a local-host step can't send to a host after replying to a service; send first, or split the action in two",
                kind: .defect
            )
        }
        let firstEnv = recorded.firstIndex { item in
            if case .command(.env) = item { return true }
            return false
        }
        if let firstEnv, lastSend > firstEnv {
            throw HostError(
                "act: a local-host step can't send to a host after an environment change; send first, or split the action in two",
                kind: .defect
            )
        }
    }

    func turn(calls: [OpenCall], nowNs: UInt64, step: Int) throws {
        prepare(calls: calls, nowNs: nowNs, step: step, beginStep: false)
        recorder.end()
        try settleHosts()
    }

    func settle(calls: [OpenCall], nowNs: UInt64, step: Int) throws -> JSONValue {
        prepare(calls: calls, nowNs: nowNs, step: step, beginStep: false)
        recorder.end()
        try settleHosts()
        observeHosts()
        return snapshot()
    }

    func reply(calls: [OpenCall], nowNs: UInt64, step: Int) throws {
        prepare(calls: calls, nowNs: nowNs, step: step, beginStep: false)
        recorder.end()
        let pending = replies
        replies = []
        try finishReplies(pending, step: step)
    }

    func check(calls: [OpenCall], nowNs: UInt64, step: Int) throws -> [CollectLabel] {
        prepare(calls: calls, nowNs: nowNs, step: step, beginStep: false)
        recorder.end()
        let labels = try checkOn(RequestInfo(nowNs: now, step: step, beginStep: false, calls: calls))
        lastCheckLabels = labels
        return labels
    }

    func takeLabels() -> [CollectLabel] {
        defer { lastCheckLabels = [] }
        return lastCheckLabels
    }

    func takeEvents() -> [HostEvent] {
        recorder.takeEvents()
    }

    func nextTimerNs() -> UInt64? {
        hosts.compactMap { entry -> UInt64? in
            guard let app = apps[entry.name] else { return nil }
            return entry.host.nextTimerNs(app)
        }.min()
    }

    func close() throws {
        for (name, host) in hosts.reversed() {
            if let app = apps.removeValue(forKey: name) {
                try host.close(app, ctx)
            }
        }
    }

    // MARK: - Internals

    private func prepare(calls: [OpenCall], nowNs: UInt64, step: Int, beginStep: Bool) {
        if beginStep {
            recorder.events.removeAll()
            recorder.reportedEvents = 0
        }
        self.calls = calls
        if nowNs > now { now = nowNs }
    }

    private func makeWorld(step: Int) -> World<T.State> {
        World(
            state: state,
            step: step,
            seed: seed,
            bug: bug,
            nowNs: now,
            snapshots: snapshots,
            apps: apps,
            calls: calls,
            recorder: recorder,
            services: services
        )
    }

    private func performAct(host name: String, action: JSONValue) throws -> JSONValue {
        guard let app = apps[name] else {
            throw HostError("send names no host \(name)")
        }
        let host = hosts.first { $0.name == name }!.host
        return try host.act(app, action, ctx)
    }

    private func finishReplies(_ replies: [(Sent, JSONValue)], step: Int) throws {
        for (sent, reply) in replies {
            var world = makeWorld(step: step)
            do {
                try test.reply(&world, sent, reply)
            } catch let failure as TestFailure {
                var wire = failure.failure
                let tag = actionTag(sent.action) ?? sent.host
                if wire.name == nil { wire.name = tag }
                wire.message = "reply to \(sent.host)/\(tag) (sent in step \(sent.step)): \(wire.message)"
                throw TestFailure(wire)
            } catch {
                throw HostError("reply to \(sent.host) (sent in step \(sent.step)): \(error)")
            }
            state = world.state
        }
        if let defect = recorder.defect { throw HostError(defect, kind: .defect) }
        if let error = recorder.error { throw TestFailure(error) }
    }

    private func checkOn(_ request: RequestInfo) throws -> [CollectLabel] {
        let world = makeWorld(step: request.step)
        recorder.beginCheck()
        defer { recorder.end() }
        try test.check(world)
        if let defect = recorder.defect { throw HostError(defect, kind: .defect) }
        if let error = recorder.error { throw TestFailure(error) }
        return recorder.takeCheckLabels()
    }

    private func settleHosts() throws {
        for (name, host) in hosts {
            guard let app = apps[name] else { continue }
            do {
                try host.settle(app, ctx)
            } catch let error as HostError {
                throw HostError(error.message, kind: error.kind == .defect ? .noQuiet : error.kind)
            } catch {
                throw HostError(String(describing: error), kind: .noQuiet)
            }
        }
    }

    private func observeHosts() {
        var next: [String: JSONValue] = [:]
        for (name, host) in hosts {
            guard let app = apps[name] else { continue }
            if let snapshot = host.observe(app, ctx) {
                next[name] = snapshot
            }
        }
        snapshots = next
    }

    private func snapshot() -> JSONValue {
        if hosts.count == 1 {
            return snapshots[hosts[0].name] ?? .null
        }
        return .object(snapshots)
    }
}

struct RequestInfo {
    var nowNs: UInt64
    var step: Int
    var beginStep: Bool
    var calls: [OpenCall]

    init(nowNs: UInt64, step: Int, beginStep: Bool, calls: [OpenCall]) {
        self.nowNs = nowNs
        self.step = step
        self.beginStep = beginStep
        self.calls = calls
    }
}

/// An action's tag: its kind, op or type, or its one key ({"llm": ...} is llm).
func actionTag(_ action: JSONValue) -> String? {
    if case .string(let tag) = action {
        return tag.isEmpty ? nil : tag
    }
    guard case .object(let map) = action else { return nil }
    for key in ["kind", "op", "type"] {
        if case .string(let tag)? = map[key], !tag.isEmpty {
            return tag
        }
    }
    if map.count == 1, let key = map.keys.first, !key.isEmpty {
        return key
    }
    return nil
}
