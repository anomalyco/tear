import Foundation
import Testing
@testable import TearPBT

/// How a scenario sets `PropertyConfig.slowCaseMs`: absent keeps the profile's limit,
/// `.limit(nil)` removes it, and `.limit(n)` sets one.
private enum SlowCaseBudget: Sendable {
    case absent
    case limit(Int?)
}

/// One generated combination of code budgets, `PBT_PROFILE` and `PBT_MAX_RUNS`.
private struct RunBudgetScenario: Sendable {
    var maxRuns: Int?
    var targetSteps: Int?
    var maxShrinkTrials: Int?
    var maxShrinkStalls: Int?
    var slowCaseMs: SlowCaseBudget
    var profileName: String?
    var envMaxRuns: Int?
}

private func optionalBudget(_ range: ClosedRange<Int>) -> Gen<Int?> {
    Gen.oneOf([
        Gen.constant(Int?.none),
        Gen.int(in: range).map { Int?.some($0) },
    ])
}

private let runBudgetScenarioGen: Gen<RunBudgetScenario> = {
    let slowCase: Gen<SlowCaseBudget> = Gen.oneOf([
        Gen.constant(.absent),
        Gen.constant(.limit(nil)),
        Gen.int(in: 0...10_000).map { .limit($0) },
    ])
    let names: [String?] = [nil, "", "  ", "pr", "nightly", "replay", "profile-budget-property"]
    let profileName = Gen.constantFrom(names)
    let envMaxRuns: Gen<Int?> = Gen.frequency([
        (4, Gen.constant(Int?.none)),
        (2, Gen.int(in: 1...50_000).map { Int?.some($0) }),
        (1, Gen.constant(Int?.some(4_294_967_295))),
    ])
    return Gen.tuple(
        optionalBudget(0...10_000),
        optionalBudget(0...1_000),
        optionalBudget(0...5_000),
        optionalBudget(0...1_000),
        slowCase,
        profileName,
        envMaxRuns
    ).map { fields in
        RunBudgetScenario(
            maxRuns: fields.0,
            targetSteps: fields.1,
            maxShrinkTrials: fields.2,
            maxShrinkStalls: fields.3,
            slowCaseMs: fields.4,
            profileName: fields.5,
            envMaxRuns: fields.6
        )
    }
}()

/// One generated `PBT_MAX_VALUE_CHARS` / `maxValueChars` combination.
private enum EnvValueChars: Sendable {
    case absent
    case blank
    case value(Int)
}

private struct ValueCharsScenario: Sendable {
    var configChars: Int?
    var envChars: EnvValueChars
}

private let valueCharsScenarioGen: Gen<ValueCharsScenario> = {
    let configChars = optionalBudget(0...50_000)
    let envChars: Gen<EnvValueChars> = Gen.oneOf([
        Gen.constant(.absent),
        Gen.constant(.blank),
        Gen.int(in: 0...50_000).map { .value($0) },
    ])
    return Gen.tuple(configChars, envChars).map {
        ValueCharsScenario(configChars: $0.0, envChars: $0.1)
    }
}()

/// A fast profile for the meta-properties below: enough runs to hit every combination,
/// no slow-case health check, and no failure files.
private func verificationConfig(seed: UInt64, name: String, runs: Int = 300) -> PropertyConfig {
    var cfg = PropertyConfig(seed: seed)
    cfg.profile = Profile(name: name, maxRuns: runs, targetSteps: 0, slowCaseMs: nil)
    cfg.environment = ["PBT_FAILURE_DIR": "none"]
    return cfg
}

@Suite("Per-property budget options")
struct PropertyOptionsTests {
    private func resolved(_ config: PropertyConfig, _ env: [String: String] = [:]) throws -> ResolvedRunSettings {
        var config = config
        config.environment = ["PBT_FAILURE_DIR": "none"].merging(env) { a, _ in a }
        return try resolveRunSettings(config: config, fileID: "PropertyOptions.swift", function: "property()")
    }

    @Test("PropertyConfig budgets refine the configured profile; PBT_PROFILE and PBT_MAX_RUNS win")
    func configBudgetsAndPrecedence() throws {
        let base = Profile(name: "base", maxRuns: 30, targetSteps: 4, maxShrinkTrials: 5, maxShrinkStalls: 6, slowCaseMs: 7)

        let untouched = try resolved(PropertyConfig(profile: base))
        #expect(untouched.profile.maxRuns == 30)
        #expect(untouched.profile.targetSteps == 4)
        #expect(untouched.profile.maxShrinkTrials == 5)
        #expect(untouched.profile.maxShrinkStalls == 6)
        #expect(untouched.profile.slowCaseMs == 7)
        #expect(untouched.maxValueChars == defaultMaxValueChars)

        let overrides = try resolved(PropertyConfig(
            profile: base,
            maxRuns: 8,
            targetSteps: 1,
            maxShrinkTrials: 2,
            maxShrinkStalls: 3,
            slowCaseMs: .some(nil),
            maxValueChars: 4
        ))
        #expect(overrides.profile.maxRuns == 8)
        #expect(overrides.profile.targetSteps == 1)
        #expect(overrides.profile.maxShrinkTrials == 2)
        #expect(overrides.profile.maxShrinkStalls == 3)
        #expect(overrides.profile.slowCaseMs == nil)
        #expect(overrides.maxValueChars == 4)

        // PBT_PROFILE replaces the code profile and every code budget in it (§5.2) ...
        let envProfile = try resolved(
            PropertyConfig(
                profile: base,
                maxRuns: 7,
                targetSteps: 1,
                maxShrinkTrials: 2,
                maxShrinkStalls: 3,
                slowCaseMs: 5
            ),
            ["PBT_PROFILE": "nightly"]
        )
        #expect(envProfile.profile.maxRuns == 1_000)
        #expect(envProfile.profile.targetSteps == 250)
        #expect(envProfile.profile.maxShrinkTrials == 5_000)
        #expect(envProfile.profile.maxShrinkStalls == 500)
        #expect(envProfile.profile.slowCaseMs == 10_000)
        // ... and PBT_MAX_RUNS / PBT_MAX_VALUE_CHARS still beat both.
        #expect(
            try resolved(PropertyConfig(maxRuns: 8), ["PBT_PROFILE": "nightly", "PBT_MAX_RUNS": "9"])
                .profile.maxRuns == 9
        )
        #expect(try resolved(PropertyConfig(maxRuns: 8), ["PBT_MAX_RUNS": "9"]).profile.maxRuns == 9)
        #expect(try resolved(PropertyConfig(maxValueChars: 4), ["PBT_MAX_VALUE_CHARS": "6"]).maxValueChars == 6)
    }

    @Test("maxValueChars falls back to the §12.2 default, from the run's own environment")
    func maxValueCharsDefault() throws {
        #expect(try resolved(PropertyConfig()).maxValueChars == defaultMaxValueChars)
        #expect(try resolved(PropertyConfig(maxValueChars: 4)).maxValueChars == 4)
    }

    @Test("negative maxValueChars in PropertyConfig is a configuration error")
    func negativeMaxValueCharsConfig() {
        #expect(throws: PropertyConfigurationError.invalidMaxValueChars("-1")) {
            _ = try resolveRunSettings(
                config: PropertyConfig(environment: ["PBT_FAILURE_DIR": "none"], maxValueChars: -1),
                fileID: "PropertyOptions.swift",
                function: "property()"
            )
        }
        // The option is invalid even when PBT_MAX_VALUE_CHARS would override it.
        #expect(throws: PropertyConfigurationError.invalidMaxValueChars("-1")) {
            _ = try resolveRunSettings(
                config: PropertyConfig(
                    environment: ["PBT_FAILURE_DIR": "none", "PBT_MAX_VALUE_CHARS": "3"],
                    maxValueChars: -1
                ),
                fileID: "PropertyOptions.swift",
                function: "property()"
            )
        }
    }

    @Test("checkProperty(maxRuns:) caps one property's run count without a custom profile")
    func checkPropertyMaxRuns() async throws {
        var runs = 0
        try checkProperty(Gen.int(in: 0...100), maxRuns: 7, failureDir: "none") { _, _ in runs += 1 }
        #expect(runs == 7)

        var configured = 0
        try checkProperty(
            Gen.int(in: 0...100),
            config: PropertyConfig(environment: ["PBT_FAILURE_DIR": "none"], maxRuns: 11)
        ) { _, _ in configured += 1 }
        #expect(configured == 11)

        var envCapped = 0
        try checkProperty(
            Gen.int(in: 0...100),
            config: PropertyConfig(
                environment: ["PBT_FAILURE_DIR": "none", "PBT_MAX_RUNS": "3"],
                maxRuns: 11
            )
        ) { _, _ in envCapped += 1 }
        #expect(envCapped == 3)

        // PBT_PROFILE replaces the profile a code budget refines, for the whole run (§5.2).
        ProfileRegistry.register(Profile(name: "opts-env-profile", maxRuns: 4, targetSteps: 0))
        var envProfileRuns = 0
        try checkProperty(
            Gen.int(in: 0...100),
            config: PropertyConfig(
                environment: ["PBT_FAILURE_DIR": "none", "PBT_PROFILE": "opts-env-profile"],
                maxRuns: 9
            )
        ) { _, _ in envProfileRuns += 1 }
        #expect(envProfileRuns == 4)

        var asyncRuns = 0
        try await checkPropertyAsync(Gen.int(in: 0...100), maxRuns: 5, failureDir: "none") { _, _ in asyncRuns += 1 }
        #expect(asyncRuns == 5)
    }

    @Test("PBT_PROFILE replaces every code budget, and PBT_MAX_RUNS still wins over both")
    func profileReplacesCodeBudgetsProperty() throws {
        ProfileRegistry.register(Profile(
            name: "profile-budget-property",
            maxRuns: 37,
            targetSteps: 9,
            maxShrinkTrials: 11,
            maxShrinkStalls: 13,
            slowCaseMs: 17
        ))
        try checkProperty(
            runBudgetScenarioGen,
            config: verificationConfig(seed: 20_261_207, name: "profile-budget-verify")
        ) { cx, scenario in
            var config = PropertyConfig(
                profile: .pr,
                maxRuns: scenario.maxRuns,
                targetSteps: scenario.targetSteps,
                maxShrinkTrials: scenario.maxShrinkTrials,
                maxShrinkStalls: scenario.maxShrinkStalls
            )
            switch scenario.slowCaseMs {
            case .absent:
                config.slowCaseMs = nil
            case .limit(let value):
                config.slowCaseMs = .some(value)
            }
            var env: [String: String] = ["PBT_FAILURE_DIR": "none"]
            if let name = scenario.profileName { env["PBT_PROFILE"] = name }
            if let runs = scenario.envMaxRuns { env["PBT_MAX_RUNS"] = String(runs) }
            config.environment = env

            // §5.2: code budgets refine the configured profile, PBT_PROFILE replaces it and its
            // budgets, and PBT_MAX_RUNS is the one override applied after the profile.
            var expected = Profile.pr
            if let runs = scenario.maxRuns { expected.maxRuns = runs }
            if let steps = scenario.targetSteps { expected.targetSteps = steps }
            if let trials = scenario.maxShrinkTrials { expected.maxShrinkTrials = trials }
            if let stalls = scenario.maxShrinkStalls { expected.maxShrinkStalls = stalls }
            switch scenario.slowCaseMs {
            case .absent: break
            case .limit(let value): expected.slowCaseMs = value
            }

            let rawProfile = scenario.profileName?.trimmingCharacters(in: .whitespacesAndNewlines)
            let profileName = (rawProfile?.isEmpty == false) ? rawProfile : nil
            if let name = profileName {
                if name == "replay" {
                    // Without PBT_REPLAY the replay profile is a configuration error, not a run.
                    do {
                        _ = try resolveRunSettings(
                            config: config,
                            fileID: "PropertyOptions.swift",
                            function: "property()"
                        )
                        try cx.fail("PBT_PROFILE=replay resolved without PBT_REPLAY")
                    } catch let error as PropertyConfigurationError {
                        try cx.assert(error == .missingReplayToken, "unexpected configuration error \(error)")
                    }
                    return
                }
                guard let named = ProfileRegistry.lookup(name) else {
                    try cx.fail("PBT_PROFILE='\(name)' is not registered")
                }
                expected = named
            }
            if let runs = scenario.envMaxRuns { expected.maxRuns = runs }

            let settings = try resolveRunSettings(
                config: config,
                fileID: "PropertyOptions.swift",
                function: "property()"
            )
            let got = settings.profile
            try cx.assert(
                got.name == expected.name
                    && got.maxRuns == expected.maxRuns
                    && got.targetSteps == expected.targetSteps
                    && got.maxShrinkTrials == expected.maxShrinkTrials
                    && got.maxShrinkStalls == expected.maxShrinkStalls
                    && got.slowCaseMs == expected.slowCaseMs
                    && got.totalGenerationTimeoutMs == expected.totalGenerationTimeoutMs,
                "PBT_PROFILE=\(scenario.profileName ?? "unset") with code budgets "
                    + "[runs \(String(describing: scenario.maxRuns)), steps \(String(describing: scenario.targetSteps)), "
                    + "trials \(String(describing: scenario.maxShrinkTrials)), stalls \(String(describing: scenario.maxShrinkStalls)), "
                    + "slow \(String(describing: scenario.slowCaseMs))] and PBT_MAX_RUNS=\(String(describing: scenario.envMaxRuns)): "
                    + "got \(settings.profile), expected \(expected)"
            )
        }
    }

    @Test("maxValueChars resolves to env ?? config ?? default, from the run's own environment")
    func maxValueCharsFromRunEnvironmentProperty() throws {
        try checkProperty(
            valueCharsScenarioGen,
            config: verificationConfig(seed: 20_261_207, name: "value-chars-verify")
        ) { cx, scenario in
            var env: [String: String] = ["PBT_FAILURE_DIR": "none"]
            let expected: Int
            switch scenario.envChars {
            case .absent:
                expected = scenario.configChars ?? defaultMaxValueChars
            case .blank:
                env["PBT_MAX_VALUE_CHARS"] = "   "
                expected = scenario.configChars ?? defaultMaxValueChars
            case .value(let value):
                env["PBT_MAX_VALUE_CHARS"] = String(value)
                expected = value
            }

            var config = PropertyConfig(maxValueChars: scenario.configChars)
            // A dictionary isolates the run from the shell's PBT_* variables, so only this
            // dictionary's PBT_MAX_VALUE_CHARS can affect the resolved value.
            config.environment = env
            let settings = try resolveRunSettings(
                config: config,
                fileID: "PropertyOptions.swift",
                function: "property()"
            )
            try cx.assert(
                settings.maxValueChars == expected,
                "maxValueChars \(String(describing: scenario.configChars)) and "
                    + "PBT_MAX_VALUE_CHARS \(scenario.envChars): got \(settings.maxValueChars), expected \(expected)"
            )
        }
    }
}
