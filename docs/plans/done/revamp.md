# Done: the tear revamp

*Finished 18 Nov 2026 on branch `revamp`.*

## Goal

Turn tear into one repository with three testing tools and one environment, each in its place:

1. **Model-based testing** in Rust (`crates/tear-mbt`): small models of what a caller does and sees at a product's public surface, explored in memory and used to drive and judge the real product.
2. **Property-based testing** (`tear-pbt`, `@tear/pbt`, `TearPBT`): one design, implemented separately in Rust, TypeScript and Swift with no shared code, plugged into each language's existing test frameworks.
3. **Unit tests** in each project's own framework. tear adds nothing.
4. **The VM** (`crates/tear-vm*`): a deterministic environment any of these can run inside, for exact replay, faults and scheduling.

## What was delivered

- **Repository layout:** product-specific alpha code separated from the core layout (`crates/`, `pbt/`, `examples/`, `docs/` and `web/`).
- **The property-testing spec** (`pbt/spec`): a written spec, a Python reference, and 1,703 conformance cases across nine families. All three implementations pass every case.
- **Property testing in three languages:** generators, shrinking, replay tokens, a failure database, health checks, stateful testing, temporal properties, scheduler hooks, test-framework adapters and the VM handshake.
- **Model-based testing:** typed exploration, expected-reply sets, idle rules, guided runs with tear-pbt shrinking and replay, optional liveness, a VM adapter, and the JSON stepping API. Five examples, plus buggy variants that show real violations.
- **The VM:** split into host, guest and wire crates; runtime fault rules; crash and restart that keeps the disk; exact wall-clock replay (50 of 50); a VM pool; prebuilt artifact downloads; `tear vm test` for any command.
- **One CLI:** `tear mbt`, `tear vm`, `tear pbt verify`, `tear doctor`, `tear init`, with human-readable output or `--json`.
- **Visualizers:** the **hybrid** variant on the stepping API at `/tear-viz/hybrid/`, the one that gets new panels; the earlier variants have since been removed.
- **Docs:** rewritten around the four layers, with code blocks checked by `docs/check-handbook.sh`.

## Decisions made along the way

- Model-based testing stays in Rust, and keeps the `Model` pattern. Certified summaries were cut; lasso liveness is an optional extra.
- One property-testing library, built natively per language, with shared logic only in the spec. No shadow model in property tests. Linearizability checks are out of the first version.
- Reduce mocking as much as possible.
- The VM is an environment, not a test type. Fix determinism at the root rather than rounding the clock. VM setup may download prebuilt, hash-checked artifacts.

## Follow-ups

The features coming next are in [plans/done/mbt-features.md](mbt-features.md); the ones not coming back now are in [plans/unplanned/](../unplanned/README.md).
