# Bindings over the core engines

tear has one engine for each kind of testing, written in Rust and free of I/O: `tear-pbt-core` (property-based testing) and `tear-mbt-core` (model-based testing). Other languages reach them through bindings, not ports. This file records where the bindings stand and what's left; the deferred items are also rows in [README.md](README.md).

## Done

| Phase | What | Merged |
|---|---|---|
| 5a | `@tear/pbt` (TypeScript) runs `tear-pbt-core` compiled to WebAssembly (then `tear-pbt-wasm`, now `crates/tear-pbt-ffi`): one `PropertyRun` loop, bulk-word PRNG draws, `tear_pbt_`-prefixed exports ready for a C ABI. | `a9c48e25` |
| 6 | `TearPBT` (Swift) runs `tear-pbt-core` through the same crate's C ABI, as a static library (`crates/tear-pbt-ffi`), with committed core artifacts for Linux and Apple; `checkPropertyAsync`. All three property-testing libraries now share one engine, and `tear pbt verify` is at 100%. | `9ee17f92` |

Model-based testing needs no FFI binding: out-of-process models talk to `tear-mbt-core` over the model protocol ([done/typescript-models.md](../done/typescript-models.md); since removed by [unified tests](../done/unified-tests.md)), and hosts talk over the host protocol.

## Left

| Item | Why not now |
|---|---|
| **`TearPBT`'s core as a remote binary target** (release zips instead of the committed `pbt/swift/Artifacts`) | Kept while the repository is private (Phase 6 review): SwiftPM can't download a private repository's release assets without credentials. |
| **A Mac pass for `TearPBT`'s XCFramework** (`swift test` on macOS and an iOS simulator, prelinked Apple slices, Intel slices) | Needs a Mac; the slices are cross-built on Linux. |

Resolved: the shared shrink helpers as a trait. They take `AtomSlot` and `TapeSlot`, the shrinker's candidates go through `RunCandidate`, and rustc proves `PropertyRun` and the conformance shrink session `Send`; both `unsafe impl Send`s are gone.
