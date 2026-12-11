# `tear-pbt` Cross-Language API & Naming Contract

This document defines the public API surface across the three native packages:
- **TypeScript:** `@anomaly/tear/pbt` (subpath exports `./bun`, `./node`, `./vitest`, `./jest`; in this repository the workspace package it is built from is `@tear/pbt`)
- **Rust:** `tear-pbt` (with `tear-pbt-macros` re-exported via `tear_pbt::prelude::*`)
- **Swift:** `TearPBT` (with `TearPBTSwiftTesting` and `TearPBTXCTest` adapter targets)

---

## 1. Concept-by-Concept Naming Matrix

| Concept | TypeScript (`@anomaly/tear/pbt`) | Rust (`tear-pbt`) | Swift (`TearPBT`) | Normative Spec Ref |
|---|---|---|---|---|
| **Property** | `property(genA, ..., (a, ..., cx) => ...)` | `property((gen_a, ...), \|cx, (a, ...)\| ...)` / `#[tear_pbt::test]` | `checkProperty(gen, examples: ...) { cx, val in ... }` | §5.1 |
| **Pinned example** | `.example([a, ...])` / `.xfailExample([a, ...])` | `.example((a, ...))` / `.xfail_example((a, ...))` | `examples: [.case(x), .xfail(y)]` | §5.1 |
| **Precondition filter** | `assume(cond)` | `assume!(cond)` / `cx.assume(cond)?` | `try assume(cond)` | §5.3 |
| **Draw values without a property** | `sample(g, { seed, count })` → `{ value, token, labels }[]`; `regenerate(g, token)` | `sample(&g, seed, count)` → `Vec<Sample<T>>`; `regenerate(&g, token)` | `g.sample(seed:count:)` → `[Sample<Value>]`; `g.regenerate(token)` | §5.5 |
| **Guided hill-climbing** | `cx.target(score, label?)` *(or ALS `target(...)`)* | `cx.target(score, label)` | `cx.target(score, label:)` *(or `@TaskLocal` `PBT.target`)* | §5.4 |
| **Statistics** | `cx.collect(tag, category?)` *(or ALS `collect(...)`)* | `cx.collect(tag)` / `cx.collect_in(cat, tag)` | `cx.collect(tag, category:)` | §8.3 |
| **Suppressible health check** | `SuppressibleHealthCheckCode` | `HealthCheck::is_suppressible` (`suppress_health_check` panics for the others) | `SuppressibleHealthCheck` | §8.2 |
| **Generator type** | `Gen<T>` | `Gen<T>` + `trait Arbitrary` | `Gen<T>` + `protocol Arbitrary` | §4 |
| **Derive / Macro** | `gen.record({ ... })` *(structural)* | `#[derive(Arbitrary)]` | `Gen.record { d in ... }` *(structural; `@Arbitrary` not provided — see [`docs/plans/unplanned/README.md`](../../docs/plans/unplanned/README.md))* | §4.7 |
| **Core primitives** | `gen.constant`, `gen.bool`, `gen.int`, `gen.int64`, `gen.uint64`, `gen.float64`, `gen.bytes`, `gen.char`, `gen.string` | `gen::constant`, `gen::bool`, `gen::i8_range`..`gen::i64_range`, `gen::i128_range`*, `gen::isize_range`, `gen::u8_range`..`gen::u64_range`, `gen::u128_range`*, `gen::usize_range`, `gen::f64`, `gen::f64_range`, `gen::char`, `gen::char_range`**, `gen::bytes`, `gen::string` | `Gen.constant`, `Gen.bool`, `Gen.int`, `Gen.int8`, `Gen.int16`, `Gen.int32`, `Gen.int64`, `Gen.uint`, `Gen.uint8`, `Gen.uint16`, `Gen.uint32`, `Gen.uint64`, `Gen.float32`, `Gen.float64`, `Gen.bytes`, `Gen.character`, `Gen.unicodeScalar`, `Gen.string` | §4.2–§4.5 |
| **Binary32 floats** | *(not provided)* | `gen::f32`, `gen::f32_range`, `.allow_nan`, `.allow_infinity`, `.allow_neg_zero` *(the §4.4 binary32 decomposition)* | `Gen.float32(in:allowNaN:allowInfinity:allowNegativeZero:)` *(the §4.4 binary32 decomposition: binary32 constants and buckets, never a `float64` draw narrowed to `Float`)* | §4.4 analogue |
| **Characters** | `gen.char({ charset })` *(exactly one Unicode scalar, as a string)* | `gen::char()`, `gen::char_range(a..=b)`** | `Gen.character(charset:)`, `Gen.unicodeScalar(charset:)` | §4.5 |
| **Collections** | `gen.array`, `gen.set`, `gen.uniqueArray`, `gen.map`, `gen.dictionary`, `gen.stringOf`, `gen.tuple`, `gen.record` | `gen::vec`, `gen::unique_vec` / `gen::unique_vec_by`, `gen::btree_set`, `gen::btree_map`, `gen::string_of`, `gen::tuple`, `#[derive(Arbitrary)]` | `Gen.array`, `Gen.set`, `Gen.dictionary`, `Gen.uniqueArray`, `Gen.string(of:)`, `Gen.tuple`, `Gen.record` | §4.6–§4.7 |
| **Optionals** | `gen.option(g, opts?)` (`opts.nil`, default `null`) | `gen::option(g)` | `Gen.option(g)` | §4.7 analogue; 1 empty : 4 values |
| **Combinators** | `gen.oneOf`, `gen.constantFrom(...values)` *(literal union type)*, `gen.frequency`, `.map()`, `.filter()`, `.flatMap()`, `gen.recursive` | `gen::one_of`, `gen::constant_from(values)`, `gen::frequency`, `.map()`, `.filter()`, `.flat_map()`, `gen::recursive` / `gen::recursive_with_depth`, `gen::lazy(f)` | `Gen.oneOf`, `Gen.constantFrom(a, b, ...)` / `Gen.constantFrom([...])`, `Gen.frequency`, `.map()`, `.filter()`, `.flatMap()`, `Gen.recursive` | §4.7 |
| **Per-generator edge bias** | `g.edges(false)` / `gen.edges(g, false)` | `g.edges(false)` / `gen::edges(g, false)` | `g.edges(false)` / `Gen.edges(g, false)` | §4.1, §4.7 |
| **Labelled generator** | `gen.label(name, g)` / `g.label(name)` | `gen::label(name, g)` / `g.label(name)` | `Gen.label(name, g)` / `g.label(name)` | §4.7, §8.3 |
| **TS-only WTF-16** | `gen.wtf16String()` | `gen::wtf16_units()` *(opt-in `Vec<u16>`)* | *(not applicable)* | §4.8 |
| **Coverage requirement** | `property(...).cover(label, minPercent)` or `check({ cover: { [label]: minPercent } })` | `.cover(label, min_percent)` | `PropertyConfig.cover(label, minPercent)` / `checkProperty(..., coverage: [CoverageRequirement(label, minPercent)])` | §8.4 |
| **Saved failures** | `FailureFile` (`path`, `load()`, `save()`) | `FileStore` | `FailureDatabase` | §8.1 |
| **Failure directory** | `failureDir` (`"none"` turns saving off) | `.failure_dir(dir)` | `PropertyConfig.failureDir` / `checkProperty(..., failureDir:)` | §8.1.2 |
| **Property report** | `check()` / `run()` → `PropertyReport`; failures carry `err.propertyReport` | `check()` → `PropertyReport`; `run()` → `Result<PropertyReport, Box<FailureReport>>` with `property_report` | `checkProperty(...)` → `PropertyReport` (`@discardableResult`); `PropertyFailureError.propertyReport`; `assertProperty` / `assertPropertyAsync` (`XCTest`) → `PropertyReport?` (`nil` when they record a failure) | §12.4 |
| **Framework adapters** | `propTest` in `@anomaly/tear/pbt/{bun,node,vitest,jest}`; `createPropTest` for any other runner | `#[tear_pbt::test(profile = "pr")]` | `@Test(.tearProperty(...))` + `assertProperty` / `assertPropertyAsync` (`XCTest`) | §12 |
| **Async property body** | an `async` callback; awaited, no scheduling control | `property_async(gen, \|mut cx, v\| async move { … })` (`.check()` / `.run()` block on `tear_pbt::block_on`; `.check_async().await` / `.run_async().await` in your own executor) or `async fn` under `#[tear_pbt::test]` | `checkPropertyAsync(gen, …)` (or `assertPropertyAsync` in `XCTest`) `{ cx, v in … }` *(an `async` body, awaited on every trial; the run may resume on another thread; no scheduling control)* | §12.3 |
| **Custom profile** | `registerProfile(name, overrides, base?)` | `register_profile(Profile)` / `lookup_profile(name)` | `ProfileRegistry.register(_:)` / `ProfileRegistry.lookup(_:)` | §5.2, §12.1 |
| **Per-test budgets** | `maxRuns`, `targetSteps`, `maxShrinkTrials`, `maxShrinkStalls`, `slowCaseMs`, `maxValueChars` options | `.runs(n)`, `.target_steps(n)`, `.max_shrink_trials(n)`, `.max_shrink_stalls(n)`, `.slow_case_ms(Option<u64>)`, `.total_generation_timeout_ms(Option<u64>)`, `.max_value_chars(n)` | `checkProperty(..., maxRuns:)` / `checkPropertyAsync(..., maxRuns:)` / `assertProperty(..., maxRuns:)` / `.tearProperty(maxRuns:)`; `PropertyConfig(maxRuns:targetSteps:maxShrinkTrials:maxShrinkStalls:slowCaseMs:maxValueChars:)` | §5.2, §12.1, §12.2 |
| **Env variables** | `PBT_PROFILE`, `PBT_REPLAY`, `PBT_SEED`, `PBT_FAILURE_DIR`, `PBT_STATS`, `PBT_MAX_RUNS`, `PBT_MAX_VALUE_CHARS` | *(identical)* | *(identical)* | §12.1 |

`*` `gen::i128_range`, `gen::u128_range` and `Arbitrary` for `i128`/`u128` are Rust-only: TypeScript and Swift follow the spec's 64-bit integer generators (§4.3). Each host may add its own integer widths.

`**` `gen::char_range(a..=b)` is Rust-only: it draws a character in an inclusive range and skips the surrogate gap. `gen::char()` is `gen::char_from(Charset::Unicode)`.

---

## 2. Corrections & Refinements Over `carbon-plan.md` §3.2

1. **No stateful layer** *(changed in [D29](DECISIONS.md#d29))*: stateful suites, modules, handle pools, scheduler hooks and temporal properties are not part of these libraries. Sequences of actions against a stateful system are model-based testing (`crates/tear-mbt-core`), which owns temporal properties and the stateful choice tape; the TypeScript Effect scheduler hook lives in `@tear/host/effect`.
2. **Consistent `collect` signature:** `carbon-plan.md` §3.2 showed `collect(tag)` in the table but `collect(tag, value) -> value` in the TypeScript code sketch. Standardized on `cx.collect(tag, category?): void` across all three languages (with `AsyncLocalStorage` / `@TaskLocal` ambient shims in TS/Swift so standalone `collect(tag)` and `target(score)` are concurrency-safe across parallel test files).
3. **Swift plain property entry point:** Harmonized the discrepancy between `carbon-plan.md`'s table (`property(...)`) and sketch (`checkProperty(...)`) onto `checkProperty` (throwing, for `Swift Testing`) and `assertProperty` (recording via `XCTFail` + `XCTAttachment`, for `XCTest`).
4. **64-bit integer separation in TypeScript:** Because JS `number` loses precision outside `±(2^53 - 1)`, `gen.int({ min, max })` in TypeScript returns `number` (restricted to `Number.MIN_SAFE_INTEGER .. Number.MAX_SAFE_INTEGER`), while `gen.int64({ min, max })` and `gen.uint64({ min, max })` return `bigint` over the full 64-bit range using the exact same §4.3 algorithm.
5. **Default `max_depth = 5` on `recursive`** *(changed in M1.5: Rust `gen::recursive(base, extend)` now defaults `max_depth` to `5` with `.max_depth(d)` / `gen::recursive_with_depth(base, d, extend)`, matching `gen.recursive(base, extend, { maxDepth = 5 })` in TypeScript and `Gen.recursive(maxDepth: Int = 5, base:extend:)` in Swift per §4.7)*.

---

## 3. What Must Be Identical vs. What Is Free Per Language

### Strictly Identical (Enforced by `pbt/spec/verify.ts`)
- `SplitMix64` state transitions, `below(width)` rejection sampling, `width == 0` ($2^{64}$) sentinel, and `derive_subseed`.
- `ChoiceAtom` simplicity rank (`atom_rank` / `rank_to_value`), and pre-order `Span` emission.
- Core generator choices, the 1-in-8 exploration edge bias (on by default, switched per generator with `edges`), IEEE-754 `float64` bucket/mantissa mapping, and Unicode scalar string generation via `data/char_table.json`.
- Canonical shortlex ordering, the shrinker pass pipeline, `FailureOrigin` identity, and multi-bug harvesting.
- `tpbt2_` binary layout (the frame plus the versioned identity block), minimal ULEB128, Castagnoli CRC-32C, unpadded `base64url`, the `tpbt1_` compatibility decode, and `.tear-failures/<test-id>.jsonl` persistence.
- The §8.4 coverage decision rule (`wilson`, `Z`, tolerance, batches of 100, cap `max_runs * 100`).
- Environment variables (`PBT_PROFILE`, `PBT_REPLAY`, `PBT_SEED`, `PBT_FAILURE_DIR`, `PBT_STATS`, `PBT_MAX_RUNS`, `PBT_MAX_VALUE_CHARS`) and the 6 failure report sections.

### Idiomatic Per Language (Free to Adapt)
- Memory representation of tapes (e.g., typed arrays in TS, `Vec`/arena in Rust, value structs in Swift).
- Ergonomic wrappers for domain types (`gen.date` for `Date` and `gen.url` for `URL` in TS; `Duration`/`BTreeMap`/`Uuid`/`Result` in Rust; `Swift.Duration`/`UUID`/`Data` in Swift).
- Default integer generators draw the whole type range and shrink toward 0 in every host: Rust's `Arbitrary` for `i64`/`isize` covers `MIN..=MAX`, TypeScript's `gen.int()` covers `Number.MIN_SAFE_INTEGER..MAX_SAFE_INTEGER`, and Swift's `Int.arbitrary` is `Gen.int(in: Int.min...Int.max)`.
- Rust's `gen::f32` / `gen::f32_range` draw IEEE-754 binary32 values directly (the same class/sign/exponent/mantissa decomposition as §4.4, with `f32` subnormal edges) and back `Arbitrary for f32`; TypeScript and Swift have no binary32 generator, so it stays outside cross-language replay.
- TypeScript type inference: `gen.constant` keeps literal types (`gen.constant("small")` is `Gen<"small">`), and `gen.oneOf` / `gen.frequency` infer the union of their branches, so discriminated unions of `gen.record`s need no `as Gen<T>` (pinned by `pbt/typescript/test/types.typecheck.ts`). `WeightedBranch<T>` names a `frequency` branch and `InferWeightedBranch<B>` the value it draws; both are exported from the package root.
- TypeScript ergonomics: `gen.int` has two forms, `gen.int(opts?)` and `gen.int(min, max, origin?)` (a bare `gen.int(5)` is a type error). `checkProperty(opts, ...gens, fn)` is the one-call form of `property(...gens, fn).check(opts)`. A collection `minLength` with no `maxLength` raises that generator's default cap, so `gen.array(g, { minLength: 40 })` works.
- Macro/derive vs. structural record syntax (`#[derive(Arbitrary)]` in Rust; structural `gen.record` in TypeScript and `Gen.record` in Swift — Swift `@Arbitrary` macros are not provided, see [`docs/plans/unplanned/README.md`](../../docs/plans/unplanned/README.md)).
- Swift's `Gen.string(of:minLength:maxLength:)` builds a `String` from any `Gen<Character>` through the same §4.6 collection protocol as `Gen.string`, so a caller can pick its own alphabet (`Gen.string(of: Gen.oneOf([...]))`), and `Gen.string` is exactly `Gen.string(of: Gen.character(charset:))`. Its bounds count drawn Characters, which a `String` may join into fewer grapheme clusters. `Gen.character(charset:)` and `Gen.unicodeScalar(charset:)` draw one scalar with the charset's rank table, edge bias and shrink target, matching Rust's `gen::char_from`; `Character` and `Unicode.Scalar` are `Arbitrary`.
- Rust's `gen::lazy(f)` defers building a generator to its first draw, so a self-referential or mutually recursive type can name its own generator (`Gen` is built eagerly; TypeScript and Swift build the extend closure per draw inside `gen.recursive`). It adds no choices or spans, so the values and tapes are the built generator's.
- Rust's builder methods (`.min_len`, `.max_len`, `.charset`, `.allow_nan`, `.allow_infinity`, `.allow_neg_zero`) apply only to the primitive generator they name: on a mapped or composed generator they panic with a message naming the method, and inverted length bounds panic at construction, matching TypeScript's and Swift's construction-time checks.
- Native pretty-printing of counterexamples (TypeScript `formatValue`, Rust `{:?}`, Swift `String(reflecting:)`; all at full depth, cut only by `PBT_MAX_VALUE_CHARS`). TypeScript and Swift also accept a per-test `maxValueChars` option and Rust a `.max_value_chars(n)` builder; `PBT_MAX_VALUE_CHARS` overrides all of them.
- Rust's `prop_assert!`, `prop_assert_eq!` and `prop_assert_ne!` are quiet assertion macros: no panic-hook output across shrink attempts, a `file:line` in the failure message and, for eq/ne, both values. They are Rust ergonomics over the same `assertionFailed` verdict and `assertion` operator. The `cargo test` environment (`tear-pbt`) also silences the panic hook while the shrinker re-runs a failure, so a plain panic prints once for the minimal case rather than once per attempt; only the shrinking thread is quiet, and the previous hook is restored afterwards.
