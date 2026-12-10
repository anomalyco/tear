# Unplanned

Ideas deliberately deferred and subsystems parked, each with its reason. Revisit an item only when a real need comes up, and write an active plan in [`plans/`](../README.md) first.

## Parked: the deterministic Firecracker VM (`tear-vm`)

The Firecracker VM (`tear-vm`, `tear-vm-guest`, `tear-vm-wire`, `tear vm`, `tear test --vm`, and the PBT `TEAR_VM_SNAPSHOT_FD` handshake) was parked on 27 Nov 2026 at annotated tag `archive/firecracker-vm` (`ecacff6b`), with prebuilt assets on release `vm-artifacts-v0.1.0`. See [firecracker-vm.md](firecracker-vm.md) for rationale and restoration steps.

## Model-based testing

| Idea | Why not now |
|---|---|
| **Small offline helpers:** checking temporal properties against a saved log, provenance digests for archived observations, `explain` and `options` CLI subcommands | Campaigns, `--twice` transcript checks, and coverage reports cover active workflows; add individual helpers when a target needs them. |
| **Numeric severity reports** for campaigns (worst difference alongside minimal witness) | Replies are domain types where subtraction rarely has meaning; revisit only as an opt-in field annotation. |
| **App-specific test hooks or wire codecs** | tear ships only generic codecs (HTTP, JSON, text/bytes, SSE) and generic adapters; provider- or app-specific codecs belong in the caller's repo. |

### Pending outgoing calls: later phases (deferred 20 Nov 2026)

Phases 1–3 of [pending-calls-design.md](../reviews/pending-calls-design.md) shipped (`expect_pending_call`, `cancel_call`, `ServiceStep::Await`, `due`-aware settling, joint round call checking).

| Idea | Why not now |
|---|---|
| **Deliveries inside concurrent rounds** (`RoundRole::Deliver` racing caller actions) | Sequential pending calls already open retry/backoff windows, and deterministic systems interleave chunk deliveries directly on the switch. |
| **Warning when a blocking `expect_call` hides a timer** | Covered by book guidance; avoids extra CLI noise for now. |
| **Visualizer `due` badge** in `web/visualizer/hybrid` | Stepping JSON already exposes `expectedPendingCalls`, `cancelledCalls`, `awaits` and `due`; UI polish only. |
| **Streamed `answer_call` replies in flight** | `answer_call` handles single `Respond`/`Cut` replies; add streaming when a target blocks on chunked in-action responses. |
| **Swift `StepScheduler` helper** for `TearHost` | Rust and TypeScript have `StepScheduler` ([done/host-scheduler.md](../done/host-scheduler.md)); add Swift's when a Swift target uses a custom cooperative executor. |
| **Adaptive PCT choice-point estimation** | Using the previous step's count works well for 1-deviation bugs while `random` covers deeper multi-deviation bugs. |

### Model protocol

| Idea | Why not now |
|---|---|
| **Within-action dependent draws** (`bind` over the model protocol) | State-dependent `choices` cover dynamic IDs; within-action `bind` would add per-draw IPC or duplicate `tear-pbt-core` draw semantics. |
| **Rust `Extended<Base, Ext>`** | TypeScript models already have `extend`/`extendHost`; Rust requires an action-union ergonomics pass. |
| **Model libraries in additional languages** | `mbt/spec/` fixtures are ready whenever a non-TS/non-Rust model target appears. |

## Property-based testing

| Idea | Why not now |
|---|---|
| **Opt-in linearizability checks in PBT** | Keeps "no shadow model in property tests" crisp; stateful concurrency lives in MBT. |
| **`TearPBT` core as a remote SwiftPM `binaryTarget`** ([core-bindings.md](core-bindings.md)) | SwiftPM cannot fetch private GitHub release zips without per-machine auth; switch from committed `pbt/swift/Artifacts` once the repo is public. |
| **Apple linker prelink and Intel slices for `TearPBT`** ([core-bindings.md](core-bindings.md)) | Cross-built slices omit Apple `ld -r -exported_symbols_list` and x86_64 slices; run when cutting a public Apple release. |
| **Swift `@Arbitrary` macros** | `swift-syntax` multiplies SwiftPM build times ~6x for all consumers; `Gen.record` covers structural composition. |
| **Generator combinators for stateful linked graphs** (`gen.unfold`) | Crosses tape and shrinking rules across three languages; `flatMap` plus a deterministic builder works today. |
| **Coverage-guided novelty in PBT** | `target()` hill-climbs scores and `label` + `cover` enforce coverage; evolutionary corpus novelty is deferred. |
| **Effect Schema / JSON Schema generator bridges** | Schema-specific bridges belong in separate userland packages, not tear's core. |

*(Note: two earlier items on this list—a deterministic Chromium browser host and prebuilt npm CLI packages—have since shipped in `hosts/browser` and `npm/`.)*

### Small leftovers

- **Swift initial Phase-5 seed reporting:** verify `PropertyFailureReport` reports the trial seed rather than `settings.masterSeed` on initial Phase-5 failures, matching Rust.
- **Landing page:** creative concepts are kept in `web/landing/CONCEPTS.md` (parked 20 Nov 2026; the live docs home page is `web/book/src/content/docs/index.mdx`).

## Directions from the 20 Nov 2026 reviews not scheduled

Summarized in [reviews/README.md](../reviews/README.md); shipped items are in [done/review-followups.md](../done/review-followups.md).

| Idea | Why not now |
|---|---|
| **Pinned real-bug recall benchmark** across releases | Needs curated standalone defect targets and a release benchmark harness. |
| **Base-vs-head differential runner** without a model | Campaigns classify against a saved base report; model-free differential execution is a separate workflow. |
| **Planned graph transition-pair cover** before random walks | Novelty walks and `--start` prefixes cover current models; revisit if transition coverage plateaus. |

## If the VM is unparked

Deferred ideas that apply only if `tear-vm` is restored from `archive/firecracker-vm` ([firecracker-vm.md](firecracker-vm.md)): branching product exploration from VM snapshots, VM-level timer-window quiescence, in-flight `answer_call` over `VmServices`, and generator-driven disk/crash fault actions inside the guest.
