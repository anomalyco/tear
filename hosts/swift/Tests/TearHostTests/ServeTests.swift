import Foundation
import XCTest
@testable import TearHost

private final class FrameCollector: @unchecked Sendable {
    private let lock = NSLock()
    private var frames: [String] = []

    func append(_ frame: String) {
        lock.lock()
        defer { lock.unlock() }
        frames.append(frame)
    }

    func all() -> [String] {
        lock.lock()
        defer { lock.unlock() }
        return frames
    }

    func parsed() throws -> [[String: Any]] {
        try all().map { frame in
            XCTAssertTrue(frame.hasSuffix("\n"), "Frame must end with newline: \(frame)")
            let trimmed = String(frame.dropLast())
            XCTAssertFalse(trimmed.contains("\n"), "Frame must be a single line: \(frame)")
            let obj = try JSONSerialization.jsonObject(with: Data(trimmed.utf8))
            guard let dict = obj as? [String: Any] else {
                XCTFail("Expected JSON object frame, got: \(frame)")
                return [:]
            }
            return dict
        }
    }
}

private func runLines(_ tests: [AnyTearTest], _ lines: [String]) throws -> [[String: Any]] {
    var index = 0
    let collector = FrameCollector()
    serveTestsOn(
        tests,
        readLine: {
            guard index < lines.count else { return nil }
            let line = lines[index]
            index += 1
            return line
        },
        write: { frame in
            collector.append(frame)
        }
    )
    return try collector.parsed()
}

private func runLines(_ test: AnyTearTest, _ lines: [String]) throws -> [[String: Any]] {
    try runLines([test], lines)
}

private func runRawLines(_ test: AnyTearTest, _ lines: [String]) -> [String] {
    var index = 0
    let collector = FrameCollector()
    serveTestsOn(
        [test],
        readLine: {
            guard index < lines.count else { return nil }
            let line = lines[index]
            index += 1
            return line
        },
        write: { frame in
            collector.append(frame)
        }
    )
    return collector.all()
}

private let t0: UInt64 = 1_767_225_600_000_000_000

private func describe(_ id: Int = 1) -> String {
    #"{"v":4,"id":\#(id),"op":"describe"}"#
}

private func open(_ id: Int = 1, test: String? = nil, seed: String = "1", bug: String = "null") -> String {
    let testField = test.map { #""test":"\#($0)","# } ?? ""
    return #"{"v":4,"id":\#(id),"op":"open",\#(testField)"seed":"\#(seed)","nowNs":"\#(t0)","nodes":["app"],"urls":{"llm":"http://llm.test"},"dataDir":"/t/app","bug":\#(bug),"restart":false}"#
}

private func act(_ id: Int, _ action: String, calls: Int = 1, now: UInt64 = t0) -> String {
    let schedules = calls > 1 ? "{\"runtime\":{\"replay\":[],\"calls\":\(calls)}}" : "{}"
    return #"{"v":4,"id":\#(id),"op":"act","node":"app","nowNs":"\#(now)","action":\#(action),"schedules":\#(schedules)}"#
}

private func choices(_ id: Int, calls: String = "[]", now: UInt64 = t0) -> String {
    #"{"v":4,"id":\#(id),"op":"choices","nowNs":"\#(now)","calls":\#(calls)}"#
}

private func reply(_ id: Int, calls: String = "[]", now: UInt64 = t0) -> String {
    #"{"v":4,"id":\#(id),"op":"reply","node":"app","nowNs":"\#(now)","calls":\#(calls)}"#
}

private func check(_ id: Int, calls: String = "[]", now: UInt64 = t0) -> String {
    #"{"v":4,"id":\#(id),"op":"check","nowNs":"\#(now)","calls":\#(calls)}"#
}

private func turn(_ id: Int, now: UInt64 = t0) -> String {
    #"{"v":4,"id":\#(id),"op":"turn","node":"app","nowNs":"\#(now)","timers":true,"schedules":{}}"#
}

private func settle(_ id: Int, now: UInt64 = t0) -> String {
    #"{"v":4,"id":\#(id),"op":"settle","node":"app","nowNs":"\#(now)"}"#
}

private func close(_ id: Int) -> String {
    #"{"v":4,"id":\#(id),"op":"close"}"#
}

private func error(_ frame: [String: Any]) -> [String: Any]? {
    frame["error"] as? [String: Any]
}

private func result(_ frame: [String: Any]) -> [String: Any]? {
    frame["result"] as? [String: Any]
}

private func failure(_ frame: [String: Any]) -> [String: Any]? {
    error(frame)?["failure"] as? [String: Any]
}

private final class CounterApp: TearHostApp, @unchecked Sendable {
    typealias Action = CounterAction
    typealias Reply = CounterReply
    typealias Snap = CounterSnap

    private let lock = NSLock()
    private var total = 0
    private var lostAdd: Bool
    var nextTimer: UInt64?

    init(ctx: HostCtx) {
        self.lostAdd = ctx.bug == "lost_add"
    }

    func act(_ action: CounterAction, ctx: HostCtx) throws -> CounterReply {
        lock.lock()
        defer { lock.unlock() }
        switch action {
        case .add(let n):
            let lost = lostAdd && n == 3 ? 1 : 0
            total += n - lost
        case .reset:
            total = 0
        }
        return CounterReply(total: total)
    }

    func observe(ctx: HostCtx) -> CounterSnap? {
        lock.lock()
        defer { lock.unlock() }
        return CounterSnap(total: total)
    }

    func nextTimerNs() -> UInt64? {
        nextTimer
    }
}

private enum CounterAction: Codable, Sendable {
    case add(n: Int)
    case reset
}

private struct CounterReply: Codable, Sendable {
    var total: Int
}

private struct CounterSnap: Encodable, Sendable {
    var total: Int
}

private struct CounterState: Encodable, Sendable {
    var total = 0
    var steps = 0
}

private struct CounterTest: TearTest {
    typealias State = CounterState
    typealias Action = CounterAction

    func info() -> TestInfo {
        TestInfo(
            id: "counter", description: "adds and resets", maxSteps: 12, bug: "lost_add",
            services: [], hosts: ["counter"]
        )
    }

    func hosts() -> [String: AnyTearHost] {
        ["counter": AnyTearHost(CounterApp.self)]
    }

    func state() -> CounterState {
        CounterState()
    }

    func choices(_ w: World<CounterState>) -> [Choice<CounterAction>] {
        w.emit("chosen", .object(["step": .int(Int64(w.step))]))
        if w.app("counter", CounterApp.self).currentTotal() > 0 {
            return []
        }
        return [.exact(.add(n: 2), weight: 3), .exact(.reset)]
    }

    func act(_ w: inout World<CounterState>, _ action: CounterAction) throws {
        switch action {
        case .add(let n):
            w.state.total += n
        case .reset:
            w.state.total = 0
        }
        w.state.steps += 1
        w.emit("act", .object(["step": .int(Int64(w.step)), "total": .int(Int64(w.state.total))]))
        _ = w.send("counter", action)
    }

    func reply(_ w: inout World<CounterState>, _ sent: Sent, _ reply: JSONValue) throws {
        let reply = try decodeJSON(reply, as: CounterReply.self)
        try expect(reply.total, "total-agrees").toEqual(w.state.total)
        w.emit("reply", .object(["step": .int(Int64(sent.step))]))
    }

    func check(_ w: World<CounterState>) throws {
        try expect(w.app("counter", CounterApp.self).currentTotal(), "state-agrees")
            .toEqual(w.state.total)
    }
}

private extension CounterApp {
    func currentTotal() -> Int {
        lock.lock()
        defer { lock.unlock() }
        return total
    }
}

final class ServeTests: XCTestCase {
    func testChannelDescriptorsAreTwoNumbers() {
        XCTAssertEqual(channelFDs("3,4")?.read, 3)
        XCTAssertEqual(channelFDs(" 0 , 4 ")?.write, 4)
        for bad in [nil, "", "3", "3,", "a,4", "-1,4", "3,4,5"] {
            XCTAssertNil(channelFDs(bad), "\(String(describing: bad))")
        }
    }

    func testDescribeListsTheTestsAndTheirHosts() throws {
        let frames = try runLines(AnyTearTest(CounterTest()), [describe()])
        XCTAssertEqual(frames.count, 1)
        let tests = try XCTUnwrap(result(frames[0])?["tests"] as? [[String: Any]])
        XCTAssertEqual(tests[0]["id"] as? String, "counter")
        XCTAssertEqual(tests[0]["hosts"] as? [String], ["counter"])
        XCTAssertEqual(tests[0]["services"] as? [String], [])
        XCTAssertEqual(tests[0]["maxSteps"] as? Int, 12)
        XCTAssertNil(tests[0]["concurrency"])
    }

    func testOpenMakesStateWithoutDefault() throws {
        let frames = try runLines(AnyTearTest(CounterTest()), [open(1, test: "counter")])
        XCTAssertEqual(frames[0]["ok"] as? Bool, true)
        XCTAssertEqual((frames[0]["state"] as? [String: Any])?["total"] as? Int, 0)
        XCTAssertEqual((frames[0]["state"] as? [String: Any])?["steps"] as? Int, 0)
    }

    func testActSendsAndTheReplyRunsBeforeTheCheck() throws {
        let frames = try runLines(AnyTearTest(CounterTest()), [
            open(1, test: "counter"),
            act(2, #"{"add":{"n":2}}"#),
            reply(3),
            check(4),
        ])
        XCTAssertEqual(result(frames[1])?["total"] as? Int, 2)
        XCTAssertEqual((frames[1]["state"] as? [String: Any])?["total"] as? Int, 2)
        let events = try XCTUnwrap(frames[1]["events"] as? [[String: Any]])
        XCTAssertEqual(events.map { $0["name"] as? String }, ["act"])
        let replied = try XCTUnwrap(frames[2]["events"] as? [[String: Any]])
        XCTAssertEqual(replied.map { $0["name"] as? String }, ["reply"])
        XCTAssertEqual((frames[2]["state"] as? [String: Any])?["total"] as? Int, 2)
        XCTAssertEqual(frames[3]["ok"] as? Bool, true)
    }

    func testAReplyFailureNamesTheSendAndStep() throws {
        let test = AnyTearTest(FailingReplyTest())
        let frames = try runLines(test, [
            open(1, test: "failing-reply"),
            act(2, #"{"kind":"send"}"#),
            reply(3),
        ])
        XCTAssertEqual(error(frames[2])?["kind"] as? String, "assert")
        XCTAssertEqual(failure(frames[2])?["name"] as? String, "echo")
        XCTAssertEqual(
            failure(frames[2])?["message"] as? String,
            "reply to app/send (sent in step 1): 2 != 1"
        )
    }

    func testActRepliesCarryTheCommandsTearPerforms() throws {
        let frames = try runLines(AnyTearTest(CommandsTest()), [
            open(1, test: "commands"),
            act(2, #"{"llm":{"call":"llm#1","part":{"kind":"end"}}}"#),
            act(3, #"{"env":{"kind":"hold","link":"client>edge"}}"#),
        ])
        let service = try XCTUnwrap(frames[1]["commands"] as? [[String: Any]])
        XCTAssertEqual((service[0]["serviceReply"] as? [String: Any])?["call"] as? String, "llm#1")
        let env = try XCTUnwrap(frames[2]["commands"] as? [[String: Any]])
        XCTAssertEqual((env[0]["env"] as? [String: Any])?["kind"] as? String, "hold")
    }

    func testRoundsRunTheHostsRound() throws {
        let frames = try runLines(AnyTearTest(RoundTest()), [
            open(1, test: "round"),
            act(2, #"{"tag":1}"#, calls: 2),
            act(3, #"{"tag":2}"#),
            reply(4),
            check(5),
        ])
        XCTAssertEqual(frames.count, 5)
        XCTAssertEqual(result(frames[1])?["tag"] as? Int, 1)
        XCTAssertEqual(result(frames[2])?["tag"] as? Int, 2)
        XCTAssertEqual((frames[3]["state"] as? [String: Any])?["tags"] as? [Int], [1, 2])
        XCTAssertEqual(frames[4]["ok"] as? Bool, true)
    }

    func testOneTestComposesNamedHosts() throws {
        let frames = try runLines(AnyTearTest(PairTest()), [
            open(1, test: "pair"),
            act(2, #"{"left":3}"#),
            act(3, #"{"right":"hi"}"#),
            reply(4),
            settle(5),
            check(6),
        ])
        XCTAssertEqual(frames[1]["result"] as? Int, 3)
        XCTAssertEqual(frames[2]["result"] as? String, "hi")
        XCTAssertEqual((result(frames[4])?["left"] as? Int), 3)
        XCTAssertEqual((result(frames[4])?["right"] as? String), "hi")
        XCTAssertEqual(frames[5]["ok"] as? Bool, true)
    }

    func testChoicesReadTheAppAndTheStep() throws {
        let frames = try runLines(AnyTearTest(CounterTest()), [
            open(1, test: "counter"),
            choices(2),
        ])
        let offered = try XCTUnwrap(result(frames[1])?["choices"] as? [[String: Any]])
        XCTAssertEqual(offered.count, 2)
        XCTAssertEqual(offered[0]["weight"] as? Int, 3)
        XCTAssertEqual((offered[0]["action"] as? [String: Any])?["add"] != nil, true)
        let events = try XCTUnwrap(frames[1]["events"] as? [[String: Any]])
        XCTAssertEqual((events[0]["data"] as? [String: Any])?["step"] as? Int, 1)
    }

    func testAFailingCheckCarriesItsAssertion() throws {
        let frames = try runLines(AnyTearTest(DriftTest()), [
            open(1, test: "drift"),
            act(2, #"{"kind":"go"}"#),
            reply(3),
            check(4),
        ])
        XCTAssertEqual(error(frames[3])?["kind"] as? String, "assert")
        XCTAssertEqual(failure(frames[3])?["name"] as? String, "count-agrees")
        XCTAssertEqual(failure(frames[3])?["expected"] as? Int, 0)
        XCTAssertEqual(failure(frames[3])?["observed"] as? Int, 1)
    }

    func testTurnSettleAndClose() throws {
        let frames = try runLines(AnyTearTest(CounterTest()), [
            open(1, test: "counter"),
            act(2, #"{"add":{"n":1}}"#),
            reply(3),
            turn(4),
            settle(5),
            close(6),
        ])
        XCTAssertEqual(frames[3]["ok"] as? Bool, true)
        XCTAssertEqual(result(frames[4])?["total"] as? Int, 1)
        XCTAssertEqual(frames[5]["ok"] as? Bool, true)
    }

    func testAStateFreeTestSendsNoState() throws {
        let frames = try runLines(AnyTearTest(PlainTest()), [
            open(1, test: "plain"),
            act(2, #"{"op":"one"}"#),
        ])
        XCTAssertNil(frames[0]["state"])
        XCTAssertNil(frames[1]["state"])
    }

    func testALocalActRefusesSendingAfterAServiceReplyOrEnvChange() throws {
        let frames = try runLines(AnyTearTest(OrderTest()), [
            open(1, test: "order"),
            act(2, #"{"kind":"service-then-send"}"#),
            act(3, #"{"kind":"env-then-send"}"#),
            act(4, #"{"kind":"send-then-service"}"#),
            settle(5),
            close(6),
        ])
        XCTAssertEqual(frames.count, 6)
        XCTAssertEqual(error(frames[1])?["kind"] as? String, "defect")
        XCTAssertEqual(
            error(frames[1])?["message"] as? String,
            "act: a local-host step can't send to a host after replying to a service; send first, or split the action in two"
        )
        XCTAssertEqual(error(frames[2])?["kind"] as? String, "defect")
        XCTAssertEqual(
            error(frames[2])?["message"] as? String,
            "act: a local-host step can't send to a host after an environment change; send first, or split the action in two"
        )
        XCTAssertEqual(frames[3]["ok"] as? Bool, true)
        let commands = try XCTUnwrap(frames[3]["commands"] as? [[String: Any]])
        XCTAssertEqual(
            (commands[0]["serviceReply"] as? [String: Any])?["call"] as? String,
            "llm#1"
        )
        XCTAssertEqual(result(frames[4])?["count"] as? Int, 1)
    }

    func testAConcurrentRoundRefusesMixingHostSendsWithServiceOrEnvCommands() throws {
        let frames = try runLines(AnyTearTest(OrderTest()), [
            open(1, test: "order"),
            act(2, #"{"llm":{"call":"llm#1","part":{"kind":"end"}}}"#, calls: 2),
            act(3, #"{"tag":1}"#),
            settle(4),
            act(5, #"{"env":{"kind":"advance","by":{"ms":10}}}"#, calls: 2),
            act(6, #"{"tag":1}"#),
            settle(7),
            close(8),
        ])
        XCTAssertEqual(frames.count, 8)
        for index in 1...2 {
            XCTAssertEqual(error(frames[index])?["kind"] as? String, "defect")
            XCTAssertEqual(
                error(frames[index])?["message"] as? String,
                "act: a concurrent step can't mix host sends with service replies or environment changes"
            )
        }
        XCTAssertEqual(result(frames[3])?["count"] as? Int, 0)
        for index in 4...5 {
            XCTAssertEqual(error(frames[index])?["kind"] as? String, "defect")
            XCTAssertEqual(
                error(frames[index])?["message"] as? String,
                "act: a concurrent step can't mix host sends with service replies or environment changes"
            )
        }
        XCTAssertEqual(result(frames[6])?["count"] as? Int, 0)
    }

    func testSendIDsAreUniqueAcrossSteps() throws {
        let frames = try runLines(AnyTearTest(SendIdTest()), [
            open(1, test: "send-ids"),
            act(2, #"{"op":"first"}"#),
            reply(3),
            act(4, #"{"op":"second"}"#),
            reply(5),
        ])
        func sentId(_ frame: [String: Any]) throws -> String? {
            let events = try XCTUnwrap(frame["events"] as? [[String: Any]])
            let data = events.first?["data"] as? [String: Any]
            return data?["id"] as? String
        }
        XCTAssertEqual(try sentId(frames[2]), "app#1")
        XCTAssertEqual(try sentId(frames[4]), "app#2")
    }
}

private final class NullApp: TearHostApp, @unchecked Sendable {
    typealias Action = JSONValue
    typealias Reply = JSONValue
    typealias Snap = JSONValue

    init(ctx: HostCtx) {}

    func act(_ action: JSONValue, ctx: HostCtx) throws -> JSONValue {
        .null
    }
}

private struct CommandsTest: TearTest {
    typealias State = Void
    typealias Action = JSONValue

    func info() -> TestInfo {
        TestInfo(id: "commands", services: ["llm"], hosts: ["app"])
    }

    func hosts() -> [String: AnyTearHost] {
        ["app": AnyTearHost(NullApp.self)]
    }

    func choices(_ w: World<Void>) -> [Choice<JSONValue>] {
        []
    }

    func act(_ w: inout World<Void>, _ action: JSONValue) throws {
        if case .object(let map) = action, let llm = map["llm"], case .object(let call) = llm {
            w.replyService("llm", call["call"]?.stringValue ?? "", call["part"] ?? .null)
        } else if case .object(let map) = action, case .object(let env)? = map["env"],
                  let kind = env["kind"]?.stringValue {
            switch kind {
            case "hold": w.env.hold(env["link"]?.stringValue ?? "")
            default: break
            }
        }
    }
}

private final class OrderApp: TearHostApp, @unchecked Sendable {
    typealias Action = JSONValue
    typealias Reply = JSONValue
    typealias Snap = JSONValue

    private let lock = NSLock()
    private var count = 0

    init(ctx: HostCtx) {}

    func act(_ action: JSONValue, ctx: HostCtx) throws -> JSONValue {
        lock.lock()
        defer { lock.unlock() }
        count += 1
        return .int(Int64(count))
    }

    func observe(ctx: HostCtx) -> JSONValue? {
        lock.lock()
        defer { lock.unlock() }
        return .object(["count": .int(Int64(count))])
    }
}

private struct OrderTest: TearTest {
    typealias State = Void
    typealias Action = JSONValue

    func info() -> TestInfo {
        TestInfo(id: "order", services: ["llm"], hosts: ["app"], concurrency: 2)
    }

    func hosts() -> [String: AnyTearHost] {
        ["app": AnyTearHost(OrderApp.self)]
    }

    func choices(_ w: World<Void>) -> [Choice<JSONValue>] {
        []
    }

    func act(_ w: inout World<Void>, _ action: JSONValue) throws {
        guard case .object(let map) = action else { return }
        if let llm = map["llm"], case .object(let call) = llm {
            w.replyService("llm", call["call"]?.stringValue ?? "", call["part"] ?? .null)
            return
        }
        if map["env"] != nil {
            w.env.advance(10)
            return
        }
        switch map["kind"]?.stringValue {
        case "service-then-send":
            w.replyService("llm", "llm#1", .object(["kind": .string("end")]))
            _ = w.send("app", JSONValue.object(["tag": .int(1)]))
        case "env-then-send":
            w.env.advance(10)
            _ = w.send("app", JSONValue.object(["tag": .int(1)]))
        case "send-then-service":
            _ = w.send("app", JSONValue.object(["tag": .int(1)]))
            w.replyService("llm", "llm#1", .object(["kind": .string("end")]))
        default:
            _ = w.send("app", action)
        }
    }
}

private struct FailingReplyTest: TearTest {
    typealias State = Void
    typealias Action = JSONValue

    func info() -> TestInfo {
        TestInfo(id: "failing-reply", hosts: ["app"])
    }

    func hosts() -> [String: AnyTearHost] {
        ["app": AnyTearHost(NullApp.self)]
    }

    func choices(_ w: World<Void>) -> [Choice<JSONValue>] {
        []
    }

    func act(_ w: inout World<Void>, _ action: JSONValue) throws {
        _ = w.send("app", action)
    }

    func reply(_ w: inout World<Void>, _ sent: Sent, _ reply: JSONValue) throws {
        throw TestFailure.mismatch("echo", expected: 1, observed: 2)
    }
}

private struct SendIdTest: TearTest {
    typealias State = Void
    typealias Action = JSONValue

    func info() -> TestInfo {
        TestInfo(id: "send-ids", hosts: ["app"])
    }

    func hosts() -> [String: AnyTearHost] {
        ["app": AnyTearHost(NullApp.self)]
    }

    func choices(_ w: World<Void>) -> [Choice<JSONValue>] {
        []
    }

    func act(_ w: inout World<Void>, _ action: JSONValue) throws {
        _ = w.send("app", action)
    }

    func reply(_ w: inout World<Void>, _ sent: Sent, _ reply: JSONValue) throws {
        w.emit("sent", .object(["id": .string(sent.id)]))
    }
}

private struct DriftTest: TearTest {
    typealias State = Void
    typealias Action = JSONValue

    func info() -> TestInfo {
        TestInfo(id: "drift", hosts: ["app"])
    }

    func hosts() -> [String: AnyTearHost] {
        ["app": AnyTearHost(NullApp.self)]
    }

    func choices(_ w: World<Void>) -> [Choice<JSONValue>] {
        []
    }

    func act(_ w: inout World<Void>, _ action: JSONValue) throws {
        _ = w.send("app", action)
    }

    func check(_ w: World<Void>) throws {
        if w.step == 0 { return }
        throw TestFailure.mismatch("count-agrees", expected: 0, observed: 1)
    }
}

private struct PlainAction: Codable, Sendable {
    var op: String
}

private struct PlainReply: Encodable, Sendable {
    var value: String
}

private final class PlainApp: TearHostApp, @unchecked Sendable {
    typealias Action = PlainAction
    typealias Reply = PlainReply
    typealias Snap = JSONValue

    init(ctx: HostCtx) {}

    func act(_ action: PlainAction, ctx: HostCtx) throws -> PlainReply {
        PlainReply(value: action.op)
    }
}

private struct PlainTest: TearTest {
    typealias State = Void
    typealias Action = PlainAction

    func info() -> TestInfo {
        TestInfo(id: "plain", hosts: ["app"])
    }

    func hosts() -> [String: AnyTearHost] {
        ["app": AnyTearHost(PlainApp.self)]
    }

    func choices(_ w: World<Void>) -> [Choice<PlainAction>] {
        [.exact(PlainAction(op: "one"))]
    }

    func act(_ w: inout World<Void>, _ action: PlainAction) throws {
        _ = w.send("app", action)
    }
}

private struct RoundAction: Codable, Sendable {
    var tag: Int
}

private struct RoundReply: Codable, Sendable {
    var tag: Int
}

private final class RoundApp: TearHostApp, @unchecked Sendable {
    typealias Action = RoundAction
    typealias Reply = RoundReply
    typealias Snap = JSONValue

    init(ctx: HostCtx) {}

    func act(_ action: RoundAction, ctx: HostCtx) throws -> RoundReply {
        throw HostError("acts arrive in a round")
    }

    func round(_ actions: [RoundAction], ctx: HostCtx) throws -> [RoundReply] {
        actions.map { RoundReply(tag: $0.tag) }
    }
}

private struct RoundState: Encodable, Sendable {
    var tags: [Int] = []
}

private struct RoundTest: TearTest {
    typealias State = RoundState
    typealias Action = RoundAction

    func info() -> TestInfo {
        TestInfo(id: "round", hosts: ["round"], concurrency: 2)
    }

    func hosts() -> [String: AnyTearHost] {
        ["round": AnyTearHost(RoundApp.self)]
    }

    func state() -> RoundState {
        RoundState()
    }

    func choices(_ w: World<RoundState>) -> [Choice<RoundAction>] {
        []
    }

    func act(_ w: inout World<RoundState>, _ action: RoundAction) throws {
        _ = w.send("round", action)
    }

    func reply(_ w: inout World<RoundState>, _ sent: Sent, _ reply: JSONValue) throws {
        let reply = try decodeJSON(reply, as: RoundReply.self)
        w.state.tags.append(reply.tag)
    }
}

private final class LeftApp: TearHostApp, @unchecked Sendable {
    typealias Action = Int
    typealias Reply = Int
    typealias Snap = Int

    private let lock = NSLock()
    private var value = 0

    init(ctx: HostCtx) {}

    func act(_ action: Int, ctx: HostCtx) throws -> Int {
        lock.lock()
        defer { lock.unlock() }
        value += action
        return value
    }

    func observe(ctx: HostCtx) -> Int? {
        lock.lock()
        defer { lock.unlock() }
        return value
    }
}

private final class RightApp: TearHostApp, @unchecked Sendable {
    typealias Action = String
    typealias Reply = String
    typealias Snap = String

    private let lock = NSLock()
    private var value = ""

    init(ctx: HostCtx) {}

    func act(_ action: String, ctx: HostCtx) throws -> String {
        lock.lock()
        defer { lock.unlock() }
        value += action
        return value
    }

    func observe(ctx: HostCtx) -> String? {
        lock.lock()
        defer { lock.unlock() }
        return value
    }
}

private struct PairState: Encodable, Sendable {
    var left = 0
    var right = ""
}

private struct PairTest: TearTest {
    typealias State = PairState
    typealias Action = JSONValue

    func info() -> TestInfo {
        TestInfo(id: "pair", hosts: ["left", "right"])
    }

    func hosts() -> [String: AnyTearHost] {
        ["left": AnyTearHost(LeftApp.self), "right": AnyTearHost(RightApp.self)]
    }

    func state() -> PairState {
        PairState()
    }

    func choices(_ w: World<PairState>) -> [Choice<JSONValue>] {
        []
    }

    func act(_ w: inout World<PairState>, _ action: JSONValue) throws {
        if case .object(let map) = action, case .int(let n)? = map["left"] {
            w.state.left += Int(n)
            _ = w.send("left", Int(n))
        } else if case .object(let map) = action, case .string(let text)? = map["right"] {
            w.state.right += text
            _ = w.send("right", text)
        }
    }

    func reply(_ w: inout World<PairState>, _ sent: Sent, _ reply: JSONValue) throws {
        switch sent.host {
        case "left":
            try expect(try decodeJSON(reply, as: Int.self), "left-reply").toEqual(w.state.left)
        case "right":
            try expect(try decodeJSON(reply, as: String.self), "right-reply").toEqual(w.state.right)
        default:
            XCTFail("unexpected host \(sent.host)")
        }
    }

    func check(_ w: World<PairState>) throws {
        try expect(w.app("left", LeftApp.self).current(), "left-app").toEqual(w.state.left)
        try expect(w.app("right", RightApp.self).current(), "right-app").toEqual(w.state.right)
    }
}

private extension LeftApp {
    func current() -> Int {
        lock.lock()
        defer { lock.unlock() }
        return value
    }
}

private extension RightApp {
    func current() -> String {
        lock.lock()
        defer { lock.unlock() }
        return value
    }
}

private struct CollectTest: TearTest {
    typealias State = Void
    typealias Action = JSONValue

    func info() -> TestInfo {
        TestInfo(id: "collect", hosts: ["app"])
    }

    func hosts() -> [String: AnyTearHost] {
        ["app": AnyTearHost(NullApp.self)]
    }

    func choices(_ w: World<Void>) -> [Choice<JSONValue>] {
        []
    }

    func act(_ w: inout World<Void>, _ action: JSONValue) throws {
        _ = w.send("app", action)
    }

    func check(_ w: World<Void>) throws {
        if w.step == 0 {
            w.collect("boot")
            w.collect("boot")
            w.collect("phase-b", category: "phase")
        } else {
            w.collect("after-step")
            w.collect("after-step")
        }
    }
}

private struct CollectOutsideTest: TearTest {
    typealias State = Void
    typealias Action = JSONValue
    let hook: String

    func info() -> TestInfo {
        TestInfo(id: "collect-outside", hosts: ["app"])
    }

    func hosts() -> [String: AnyTearHost] {
        ["app": AnyTearHost(NullApp.self)]
    }

    func choices(_ w: World<Void>) -> [Choice<JSONValue>] {
        if hook == "choices" { w.collect("bad") }
        return []
    }

    func act(_ w: inout World<Void>, _ action: JSONValue) throws {
        if hook == "act" { w.collect("bad") }
        _ = w.send("app", action)
    }

    func reply(_ w: inout World<Void>, _ sent: Sent, _ reply: JSONValue) throws {
        if hook == "reply" { w.collect("bad") }
    }
}

private struct CollectCheckTest: TearTest {
    typealias State = Void
    typealias Action = JSONValue
    let mode: String

    func info() -> TestInfo {
        TestInfo(id: "collect-check", hosts: ["app"])
    }

    func hosts() -> [String: AnyTearHost] {
        ["app": AnyTearHost(NullApp.self)]
    }

    func choices(_ w: World<Void>) -> [Choice<JSONValue>] {
        []
    }

    func check(_ w: World<Void>) throws {
        switch mode {
        case "invalid-tag":
            w.collect("")
        case "long-tag":
            w.collect(String(repeating: "x", count: 1025))
        case "invalid-category":
            w.collect("ok", category: "")
        case "long-category":
            w.collect("ok", category: String(repeating: "c", count: 257))
        case "too-many":
            for index in 0..<65 { w.collect("label-\(index)") }
        case "dedup":
            w.collect("same")
            w.collect("same")
            w.collect("same", category: "phase")
        default:
            break
        }
    }
}

final class CollectTests: XCTestCase {
    func testCollectLabelsAppearOnOpenAndCheckReplies() throws {
        let frames = try runLines(AnyTearTest(CollectTest()), [
            open(1, test: "collect"),
            act(2, #"{"op":"one"}"#),
            reply(3),
            check(4),
            check(5),
        ])
        let boot = try XCTUnwrap(frames[0]["labels"] as? [[String: Any]])
        XCTAssertEqual(boot.count, 2, "boot labels are deduplicated and in first-call order")
        XCTAssertEqual(boot[0]["tag"] as? String, "boot")
        XCTAssertNil(boot[0]["category"])
        XCTAssertEqual(boot[1]["tag"] as? String, "phase-b")
        XCTAssertEqual(boot[1]["category"] as? String, "phase")
        XCTAssertTrue(try XCTUnwrap(frames[0]["events"] as? [[String: Any]]).isEmpty)

        let step = try XCTUnwrap(frames[3]["labels"] as? [[String: Any]])
        XCTAssertEqual(step.count, 1)
        XCTAssertEqual(step[0]["tag"] as? String, "after-step")
        XCTAssertNil(step[0]["category"])
        let again = try XCTUnwrap(frames[4]["labels"] as? [[String: Any]])
        XCTAssertEqual(again.count, 1)
        XCTAssertEqual(again[0]["tag"] as? String, "after-step")
    }

    func testRepliesOmitLabelsWhenUnusedAndStayByteIdentical() throws {
        let raw = runRawLines(AnyTearTest(CounterTest()), [
            open(1, test: "counter"),
            act(2, #"{"add":{"n":2}}"#),
            reply(3),
            check(4),
        ])
        XCTAssertEqual(raw.count, 4)
        for frame in raw {
            XCTAssertFalse(frame.contains(#""labels""#), "no labels field when no labels: \(frame)")
        }
        let frames = try raw.map { frame -> [String: Any] in
            let trimmed = String(frame.dropLast())
            return try XCTUnwrap(
                try JSONSerialization.jsonObject(with: Data(trimmed.utf8)) as? [String: Any]
            )
        }
        XCTAssertNil(frames[0]["labels"])
        XCTAssertNil(frames[3]["labels"])
    }

    func testCollectOutsideCheckFailsAsDefect() throws {
        for hook in ["choices", "act", "reply"] {
            let lines: [String]
            let failureIndex: Int
            switch hook {
            case "choices":
                lines = [open(1, test: "collect-outside"), choices(2)]
                failureIndex = 1
            case "act":
                lines = [open(1, test: "collect-outside"), act(2, #"{"op":"one"}"#)]
                failureIndex = 1
            default:
                lines = [
                    open(1, test: "collect-outside"),
                    act(2, #"{"op":"one"}"#),
                    reply(3),
                ]
                failureIndex = 2
            }
            let frames = try runLines(AnyTearTest(CollectOutsideTest(hook: hook)), lines)
            XCTAssertEqual(frames[failureIndex]["ok"] as? Bool, false, hook)
            XCTAssertEqual(error(frames[failureIndex])?["kind"] as? String, "defect", hook)
            XCTAssertEqual(
                error(frames[failureIndex])?["message"] as? String,
                "collect is only available in check",
                hook
            )
        }
    }

    func testCollectValidatesTagsCategoriesAndTheLabelCap() throws {
        let cases: [(String, String)] = [
            ("invalid-tag", "collect: tag must be a non-empty string up to 1024 bytes"),
            ("long-tag", "collect: tag must be a non-empty string up to 1024 bytes"),
            ("invalid-category", "collect: category must be a non-empty string up to 256 bytes"),
            ("long-category", "collect: category must be a non-empty string up to 256 bytes"),
            ("too-many", "collect: more than 64 labels in one check"),
        ]
        for (mode, message) in cases {
            let frames = try runLines(AnyTearTest(CollectCheckTest(mode: mode)), [
                open(1, test: "collect-check"),
            ])
            XCTAssertEqual(frames[0]["ok"] as? Bool, false, mode)
            XCTAssertEqual(error(frames[0])?["kind"] as? String, "defect", mode)
            XCTAssertEqual(error(frames[0])?["message"] as? String, message, mode)
        }
        let dedup = try runLines(AnyTearTest(CollectCheckTest(mode: "dedup")), [
            open(1, test: "collect-check"),
        ])
        let labels = try XCTUnwrap(dedup[0]["labels"] as? [[String: Any]])
        XCTAssertEqual(labels.count, 2)
        XCTAssertEqual(labels[0]["tag"] as? String, "same")
        XCTAssertNil(labels[0]["category"])
        XCTAssertEqual(labels[1]["tag"] as? String, "same")
        XCTAssertEqual(labels[1]["category"] as? String, "phase")
    }
}

final class TestApiTests: XCTestCase {
    func testExpectAndAssertTakeActualThenName() throws {
        try expect(3, "same").toEqual(3)
        do {
            try expect(3, "same").toEqual(4)
            XCTFail("expect must fail")
        } catch let failure as TestFailure {
            XCTAssertEqual(failure.name, "same")
            XCTAssertEqual(failure.failure.expected, .int(4))
            XCTAssertEqual(failure.failure.observed, .int(3))
        }
        try assert(true, "holds")
        XCTAssertThrowsError(try assert(false, "holds", "it did not hold")) { error in
            XCTAssertEqual((error as? TestFailure)?.name, "holds")
        }
    }

    func testGenDescriptionsMatchTheTypeScriptBuilders() throws {
        let encoded = try encodeJSON(g.object(["op": "note", "tag": g.alphanumeric()]))
        guard case .object(let object) = encoded, case .object(let fields)? = object["fields"] else {
            return XCTFail("not an object generator")
        }
        XCTAssertEqual(object["kind"], .string("object"))
        guard case .object(let tag)? = fields["tag"] else {
            return XCTFail("tag isn't an object generator")
        }
        XCTAssertEqual(tag["charset"], .string("alphanumeric"))
    }
}

private extension JSONValue {
    var stringValue: String? {
        if case .string(let value) = self { return value }
        return nil
    }
}
