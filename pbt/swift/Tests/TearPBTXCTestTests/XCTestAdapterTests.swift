import Foundation
import XCTest
import TearPBT
import TearPBTXCTest

final class XCTestAdapterTests: XCTestCase {
    func testAssertPropertyPassesAndInterceptsFormattedFailureWithTokenAttachment() {
        let fast = Profile(name: "xctest-fast", maxRuns: 20, targetSteps: 0)

        // 1. Passing plain property through XCTest adapter
        assertProperty(
            Gen.int(in: 0...50),
            in: self,
            profile: fast,
            seed: 12,
            failureDir: "none",
            environment: [:]
        ) { cx, n in
            try cx.assert(n >= 0 && n <= 50)
        }

        // 2. Failing plain property shrinks and emits canonical §12.2 report + replay-token.txt attachment
        final class Captured: @unchecked Sendable {
            var message: String?
            var attachments: [PBTRecordedAttachment] = []
        }
        let cap = Captured()

        assertProperty(
            Gen.int(in: 0...100),
            in: self,
            testId: "xctest-int-threshold",
            profile: fast,
            seed: 42,
            environment: ["PBT_FAILURE_DIR": "none"],
            failureInterceptor: { msg, atts, _, _ in
                cap.message = msg
                cap.attachments = atts
            }
        ) { cx, n in
            try cx.assert(n < 15, "expected < 15, got \(n)")
        }

        XCTAssertNotNil(cap.message)
        XCTAssertTrue(cap.message?.contains("Minimal counterexample:\n    15") == true)
        XCTAssertTrue(cap.message?.contains("PBT_REPLAY=tpbt2_") == true)
        XCTAssertEqual(cap.attachments.map(\.name), ["replay-token.txt"])

        // 3. maxRuns caps this property without building a Profile.
        final class Counted: @unchecked Sendable {
            var runs = 0
        }
        let counted = Counted()
        assertProperty(
            Gen.int(in: 0...50),
            in: self,
            maxRuns: 6,
            environment: ["PBT_FAILURE_DIR": "none"]
        ) { _, _ in
            counted.runs += 1
        }
        XCTAssertEqual(counted.runs, 6)
    }

    func testReplayCommandFiltersExactlyThisXCTestCase() {
        let cap = CapturedFailure()
        assertProperty(
            Gen.int(in: 0...10),
            in: self,
            profile: Profile(name: "xctest-replay", maxRuns: 1, targetSteps: 0),
            examples: [.case(5)],
            environment: ["PBT_FAILURE_DIR": "none"],
            failureInterceptor: { msg, _, _, _ in cap.message = msg }
        ) { cx, n in
            try cx.assert(n < 5, "replay n < 5")
        }
        let message = cap.message ?? ""
        XCTAssertTrue(
            message.contains(
                "swift test --filter '^TearPBTXCTestTests\\.XCTestAdapterTests/testReplayCommandFiltersExactlyThisXCTestCase$'"
            ),
            message
        )
    }

    func testReplayCommandWithoutTestCaseIsUnfiltered() {
        let cap = CapturedFailure()
        assertProperty(
            Gen.int(in: 0...10),
            in: nil,
            profile: Profile(name: "xctest-no-case", maxRuns: 1, targetSteps: 0),
            examples: [.case(5)],
            environment: ["PBT_FAILURE_DIR": "none"],
            failureInterceptor: { msg, _, _, _ in cap.message = msg }
        ) { cx, n in
            try cx.assert(n < 5, "nil case n < 5")
        }
        let message = cap.message ?? ""
        XCTAssertFalse(message.contains("--filter"), message)
        XCTAssertTrue(message.contains(" swift test\n") || message.hasSuffix(" swift test"), message)
    }

    func testAssertPropertyReportsCoverage() {
        let fast = Profile(name: "xctest-fast", maxRuns: 20, targetSteps: 0)

        let report = assertProperty(
            Gen.int(in: 0...1),
            in: self,
            testId: "xctest-coverage",
            profile: fast,
            seed: 3,
            coverage: [CoverageRequirement("even", 0)],
            environment: ["PBT_FAILURE_DIR": "none"]
        ) { cx, n in
            cx.collect(n.isMultiple(of: 2) ? "even" : "odd")
            try cx.assert(n == 0 || n == 1)
        }

        XCTAssertEqual(report?.status, .passed)
        XCTAssertEqual(report?.coverage.map(\.label), ["even"])
        XCTAssertEqual(report?.coverage.first?.status, .met)
    }

    func testAssertPropertyConfigOverloadReportsCoverage() {
        let fast = Profile(name: "xctest-fast", maxRuns: 20, targetSteps: 0)
        let config = PropertyConfig(
            testId: "xctest-config",
            profile: fast,
            seed: 4,
            environment: ["PBT_FAILURE_DIR": "none"]
        ).cover("small", 50)

        let report = assertProperty(
            Gen.int(in: 0...100),
            in: self,
            config: config
        ) { cx, n in
            cx.collect(n <= 50 ? "small" : "large")
            try cx.assert(n >= 0)
        }

        XCTAssertEqual(report?.status, .passed)
        XCTAssertEqual(report?.coverage.map(\.label), ["small"])
        XCTAssertEqual(report?.coverage.first?.status, .met)
    }

    func testAssertPropertyAsyncPassesAndReturnsReport() async {
        let fast = Profile(name: "xctest-fast", maxRuns: 20, targetSteps: 0)

        let report = await assertPropertyAsync(
            Gen.int(in: 0...50),
            in: self,
            testId: "xctest-async",
            profile: fast,
            seed: 5,
            coverage: [CoverageRequirement("doubled", 0)],
            environment: ["PBT_FAILURE_DIR": "none"]
        ) { cx, n in
            let doubled = await double(n)
            cx.collect("doubled")
            try cx.assert(doubled == n * 2)
        }

        XCTAssertEqual(report?.status, .passed)
        XCTAssertEqual(report?.coverage.map(\.label), ["doubled"])
    }

    func testCancelledAssertPropertyAsyncRecordsCancellationNotAUsageError() async {
        let cap = CapturedFailure()
        let task = Task { () -> PropertyReport? in
            withUnsafeCurrentTask { $0?.cancel() }
            return await assertPropertyAsync(
                Gen.int(in: 0...10),
                in: nil,
                profile: Profile(name: "xctest-cancel", maxRuns: 5, targetSteps: 0),
                seed: 1,
                environment: ["PBT_FAILURE_DIR": "none"],
                failureInterceptor: { msg, _, _, _ in cap.message = msg }
            ) { _, _ in }
        }
        let report = await task.value
        XCTAssertNil(report)
        XCTAssertEqual(cap.message, "TearPBT property run cancelled")
    }

    func testAssertPropertyAsyncConfigCoverageShortfallReturnsNilAndIntercepts() async {
        let fast = Profile(name: "xctest-fast", maxRuns: 20, targetSteps: 0)
        let cap = CapturedFailure()

        let report = await assertPropertyAsync(
            Gen.int(in: 0...100),
            in: self,
            config: PropertyConfig(
                testId: "xctest-async-coverage",
                profile: fast,
                seed: 6,
                environment: ["PBT_FAILURE_DIR": "none"]
            ).cover("missing", 50),
            failureInterceptor: { msg, _, _, _ in cap.message = msg }
        ) { _, _ in }

        XCTAssertNil(report)
        XCTAssertTrue(cap.message?.contains("InsufficientCoverage") == true)
    }
}

/// A MainActor-isolated XCTestCase, like a UI suite: `assertPropertyAsync(..., in: self)` only
/// compiles when the async entry points carry SE-0420's `isolation:` parameter.
@MainActor
final class MainActorXCTestAdapterTests: XCTestCase {
    func testAssertPropertyAsyncFromMainActor() async {
        var runs = 0
        // MainActor-isolated state: only legal while the body stays on the caller's actor.
        let report = await assertPropertyAsync(
            Gen.int(in: 0...20),
            in: self,
            seed: 8,
            environment: ["PBT_FAILURE_DIR": "none"]
        ) { _, value in
            runs += 1
            XCTAssertTrue((0...20).contains(value))
        }
        XCTAssertEqual(report?.status, .passed)
        XCTAssertEqual(runs, 100)
    }
}

private func double(_ n: Int) async -> Int {
    n * 2
}

private final class CapturedFailure: @unchecked Sendable {
    var message: String?
}