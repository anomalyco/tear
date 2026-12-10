import Foundation
import XCTest
@testable import TearHost

private enum ParityAction: Codable, Sendable, Equatable {
    case tick
    case arm(until: UInt64)
}

private struct ParityReply: Codable, Sendable, Equatable {
    var tag: String
}

private struct ParitySnap: Encodable, Sendable {
    var nextTimer: UInt64?
}

private final class ParityApp: TearHostApp, @unchecked Sendable {
    typealias Action = ParityAction
    typealias Reply = ParityReply
    typealias Snap = ParitySnap

    private let lock = NSLock()
    private var nextTimer: UInt64?

    init(ctx: HostCtx) {}

    func act(_ action: ParityAction, ctx: HostCtx) throws -> ParityReply {
        lock.lock()
        defer { lock.unlock() }
        switch action {
        case .tick:
            return ParityReply(tag: "tick")
        case .arm(let until):
            nextTimer = until
            return ParityReply(tag: "arm")
        }
    }

    func observe(ctx: HostCtx) -> ParitySnap? {
        lock.lock()
        defer { lock.unlock() }
        return ParitySnap(nextTimer: nextTimer)
    }

    func nextTimerNs() -> UInt64? {
        lock.lock()
        defer { lock.unlock() }
        return nextTimer
    }
}

private struct ParityState: Encodable, Sendable {
    var nextTimer: UInt64?
    var tags: [String] = []
}

private struct ParityTest: TearTest {
    typealias State = ParityState
    typealias Action = ParityAction

    func info() -> TestInfo {
        TestInfo(id: "parity", hosts: ["app"])
    }

    func hosts() -> [String: AnyTearHost] {
        ["app": AnyTearHost(ParityApp.self)]
    }

    func state() -> ParityState {
        ParityState()
    }

    func choices(_ w: World<ParityState>) -> [Choice<ParityAction>] {
        [.exact(.tick)]
    }

    func act(_ w: inout World<ParityState>, _ action: ParityAction) throws {
        if case .arm(let until) = action {
            w.state.nextTimer = until
        }
        w.emit("act", .object([
            "step": .int(Int64(w.step)),
            "nowNs": .uint(w.nowNs),
        ]))
        _ = w.send("app", action)
    }

    func reply(_ w: inout World<ParityState>, _ sent: Sent, _ reply: JSONValue) throws {
        let reply = try decodeJSON(reply, as: ParityReply.self)
        w.state.tags.append(reply.tag)
    }

    func check(_ w: World<ParityState>) throws {
        let app = w.app("app", ParityApp.self)
        try expect(app.nextTimerNs(), "timer-agrees").toEqual(w.state.nextTimer)
    }
}

private final class OutputCollector: @unchecked Sendable {
    private let lock = NSLock()
    private var lines: [String] = []

    func append(_ line: String) {
        lock.lock()
        lines.append(line)
        lock.unlock()
    }

    func snapshot() -> [String] {
        lock.lock()
        defer { lock.unlock() }
        return lines
    }
}

final class DetParityTests: XCTestCase {
    private let t0: UInt64 = 1_767_225_600_000_000_000

    private func runRaw(_ lines: [String]) -> [String] {
        var index = 0
        let collector = OutputCollector()
        serveTestsOn(
            [AnyTearTest(ParityTest())],
            readLine: {
                guard index < lines.count else { return nil }
                defer { index += 1 }
                return lines[index]
            },
            write: { collector.append($0) }
        )
        return collector.snapshot()
    }

    private func decode(_ line: String) throws -> [String: Any] {
        let obj = try JSONSerialization.jsonObject(with: Data(line.utf8))
        return try XCTUnwrap(obj as? [String: Any])
    }

    func testTheSameRequestsProduceByteIdenticalReplies() throws {
        let lines = [
            open(1),
            act(2, #"{"tick":{}}"#, now: t0 + 5_000_000),
            reply(3, now: t0 + 5_000_000),
            act(4, #"{"arm":{"until":\#(t0 + 25_000_000)}}"#, now: t0 + 10_000_000),
            reply(5, now: t0 + 10_000_000),
            turn(6, now: t0 + 15_000_000),
            settle(7, now: t0 + 15_000_000),
            close(8),
        ]
        let raw1 = runRaw(lines)
        let raw2 = runRaw(lines)
        XCTAssertEqual(raw1, raw2, "identical input must produce byte-identical wire output")

        let act = try decode(raw1[3])
        XCTAssertEqual(act["nextTimerNs"] as? String, String(t0 + 25_000_000))
        let events = try XCTUnwrap(act["events"] as? [[String: Any]])
        XCTAssertEqual(
            ((events[0]["data"] as? [String: Any])?["nowNs"] as? NSNumber)?.uint64Value,
            t0 + 10_000_000
        )
        XCTAssertEqual((events[0]["data"] as? [String: Any])?["step"] as? Int, 2)
        let replied = try decode(raw1[4])
        XCTAssertEqual((replied["state"] as? [String: Any])?["tags"] as? [String], ["tick", "arm"])

        let settled = try decode(raw1[6])
        let snapshot = try XCTUnwrap(settled["result"] as? [String: Any])
        XCTAssertEqual((snapshot["nextTimer"] as? NSNumber)?.uint64Value, t0 + 25_000_000)
        XCTAssertEqual(Array(snapshot.keys).sorted(), ["nextTimer"])
    }
}

private func open(_ id: Int) -> String {
    #"{"v":4,"id":\#(id),"op":"open","test":"parity","seed":"1","nowNs":"1","nodes":["app"],"urls":{},"dataDir":"","bug":null,"restart":false}"#
}

private func act(_ id: Int, _ action: String, now: UInt64) -> String {
    return #"{"v":4,"id":\#(id),"op":"act","node":"app","nowNs":"\#(now)","action":\#(action),"schedules":{}}"#
}

private func reply(_ id: Int, now: UInt64) -> String {
    #"{"v":4,"id":\#(id),"op":"reply","node":"app","nowNs":"\#(now)","calls":[]}"#
}

private func turn(_ id: Int, now: UInt64) -> String {
    #"{"v":4,"id":\#(id),"op":"turn","node":"app","nowNs":"\#(now)","timers":true,"schedules":{}}"#
}

private func settle(_ id: Int, now: UInt64) -> String {
    #"{"v":4,"id":\#(id),"op":"settle","node":"app","nowNs":"\#(now)"}"#
}

private func close(_ id: Int) -> String {
    #"{"v":4,"id":\#(id),"op":"close"}"#
}
