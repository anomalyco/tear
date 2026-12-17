# Property-testing bindings over the Rust core

How a language's property-testing library (`@tear/pbt`, then `TearPBT`) becomes a thin binding over `tear-pbt-core`, so every fix to the engine lands once. Users keep the library they have: the public API, the runners (`bun test`, Vitest, Jest; Swift Testing, XCTest), the `PBT_*` settings, the failure files and the report stay the same, and `pbt/spec` conformance stays at 100%.

## 1. What runs where

The core is a driven library: it never calls into the language. A run asks for one thing at a time and the binding answers, awaiting whatever it likes in between. So async properties need nothing special.

| Piece | Where | Why |
|---|---|---|
| Generators (`gen.*`, combinators, user `map`/`filter`/`flatMap`, custom `new Gen(draw)`) | language | They build the language's values and call user code on every draw. |
| The property, `assume`/`collect`/`target` inside it, the test-runner glue, adapters | language | User code and the runner's API. |
| Reading draws: the choice source (`drawAtom`, spans, labels, edge bias) and bounded draws on the PRNG stream (`below`, `chance`, `weightedIndex`) | language, reading buffers the core fills | No call into the core per draw. |
| The PRNG (SplitMix64) and per-trial seeds | core | The language reads the stream's words from a bulk buffer (`prng_fill`). |
| The run loop (Phases 1–5), health checks, statistics, coverage decisions, targeting (archive and mutations), confirmation and shrinking, tokens, failure-database merge and prune | core (`runner/drive.rs`, used by Rust's `Property` too) | One loop for every language. |
| Settings resolution (`PBT_*`, profiles, options) | language | It reads the environment; it hands the core a resolved `RunConfig`. |
| Failure files (where, read, write) | language | I/O; the core decides what the file holds. |
| Report text and value printing | language | It prints the language's values its own way; the core supplies every fact (verdict, seeds, atom counts, trials, tokens, secondary failures, where it was saved, the statistics table, coverage) and every health-check message. |

### The boundary, draw by draw

A trial is `Need::Trial(Case)`: a pinned example by index, or a draw from `Source::Explore { seed }` or `Source::Replay { tape, fallback }`. The binding:

1. builds a `ChoiceSource` over that source: for `Explore` a stream of SplitMix64 words the core generates in bulk (the need carries the first 8; `prng_fill(state, n)` returns more, in growing chunks up to 1,024 words), for `Replay` the tape's atoms copied out of the core's buffer, with the `fallback` stream past its end;
2. draws the arguments with the language's generators, recording atoms and spans into flat arrays;
3. runs the property, collecting `collect` events and `target` scores;
4. reports `Trial`: the outcome (passed, rejected, usage error, failed with origin and message, or an aborted draw), the effective tape, labels, events, scores, and its clock at start and end. An `Explore` trial that passes without scores reports an empty tape: the core reads a passing exploration trial's tape only for its scores. The core checks each tape that it receives, except the spans of an aborted trial. Thus an incorrect span from a custom generator stops the run only on a trial that reports its tape.

The language keeps the failing trials' arguments and errors under a `u32` handle; the core keeps only handles, and its result names the minimal one (and the secondary failures' ones).

**Byte-identical draws.** The words come from the same SplitMix64 the core's own generators use, and the bounded-draw arithmetic (`below`'s rejection sampling, `chance` , `weightedIndex` ) and the generators' draw logic are the language's existing, conformance-tested code. The only place the binding needs atom-rank arithmetic, a replayed atom whose bounds
changed, asks the core (`replay_clamp`). So no generator's draw logic moves into the core: floats, strings and charsets already draw identically from identical words, and the `generators` and `prng` fixture families prove it. The shrinker, tokens, targeting and saved failures are the core's, so shrinks and tokens are identical by construction.

### Behaviour the one loop settles

The three libraries' loops had drifted in small ways. The shared loop keeps one behaviour each (tests cover the ones a language changes):

- A saved failure whose token no longer decodes, or no longer fits the generator, is pruned once the run passes (TypeScript did; Rust kept them forever).
- When Phase 3 runs out of attempts before its target, `FilterTooMuch` fails the run even below 100 attempts (TypeScript did; Rust passed small runs).
- The total Phase 3 budget is a profile setting (`total_generation_timeout_ms`: 30 s in `pr`, none in `nightly`), as in TypeScript.
- Replaying a token whose tape no longer fits the generator fails with `ReplayRejected`, and a failing replay reports the re-encoded effective tape (Rust did; TypeScript passed silently and echoed the token).
- Health checks report the master seed, which reproduces the run (TypeScript gave the trial's seed for `DataTooLarge`), and the core's messages.
- Statistics, the rejection guard and slow-trial counting follow Rust's loop.
- Every saved entry Phase 2 replays makes its own origin stale, so a new failure with that origin replaces it even when it isn't simpler (a narrowed bug no longer keeps a dead witness), and an entry that now fails with another origin can't overwrite that origin's simpler witness (neither library did this).
- A passing replay counts its `gen.label` labels in its statistics, as Phase 3 does.
- A shrink candidate that is a usage error counts as non-failing (Rust did; TypeScript threw).

The spec records all of these as [D30](../../pbt/spec/DECISIONS.md#d30). None is observable through the conformance families (they cover draws, tokens, targeting traces and shrinking, not the loop, the failure file or health checks), so each library's tests cover them.

## 2. The binding API

### In the core

`tear_pbt_core::runner::PropertyRun<V>` (`runner/run.rs`) is the driven run: `new(RunConfig)` , then `next() -> Next::Need(Need) | Next::Done(RunResult<V>)` and `report(Reply<V>)` . The needs are `Trial(Case)` , `LoadFailures` , `SaveFailures(entries)` , `Timestamp` , `Warn(text)` and `Print(text)` . It is `runner::drive::run_loop` (async, awaiting a
`Driver` ) polled with a no-op waker by `tear_pbt_core::driven::Driven` , the same technique `tear-mbt-core` 's `Run` uses. `Property::run_in` is `run_loop` with a synchronous driver (the Rust closure and its `RunEnv` ), finished by one poll. The shrink passes became `async` the same way (`shrink_plain_all_async`); the synchronous `shrink_plain*` functions
wrap them.

### The C ABI (`crates/tear-pbt-ffi`)

A hand-written C ABI (no `wasm-bindgen` ), depending only on `tear-pbt-core` . TypeScript loads it as a WebAssembly module; Swift links the same crate as a static library, through a header cbindgen generates (`include/tear_pbt.h`). The crate was `tear-pbt-wasm` until Swift needed it too: it is named for the interface, not one target. Messages are a small
little-endian binary codec (`u8`, `u32` , `u64` , `f64` , length-prefixed UTF-8 strings), written by `src/codec.rs` and `src/core/codec.ts` . Atoms travel as `u64` triples in an 8-byte-aligned region, so the binding reads and writes them as `BigUint64Array` s.

Every export is prefixed `tear_pbt_` so a native build can't collide with other C symbols.

| Export | What it does |
|---|---|
| `tear_pbt_abi_version() -> u32` | The ABI's version (1); the TypeScript wrapper refuses a module that speaks another. |
| `tear_pbt_scratch(bytes) -> ptr` | A reusable 8-aligned scratch area for the next call's input (per thread). |
| `tear_pbt_out_ptr() -> ptr` | The last call's output (per thread): a header (word count, message length), words, then the message. A thread that has made no call yet reads a zero header (no words, no message), never a dangling pointer. |
| `tear_pbt_run_new(len) -> handle`, `_run_next(handle) -> tag`, `_run_report(handle, words, len) -> status`, `_run_free(handle)` | The driven property run. |
| `tear_pbt_prng_fill(state, n) -> state`, `_prng_skip`, `_derive_subseed`, `_mix` | The PRNG stream and seeds. |
| `tear_pbt_replay_clamp(value, width, toward, new_width, new_toward)`, `_rank_of`, `_value_of_rank` | Rank arithmetic for a replayed atom read with other bounds (§2.6). |
| `tear_pbt_token_encode`, `_token_decode`, `_sanitize_test_id` | Tokens and failure-file names. |
| `tear_pbt_shrink_*`, `tear_pbt_archive_*` | The plain shrinker and the targeting archive on their own, for the conformance runner. |

**Errors.** No call panics on bad input. Every read is checked (message lengths, flags, span kinds, atoms, tapes, health-check codes and whether they can be suppressed, handles including their generation, the order of `next` and `report` , the scratch size in 64-bit arithmetic); a failed call returns `ERROR` (`u32::MAX`) or a 0 handle, with the reason as the output's message (a handle table with all 65,536 slots live fails with `too many live handles`), and the TypeScript wrapper throws it as a
`RangeError` . A config that suppresses `FlakyFailure`, `UnexpectedPass` or `InsufficientCoverage` is rejected with `HealthCheck::<name> cannot be suppressed` (§8.2). Native builds also catch panics at every entry point and return them the same way.

**Nothing shared is held while the core runs.** A call copies its input out of the scratch area before reading it, and takes its object out of a handle table (a `Mutex`-guarded slab, process-wide) and puts it back afterwards. A handle packs its slot's 16-bit index below a non-zero 16-bit generation, so a handle to a freed object can't free, take or put a newer object that reused its slot. So a failed call, even a WebAssembly trap from a bug, leaves the module usable for the next call.

**Threads.** Handles work from any thread, one call at a time each: a Swift task that resumes on another thread after an `await` keeps its run. `Driven` 's exchange is `Arc<Mutex<…>>` and `PropertyRun` is `Send` , which rustc proves: `Driven` takes only `Send` futures, and the shrinker's candidates and shared passes go through small traits (`RunCandidate`,
`AtomSlot` , `TapeSlot` ) rather than closures, whose higher-ranked borrows would hide it (rust-lang/rust#64552). The scratch and output areas are per thread, used in one synchronous burst.

The TypeScript wrapper (`pbt/typescript/src/core/`) instantiates the module synchronously, so `check()` stays synchronous for synchronous properties and returns a `Promise` only when the property does: the runner calls `next`, runs the trial, and either reports straight away or awaits the property's promise first.

The Swift wrapper (`pbt/swift/Sources/TearPBT/Core/`) is the same shape: `Core.swift` is the scratch and output areas and the codec, `CoreRun.swift` the driven run, and `CheckProperty.swift` the driver behind `checkProperty` (synchronous) and `checkPropertyAsync` (awaits the body between `next` and `report` ; the run is a process-wide handle, so it continues
when the task resumes on another thread). `SplitMix64` keeps its name and API for custom generators but reads the core's words in bulk.

## 3. Build and packaging

- Target `wasm32-unknown-unknown`, the workspace's `wasm` profile (`opt-level = "z"`, LTO, one codegen unit, `panic = "abort"`, stripped), then `wasm-opt -Oz` (Binaryen, from npm) and a size report: `bun run --cwd pbt/typescript build:wasm`.
- **Reproducible:** the script pins Rust 1.98.1 (`RUSTUP_TOOLCHAIN`; install with `rustup toolchain install 1.98.1 --profile minimal --target wasm32-unknown-unknown` ) and `binaryen@132.0.0` , and remaps the paths the module would embed: the toolchain's sources to `/rustc/<commit-hash>` (what rustc writes when `rust-src` isn't installed), Cargo's home to
  `/cargo` and the checkout to `/tear` . It builds in a target directory of its own (`target/pbt-wasm`). A second clone at another path, and a build with a toolchain that has `rust-src` , both give the same bytes.
- The module ships inside the package as a sibling file, `pbt/typescript/src/core/tear_pbt.wasm`, loaded with `readFileSync(new URL(..., import.meta.url))` and instantiated synchronously. Users need no Rust toolchain and nothing is downloaded. `build-wasm.ts --check` (in `AGENTS.md`'s local checks) rebuilds it and fails if the committed module differs.
- **Swift:** `pbt/swift/scripts/build-core.ts` builds `tear-pbt-ffi` as a static library (`cargo rustc --crate-type staticlib`, the workspace's `ffi` profile: release with LTO and one codegen unit, panics unwinding so the entry points catch them), strips debug info with `llvm-objcopy -D` (deterministic archives), and writes the header cbindgen generates.
  Same pinned Rust and path remapping as the WebAssembly build, plus cbindgen 0.29.4; `--check` rebuilds and compares, the header in `crates/tear-pbt-ffi/include` too, and writes nothing. It writes `pbt/swift/Artifacts/` :
  - `TearPBTCore.artifactbundle`: Linux `x86_64-unknown-linux-gnu` and `aarch64-unknown-linux-gnu` (about 3.5 MiB each), a SwiftPM static-library artifact bundle (SE-0482). This is the simplest packaging `swift build` and `swift test` accept on Linux with no Rust toolchain and no `unsafeFlags`; it needs a Swift 6.2 toolchain (the manifest stays at tools version 6.0).
  - `TearPBTCore.xcframework` : `macos-arm64` , `ios-arm64` and `ios-arm64-simulator` (about 2.6 MiB each), picked by both `Package.swift` files on Apple hosts. They are cross-built here and **not tested on Apple hardware** (this box has no Apple SDK or linker). Missing: Intel Macs and x86_64 simulators, which need `lipo` to make universal slices (run the
    script on a Mac with `lipo` to add them), and a run of `swift test` on macOS and in an iOS simulator.
  - A static Rust library carries its own copy of Rust's standard library, so an app that links two such libraries sees duplicate symbols (`rust_eh_personality`, `std::panicking::EMPTY_PANIC` , ...). On Linux the script keeps only the header's `tear_pbt_*` functions global (`llvm-objcopy --keep-global-symbols`): 26 global symbols instead of 660 (x86_64) and
    837 (aarch64), and a C program linking the library with a second Rust static library links and runs where it used to fail. This works because the archive's one LTO object needs nothing from the other members (unused `compiler_builtins` objects), so making their symbols local breaks no reference.
  - `llvm-objcopy` can't do that to Mach-O, and `ld64.lld` has no `-r`, so the Apple slices still export Rust's symbols. On a Mac, prelink each slice into one object that exports only the C ABI, then archive it:
    ```sh
    ld -r -arch arm64 -exported_symbols_list exports.txt -o tear_pbt.o <members of libtear_pbt_ffi.a>  # exports.txt: _tear_pbt_* names
    libtool -static -o libtear_pbt_ffi.a tear_pbt.o
    ```
    That also drops the unused `compiler_builtins` objects. It's listed in `docs/plans/unplanned/README.md` with the rest of the Mac pass.

## 4. What leaves `pbt/typescript`

Everything the core now does: the PRNG (`engine/prng.ts`), tokens and their codec (`engine/token.ts`, `engine/codec.ts` ), tape and atom arithmetic (`engine/atom.ts`, `engine/tape.ts` become plain data), the shrinker (`engine/shrink-plain.ts`, `engine/shrink-helpers.ts` , `engine/shrink-order.ts` ), statistics and the target archive (`engine/stats.ts`),
coverage decisions (`engine/coverage.ts`), the failure-database merge and prune (`engine/failure-db.ts` keeps only file I/O), and the loop itself (`engine/runner.ts`, `engine/phases-early.ts` , `engine/phase5.ts` , `engine/run-report.ts` ), replaced by a driver for `PropertyRun` . Engine internals leave the public exports too (`SplitMix64`, `shrinkPlain*` ,
`StatisticsCollector` , `TargetArchive` , `atomRank` , coverage math, `crc32c` , `FailureDatabase` ). Line counts are in the phase report.

From `pbt/swift` : the shrinker (`Shrinker.swift`, `ShrinkPassPairs.swift` ), token encoding and CRC-32C (`ReplayTokenCodec.swift`), rank arithmetic, `StatisticsCollector` , `TargetArchive` , coverage decisions, the failure-database merge and prune, and the loop (`CheckPropertyEngine.swift`, `CheckPropertyPhases.swift` ), replaced by `Core/` and
`CheckProperty.swift` . `TokenDecodeError` is now a struct carrying the core's message; `crc32c` , `atomRank` , `rankToValue` , `shrinkPlain` , `PlainKey` , `FailureDatabase.upsert` /`prune` and `Coverage` 's math leave the public API, and `FailureDatabase.save` writes what the core decided. `Profile` gains `totalGenerationTimeoutMs` .

## 5. Results

- **Module size:** 273.8 KiB from `cargo` , **230.0 KiB after `wasm-opt -Oz` **, 98.0 KiB gzipped (210.2 KiB before the input checks, panic guards and thread-safe handles). About 19 KiB is float formatting for the two `{:.1}%` in the statistics table and coverage message, and about 14 KiB a second copy of the shrinker for the conformance-only shrink session;
  both are easy to cut if size matters.
- **Lines in `pbt/typescript/src`:** 7,047 before, 5,629 after. `engine/` went from 3,754 to 1,587 lines; the new `core/` (module loader, codec, PRNG stream, tokens, the driven run) is 744. The binding crate is 1,145 lines of Rust.
- **Speed** (Bun 1.4, medians): the OpenCode patch trial at a fixed seed makes the same draws and shrinks (same `expect()` counts, same counterexamples, atoms and trial counts for every mutant) and runs about as fast: 191 → 201 ms (`pr`), 521 → 498 ms (`nightly`), 3.39 → 3.41 s (10,000 runs per property; this box is noisy, ±10%). A property whose body and
  generator do almost nothing pays about 1.8 µs more per case (1.6 → 3.4 µs for one integer): two calls into the module, encoding and checking the trial. Generator-heavy properties and shrinks run at the same speed.

- **Swift** (`pbt/swift`): `Sources/TearPBT` went from 4,748 to 4,042 lines (1,327 lines of engine deleted; `Core/` and the new driver are 1,112). The static libraries are 3.5 MiB (Linux) and 2.6 MiB (Apple) each, about 15 MiB in all in `Artifacts/` . Speed (`TearPBTBench`-style medians on this box; Swift's own engine was fast, so the binding costs more here
  than in TypeScript): release builds, one integer 0.6 → 1.6 µs per case, an array of strings 9.4 → 15 µs per case, a 237-trial shrink 1.3 → 1.7 ms; debug builds (what `swift test` runs), one integer 2.1 → 8.4 µs, an array of strings 35 → 57 µs, the shrink 4.9 → 6.2 ms. The cost is the per-trial exchange with the core (encoding the trial and its tape, two
  calls) and reading the PRNG stream in chunks; draws, shrinks and tokens are identical.

## 6. What Swift did differently, and the `loop` family

Before the Swift binding, Swift's own engine differed from the shared loop (D30) in seven places, all gone now, each with a test in `pbt/swift/Tests/TearPBTTests/CoreLoopTests.swift` (and `ProfileBudgetTests.swift`) that fails on the old engine:

1. A saved token that no longer decoded was never pruned.
2. The Phase 3 budget was hardcoded to 30 s in `pr` rather than `total_generation_timeout_ms` (the old engine has no such field, so its test doesn't compile there).
3. Slow rejected or aborted trials didn't count toward `TooSlow`, and the Phase 3 budget wasn't checked after them.
4. A failing `PBT_REPLAY` echoed the input token instead of the effective tape's.
5. A passing `PBT_REPLAY` dropped its `collect` and label statistics.
6. A `PBT_REPLAY` draw that aborted threw the raw choice error instead of failing with `ReplayRejected`.
7. Phase 2 didn't mark replayed entries stale: a narrowed bug kept the dead witness, and a shifted origin could overwrite the other origin's simpler witness.

(Two more that the TypeScript phase listed were already the same in Swift: `FilterTooMuch` when attempts ran out, and a usage error in a shrink candidate counting as non-failing.) The report's verdict is now always the core's label (`AssertionFailed`, `Defect`), a flaky failure reports 0 shrink trials, and a failure with a token reports the failing trial's seed.

The `loop` fixture family (`pbt/spec/fixtures/loop`, 12 cases, generated by `reference/loop.py` ) checks the run loop and the failure file across all four runners: each runs a whole property through its library's own entry point, with saved failures, a seed or a replay token, and an assume and a failure predicate, and reports the verdict, counters,
statistics, minimal value, token and the saved failures afterwards. Time-based health checks stay in each library's tests.
