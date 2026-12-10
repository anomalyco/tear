import Foundation
import Testing
import TearPBT

@Suite("The Phase 3 time budget (D30)")
struct ProfileBudgetTests {
    @Test("2. total_generation_timeout_ms is a profile setting, and rejected trials count toward it")
    func generationBudget() {
        let profile = Profile(name: "tight", maxRuns: 100, slowCaseMs: nil, totalGenerationTimeoutMs: 30)
        var health: HealthCheckKind?
        do {
            try checkProperty(Gen.int(in: 0...9), config: PropertyConfig(profile: profile, seed: 1, environment: ["PBT_FAILURE_DIR": "none"])) { cx, _ in
                Thread.sleep(forTimeInterval: 0.01)
                try cx.assume(false)
            }
        } catch let err as PropertyFailureError {
            health = err.healthCheck
        } catch {
            Issue.record("unexpected error: \(error)")
        }
        #expect(health == .tooSlow)
        #expect(Profile.pr.totalGenerationTimeoutMs == 30_000)
        #expect(Profile.nightly.totalGenerationTimeoutMs == nil)
    }
}
