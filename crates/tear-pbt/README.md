# tear-pbt (Rust)

Native Rust property-based testing engine: generate inputs, check a property across them, and shrink a failure to a minimal input, with Hypothesis-style choice-tape shrinking and portable `tpbt1_` replay tokens.

It is pure property-based testing. Sequences of actions against a stateful system, interleavings and temporal properties are model-based testing: `crates/tear-mbt-core` owns temporal properties (`tear_mbt_core::temporal`), the stateful choice tape and its shrinker, and reuses this crate's PRNG, choice source, plain tapes and token framing.

`tear-pbt-core` is also the engine of the TypeScript and Swift libraries, which drive it through the C ABI of `tear-pbt-ffi` (as WebAssembly and as a static library, [D30](../../pbt/spec/DECISIONS.md#d30)). The ABI validates every input, including rejecting a health check that §8.2 doesn't allow suppressing, and its object handles carry a generation so a freed handle can't name a newer object. It conforms 100% across all 6 fixture families in `pbt/spec/`.

## Crates

| Crate | Path | Purpose |
|---|---|---|
| `tear-pbt` | `crates/tear-pbt` | The crate a Rust user adds: `tear-pbt-core` re-exported with `#[tear_pbt::test]`, saved failures in `.tear-failures/` and `PBT_*` settings |
| `tear-pbt-core` | `crates/tear-pbt-core` | The engine with no I/O: generators, choice tapes, the shrinker, `tpbt1_` tokens, the failure store and `sample` / `regenerate` |
| `tear-pbt-ffi` | `crates/tear-pbt-ffi` | The C ABI the TypeScript and Swift bindings call, as WebAssembly and as a static library |
| `tear-pbt-macros` | `crates/tear-pbt-macros` | Procedural macros `#[derive(Arbitrary)]` and `#[tear_pbt::test]` (re-exported by `tear-pbt`) |
| `tear-pbt-conformance` | `crates/tear-pbt-conformance` | The JSON-Lines conformance runner behind `bun pbt/spec/verify.ts --runner rust` |

## Properties & Adapters (`cargo test`)

`#[tear_pbt::test]` plugs directly into `cargo test` for synchronous properties and `async fn` properties (each case runs to completion on `tear_pbt::block_on`, with no control over task interleaving). An async *body* is `property_async`, with the same builder and report as `property`: `.check()` / `.run()` block on `tear_pbt::block_on`, and `.check_async().await` / `.run_async().await` run in an executor you already have. The blocking pair comes from the `BlockOnAsyncProperty` trait, which `tear_pbt::prelude::*` re-exports; importing `property_async` by itself needs `BlockOnAsyncProperty` too. The trait is generic over the environment, so `.in_env::<NoEnv>().check()` blocks as well. The body owns its context (`mut cx`), and each trial's future settles before the next trial starts:

```rust
use tear_pbt::prelude::*;

#[derive(Clone, Debug, Arbitrary)]
struct KeyCase {
    #[arbitrary(with = gens::string().max_len(16))]
    prefix: String,
    #[arbitrary(default)]
    tag: String,
}

#[tear_pbt::test(profile = "pr", runs = 100)]
fn unicode_prefix_bound(cx: &mut PropCx, case: KeyCase) {
    cx.collect(if case.prefix.is_empty() { "empty" } else { "non-empty" });
    cx.target(case.prefix.chars().count() as f64, "prefix-len");
    assert!(format!("{}{}", case.prefix, case.tag).starts_with(&case.prefix));
}

#[tear_pbt::test(runs = 50)]
async fn async_property(xs: Vec<u8>) {
    let n = async { xs.len() }.await;
    assert_eq!(n, xs.len());
}

#[test]
fn async_body_with_the_builder() {
    property_async(gens::vec(gens::u8_range(0..=255), 0..=32), |mut cx, bytes| async move {
        cx.collect(if bytes.is_empty() { "empty" } else { "non-empty" });
        prop_assert_eq!(transcode(&bytes).await, bytes);
    })
    .seed(42)
    .failure_dir("none")
    .check(); // blocks on tear_pbt::block_on
}
```

The generator module is `gens`, which `use tear_pbt::prelude::*` brings in: `gen` is a reserved keyword in the Rust 2024 edition, so it needs `r#gen::` there. `gen::` is still exported and works as written in edition 2021.

`#[derive(Arbitrary)]` supports structs and enums with `#[arbitrary(with = <gen>)]`, `#[arbitrary(default)]`, enum `#[arbitrary(skip)]` and `#[arbitrary(weight = N)]`, and container-level `#[arbitrary(filter = <pred>)]`. The standard integer types, `i128` and `u128` included, implement `Arbitrary`; `gens::i128_range` and `gens::u128_range` take the same `.origin(x)` as every other range constructor.

`cx.collect(tag)`, `cx.collect_in(category, tag)` and `cx.target(score, label)` take any string-like label (`impl AsRef<str>`), so a tag built at runtime works without a borrow: `cx.collect(share.clone())`, `cx.collect(&name)` and `cx.collect("literal")` all compile.

Inside a property, `prop_assert!`, `prop_assert_eq!` and `prop_assert_ne!` fail the case quietly, without the panic hook printing once per shrink attempt. Each records the assertion's `file:line` in the failure's `Reason`, `prop_assert_eq!` and `prop_assert_ne!` also print both values, and all three accept a format message: `prop_assert_eq!(got, want, "case {i}")`.

Plain `assert!`, `assert_eq!`, `assert_ne!` and a panic in the code under test work too, and are quiet for the same reason: the `cargo test` environment silences the panic hook while the confirmation replay and the shrinker re-run the failure, restores it, then runs the minimal case once more so its panic (message, location and, with `RUST_BACKTRACE=1`, its backtrace) prints once. Only the shrinking thread is silenced, so a panic in another `cargo test` thread still prints.

`#[tear_pbt::test]` accepts `profile`, `runs`, `seed`, `id`, `failure_dir`, `show_stats`, `target_steps` and `max_shrink_trials` in every shape, including generated parameters. Generic parameters, `where` clauses, `unsafe fn` and `extern fn` are rejected with a compile error rather than silently dropped, and so is a `PropCx` that isn't the first `&mut PropCx<'_>` parameter (an owned one gets a clear error instead of "PropCx doesn't implement Arbitrary").

For a self-referential or mutually recursive type, build the generator with `gens::lazy(|| …)`: it defers building the generator to its first draw, so the closure can name the generator it returns.

`Arbitrary` is implemented for the primitive and `NonZero` integer types, `f32`, `f64`, `bool`, `char`, `String`, `PathBuf`, `Duration`, `Option`, `Result`, `Vec`, `VecDeque`, `BinaryHeap`, arrays, tuples of up to eight elements, `Box`/`Rc`/`Arc`/`Wrapping`/`Cow`, the standard sets and maps, and the IP and socket address types. `#[tear_pbt::test]` takes up to eight generated parameters.

## Without a Test Runner: `sample`, Reports, Labels, Coverage and Edges

Generators also build data from a plain binary or script:

```rust
use tear_pbt::{gens, property, regenerate, sample};

let tool = gens::one_of(vec![
    gens::i64_range(0..=3).label("tool:read"),                    // ranges are inclusive: 0, 1, 2 or 3
    gens::i64_range(100..=230).edges(false).label("tool:shell"),  // no 1-in-8 edge bias inside
]);

// Each value comes with its tpbt1_ token and labels; the same seed draws the same values in every language.
let drawn = sample(&tool, 20261120, 600)?;
assert_eq!(regenerate(&tool, &drawn[0].token)?, drawn[0].value);

// check() returns a PropertyReport (and still panics with the printed report on failure).
let report = property(tool, |_cx, v: i64| assert!(v >= 0))
    .cover("tool:shell", 10.0) // >= 10% of runs, sequential Wilson-score test (spec §8.4)
    .seed(20261120)
    .runs(600)
    .failure_dir("none")       // don't write .tear-failures/
    .check();
println!("{} runs, {:?}, never hit: {:?}", report.runs, report.statistics, report.never_hit);
```

- `sample(&g, seed, count)` returns `Vec<Sample<T>>` (`value`, `token`, `labels`): exactly the values Phase 3 of `property(g, …)` sees with that seed. `regenerate(&g, token)` rebuilds one, and returns `SampleError::Mismatch` for another generator's token.
- `Property::check()` returns `PropertyReport` (`status`, `seed`, `runs`, `rejected`, `statistics`, `targets`, `coverage`, `never_hit`, `failure`); `run()` returns `Result<PropertyReport, Box<FailureReport>>`, and the failure's `property_report` has the counterexample and token. `property_async`'s `AsyncProperty` reports the same: `check()` / `run()` block, `check_async().await` / `run_async().await` do not.
- `PropertyReport` is in `tear_pbt::prelude::*`; it and its parts (`ReportStatus`, `StatisticsEntry`, `TargetBest`, `FailureSummary`, `CoverageResult`, `CoverageStatus`) are exported at the crate root too.
- `FailureReport::master_seed` is the campaign's master seed, the same value as `property_report.seed`: `PBT_SEED=<master_seed>` reruns the campaign and reaches the same failure. The `tpbt1_` token keeps the failing trial's own seed.
- No builder call is required; for scripts use `.seed(…)`, `.runs(…)` and `.failure_dir("none")`.
- Use `.profile_name("nightly")` for a built-in profile, or register your own with `register_profile(Profile { name: "fast-ci".into(), max_runs: 12, ..Profile::pr_plain() })` and select it by name in code or with `PBT_PROFILE=fast-ci`. `.max_shrink_stalls(n)`, `.slow_case_ms(Some(ms))`, `.total_generation_timeout_ms(Some(ms))` and `.max_value_chars(n)` override one property's budgets; an unknown profile name fails the run with a usage error (`InvalidProfile`), as `PBT_PROFILE` does.
- The `pr` profile's Phase 3 time budget grows with the run count: `PHASE3_BUDGET_PER_RUN_MS` (300 ms) per run, and never below the profile's own 30 s. Raising the runs with `PBT_MAX_RUNS` or `.runs(n)` raises the budget with it, so a longer search isn't failed by a budget sized for 100 runs; a `TooSlow` budget failure names `PBT_MAX_RUNS` and `total_generation_timeout_ms`. A budget chosen by the property (`.total_generation_timeout_ms(Some(ms))`) or by another profile (`nightly`, a custom one, `PBT_PROFILE`) stands as given.
- `gens::f32()` / `gens::f32_range(a..=b)` draw IEEE-754 binary32 values, including `f32` subnormals, with the same `.allow_nan`, `.allow_infinity` and `.allow_neg_zero` switches as `gens::f64()`; `Arbitrary for f32` uses `gens::f32()`.
- `.min_len`, `.max_len`, `.charset`, `.allow_nan`, `.allow_infinity` and `.allow_neg_zero` change only the primitive generator they were called on: `gens::string()` and its charset shorthands, `gens::bytes()` / `gens::bytes_len()`, `gens::f64()` / `gens::f64_range()` or `gens::f32()` / `gens::f32_range()`. On a mapped or composed generator they panic with a message naming the method, instead of quietly building a default generator. Inverted length bounds panic at the call too: `.min_len(10).max_len(4)` and `.max_len(4).min_len(10)`.
- `gens::char()` draws any Unicode scalar value (the same as `gens::char_from(Charset::Unicode)`); `gens::char_range(a..=b)` draws the contiguous scalar values between `a` and `b` across the surrogate gap, shrinking toward `a`; `gens::string_of(ch, len)` draws a `String` of characters from `ch`, with `len` in the same forms as `gens::vec`'s (default max 64).
- `gens::option(g)` draws `None` once per five values and `Some` for the rest, shrinking toward `None`.
- `gens::unique_vec(g, len)` is `gens::vec` with no two equal elements, and `gens::unique_vec_by(g, len, key)` with no two equal `key` values; both keep draw order and follow `gens::btree_set`'s §4.6 continuation and duplicate rules.
- `gens::label(name, g)` / `g.label(name)` counts `name` like `cx.collect(name)`; `.cover(label, pct)` fails with `InsufficientCoverage` unless it is met (`0.0` = at least once); `g.edges(false)` / `gens::edges(g, false)` switches edge bias per generator.
- The engine is `tear-pbt-core`, which does no I/O and builds for WebAssembly; `tear-pbt` adds the `cargo test` environment (`PBT_*` variables, `.tear-failures/`, OS entropy, `#[tear_pbt::test]`). To run a property with none of that, call `.check_in(&mut tear_pbt::NoEnv)`, or depend on `tear-pbt-core` alone.
- `.tear-failures/<test-id>.jsonl` is named from the sanitized test id, so distinct ids can share a file (`a::b` and `a_b` both become `a_b.jsonl`). A test only replays and rewrites entries whose `testId` is its own.
- From another repository, depend on a checkout or the Git repository: `tear-pbt = { path = "/path/to/tear/crates/tear-pbt" }` or `tear-pbt = { git = "https://github.com/anomalyco/tear", branch = "dev" }`.

## Concurrency and Tokio

`tear-pbt` doesn't schedule tasks. Races, timeouts and rules over time are model-based testing (`tear-mbt-core`, with concurrent rounds and temporal properties, on a host whose tasks tear schedules). If a failure doesn't reproduce on its immediate confirmation replay, `tear-pbt` flags `HealthCheck::FlakyFailure`, saves the `tpbt1_` token, and prints its `PBT_REPLAY=tpbt1_...` command.

## Environment Variables

| Variable | Values | Effect |
|---|---|---|
| `PBT_PROFILE` | `pr`, `nightly`, `replay`, or a registered custom name | Overrides the configured profile |
| `PBT_REPLAY` | `tpbt1_<base64url>` | Replays only the decoded tape once (model-based testing tokens are rejected) |
| `PBT_SEED` | Decimal (`42`) or hex (`0x2a`) `u64` | Pins the master seed |
| `PBT_FAILURE_DIR` | Path or `none` | Overrides or disables `.tear-failures/` JSONL persistence |
| `PBT_STATS` | `1` | `true` | Prints `collect()` statistics tables on passing runs |
| `PBT_MAX_RUNS` | Positive integer | Run count for every property, over the profile and `.runs(n)` / `runs = n` (ignored when replaying) |
| `PBT_MAX_VALUE_CHARS` | Non-negative integer | Characters printed per counterexample value before `… (N more characters)` (default `10000`, `0` = no limit) |

### Expected failures and throwaway runs

- **A property that fails today** (a known, unfixed bug): add `#[should_panic(expected = "Minimal counterexample")]` next to `#[tear_pbt::test]` and call `.failure_dir("none")`. The test passes while the property fails and fails once the bug is fixed. For one known-bad input, use `.xfail_example(value)`.
- **Throwaway runs** (mutation testing, experiments): set `PBT_FAILURE_DIR=none` so one run's saved failure isn't replayed first in the next, and `PBT_MAX_RUNS=<n>` to change the run count.

## Verification

```sh
bun pbt/spec/verify.ts --runner rust
cargo test -p tear-pbt -p tear-pbt-macros --all-targets
cargo clippy -p tear-pbt -p tear-pbt-macros --all-targets -- -D warnings
```
