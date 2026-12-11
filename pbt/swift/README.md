# TearPBT (Swift)

`TearPBT` is tear's **Swift 6** property-based testing library: generate inputs, check a property across them, and shrink a failure to a minimal input. Generators, your property, settings and the Swift Testing and XCTest adapters are Swift; the engine behind them (the run loop, the PRNG, shrinking, tokens, saved failures, statistics, coverage and targeting) is `tear-pbt-core`, the same Rust code the Rust and TypeScript libraries run, linked as a static library through its C ABI (`crates/tear-pbt-ffi`). Bit-for-bit draws, shrinks and `tpbt2_` tokens are checked across all 6 conformance families (1,955/1,955 cases) by `pbt/spec/verify.ts`.

The library ships prebuilt in `Artifacts/`: `TearPBTCore.artifactbundle` (Linux x86_64 and aarch64; SwiftPM picks it up as a static-library artifact bundle, which needs a **Swift 6.2** toolchain) and `TearPBTCore.xcframework` (macOS, iOS and the iOS simulator, arm64). Users need no Rust toolchain. `bun scripts/build-core.ts` rebuilds both (`--check` verifies the committed ones); see [`docs/architecture/pbt-bindings.md`](../../docs/architecture/pbt-bindings.md). Async property bodies run with `checkPropertyAsync`, and a run keeps working when its task resumes on another thread.

It is pure property-based testing. Sequences of actions against a stateful system, actor races and temporal properties are model-based testing: drive the app from a `tear-mbt-core` model through a Swift host (`hosts/swift`).

---

## Toolchain & Building

`TearPBT` needs a **Swift 6.2** toolchain on Linux (for the static-library artifact bundle; tested with **Swift 6.2.3** on Linux `x86_64`) and targets macOS 15+ / iOS 18+ on Apple platforms (the XCFramework slices are built on Linux and not yet tested on Apple hardware). Both `pbt/swift/Package.swift` and the repository-root `Package.swift` compile in Swift 6 strict concurrency mode with no package dependencies:

```sh
# Build and run all Swift Testing + XCTest suites (always pass -j 2 on shared hosts)
swift build -j 2 --package-path pbt/swift
swift test -j 2 --package-path pbt/swift

# Run the cross-language conformance suite (all 6 families: 1955/1955 at 100%)
bun pbt/spec/verify.ts --runner swift
```

---

## Properties & Framework Adapters

### Swift Testing (`TearPBTSwiftTesting`)

Attach `.tearProperty(profile:seed:maxRuns:showStats:)` to any `@Test` or `@Suite`. On failure, `TearPBTSwiftTesting` shrinks the choice tape, records the formatted §12.2 report via `Issue.record`, and attaches `replay-token.txt` via `Attachment.record`. The report ends with `Replay natively:  PBT_REPLAY=tpbt2_…`, or with `Replay seed:      PBT_SEED=<seed>` when the failure has no token (a health check such as `FilterTooMuch` or `InsufficientCoverage`):

```swift
import Testing
import TearPBT
import TearPBTSwiftTesting

struct KeyPair: Sendable {
    let prefix: String
    let suffix: String

    static let gen = Gen.record { d in
        KeyPair(
            prefix: try d.draw(.string(maxLength: 16, charset: .unicode)),
            suffix: try d.draw(.string(maxLength: 16, charset: .unicode))
        )
    }
}

@Test(.tearProperty(profile: .pr))
func literalPrefixCheck() throws {
    try checkProperty(
        KeyPair.gen,
        examples: [.case(KeyPair(prefix: "\u{D7FF}", suffix: "a"))]
    ) { cx, pair in
        try assume(!pair.prefix.isEmpty)
        cx.collect(pair.suffix.isEmpty ? "exact" : "extended")
        try cx.target(Double(pair.prefix.unicodeScalars.count), label: "prefix-scalars")
        try cx.assert((pair.prefix + pair.suffix).hasPrefix(pair.prefix))
    }
}
```

### XCTest (`TearPBTXCTest`)

For `XCTestCase` suites, import `TearPBTXCTest` and call `assertProperty`. Failures record via `XCTFail` at the call site and attach `replay-token.txt` as an `XCTAttachment` on Apple platforms (plus portable `PBTRecordedAttachment` via `failureInterceptor` on Linux). It takes the same `coverage:` requirements as `checkProperty`, or a whole `config: PropertyConfig` (`.cover(label, pct)` included), and returns the passing `PropertyReport` (`nil` when it recorded a failure). For an `async` body, use `assertPropertyAsync`, which takes the same options and awaits the body on every trial.

---

## Without a Test Runner: `sample`, Reports, Labels, Coverage and Edges

Generators also build data from a plain executable:

```swift
import TearPBT

let tool = Gen.oneOf([
    Gen.int(in: 0...3).label("tool:read"),                      // ranges are inclusive: 0, 1, 2 or 3
    Gen.int(in: 100...230).edges(false).label("tool:shell"),    // no 1-in-8 edge bias inside
])

// Each value comes with its tpbt2_ token and labels; the same seed draws the same values in every language.
let drawn = try tool.sample(seed: 20261120, count: 600)
let again = try tool.regenerate(drawn[0].token)

// checkProperty returns a PropertyReport (@discardableResult); failures still throw PropertyFailureError.
var config = PropertyConfig(seed: 20261120, failureDir: "none")
config.profile = Profile(name: "corpus", maxRuns: 600)
let report = try checkProperty(tool, config: config.cover("tool:shell", 10)) { cx, v in
    if v < 0 { try cx.fail("negative") }
}
print(report.runs, report.statistics, report.coverage, report.neverHit)
```

- `gen.sample(seed:count:)` returns `[Sample<Value>]` (`value`, `token`, `labels`): exactly the values Phase 3 of `checkProperty(gen, …)` sees with that seed. `gen.regenerate(token)` rebuilds one and throws `SampleError` for another generator's token.
- `checkProperty` returns `PropertyReport` (`status`, `seed`, `runs`, `rejected`, `statistics`, `targets`, `coverage`, `neverHit`, `failure`); a thrown `PropertyFailureError` carries it as `propertyReport`.
- A boolean predicate can stand in for the body, with the options above or a `config:`: returning `false` fails with `AssertionFailed`, and the `Detail:` line stays `predicate returned false` because the minimal counterexample has its own report section (both are capped by `PBT_MAX_VALUE_CHARS`).
- No option is required; for scripts set `seed`, a `profile` with the run count, and `failureDir: "none"` (or `PBT_FAILURE_DIR=none` in the process environment) so nothing is written to `.tear-failures/`. `PBT_FAILURE_DIR` still wins over `failureDir`. `environment` replaces the process environment for the run, so keep it only when the run should be isolated from the shell's `PBT_*` settings.
- Primitive generators cover `Bool`, `Int`, the fixed-width integers (`Gen.int8`/`int16`/`int32`/`int64` and `Gen.uint`/`uint8`/`uint16`/`uint32`/`uint64`), `Float`/`Double`, `String`, `Character`, `Unicode.Scalar` and `Data`. `Gen.character(charset:)` and `Gen.unicodeScalar(charset:)` draw one scalar from the same charset table as `Gen.string` (Rust's `gen::char_from`), and `Gen.string(of: g, minLength:maxLength:)` builds a `String` from any `Gen<Character>`, so you can supply your own alphabet. The same types, plus arrays, sets, dictionaries and optionals of them, have an `Arbitrary` conformance, so `T.arbitrary` is their default generator. `Int.arbitrary` draws the whole `Int` range from origin 0, the same draws as `Gen.int(in: Int.min...Int.max)`, so failures shrink toward 0.
- `Gen.option(inner)` draws `nil` once in five and a value from `inner` the other four times, shrinking to `nil`.
- `Gen.tuple(g1, …, gn)` combines 2 to 8 generators, drawing them in order; the shrinker shrinks each element.
- `Gen.bool(p:)` traps unless `p` is in `0.0...1.0` (`NaN` included), as `Gen.int` does for a bad range; `0` is the constant-`false` and `1` the constant-`true` case.
- `Gen.set`, `Gen.dictionary` and `Gen.uniqueArray` deduplicate with the spec's canonical floating-point equality: every floating-point `NaN` counts as one element or key (and `-0.0` equals `+0.0`), so `Gen.set(Gen.float64(allowNaN: true))` never holds two NaNs even though Swift says `Double.nan != Double.nan`. The key recurses into arrays, sets and dictionaries, so a `NaN` inside a composite element or key (`Gen.set(Gen.array(Gen.float64(allowNaN: true)))`) is canonical too.
- `Gen.label(name, gen)` / `gen.label(name)` counts `name` like `cx.collect(name)`; `config.cover(label, pct)` (or `checkProperty(…, coverage: [CoverageRequirement(label, pct)])`) fails with `InsufficientCoverage` unless met (`0` = at least once, spec §8.4); `gen.edges(false)` switches edge bias per generator.
- Change one property's budget without a custom `Profile`: `checkProperty(gen, maxRuns: 20) { … }`, `checkPropertyAsync(gen, maxRuns: 20) { … }`, `.tearProperty(maxRuns: 20)` or `assertProperty(gen, maxRuns: 20)`. `PropertyConfig` also takes `targetSteps`, `maxShrinkTrials`, `maxShrinkStalls`, `slowCaseMs` and `maxValueChars` (`slowCaseMs: .some(nil)` removes the slow-case limit). These override the configured profile for that property; `PBT_PROFILE` picks a profile whose budgets they don't touch, and `PBT_MAX_RUNS` and `PBT_MAX_VALUE_CHARS` still win over them.
- From another package: `.package(url: "https://github.com/anomalyco/tear", from: "0.2.0")` (the repository root's `Package.swift`, at the release's `v<version>` tag). SwiftPM reads a leading `v` as part of the version tag, and a URL dependency's identity is the repository name, so products are named with `package: "tear"`: `.product(name: "TearPBT", package: "tear")`. In a tear checkout, `.package(name: "TearPBT", path: "/path/to/tear")` keeps the local name `TearPBT`.

## Concurrency

`TearPBT` doesn't schedule tasks: `checkProperty` runs a synchronous body, and `checkPropertyAsync` awaits an `async` one on every trial (the run may resume on another thread; child tasks may call `cx.collect` and `cx.target`). Cancelling the task that runs it — with `Task.cancel()` or under Swift Testing's `.timeLimit(...)` — stops the run before its next trial and rethrows `CancellationError`; cancellation is not reported as a property failure and nothing is shrunk. Races between actors or tasks, timeouts and rules over time are model-based testing. If a failure doesn't reproduce on its immediate confirmation replay (§6.5), `TearPBT` raises `FlakyFailure`, saves the `tpbt2_` token, and prints its `PBT_REPLAY=tpbt2_...` command.

---

## Environment Variables

| Variable | Values | Effect |
|---|---|---|
| `PBT_PROFILE` | `pr` \| `nightly` \| `replay` \| custom | Overrides the profile configured in source code (§5.2). |
| `PBT_REPLAY` | `tpbt2_<base64url>` | Executes **only** the decoded tape once in Replay Mode (§12.1). |
| `PBT_SEED` | Decimal (`42`) or hex (`0x2a`) `u64` | Pins the Phase 3 master campaign seed. |
| `PBT_FAILURE_DIR` | Path or `none` | Overrides `.tear-failures/` persistence directory; `none` disables it. |
| `PBT_STATS` | `1` \| `true` | Prints the §8.3 `collect()` distribution table on passing runs. |
| `PBT_MAX_RUNS` | Positive integer | Run count for every property, over the profile and over `maxRuns` in code (ignored when replaying). |
| `PBT_MAX_VALUE_CHARS` | Non-negative integer | Characters printed per counterexample value and per failure detail before `… (N more characters)` (default `10000`, `0` = no limit). |

### Expected failures and throwaway runs

- **A property that fails today** (a known, unfixed bug): wrap `checkProperty` in Swift Testing's `withKnownIssue { … }` (or `assertProperty` in `XCTExpectFailure` on Apple platforms), with the failure database off. For one known-bad input, use `examples: [.xfail(value)]`.
- **Throwaway runs** (mutation testing, experiments): set `PBT_FAILURE_DIR=none` so one run's saved failure isn't replayed first in the next, and `PBT_MAX_RUNS=<n>` to change the run count.

---

## Deferred: `TearPBTMacros` (`@Arbitrary`)

Measuring before deciding, we benchmarked a clean `swift build -j 2` of a minimal 1-file `swift-syntax` `602.0.0` compiler plugin (with the Git repository already cached locally):
- **Zero-dependency `TearPBT` full build (`-j 2`):** **10.83s**, **53 MB** `.build`.
- **Minimal `swift-syntax` `602.0.0` macro plugin (`-j 2`):** **70.99s** (288 build steps), **282 MB** `.build` (**6.6x** slower, exceeding our `<= 60s` criterion). Because SwiftPM resolves package-level `dependencies` unconditionally for every consumer, adding `swift-syntax` would impose that penalty on all `TearPBT` builds. `TearPBTMacros` (`@Arbitrary`) is therefore deferred; use `Gen.record { d in ... }` for zero-dependency structural record generation with identical `Span` isolation and shrinking.
