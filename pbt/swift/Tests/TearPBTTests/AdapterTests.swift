import Foundation
import Testing
import TearPBT
import TearPBTSwiftTesting

private let customFastProfile = Profile(
    name: "trait-fast",
    maxRuns: 17,
    targetSteps: 0
)

@Suite("Swift Testing Trait Adapter")
struct AdapterTests {
    @Test(.tearProperty(profile: customFastProfile, seed: 999))
    func swiftTestingTraitPropagatesProfileAndSeed() throws {
        var executedRuns = 0
        var firstSeenValue: Int?
        try checkProperty(
            .int(in: 0...1_000_000),
            config: PropertyConfig(environment: ["PBT_FAILURE_DIR": "none"])
        ) { _, n in
            if firstSeenValue == nil {
                firstSeenValue = n
            }
            executedRuns += 1
        }
        // Inherited customFastProfile.maxRuns == 17 and deterministic seed == 999 from @Test(.tearProperty(...))
        #expect(executedRuns == 17)

        let expectedSubseed = deriveSubseed(baseSeed: 999, index: 0, streamTag: SubseedTag.runIndex)
        let refSrc = ChoiceSource(rng: SplitMix64(seed: expectedSubseed), biasEnabled: true)
        let expectedFirst = try Gen.int(in: 0...1_000_000).drawRoot(from: refSrc)
        #expect(firstSeenValue == expectedFirst)
    }

    @Test(.tearProperty(seed: 999, maxRuns: 4))
    func swiftTestingTraitMaxRunsOverridesTheProfile() throws {
        var executedRuns = 0
        try checkProperty(
            .int(in: 0...1_000),
            config: PropertyConfig(environment: ["PBT_FAILURE_DIR": "none"])
        ) { _, _ in
            executedRuns += 1
        }
        #expect(executedRuns == 4)
    }
}

private let nestedTraitProfile = Profile(
    name: "nested-trait-fast",
    maxRuns: 7,
    targetSteps: 0
)

@Suite("Nested Swift Testing trait inheritance", .tearProperty(profile: nestedTraitProfile, seed: 321))
struct NestedTraitInheritanceTests {
    /// The inner suite and test set nothing, so they keep the outer suite's profile, seed and stats.
    @Suite("inner suite without settings")
    struct InnerSuiteWithoutSettings {
        @Test(.tearProperty())
        func inheritsOuterSuiteSettings() throws {
            var executedRuns = 0
            var firstSeenValue: Int?
            try checkProperty(
                .int(in: 0...1_000_000),
                config: PropertyConfig(environment: ["PBT_FAILURE_DIR": "none"])
            ) { _, n in
                if firstSeenValue == nil { firstSeenValue = n }
                executedRuns += 1
            }
            #expect(executedRuns == nestedTraitProfile.maxRuns)
            let expectedSubseed = deriveSubseed(baseSeed: 321, index: 0, streamTag: SubseedTag.runIndex)
            let refSrc = ChoiceSource(rng: SplitMix64(seed: expectedSubseed), biasEnabled: true)
            let expectedFirst = try Gen.int(in: 0...1_000_000).drawRoot(from: refSrc)
            #expect(firstSeenValue == expectedFirst)
        }

        /// Settings the inner test sets itself still win over the outer suite's.
        @Test(.tearProperty(seed: 555, maxRuns: 3))
        func innerSettingsWinOverTheOuterSuite() throws {
            var executedRuns = 0
            var firstSeenValue: Int?
            try checkProperty(
                .int(in: 0...1_000_000),
                config: PropertyConfig(environment: ["PBT_FAILURE_DIR": "none"])
            ) { _, n in
                if firstSeenValue == nil { firstSeenValue = n }
                executedRuns += 1
            }
            #expect(executedRuns == 3)
            let expectedSubseed = deriveSubseed(baseSeed: 555, index: 0, streamTag: SubseedTag.runIndex)
            let refSrc = ChoiceSource(rng: SplitMix64(seed: expectedSubseed), biasEnabled: true)
            let expectedFirst = try Gen.int(in: 0...1_000_000).drawRoot(from: refSrc)
            #expect(firstSeenValue == expectedFirst)
        }
    }
}
