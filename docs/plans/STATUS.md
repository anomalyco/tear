# Status

Where tear stands on `dev` (4 Dec 2026). Details of shipped milestones live in [done/](done/); deferred and parked items live in [unplanned/README.md](unplanned/README.md).

## Built

- **[done/revamp.md](done/revamp.md), [done/mbt-features.md](done/mbt-features.md) , [done/follow-ups.md](done/follow-ups.md) :** I/O-free `tear-pbt-core` and `tear-mbt-core` engines, cross-language PBT conformance (`pbt/spec`: 1,727 vectors across Python, TypeScript, Rust and Swift), distinct failure identities, multi-language hosts, stand-in HTTP services,
  campaigns, and novelty/coverage reporting.
- **[unplanned/core-bindings.md](unplanned/core-bindings.md) (Phases 5a & 6):** `@tear/pbt` (over `tear_pbt.wasm`) and `TearPBT` (over static `tear-pbt-ffi` artifacts) sharing one `PropertyRun` engine.
- **[done/review-followups.md](done/review-followups.md):** target-bound campaign progress, non-blocking pending calls (`expect_pending_call`, `cancel_call`, `ServiceStep::Await`), joint round call checking, vacuity checks on temporal properties and guarded idle rules, directed `--start` prefixes, `--weight`, and PBT `sample`/`cover`.
- **[done/host-scheduler.md](done/host-scheduler.md):** host-side task scheduling (`StepScheduler`, `EffectHostScheduler`, `--schedule random|pct`), stored in `tpbt1_` tokens and shrunk to minimal deviations.
- **[done/typescript-models.md](done/typescript-models.md) & Phase 4:** TypeScript models (`@tear/mbt`, `*.tear.ts`, `extend`/`extendHost`) over the model protocol (since removed by [unified tests](done/unified-tests.md)), plus `open`/`act`/`observe` host helpers across TypeScript, Rust and Swift.
- **[done/deterministic-systems.md](done/deterministic-systems.md):** multi-node deterministic systems (`*.system.ts`), host protocol v2 (now v3), native Ring 0–2 OS shims and sandboxes (`crates/tear-det`, `tear det` on Linux, macOS and Windows), `@tear/host` (`js()`, `builtins()` , `effect()` ), `@anomaly/tear-cloudflare`, `@anomaly/tear-browser` (including Web Workers and Vite
  component hosts), `runners/vitest` & `runners/jest` , `tear view` player, `tear pin` , `tear export` , and `npm/` CLI packages.
- **[done/unified-tests.md](done/unified-tests.md), [done/hosts-api.md](done/hosts-api.md):** one `test()` for every shape. A test composes hosts (local hosts, or process hosts such as `js()`, `browser()` and `cloudflare()`); `act` only sends, `reply` receives each host reply, and `check` is read-only. Host protocol v4 across TypeScript, Rust and Swift; `system()`, `component()` and `after` are gone.

## In progress

Nothing right now.

## Next

- **[python.md](python.md):** Python as a fourth language, for property tests and model-test hosts.
- **External product dogfooding:** run multi-node `*.system.ts` suites and `tear export` regressions against external applications (such as OpenCode's TUI + server), folding any general runtime gaps into the shared adapters without adding product-specific logic to tear.

## Decided

- **Keep all three property-testing libraries** (`@tear/pbt`, `tear-pbt`, `TearPBT`), pure-only (no stateful PBT or scheduler hooks in PBT; Decision D29 in `pbt/spec/DECISIONS.md`).
- **Park the deterministic Firecracker VM** (27 Nov 2026) at annotated tag `archive/firecracker-vm` (`ecacff6b`) with release assets `vm-artifacts-v0.1.0`; Rings 0–3 (`tear-det` + deterministic systems + host schedulers) cover active targets across Linux, macOS and Windows ([unplanned/firecracker-vm.md](unplanned/firecracker-vm.md), Decision D31).
- **No CI** in `.github/workflows/`; run the local checks in [AGENTS.md](../../AGENTS.md#local-checks-before-committing).
- **User documentation lives only in the book** (`web/book/`); `docs/` holds internal architecture notes and plans.
