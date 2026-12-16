import Foundation
import Testing
@testable import TearPBT
import TearPBTSwiftTesting

private let replayCommandProfile = Profile(name: "replay-command", maxRuns: 4, targetSteps: 0)

private func replayFailure(_ body: () throws -> Void) -> PropertyFailureError? {
    do {
        try body()
    } catch let error as PropertyFailureError {
        return error
    } catch {
        Issue.record("unexpected error: \(error)")
    }
    return nil
}

private func replayFailureAsync(_ body: () async throws -> Void) async -> PropertyFailureError? {
    do {
        try await body()
    } catch let error as PropertyFailureError {
        return error
    } catch {
        Issue.record("unexpected error: \(error)")
    }
    return nil
}

@Test(.tearProperty(profile: replayCommandProfile, seed: 1))
func replayFilterFreeFunction() async throws {
    let error = await replayFailureAsync {
        try await checkPropertyAsync(
            Gen.int(in: 0...10),
            examples: [.case(5)],
            config: PropertyConfig(seed: 1, environment: ["PBT_FAILURE_DIR": "none"])
        ) { cx, n in
            try cx.assert(n < 5, "n < 5")
        }
    }
    let report = try #require(error?.report)
    #expect(
        report.replayFrameworkCommand
            == "swift test --filter '^TearPBTTests\\.replayFilterFreeFunction\\(\\)(/.*)?$'"
    )
}

@Suite("Replay filter commands")
struct ReplayCommandTests {
    @Test(.tearProperty(profile: replayCommandProfile, seed: 1))
    func suiteMember() throws {
        let error = replayFailure {
            try checkProperty(
                Gen.int(in: 0...10),
                examples: [.case(5)],
                config: PropertyConfig(seed: 1, environment: ["PBT_FAILURE_DIR": "none"])
            ) { cx, n in
                try cx.assert(n < 5, "suite n < 5")
            }
        }
        let report = try #require(error?.report)
        #expect(
            report.replayFrameworkCommand
                == "swift test --filter '^TearPBTTests\\.ReplayCommandTests/suiteMember\\(\\)(/.*)?$'"
        )
    }

    @Test(.tearProperty(profile: replayCommandProfile, seed: 1))
    func prefixSiblingTarget() throws {
        let error = replayFailure {
            try checkProperty(
                Gen.int(in: 0...10),
                examples: [.case(5)],
                config: PropertyConfig(seed: 1, environment: ["PBT_FAILURE_DIR": "none"])
            ) { cx, n in
                try cx.assert(n < 5, "target n < 5")
            }
        }
        let report = try #require(error?.report)
        #expect(
            report.replayFrameworkCommand
                == "swift test --filter '^TearPBTTests\\.ReplayCommandTests/prefixSiblingTarget\\(\\)(/.*)?$'"
        )
        let prefix = "swift test --filter '"
        #expect(report.replayFrameworkCommand.hasPrefix(prefix))
        #expect(report.replayFrameworkCommand.hasSuffix("'"))
        let pattern = String(report.replayFrameworkCommand.dropFirst(prefix.count).dropLast())
        let regex = try NSRegularExpression(pattern: pattern)
        func matches(_ text: String) -> Bool {
            regex.firstMatch(in: text, range: NSRange(text.startIndex..., in: text)) != nil
        }
        #expect(matches("TearPBTTests.ReplayCommandTests/prefixSiblingTarget()/ReplayCommandTests.swift:1:1"))
        #expect(!matches("TearPBTTests.ReplayCommandTests/prefixSiblingTargetExtra()/ReplayCommandTests.swift:1:1"))
    }

    @Test(.tearProperty(profile: replayCommandProfile, seed: 1))
    func prefixSiblingTargetExtra() throws {
        let error = replayFailure {
            try checkProperty(
                Gen.int(in: 0...10),
                examples: [.case(5)],
                config: PropertyConfig(seed: 1, environment: ["PBT_FAILURE_DIR": "none"])
            ) { cx, n in
                try cx.assert(n < 5, "extra n < 5")
            }
        }
        let report = try #require(error?.report)
        #expect(
            report.replayFrameworkCommand
                == "swift test --filter '^TearPBTTests\\.ReplayCommandTests/prefixSiblingTargetExtra\\(\\)(/.*)?$'"
        )
    }

    @Test("a known identity escapes regex metacharacters and an unknown identity is unfiltered")
    func filterEscapingAndFallback() {
        #expect(swiftTestingReplayCommand(for: nil) == "swift test")
        #expect(
            swiftTestingReplayCommand(for: "Mod.Suite/f(a:b)?")
                == "swift test --filter '^Mod\\.Suite/f\\(a:b\\)\\?(/.*)?$'"
        )
    }
}

