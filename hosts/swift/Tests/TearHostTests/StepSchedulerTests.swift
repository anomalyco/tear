import XCTest
@testable import TearHost

final class StepSchedulerTests: XCTestCase {
    private func order(_ ids: String...) -> [String] {
        StepScheduler().order(ids.map { StepTask(id: $0) }).map(\.id)
    }

    /// The same rule as \`tear-protocol\` and \`@tear/host\`: numeric-only ids first (by value,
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
}
