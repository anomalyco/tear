import Foundation
import Testing
import TearPBT
#if canImport(Glibc)
import Glibc
#elseif canImport(Darwin)
import Darwin
#endif

@Suite("Configuration errors and report shape (S2-08, S2-09)")
struct ConfigAndReportTests {
    private func failure(_ body: () throws -> Void) -> PropertyFailureError? {
        do {
            try body()
        } catch let err as PropertyFailureError {
            return err
        } catch {
            Issue.record("unexpected error: \(error)")
        }
        return nil
    }

    @Test("PBT_MAX_RUNS past the core's u32 run count is a configuration error")
    func maxRunsOverflow() throws {
        #expect(throws: PropertyConfigurationError.invalidMaxRuns("5000000000")) {
            try parseMaxRunsEnv("5000000000")
        }
        #expect(try parseMaxRunsEnv("4294967295") == 4_294_967_295)
        #expect(throws: PropertyConfigurationError.invalidMaxRuns("5000000000")) {
            try checkProperty(Gen.int(in: 0...9), config: PropertyConfig(environment: ["PBT_FAILURE_DIR": "none", "PBT_MAX_RUNS": "5000000000"])) { _, _ in }
        }
    }

    @Test("Profile counts outside [0, UInt32.max] are an error, not a trap")
    func profileCountOutOfRange() {
        for profile in [
            Profile(name: "neg-runs", maxRuns: -1),
            Profile(name: "neg-steps", targetSteps: -1),
            Profile(name: "neg-trials", maxShrinkTrials: -1),
            Profile(name: "big-stalls", maxShrinkStalls: Int(UInt32.max) + 1),
        ] {
            var thrown: Error?
            do {
                try checkProperty(Gen.int(in: 0...9), config: PropertyConfig(profile: profile, seed: 1, environment: ["PBT_FAILURE_DIR": "none"])) { _, _ in }
            } catch {
                thrown = error
            }
            #expect((thrown as? CoreError)?.message.contains("must be an integer in [0, 4294967295]") == true, "\(profile.name)")
        }
    }

    @Test("profile replay without PBT_REPLAY is a configuration error, not an exploration")
    func replayProfileNeedsToken() {
        nonisolated(unsafe) var calls = 0
        #expect(throws: PropertyConfigurationError.missingReplayToken) {
            try checkProperty(Gen.int(in: 0...9), config: PropertyConfig(profile: .replay, environment: ["PBT_FAILURE_DIR": "none"])) { _, _ in calls += 1 }
        }
        #expect(throws: PropertyConfigurationError.missingReplayToken) {
            try checkProperty(Gen.int(in: 0...9), config: PropertyConfig(environment: ["PBT_FAILURE_DIR": "none", "PBT_PROFILE": "replay"])) { _, _ in calls += 1 }
        }
        #expect(calls == 0)
    }

    @Test("a failing replay and a FlakyFailure report no shrink they didn't do")
    func unshrunkReports() throws {
        let first = try #require(failure {
            try checkProperty(Gen.int(in: 0...100), config: PropertyConfig(seed: 3, environment: ["PBT_FAILURE_DIR": "none"])) { cx, x in
                try cx.assert(x < 10, "x=\(x)")
            }
        })
        #expect(first.report.initialAtomCount != nil)
        let token = try #require(first.report.replayToken)

        let replayed = try #require(failure {
            try checkProperty(Gen.int(in: 0...100), config: PropertyConfig(environment: ["PBT_FAILURE_DIR": "none", "PBT_REPLAY": token])) { cx, x in
                try cx.assert(x < 10, "x=\(x)")
            }
        })
        #expect(replayed.report.initialAtomCount == nil)
        #expect(replayed.report.minimalAtomCount == nil)
        #expect(!replayed.report.formatted().contains("shrunk from"))

        nonisolated(unsafe) var calls = 0
        let flaky = try #require(failure {
            try checkProperty(Gen.int(in: 0...100), config: PropertyConfig(seed: 7, environment: ["PBT_FAILURE_DIR": "none"])) { cx, _ in
                calls += 1
                try cx.assert(calls != 3, "transient")
            }
        })
        #expect(flaky.healthCheck == .flakyFailure)
        #expect(flaky.report.initialAtomCount == nil)
        #expect(!flaky.report.formatted().contains("shrunk from"))
    }

    @Test("a failure without a replay token prints the normative Replay seed: line")
    func noTokenReplaySeedLine() throws {
        let err = try #require(failure {
            try checkProperty(
                Gen.int(in: 0...1_000),
                config: PropertyConfig(
                    seed: 1,
                    replayCommand: "swift test --filter filter-too-much",
                    environment: ["PBT_FAILURE_DIR": "none"]
                )
            ) { _, x in
                try assume(x == 999_999) // always false: trips FilterTooMuch
            }
        })
        #expect(err.report.replayToken == nil)
        let text = err.report.formatted()
        #expect(
            text.contains("  Replay seed:      PBT_SEED=\(err.report.masterSeed) swift test --filter filter-too-much"),
            "\(text)"
        )
        #expect(!text.contains("Re-run seed:"), "\(text)")
    }

    @Test("PBT_MAX_VALUE_CHARS in config.environment limits the printed counterexample")
    func maxValueCharsFromConfig() throws {
        let err = try #require(failure {
            try checkProperty(
                Gen.int(in: 1_000_000...2_000_000),
                config: PropertyConfig(seed: 1, environment: ["PBT_FAILURE_DIR": "none", "PBT_MAX_VALUE_CHARS": "3"])
            ) { cx, _ in
                try cx.fail("always")
            }
        })
        let text = err.report.formatted()
        #expect(text.contains("    100… (4 more characters)"), "\(text)")
    }

    @Test("failureDir sets the failure directory, and PBT_FAILURE_DIR still overrides it")
    func failureDirOption() throws {
        let dir = FileManager.default.temporaryDirectory
            .appendingPathComponent("tear-pbt-failure-dir-\(UUID().uuidString)")
        let envDir = FileManager.default.temporaryDirectory
            .appendingPathComponent("tear-pbt-failure-dir-env-\(UUID().uuidString)")
        defer {
            try? FileManager.default.removeItem(at: dir)
            try? FileManager.default.removeItem(at: envDir)
        }

        #expect(FailureDatabase.resolve(environment: [:], overrideDirectory: "none").directory == nil)
        #expect(
            FailureDatabase.resolve(environment: [:], overrideDirectory: dir.path).directory?.standardizedFileURL.path
                == dir.standardizedFileURL.path
        )
        #expect(
            FailureDatabase.resolve(environment: ["PBT_FAILURE_DIR": envDir.path], overrideDirectory: "none")
                .directory?.standardizedFileURL.path == envDir.standardizedFileURL.path
        )

        func failing(_ testId: String, _ config: PropertyConfig) -> PropertyFailureError? {
            failure {
                try checkProperty(Gen.int(in: 0...10), config: config) { cx, _ in
                    try cx.fail("always")
                }
            }
        }

        let fromOption = try #require(failing(
            "failure-dir-option",
            PropertyConfig(testId: "failure-dir-option", seed: 1, failureDir: dir.path, environment: [:])
        ))
        #expect(fromOption.report.persistedPath?.hasPrefix(dir.standardizedFileURL.path) == true)
        #expect(FailureDatabase(directory: dir).loadEntries(testId: "failure-dir-option").count == 1)

        let disabled = try #require(failing(
            "failure-dir-none",
            PropertyConfig(testId: "failure-dir-none", seed: 1, failureDir: "none", environment: [:])
        ))
        #expect(disabled.report.persistedPath == nil)

        let overridden = try #require(failing(
            "failure-dir-env",
            PropertyConfig(
                testId: "failure-dir-env",
                seed: 1,
                failureDir: "none",
                environment: ["PBT_FAILURE_DIR": envDir.path]
            )
        ))
        #expect(overridden.report.persistedPath?.hasPrefix(envDir.standardizedFileURL.path) == true)
        #expect(FailureDatabase(directory: envDir).loadEntries(testId: "failure-dir-env").count == 1)
    }

    @Test("the boolean predicate overload reports only its verdict, not the failing value")
    func predicateFailureKeepsDetailShort() throws {
        let value = String(repeating: "x", count: 20_000)
        let err = try #require(failure {
            try checkProperty(
                Gen<String>.constant(value),
                config: PropertyConfig(seed: 1, environment: ["PBT_FAILURE_DIR": "none", "PBT_MAX_VALUE_CHARS": "100"])
            ) { (candidate: String) throws -> Bool in
                candidate.isEmpty
            }
        })
        #expect(err.report.detailMessage == "predicate returned false")
        let text = err.report.formatted()
        #expect(text.contains("  Detail:  predicate returned false"), "\(text)")
        #expect(!text.contains(String(repeating: "x", count: 20_000)), "the failing value leaked into the report")
    }

    @Test("formatted() uses maxValueChars or the default, not process PBT_MAX_VALUE_CHARS")
    func formattedIgnoresProcessMaxValueChars() {
        let previous = ProcessInfo.processInfo.environment["PBT_MAX_VALUE_CHARS"]
        setenv("PBT_MAX_VALUE_CHARS", "2", 1)
        defer {
            if let previous {
                setenv("PBT_MAX_VALUE_CHARS", previous, 1)
            } else {
                unsetenv("PBT_MAX_VALUE_CHARS")
            }
        }
        let report = PropertyFailureReport(
            testId: "suite/prop",
            propertyId: "detail",
            propertyTitle: "process env isolation",
            outcomeLabel: "assertionFailed",
            detailMessage: "abcdefghij",
            masterSeed: 1,
            initialAtomCount: nil,
            minimalAtomCount: nil,
            shrinkTrials: 0,
            shrinkElapsedSeconds: 0,
            counterexampleDescription: nil,
            replayToken: nil,
            secondaryBugs: [],
            persistedPath: nil,
            replayFrameworkCommand: "swift test",
            statisticsSection: nil,
            maxValueChars: nil
        )
        let text = report.formatted()
        #expect(text.contains("  Detail:  abcdefghij"), "\(text)")
        #expect(!text.contains("more characters"), "\(text)")
    }

    @Test("PBT_MAX_VALUE_CHARS caps the Detail line as well as the counterexample")
    func detailMessageIsTruncated() {
        let report = PropertyFailureReport(
            testId: "suite/prop",
            propertyId: "predicate",
            propertyTitle: "detail truncation",
            outcomeLabel: "assertionFailed",
            detailMessage: String(repeating: "d", count: 50),
            masterSeed: 1,
            initialAtomCount: nil,
            minimalAtomCount: nil,
            shrinkTrials: 0,
            shrinkElapsedSeconds: 0,
            counterexampleDescription: nil,
            replayToken: nil,
            secondaryBugs: [],
            persistedPath: nil,
            replayFrameworkCommand: "swift test",
            statisticsSection: nil,
            maxValueChars: 10
        )
        let text = report.formatted()
        #expect(text.contains("  Detail:  dddddddddd… (40 more characters)"), "\(text)")
    }
}
