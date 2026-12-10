# Python

tear tests TypeScript, Rust and Swift today (Kotlin is in review). Python is the most common language we don't cover, and it has the same bugs tear is good at: async races in `asyncio` services, state machines in web backends and workers, and parsers and data structures that want property tests. This plan adds Python as a first-class language for both kinds of tear test.

## Goals

1. **Property tests in Python.** A Python library for property-based testing, held to the same spec as the other three: same seeds give the same values, shrinking reaches the same minimum, `tpbt1_` tokens replay across languages, and failures are saved to `.tear-failures/`. It runs inside pytest (and plain `unittest`), reads the same `PBT_*` settings, and prints a replay command a developer can paste.
2. **One engine.** The library is a binding over `tear-pbt-core`, like `@anomaly/tear/pbt` and `TearPBT`, not a port (see [unplanned/core-bindings.md](unplanned/core-bindings.md)). The existing Python code in `pbt/spec/reference` stays the spec's reference implementation and is not the user library.
3. **Model tests with Python hosts.** A Python host helper for host protocol v4, like `tear-host` (Rust) and `TearHost` (Swift): a test written in Python composes hosts over the real app, and `tear test` runs it, shrinks failures and replays tokens. Concurrent rounds work for both threads and `asyncio`.
4. **Races in `asyncio` under tear's control.** A host can hand its event loop's task order to tear, so `--schedule random|pct` explores interleavings and a race found that way replays exactly from its token, the way `EffectHostScheduler` does for Effect.
5. **Installs the Python way.** `pip install` or `uv add` gives a Python developer the library and the `tear` CLI, with no Node or Rust toolchain needed for the common case.
6. **Ships complete.** Examples under `examples/` (a property test and a model test with a planted bug), book pages next to the TypeScript, Rust and Swift ones, `tear init --lang python`, `tear doctor` checking for Python, the agent skill's hosts and examples tables, and local checks in AGENTS.md.

## Done when

- `tear pbt verify` runs a Python library runner (separate from the reference) at 100% of the conformance cases.
- A property test in pytest finds a planted bug, shrinks it to the minimum the other languages reach, and its token replays in Python and in at least one other language.
- A Python model test drives a real app (for example a small `asyncio` service with a check-then-act race) through `tear test`: it passes when fixed, fails with `--plant-bug`, shrinks, and replays with `--replay … --twice` identically.
- A race between `asyncio` tasks is found with `--schedule` and replays from its token.
- A fresh machine with only Python installs the package and runs both examples.
- The book, `tear init`, `tear doctor`, the skill and AGENTS.md's local checks cover Python, and every new check has been seen to fail on a planted bug.

## Open decisions

- **How the binding reaches the engine:** a compiled extension over `tear-pbt-ffi`'s C ABI (prebuilt wheels per platform), or the WebAssembly core that `@anomaly/tear/pbt` already ships, run from Python.
- **How the CLI reaches Python users:** inside the platform wheels, or as a separate `tear-cli` wheel the library depends on.
- **Minimum Python version**, and whether to support `unittest` and other runners beyond pytest at first.
