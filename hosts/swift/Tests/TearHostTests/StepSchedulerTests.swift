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

    private func pick(_ s: inout StepScheduler, _ ids: String...) -> String {
        let ts = ids.map { StepTask(id: $0) }
        return ts[s.pick(ts)].id
    }

    /// The same vectors as `test/schedule.test.ts`: a later request of the same step continues
    /// its strategy; a new step starts it over.
    func testALaterRequestOfTheSameStepContinuesItsStrategyAndANewStepStartsOver() {
        let schedule = Schedule.strategy(kind: .pct, seed: 6, depth: 2, points: 2, calls: nil)
        var s = StepScheduler()
        s.begin(schedule)
        XCTAssertEqual(pick(&s, "1", "2", "3"), "3")
        // The step's next request: point 1 is not the change point (0), so the default order
        // runs. The engine's `points` estimate may have grown; the same step keeps its change
        // points and PRNG.
        s.begin(.strategy(kind: .pct, seed: 6, depth: 2, points: 8, calls: nil), continuation: true)
        XCTAssertEqual(pick(&s, "2", "3"), "2")
        // A new step draws change point 0 again and runs the third task.
        s.begin(schedule)
        XCTAssertEqual(pick(&s, "1", "2", "3"), "3")
    }

    /// The same vector as `test/schedule.test.ts`: a replay's turn keeps the act's demotions; a
    /// new request outside the step does not.
    func testAReplaysTurnKeepsTheActsDemotionsAndANewStepDoesNot() {
        var s = StepScheduler()
        s.begin(.replay(decisions: [ReplayDecision(at: 0, pick: 1)], calls: nil))
        XCTAssertEqual(pick(&s, "1", "2"), "2")
        s.begin(.replay(decisions: [], calls: nil), continuation: true)
        XCTAssertEqual(pick(&s, "1", "3"), "3")
        s.begin(.replay(decisions: [], calls: nil))
        XCTAssertEqual(pick(&s, "1", "3"), "1")
    }

    /// The same cap as tear-protocol, the TypeScript scheduler and Kotlin: depths above 1024
    /// draw as depth 1024, so a direct caller passing a huge depth cannot hang `begin`.
    func testPctDepthIsCappedAtMax() {
        XCTAssertEqual(maxPctDepth, 1024)
        let mixed = ["1a", "2", "10", "00", "0"].map { StepTask(id: $0) }
        let capped = draws(
            .strategy(kind: .pct, seed: UInt64.max, depth: maxPctDepth, points: 6, calls: nil),
            mixed,
            12
        )
        let huge = draws(
            .strategy(kind: .pct, seed: UInt64.max, depth: 1_000_000, points: 6, calls: nil),
            mixed,
            12
        )
        XCTAssertEqual(huge, capped)
        var fromOpts = StepScheduler(StepSchedulerOptions(pctDepth: 1_000_000))
        fromOpts.begin(.strategy(kind: .pct, seed: UInt64.max, depth: nil, points: 6, calls: nil))
        let optsDraws = (0..<12).map { _ in mixed[fromOpts.pick(mixed)].id }.joined(separator: ",")
        XCTAssertEqual(optsDraws, capped)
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
