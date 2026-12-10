import Foundation
import XCTest
@testable import TearHost

private struct Wide: Codable, Sendable, Equatable {
    var i: Int64
    var u: UInt64
}

private final class WideApp: TearHostApp, @unchecked Sendable {
    typealias Action = Wide
    typealias Reply = Wide
    typealias Snap = JSONValue

    init(ctx: HostCtx) {}

    func act(_ action: Wide, ctx: HostCtx) throws -> Wide {
        action
    }
}

private struct WideTest: TearTest {
    typealias State = Void
    typealias Action = Wide

    func info() -> TestInfo {
        TestInfo(id: "wide", hosts: ["app"])
    }

    func hosts() -> [String: AnyTearHost] {
        ["app": AnyTearHost(WideApp.self)]
    }

    func choices(_ w: World<Void>) -> [Choice<Wide>] {
        []
    }

    func act(_ w: inout World<Void>, _ action: Wide) throws {
        _ = w.send("app", action)
    }
}

private final class Frames: @unchecked Sendable {
    private let lock = NSLock()
    private var frames: [String] = []

    func append(_ frame: String) {
        lock.lock()
        defer { lock.unlock() }
        frames.append(frame)
    }

    var all: [String] {
        lock.lock()
        defer { lock.unlock() }
        return frames
    }
}

/// 64-bit integers in actions, replies and events keep every digit (S2-05).
final class JSONIntegerTests: XCTestCase {
    private let wide: [(Int64, UInt64)] = [
        (Int64.max, UInt64.max),
        (Int64.min, 9_007_199_254_740_993),
        (-9_007_199_254_740_993, UInt64(Int64.max) + 1),
    ]

    func testJSONValueKeepsSixtyFourBitIntegers() throws {
        for (i, u) in wide {
            let text = #"{"i":\#(i),"u":\#(u)}"#
            let value = try JSONDecoder().decode(JSONValue.self, from: Data(text.utf8))
            let data = try makeJSONEncoder().encode(value)
            XCTAssertEqual(try JSONDecoder().decode(Wide.self, from: data), Wide(i: i, u: u))
        }
        XCTAssertEqual(JSONValue.int(5), JSONValue.number(5))
        XCTAssertEqual(JSONValue.uint(5), JSONValue.int(5))
        XCTAssertNotEqual(JSONValue.int(-1), JSONValue.uint(UInt64.max))
        XCTAssertEqual(try JSONDecoder().decode(JSONValue.self, from: Data("2.5".utf8)), .number(2.5))
    }

    func testActsAndRepliesKeepSixtyFourBitIntegers() throws {
        let t0: UInt64 = 1_767_225_600_000_000_000
        var lines = [
            #"{"v":4,"id":1,"op":"open","test":"wide","seed":"1","nowNs":"\#(t0)","nodes":["app"],"urls":{},"dataDir":"","bug":null,"restart":false}"#,
        ]
        for (n, (i, u)) in wide.enumerated() {
            lines.append(#"{"v":4,"id":\#(n + 2),"op":"act","node":"app","nowNs":"\#(t0)","action":{"i":\#(i),"u":\#(u)},"schedules":{}}"#)
        }
        var index = 0
        let frames = Frames()
        serveTestsOn(
            [AnyTearTest(WideTest())],
            readLine: {
                guard index < lines.count else { return nil }
                defer { index += 1 }
                return lines[index]
            },
            write: { frames.append($0) }
        )
        let replies = frames.all
        XCTAssertEqual(replies.count, 1 + wide.count, "\(replies)")
        for (n, (i, u)) in wide.enumerated() where n + 1 < replies.count {
            let reply = replies[n + 1]
            XCTAssertTrue(reply.contains(#""i":\#(i)"#), reply)
            XCTAssertTrue(reply.contains(#""u":\#(u)"#), reply)
        }
    }
}
