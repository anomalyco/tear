import Foundation
import Testing
import TearPBT

/// Swift Testing TestTrait & SuiteTrait integrating TearPBT properties with @Test(.tearProperty(...)) (§12, API.md §1).
///
/// Propagates profile, seed, and statistics settings via @TaskLocal scope, formats failures with
/// Issue.record(Comment(rawValue: report)), and attaches the replay token.
public struct TearPropertyTrait: TestTrait, SuiteTrait, TestScoping, Sendable {
    public let profile: Profile
    public let seed: UInt64?
    public let maxRuns: Int?
    public let showStats: Bool

    public var isRecursive: Bool { true }

    public init(profile: Profile = .pr, seed: UInt64? = nil, maxRuns: Int? = nil, showStats: Bool = false) {
        self.profile = profile
        self.seed = seed
        self.maxRuns = maxRuns
        self.showStats = showStats
    }

    public func provideScope(
        for test: Test,
        testCase: Test.Case?,
        performing function: @Sendable () async throws -> Void
    ) async throws {
        // A trait on a nested `@Suite`/`@Test` refines the enclosing one instead of replacing it:
        // settings this trait leaves unset keep the values an outer `.tearProperty(...)` set.
        let inherited = PBT.ambientTraitOverrides
        let overrides = AmbientTraitOverrides(
            profile: profile == .pr ? (inherited?.profile ?? profile) : profile,
            seed: seed ?? inherited?.seed,
            maxRuns: maxRuns ?? inherited?.maxRuns,
            showStats: showStats || (inherited?.showStats ?? false),
            testName: test.displayName ?? test.name
        )
        do {
            try await PBT.$ambientTraitOverrides.withValue(overrides) {
                try await function()
            }
        } catch let failure as PropertyFailureError {
            let formatted = "\n" + failure.report.formatted()
            Issue.record(Comment(rawValue: formatted))
            if let token = failure.report.replayToken {
                Attachment.record(token, named: "replay-token.txt")
            }
        }
    }
}

extension Trait where Self == TearPropertyTrait {
    /// Configures a @Test or @Suite as a TearPBT property test (§12, API.md §1).
    public static func tearProperty(
        profile: Profile = .pr,
        seed: UInt64? = nil,
        maxRuns: Int? = nil,
        showStats: Bool = false
    ) -> Self {
        TearPropertyTrait(profile: profile, seed: seed, maxRuns: maxRuns, showStats: showStats)
    }
}
