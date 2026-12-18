import Foundation
import XCTest
@testable import TearHost

private let t0: UInt64 = 1_767_225_600_000_000_000

private func request(_ line: String) throws -> Request {
    try decodeRequest(line).request
}

private func replyObject(_ line: String) throws -> [String: Any] {
    XCTAssertTrue(line.hasSuffix("\n"), "a reply is one line ending in a newline")
    let trimmed = String(line.dropLast())
    XCTAssertFalse(trimmed.contains("\n"), "a reply is one line")
    let value = try JSONSerialization.jsonObject(with: Data(trimmed.utf8))
    guard let object = value as? [String: Any] else {
        XCTFail("a reply is a JSON object: \(line)")
        return [:]
    }
    return object
}

private func encode(_ value: some Encodable) throws -> Any {
    try JSONSerialization.jsonObject(with: makeJSONEncoder().encode(value))
}

final class ProtocolTests: XCTestCase {
    func testDescribeIsAllowedBeforeOpenAndTakesNoFields() throws {
        guard case .describe = try request(#"{"v":4,"id":1,"op":"describe"}"#) else {
            return XCTFail("not a describe")
        }
        for bad in [
            #"{"v":2,"id":1,"op":"describe"}"#,
            #"{"v":4,"id":1,"op":"describe","node":"app"}"#,
            #"{"v":4,"id":1,"op":"describe","nowNs":"1"}"#,
        ] {
            XCTAssertThrowsError(try decodeRequest(bad), bad)
        }
    }

    func testOpenCarriesTheTestToOpen() throws {
        let line = #"{"v":4,"id":1,"op":"open","test":"ledger","seed":"18446744073709551615","nowNs":"\#(t0)","nodes":["app"],"urls":{"api":"http://127.0.0.1:9000"},"dataDir":"/t/app","sharedDir":"/t/shared","recordDir":"/rec/app","bug":"withdraw","restart":false}"#
        guard case .open(let open, let nodes) = try request(line) else {
            return XCTFail("not an open")
        }
        XCTAssertEqual(nodes, ["app"])
        XCTAssertEqual(open.test, "ledger")
        XCTAssertEqual(open.seed, UInt64.max)
        XCTAssertEqual(open.services, ["api": "http://127.0.0.1:9000"])
        XCTAssertEqual(open.bug, "withdraw")
        XCTAssertEqual(open.nowNs, t0)
        XCTAssertEqual(open.dataDir, "/t/app")
        XCTAssertEqual(open.sharedDir, "/t/shared")
        XCTAssertEqual(open.recordDir, "/rec/app")

        let plain = #"{"v":4,"id":1,"op":"open","seed":"1","nowNs":"\#(t0)","nodes":["app"],"urls":{},"dataDir":"","bug":null,"restart":false}"#
        guard case .open(let untargeted, _) = try request(plain) else {
            return XCTFail("not an open")
        }
        XCTAssertEqual(untargeted.test, "", "an open without a test names none")

        for bad in [
            #"{"v":4,"id":1,"op":"open","test":"","seed":"1","nowNs":"1","nodes":["app"],"urls":{},"dataDir":"","bug":null,"restart":false}"#,
            #"{"v":4,"id":1,"op":"open","test":null,"seed":"1","nowNs":"1","nodes":["app"],"urls":{},"dataDir":"","bug":null,"restart":false}"#,
            #"{"v":4,"id":1,"op":"open","test":7,"seed":"1","nowNs":"1","nodes":["app"],"urls":{},"dataDir":"","bug":null,"restart":false}"#,
        ] {
            XCTAssertThrowsError(try decodeRequest(bad), bad)
        }
    }

    func testTurnHasNoDueCalls() throws {
        let line = #"{"v":4,"id":2,"op":"turn","node":"app","nowNs":"\#(t0 + 5)","timers":true,"schedules":{}}"#
        guard case .turn(let node, let nowNs, let deliver) = try request(line) else {
            return XCTFail("not a turn")
        }
        XCTAssertEqual(node, "app")
        XCTAssertEqual(nowNs, t0 + 5)
        XCTAssertFalse(deliver)
        for bad in [
            #"{"v":4,"id":2,"op":"turn","node":"app","nowNs":"1","timers":true,"schedules":{},"due":[]}"#,
            #"{"v":4,"id":2,"op":"turn","node":"app","nowNs":"1","timers":true,"schedules":{},"due":["llm POST /v1"]}"#,
        ] {
            XCTAssertThrowsError(try decodeRequest(bad), bad)
        }
    }

    func testChoicesCarriesTheOpenCalls() throws {
        let line = #"{"v":4,"id":3,"op":"choices","nowNs":"\#(t0 + 7)","calls":[{"id":"llm#1","service":"llm","method":"POST","path":"/v1/chat","headers":{"content-type":"application/json","set-cookie":["a=1","b=2"]},"body":{"stream":true},"started":true},{"id":"llm#2","service":"llm","method":"POST","path":"/v1/chat","headers":{},"body":null,"started":false}]}"#
        guard case .choices(let nowNs, let calls) = try request(line) else {
            return XCTFail("not a choices request")
        }
        XCTAssertEqual(nowNs, t0 + 7)
        XCTAssertEqual(calls.count, 2)
        XCTAssertEqual(calls[0].id, "llm#1")
        XCTAssertEqual(calls[0].service, "llm")
        XCTAssertEqual(calls[0].method, "POST")
        XCTAssertEqual(calls[0].path, "/v1/chat")
        XCTAssertEqual(calls[0].headers["content-type"], .one("application/json"))
        XCTAssertEqual(calls[0].headers["set-cookie"], .many(["a=1", "b=2"]))
        XCTAssertEqual(calls[0].body, .object(["stream": .bool(true)]))
        XCTAssertTrue(calls[0].started)
        XCTAssertEqual(calls[1].body, .null)
        XCTAssertFalse(calls[1].started)

        for bad in [
            #"{"v":4,"id":3,"op":"choices","nowNs":"1"}"#,
            #"{"v":4,"id":3,"op":"choices","nowNs":"1","calls":{}}"#,
            #"{"v":4,"id":3,"op":"choices","nowNs":"1","calls":[{"id":"llm#1","service":"llm","method":"POST","path":"/v1/chat","headers":{},"started":true}]}"#,
            #"{"v":4,"id":3,"op":"choices","nowNs":"1","calls":[{"id":"llm#1","service":"llm","method":"POST","path":"/v1/chat","headers":{"x":["only"]},"body":null,"started":true}]}"#,
            #"{"v":4,"id":3,"op":"choices","nowNs":"1","calls":[{"id":"llm#1","service":"llm","method":"POST","path":"/v1/chat","headers":{"x":1},"body":null,"started":true}]}"#,
            #"{"v":4,"id":3,"op":"choices","nowNs":"1","calls":[{"id":"llm#1","service":"llm","method":"POST","path":"/v1/chat","headers":{},"body":null,"started":"yes"}]}"#,
            #"{"v":4,"id":3,"op":"choices","nowNs":"1","calls":[{"id":"llm#1","service":"llm","method":"POST","path":"/v1/chat","headers":{},"body":null,"started":true,"extra":1}]}"#,
            #"{"v":4,"id":3,"op":"choices","nowNs":"1","calls":[{"id":"llm#1","service":"llm","method":"POST","path":"","headers":{},"body":null,"started":true}]}"#,
            #"{"v":4,"id":3,"op":"choices","nowNs":"1","calls":[{"id":"llm#1","service":"llm","method":"POST","path":"/v1/chat","headers":{"":"x"},"body":null,"started":true}]}"#,
            #"{"v":4,"id":3,"op":"choices","nowNs":"1","calls":[{"id":"llm#1","service":"llm","method":"POST","path":"/v1/chat","headers":{},"body":null,"started":true},{"id":"llm#1","service":"llm","method":"POST","path":"/v1/chat","headers":{},"body":null,"started":true}]}"#,
            #"{"v":4,"id":3,"op":"choices","nowNs":1,"calls":[]}"#,
            #"{"v":4,"id":3,"op":"choices","nowNs":"1","calls":[],"node":"app"}"#,
        ] {
            XCTAssertThrowsError(try decodeRequest(bad), bad)
        }
    }

    func testCheckCarriesItsCalls() throws {
        let line = #"{"v":4,"id":4,"op":"check","nowNs":"\#(t0 + 9)","calls":[]}"#
        guard case .check(let nowNs, let calls) = try request(line) else {
            return XCTFail("not a check")
        }
        XCTAssertEqual(nowNs, t0 + 9)
        XCTAssertTrue(calls.isEmpty)

        for bad in [
            #"{"v":4,"id":4,"op":"check","nowNs":"1"}"#,
            #"{"v":4,"id":4,"op":"check","nowNs":"1","calls":[],"node":"app"}"#,
            #"{"v":4,"id":4,"op":"check","nowNs":"1","calls":[],"serviceAction":{}}"#,
            #"{"v":4,"id":4,"op":"check","nowNs":"1","calls":[{"id":"llm#1","service":"llm","method":"POST","path":"/v1/chat","headers":{},"body":null,"started":true},{"id":"llm#1","service":"llm","method":"POST","path":"/v1/chat","headers":{},"body":null,"started":true}]}"#,
            #"{"v":2,"id":4,"op":"check","nowNs":"1","calls":[]}"#,
        ] {
            XCTAssertThrowsError(try decodeRequest(bad), bad)
        }
    }

    func testReplyCarriesTheNodeAndCalls() throws {
        let line = #"{"v":4,"id":4,"op":"reply","node":"app","nowNs":"\#(t0 + 9)","calls":[]}"#
        guard case .reply(let node, let nowNs, let calls) = try request(line) else {
            return XCTFail("not a reply")
        }
        XCTAssertEqual(node, "app")
        XCTAssertEqual(nowNs, t0 + 9)
        XCTAssertTrue(calls.isEmpty)

        for bad in [
            #"{"v":4,"id":4,"op":"reply","node":"app","nowNs":"1"}"#,
            #"{"v":4,"id":4,"op":"reply","nowNs":"1","calls":[]}"#,
            #"{"v":4,"id":4,"op":"reply","node":"app","nowNs":"1","calls":[],"action":null}"#,
            #"{"v":2,"id":4,"op":"reply","node":"app","nowNs":"1","calls":[]}"#,
        ] {
            XCTAssertThrowsError(try decodeRequest(bad), bad)
        }
    }

    func testAssertErrorReplyCarriesTheFailure() throws {
        let failure = FailureWire(
            name: "committed-agrees", message: "committed disagrees",
            expected: .object(["committed": .int(1)]), observed: .object(["committed": .int(2)]),
            knownBug: true
        )
        let line = encodeReply(
            id: 8, node: "app",
            outcome: .assertion(message: "committed-agrees", failure: failure, stack: "app.act\nstep 2"),
            nextTimerNs: t0 + 3, state: .object(["step": .int(2)])
        )
        let reply = try replyObject(line)
        XCTAssertEqual(reply["v"] as? Int, 4)
        XCTAssertEqual(reply["id"] as? Int, 8)
        XCTAssertEqual(reply["ok"] as? Bool, false)
        XCTAssertEqual(reply["idle"] as? Bool, true)
        XCTAssertEqual(reply["nextTimerNs"] as? String, "\(t0 + 3)")
        XCTAssertEqual((reply["timers"] as? [String: Any])?["app"] as? String, "\(t0 + 3)")
        XCTAssertEqual((reply["state"] as? [String: Any])?["step"] as? Int, 2)

        let error = try XCTUnwrap(reply["error"] as? [String: Any])
        XCTAssertEqual(error["kind"] as? String, "assert")
        XCTAssertEqual(error["message"] as? String, "committed-agrees")
        XCTAssertEqual(error["stack"] as? String, "app.act\nstep 2")
        let wire = try XCTUnwrap(error["failure"] as? [String: Any])
        XCTAssertEqual(wire["name"] as? String, "committed-agrees")
        XCTAssertEqual(wire["message"] as? String, "committed disagrees")
        XCTAssertEqual((wire["expected"] as? [String: Any])?["committed"] as? Int, 1)
        XCTAssertEqual((wire["observed"] as? [String: Any])?["committed"] as? Int, 2)
        XCTAssertEqual(wire["knownBug"] as? Bool, true)
        XCTAssertNil(wire["pattern"])
    }

    func testAFailureWireOmitsWhatItDoesNotCarry() throws {
        let bare = try encode(FailureWire(message: "boom"))
        XCTAssertEqual(bare as? [String: String], ["message": "boom"])
        let notABug = try encode(FailureWire(name: "n", message: "m", knownBug: false))
        let object = try XCTUnwrap(notABug as? [String: Any])
        XCTAssertEqual(Set(object.keys), ["name", "message"])
    }

    func testAFailureWireCarriesAndChecksItsIssue() throws {
        let carried = try encode(FailureWire(message: "m", knownBug: true, issue: "TICKET-1"))
        XCTAssertEqual((carried as? [String: Any])?["issue"] as? String, "TICKET-1")
        XCTAssertThrowsError(try encode(FailureWire(message: "m", issue: "")))
    }

    func testReplyStateIsOptionalAndTopLevel() throws {
        let plain = try replyObject(encodeReply(id: 1, node: "app", outcome: .plain))
        XCTAssertNil(plain["state"], "a reply without state has no 'state'")
        let result = try replyObject(encodeReply(
            id: 2, node: "app", outcome: .result(.object(["ok": .bool(true)])), state: .array([.int(1)])
        ))
        XCTAssertEqual(result["state"] as? [Int], [1])
    }

    func testDescribeAndChoicesResults() throws {
        let described = try replyObject(encodeReply(
            id: 5, node: nil,
            outcome: .tests([
                TestInfo(id: "ledger", description: "deposits", maxSteps: 9, bug: "lost-deposit", services: ["llm"], hosts: ["app"], concurrency: 2, processes: 3),
                TestInfo(id: "only", hosts: ["app"]),
            ])
        ))
        let tests = try XCTUnwrap((described["result"] as? [String: Any])?["tests"] as? [[String: Any]])
        XCTAssertEqual(tests.count, 2)
        XCTAssertEqual(tests[0]["id"] as? String, "ledger")
        XCTAssertEqual(tests[0]["description"] as? String, "deposits")
        XCTAssertEqual(tests[0]["maxSteps"] as? Int, 9)
        XCTAssertEqual(tests[0]["bug"] as? String, "lost-deposit")
        XCTAssertEqual(tests[0]["services"] as? [String], ["llm"])
        XCTAssertEqual(tests[0]["concurrency"] as? Int, 2)
        XCTAssertEqual(tests[0]["hosts"] as? [String], ["app"])
        XCTAssertEqual(tests[0]["processes"] as? Int, 3)
        XCTAssertEqual(Set(tests[1].keys), ["id", "hosts"], "a nil 'processes' is left out")
        XCTAssertThrowsError(
            try encode(TestInfo(id: "bad", hosts: ["app"], processes: 0)),
            "a test holds at least one process"
        )

        let chosen = try replyObject(encodeReply(
            id: 6, node: "app",
            outcome: .choices([
                .exact(action: .object(["op": .string("Begin")]), weight: 3),
                .generated(name: "note", gen: .object(["kind": .string("bool")]), weight: nil),
            ])
        ))
        let choices = try XCTUnwrap((chosen["result"] as? [String: Any])?["choices"] as? [[String: Any]])
        XCTAssertEqual(choices.count, 2)
        XCTAssertEqual(choices[0]["weight"] as? Int, 3)
        XCTAssertEqual((choices[0]["action"] as? [String: Any])?["op"] as? String, "Begin")
        XCTAssertEqual(choices[1]["name"] as? String, "note")
        XCTAssertEqual((choices[1]["gen"] as? [String: Any])?["kind"] as? String, "bool")
        XCTAssertNil(choices[1]["weight"])
        XCTAssertNil(choices[1]["action"])
    }

    func testActReplyCarriesTheCommandsTearPerforms() throws {
        let line = encodeReply(
            id: 9, node: "app", outcome: .result(.null),
            commands: [
                .serviceReply(service: "llm", call: "llm#1", part: .object(["kind": .string("end")])),
                .env(action: .object(["kind": .string("hold"), "link": .string("a>b")])),
            ]
        )
        let reply = try replyObject(line)
        let commands = try XCTUnwrap(reply["commands"] as? [[String: Any]])
        XCTAssertEqual(commands.count, 2)
        XCTAssertEqual(
            (commands[0]["serviceReply"] as? [String: Any])?["call"] as? String, "llm#1"
        )
        XCTAssertEqual(
            (commands[1]["env"] as? [String: Any])?["kind"] as? String, "hold"
        )
    }

    func testChoiceWireDecodesWhatItEncodes() throws {
        let choices: [ChoiceWire] = [
            .exact(action: .null, weight: nil),
            .generated(name: "note", gen: .object(["kind": .string("bool")]), weight: 1),
        ]
        let data = try makeJSONEncoder().encode(choices)
        XCTAssertEqual(try JSONDecoder().decode([ChoiceWire].self, from: data), choices)
        for bad in [
            #"[{"action":1,"name":"n","gen":{}}]"#,
            #"[{"name":"n"}]"#,
            #"[{"name":"","gen":{}}]"#,
            #"[{"name":"n","gen":[]}]"#,
            #"[{"action":1,"weight":0}]"#,
            #"[{"action":1,"weight":-1}]"#,
        ] {
            XCTAssertThrowsError(try JSONDecoder().decode([ChoiceWire].self, from: Data(bad.utf8)), bad)
        }
    }

    func testTestInfoRejectsWhatTheEngineRefuses() throws {
        for info in [
            TestInfo(id: ""),
            TestInfo(id: "a", maxSteps: 0),
            TestInfo(id: "a", bug: ""),
            TestInfo(id: "a", services: [""]),
            TestInfo(id: "a"),
            TestInfo(id: "a", hosts: ["x"], concurrency: 1),
        ] {
            XCTAssertThrowsError(try makeJSONEncoder().encode(info), "\(info)")
        }
        XCTAssertThrowsError(try makeJSONEncoder().encode(FailureWire(name: "", message: "m")))
    }

    func testHeaderValuesAreAStringOrSeveral() throws {
        let values: [HeaderValue] = [.one("a"), .many(["b", "c"])]
        let data = try makeJSONEncoder().encode(values)
        XCTAssertEqual(try JSONDecoder().decode([HeaderValue].self, from: data), values)
        XCTAssertThrowsError(try JSONDecoder().decode(HeaderValue.self, from: Data(#"["alone"]"#.utf8)))
        XCTAssertThrowsError(try makeJSONEncoder().encode(HeaderValue.many(["alone"])))
    }

    func testReplyLabelsComeAfterStateAndOmitEventsCategory() throws {
        let line = encodeReply(
            id: 10, node: "app", outcome: .result(.null),
            commands: [.env(action: .object(["kind": .string("hold")]))],
            labels: [
                CollectLabel(tag: "rewrite-interrupted"),
                CollectLabel(tag: "phase-b", category: "phase"),
            ],
            state: .object(["ok": .bool(true)])
        )
        let reply = try replyObject(line)
        let labels = try XCTUnwrap(reply["labels"] as? [[String: Any]])
        XCTAssertEqual(labels.count, 2)
        XCTAssertEqual(labels[0]["tag"] as? String, "rewrite-interrupted")
        XCTAssertNil(labels[0]["category"], "the default events category is omitted")
        XCTAssertEqual(labels[1]["tag"] as? String, "phase-b")
        XCTAssertEqual(labels[1]["category"] as? String, "phase")
        let commandsAt = try XCTUnwrap(line.range(of: #""commands""#))
        let labelsAt = try XCTUnwrap(line.range(of: #""labels""#))
        let stateAt = try XCTUnwrap(line.range(of: #""state""#))
        XCTAssertLessThan(commandsAt.lowerBound, stateAt.lowerBound)
        XCTAssertLessThan(stateAt.lowerBound, labelsAt.lowerBound)

        let plain = encodeReply(id: 11, node: "app", outcome: .plain)
        XCTAssertEqual(
            plain,
            #"{"v":4,"id":11,"ok":true,"idle":true,"out":[],"nextTimerNs":null,"timers":{"app":null},"events":[],"done":[],"decisions":{"platform":{"decisions":[],"forced":0},"runtime":{"decisions":[],"forced":0}},"nodes":[]}"# + "\n",
            "a reply without labels stays byte-identical to before"
        )
        XCTAssertEqual(plain, encodeReply(id: 11, node: "app", outcome: .plain, labels: []))
    }

    func testCoverEncodesInOrderAndValidates() throws {
        let info = TestInfo(
            id: "a", hosts: ["app"],
            cover: [
                CoverRequirement(label: "rewrite-interrupted", minPercent: 5),
                CoverRequirement(label: "idle", minPercent: 0.5),
                CoverRequirement(label: String(repeating: "x", count: 1024), minPercent: 100),
            ]
        )
        let encoded = try XCTUnwrap(try encode(info) as? [String: Any])
        let cover = try XCTUnwrap(encoded["cover"] as? [[String: Any]])
        XCTAssertEqual(cover.count, 3)
        XCTAssertEqual(cover[0]["label"] as? String, "rewrite-interrupted")
        XCTAssertEqual(cover[0]["minPercent"] as? Double, 5)
        XCTAssertEqual(cover[1]["minPercent"] as? Double, 0.5)
        XCTAssertEqual(cover[2]["minPercent"] as? Double, 100)

        let noCover = try XCTUnwrap(try encode(TestInfo(id: "a", hosts: ["app"])) as? [String: Any])
        XCTAssertNil(noCover["cover"], "absent cover is omitted")
        let emptyCover = try XCTUnwrap(
            try encode(TestInfo(id: "a", hosts: ["app"], cover: [])) as? [String: Any]
        )
        XCTAssertNil(emptyCover["cover"], "empty cover is omitted")

        for bad in [
            TestInfo(id: "a", hosts: ["app"], cover: [CoverRequirement(label: "", minPercent: 5)]),
            TestInfo(
                id: "a", hosts: ["app"],
                cover: [CoverRequirement(label: String(repeating: "x", count: 1025), minPercent: 5)]
            ),
            TestInfo(
                id: "a", hosts: ["app"],
                cover: [
                    CoverRequirement(label: "same", minPercent: 5),
                    CoverRequirement(label: "same", minPercent: 6),
                ]
            ),
            TestInfo(id: "a", hosts: ["app"], cover: [CoverRequirement(label: "x", minPercent: -1)]),
            TestInfo(id: "a", hosts: ["app"], cover: [CoverRequirement(label: "x", minPercent: 101)]),
            TestInfo(id: "a", hosts: ["app"], cover: [CoverRequirement(label: "x", minPercent: .nan)]),
            TestInfo(id: "a", hosts: ["app"], cover: [CoverRequirement(label: "x", minPercent: .infinity)]),
        ] {
            XCTAssertThrowsError(try encode(bad), "\(bad)")
        }
    }

    func testSchedulesBoundPctDepth() throws {
        let prefix = #"{"v":4,"id":2,"op":"act","node":"app","nowNs":"1","action":null,"schedules":{"runtime":{"strategy":"pct","seed":"1","depth":"#
        _ = try request(prefix + "\(maxPctDepth)}}}")
        for depth in [maxPctDepth + 1, 2_147_483_648, 4_294_967_295] {
            XCTAssertThrowsError(try request(prefix + "\(depth)}}}")) { error in
                XCTAssertTrue("\(error)".contains("at most \(maxPctDepth)"), "\(error)")
            }
        }
    }

    func testChunkEnvelopesAreVersionFour() throws {
        let frame = String(repeating: "x", count: 600) + "\n"
        let lines = try encodeChunkedFrame(frame, streamId: 1, maxFrameBytes: 200)
        XCTAssertGreaterThan(lines.count, 1)
        for line in lines {
            let envelope = try XCTUnwrap(
                try JSONSerialization.jsonObject(with: Data(line.dropLast().utf8)) as? [String: Any]
            )
            XCTAssertEqual(envelope["v"] as? Int, 4)
        }
        var reassembler = FrameReassembler()
        var assembled: String?
        for line in lines {
            assembled = try reassembler.pushLine(line)
        }
        XCTAssertEqual(assembled, frame)
        try reassembler.finish()
        var old = FrameReassembler()
        XCTAssertThrowsError(try old.pushLine(#"{"v":2,"chunk":{"id":"1","seq":0,"total":1,"data":"YQ=="}}"#))
    }
}
