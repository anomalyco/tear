import Foundation
import LedgerCore
import TearHost
import XCTest

private final class FrameCollector: @unchecked Sendable {
    private let lock = NSLock()
    private var frames: [String] = []

    func append(_ frame: String) {
        lock.lock()
        defer { lock.unlock() }
        frames.append(frame)
    }

    func parsed() throws -> [[String: Any]] {
        lock.lock()
        let copy = frames
        lock.unlock()
        return try copy.map { frame in
            XCTAssertTrue(frame.hasSuffix("\n"), "a reply is one line ending in a newline")
            let trimmed = String(frame.dropLast())
            let object = try JSONSerialization.jsonObject(with: Data(trimmed.utf8))
            guard let dict = object as? [String: Any] else {
                XCTFail("a reply is a JSON object: \(frame)")
                return [:]
            }
            return dict
        }
    }
}

/// Serves `requests` to the ledger test, one at a time, and returns every reply.
private func serve(_ requests: [String]) throws -> [[String: Any]] {
    let collector = FrameCollector()
    var index = 0
    serveTestsOn(
        LedgerTest(),
        readLine: {
            guard index < requests.count else { return nil }
            let line = requests[index]
            index += 1
            return line
        },
        write: { collector.append($0) }
    )
    return try collector.parsed()
}

private func open(_ id: Int, bug: String? = nil) -> String {
    let name = bug.map { "\"\($0)\"" } ?? "null"
    return #"{"v":4,"id":\#(id),"op":"open","test":"ledger-swift","seed":"7","nowNs":"1","nodes":["app"],"urls":{},"dataDir":"","bug":\#(name),"restart":false}"#
}

private func act(_ id: Int, _ action: String, calls: Int = 1) -> String {
    let schedules = calls > 1 ? "{\"runtime\":{\"replay\":[],\"calls\":\(calls)}}" : "{}"
    return #"{"v":4,"id":\#(id),"op":"act","node":"app","nowNs":"1","action":\#(action),"schedules":\#(schedules)}"#
}

private func reply(_ id: Int) -> String {
    #"{"v":4,"id":\#(id),"op":"reply","node":"app","nowNs":"1","calls":[]}"#
}

private func check(_ id: Int) -> String {
    #"{"v":4,"id":\#(id),"op":"check","nowNs":"1","calls":[]}"#
}

private func deposit(_ n: Int) -> String {
    #"{"Deposit":{"n":\#(n)}}"#
}

private func withdraw(_ n: Int) -> String {
    #"{"Withdraw":{"n":\#(n)}}"#
}

private func payload(_ frame: [String: Any]) -> [String: Any] {
    (frame["result"] as? [String: Any]) ?? [:]
}

private func balance(_ frame: [String: Any], _ key: String) -> Int? {
    ((payload(frame)[key] as? [String: Any])?["balance"] as? Int)
}

private func failure(_ frame: [String: Any]) -> [String: Any]? {
    ((frame["error"] as? [String: Any])?["failure"] as? [String: Any])
}

private func failureName(_ frame: [String: Any]) -> String? {
    failure(frame)?["name"] as? String
}

final class LedgerHostTests: XCTestCase {
    func testDescribeListsTheLedgerTest() throws {
        let frames = try serve([#"{"v":4,"id":1,"op":"describe"}"#])
        XCTAssertEqual(frames.count, 1)
        let result = try XCTUnwrap(frames[0]["result"] as? [String: Any])
        let tests = try XCTUnwrap(result["tests"] as? [[String: Any]])
        XCTAssertEqual(tests.count, 1)
        XCTAssertEqual(tests[0]["id"] as? String, "ledger-swift")
        XCTAssertEqual(tests[0]["bug"] as? String, "race")
        XCTAssertEqual(tests[0]["maxSteps"] as? Int, 10)
        XCTAssertEqual(tests[0]["concurrency"] as? Int, 2)
        XCTAssertEqual(tests[0]["hosts"] as? [String], ["ledger"])
    }

    func testFixedAppTakesDepositsAndWithdrawals() throws {
        let frames = try serve([
            open(1),
            act(2, deposit(5)),
            reply(3),
            act(4, withdraw(5)),
            reply(5),
            act(6, withdraw(1)),
            reply(7),
            check(8),
            #"{"v":4,"id":9,"op":"close"}"#,
        ])
        XCTAssertEqual(frames.count, 9)
        XCTAssertEqual(balance(frames[1], "Ok"), 5)
        XCTAssertEqual(balance(frames[3], "Ok"), 0)
        XCTAssertEqual(balance(frames[5], "Insufficient"), 0)
        XCTAssertEqual((frames[4]["state"] as? [String: Any])?["balance"] as? Int, 0)
        XCTAssertEqual(frames[7]["ok"] as? Bool, true, "\(frames[7])")
        XCTAssertEqual(frames[8]["ok"] as? Bool, true)

        let depositEvents = try XCTUnwrap(frames[2]["events"] as? [[String: Any]])
        XCTAssertEqual(depositEvents.map { $0["name"] as? String }, ["deposited"])
        let withdrawEvents = try XCTUnwrap(frames[4]["events"] as? [[String: Any]])
        XCTAssertEqual(withdrawEvents.map { $0["name"] as? String }, ["withdrew"])
    }

    func testWithdrawBugRefusesTheWholeBalance() throws {
        let frames = try serve([
            open(1, bug: "withdraw"), act(2, deposit(1)), reply(3), act(4, withdraw(1)), reply(5),
        ])
        XCTAssertEqual(frames[4]["ok"] as? Bool, false)
        XCTAssertEqual((frames[4]["error"] as? [String: Any])?["kind"] as? String, "assert")
        XCTAssertEqual(failureName(frames[4]), "reply")
        let expected = try XCTUnwrap(failure(frames[4])?["expected"] as? [String: Any])
        let observed = try XCTUnwrap(failure(frames[4])?["observed"] as? [String: Any])
        XCTAssertEqual((expected["Ok"] as? [String: Any])?["balance"] as? Int, 0)
        XCTAssertEqual((observed["Insufficient"] as? [String: Any])?["balance"] as? Int, 1)
    }

    func testAuditBugDropsALargeWithdrawalFromTheAuditLog() throws {
        let frames = try serve([
            open(1, bug: "audit"),
            act(2, deposit(41)),
            reply(3),
            act(4, withdraw(41)),
            reply(5),
            check(6),
        ])
        XCTAssertEqual(frames.count, 6)
        XCTAssertEqual(balance(frames[1], "Ok"), 41)
        XCTAssertEqual(balance(frames[3], "Ok"), 0)
        XCTAssertEqual(frames[5]["ok"] as? Bool, false)
        XCTAssertEqual(failureName(frames[5]), "audit-agrees")
        XCTAssertEqual(failure(frames[5])?["expected"] as? Int, 0)
        XCTAssertEqual(failure(frames[5])?["observed"] as? Int, 41)
    }

    func testEventBugEmitsOverdrawnWhenTheBalanceReachesZero() throws {
        let frames = try serve([
            open(1, bug: "event"),
            act(2, deposit(1)),
            reply(3),
            act(4, withdraw(1)),
            reply(5),
            check(6),
        ])
        let events = try XCTUnwrap(frames[4]["events"] as? [[String: Any]])
        XCTAssertTrue(events.contains { $0["name"] as? String == "overdrawn" })
        XCTAssertEqual(failureName(frames[5]), "no-overdrawn")
    }

    func testRaceBugLosesOneOfTwoConcurrentDeposits() throws {
        var found: [[String: Any]]?
        for _ in 0..<10 {
            let frames = try serve([
                open(1, bug: "race"),
                act(2, deposit(1), calls: 2),
                act(3, deposit(2)),
                reply(4),
                check(5),
            ])
            if frames[4]["ok"] as? Bool == false {
                found = frames
                break
            }
        }
        let frames = try XCTUnwrap(found, "the buggy deposit loses one of two concurrent deposits")
        let replies = [balance(frames[1], "Ok"), balance(frames[2], "Ok")].compactMap { $0 }.sorted()
        XCTAssertEqual(replies, [1, 2], "both deposits read the balance before either wrote it")
        XCTAssertEqual(failureName(frames[4]), "balance-agrees")
        XCTAssertEqual(failure(frames[4])?["expected"] as? Int, 3)
        let observed = failure(frames[4])?["observed"] as? Int
        XCTAssertTrue(observed == 1 || observed == 2, "one write wins, so the balance is 1 or 2")
    }

    func testInvalidActionsAreDefects() throws {
        let frames = try serve([open(1), act(2, #"{"Deposit":{"n":0}}"#)])
        XCTAssertEqual(frames[1]["ok"] as? Bool, false)
        XCTAssertEqual((frames[1]["error"] as? [String: Any])?["kind"] as? String, "defect")
    }
}
