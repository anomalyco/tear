import XCTest
@testable import TearHost

final class StepSchedulerTests: XCTestCase {
    private func order(_ ids: String...) -> [String] {
        StepScheduler().order(ids.map { StepTask(id: $0) }).map(\.id)
    }

    private func draws(_ schedule: Schedule, _ ts: [StepTask], _ points: Int) -> String {
        var s = StepScheduler()
        s.begin(schedule)
        return (0..<points).map { _ in ts[s.pick(ts)].id }.joined(separator: ",")
    }

    /// The same rule as `tear-protocol` and `@tear/host`: numeric-only ids first (by value,
    /// equal values by raw length), then other ids lexicographically. The old UInt64-parse
    /// comparator ordered ["1a", "2", "10"] as ["10", "1a", "2"] and treated "0"/"00" as equal,
    /// so the order depended on the input's order.
    func testOrderIsAStrictTotalOrderAcrossMixedAndLeadingZeroIds() {
        let want = ["2", "10", "1a"]
        for perm in [
            ["1a", "2", "10"],
            ["1a", "10", "2"],
            ["10", "1a", "2"],
            ["2", "10", "1a"],
        ] {
            XCTAssertEqual(order(perm[0], perm[1], perm[2]), want, "input=\(perm)")
        }
        XCTAssertEqual(order("00", "0"), ["0", "00"])
        XCTAssertEqual(order("0", "00"), ["0", "00"])
        XCTAssertEqual(
            order("+1", "9", "0", "18446744073709551616", "00"),
            ["0", "00", "9", "18446744073709551616", "+1"]
        )
    }

    /// The same order and the same seeded draws as `tear-protocol`'s
    /// `matches_the_typescript_scheduler_draws` and `test/schedule.test.ts`.
    func testDrawsTheSameMixedAndLeadingZeroIdVectorAsRustAndTypeScript() {
        let mixed = ["1a", "2", "10", "00", "0"].map { StepTask(id: $0) }
        XCTAssertEqual(StepScheduler().order(mixed).map(\.id), ["0", "00", "2", "10", "1a"])
        XCTAssertEqual(
            draws(.strategy(kind: .random, seed: 42, depth: nil, points: nil, calls: nil), mixed, 10),
            "1a,2,0,10,0,10,10,2,1a,2"
        )
        XCTAssertEqual(
            draws(.strategy(kind: .pct, seed: UInt64.max, depth: 3, points: 6, calls: nil), mixed, 10),
            "0,0,2,1a,2,2,2,2,2,2"
        )
    }
}
