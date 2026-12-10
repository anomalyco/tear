# Parked: the deterministic Firecracker VM

The deterministic VM (`tear-vm`) was parked on 27 Nov 2026: removed from the active tree, kept whole at a git tag, and restorable in one step. This file records why, what was parked, where it is, and how to bring it back.

## Why it was parked

The VM ran any unmodified command inside a Firecracker microVM with a `ptrace` /seccomp supervisor: serialized syscalls, a virtual clock, seeded randomness, fault rules and gates, crash and restart with the disk kept, a sealed network, and ~30 ms copy-on-write snapshot restores. It worked (50 of 50 seeds of a synthetic Node workload replayed byte for byte;
`tear test stream-race --vm` and `tear vm test --replay` reproduced planted failures in TypeScript, Rust and Swift), but:

- Active race targets are covered natively on Linux, macOS and Windows by `crates/tear-det` (Rings 0–2), [deterministic systems](../done/deterministic-systems.md) (`*.system.ts`), host schedulers (`EffectHostScheduler`, `tear_host::StepScheduler`), `clock: "virtual"` hosts, `@tear/cloudflare` and `@tear/browser`.
- The VM needed Linux x86-64 with KVM, a provisioned kernel and guest, and one VM job at a time per machine; it was the slowest, least portable layer and the one fewest users could run.
- Its ~25k lines across three crates, plus the glue in `tear-run`, `tear-cli`, the three PBT libraries, `pbt/spec`, `mbt/typescript`, the examples and the book, cost every change, search and agent context without serving an active target.

## Where it is

- **Annotated tag `archive/firecracker-vm`** at `ecacff6b` (`dev` after the Wave 1 merges): the whole stack, known green, before any removal.
- **GitHub release `vm-artifacts-v0.1.0`** (untouched): prebuilt `firecracker-v1.18.0-x86_64`, `vmlinux-6.12.115-x86_64`, `tear-vm-guest-x86_64-unknown-linux-gnu` and `SHA256SUMS`, pinned by `crates/tear-vm/artifacts.toml` at the tag.
- **The removal**, on branch `chore/park-firecracker-vm`, in three commits: `95e7483e` (crates, runner, CLI, `mbt/typescript` and examples), `8328eeb7` (`pbt/spec` decision D31, the three PBT libraries and their rebuilt core artifacts), and the commit that adds this file (the book and the docs; `git log -1 -- docs/plans/unplanned/firecracker-vm.md`).

## What was parked

| Area | Parked |
|---|---|
| Crates | `crates/tear-vm` (host side: provisioning, images, Firecracker, snapshots, recordings; `artifacts.toml`, `cpu-templates/`, `kernel/linux-6.12.115.config`, `probes/`, `release-artifacts.sh`), `crates/tear-vm-guest` (the in-guest supervisor, PID 1), `crates/tear-vm-wire` (shared wire types) |
| `tear-run` | the `vm` feature and `tear-vm` dependency; `src/vm.rs` (`VmLink`, `VmHostAdapter`, `VmRunRecord`), `src/services/vm.rs` (`VmServices`), `tests/services_vm.rs`; `SuiteRegistration::with_vm_spec`, the `use_vm` branches in guided/replay/shrink/campaign, `resolve_record_path` (`recordPath`), the `vm-image` stepping endpoint, `SteppingModelInfo::has_vm`, `RoundBatch` and `HostLink::rounds_controlled` / `take_undeclared_calls` |
| `tear-mbt-core` | the VM-only `GuidedFailureKind::UndeclaredCall` (`undeclared:<tag>`), `HostAdapter::take_undeclared_calls`, `Acted`/`Idle::undeclared`, `tests/undeclared.rs`. The deterministic-schedule API stays (`rounds_controlled`, `schedules`, `with_controlled_schedule`, `NATIVE_ROUND_CANARY`). |
| `tear-cli` | `tear vm` (`setup`, `image`, `test`, `doctor`, `run`, `repeat`, `diff`, `shrink-schedule`, `trap`: `vm_cmd.rs`, `vm_test_runner.rs`, `boxing.rs`, `boxing/linux.rs`), `--vm` and the single-node `--record <FILE>` on `tear test` and `tear mbt campaign add|accept`, the VM `tear doctor` (now a toolchain check), `ts_worker.rs`'s `compile_host`, and tests `box_flags`, `sched`, `schedule_reduction`, `vm_test`, `vm_ts_model`, `tests/support/mod.rs` |
| PBT | `TEAR_VM_SNAPSHOT_FD` and its handshake (`tear-pbt` `vm.rs`, `@tear/pbt` `src/vm/handshake.ts`, `TearPBT` `VMHandshake.swift`), the `Replay in VM:` report line, and the 24-vector `vm-handshake` conformance family with its schema and Python reference (D31 in `pbt/spec/DECISIONS.md`) |
| `mbt/typescript` | `@tear/mbt/cli host-entry` (the `bun build --compile` entry for VM hosts) and `test/host-entry.test.ts`. `host-boot.ts` stays: `clock: "virtual"` hosts need it. |
| Examples | `fiber-race/tests/vm.rs`, `ledger/tests/vm_host.rs` and the VM campaign test in `ledger/tests/campaign.rs`, `llm-chat/tests/vm_chat.rs` and `src/bin/fanout-host.rs`, `stream-race`'s `StreamRaceVmHost` / `serve_vm_guest` / `--vm-guest-*`, and every example's `tear-vm` dependency and `vm` feature |
| Book and docs | `web/book/src/content/docs/vm/` (overview, running-tests, determinism, faults-and-crashes, network, mbt-in-the-vm), the VM sidebar section, `tear vm` in the CLI reference, `-p tear-vm-wire` in `check-docs.sh`, the contributing page's VM tests and artifact release steps, and VM passages across the book, `README.md`, `PRINCIPLES.md`, `AGENTS.md` and `docs/architecture/` |

VM-dependent ideas deferred before parking are in [README.md](README.md#if-the-vm-is-unparked).

## How to restore it

All of it, as a reversal of the removal (then resolve conflicts with whatever changed since):

```sh
git revert --no-commit <docs commit> 8328eeb7 95e7483e
```

Or piece by piece from the tag:

```sh
# 1. The crates (the workspace picks them up through crates/*)
git checkout archive/firecracker-vm -- crates/tear-vm crates/tear-vm-guest crates/tear-vm-wire

# 2. The runner and CLI glue (then re-add the dependencies below)
git checkout archive/firecracker-vm -- \
  crates/tear-run/src/vm.rs crates/tear-run/src/services/vm.rs crates/tear-run/tests/services_vm.rs \
  crates/tear-cli/src/vm_cmd.rs crates/tear-cli/src/vm_test_runner.rs \
  crates/tear-cli/src/boxing.rs crates/tear-cli/src/boxing \
  crates/tear-cli/tests/box_flags.rs crates/tear-cli/tests/sched.rs crates/tear-cli/tests/schedule_reduction.rs \
  crates/tear-cli/tests/vm_test.rs crates/tear-cli/tests/vm_ts_model.rs crates/tear-cli/tests/support

# 3. The book section
git checkout archive/firecracker-vm -- web/book/src/content/docs/vm

# 4. Inspect what else the removal touched, to re-apply by hand
git diff archive/firecracker-vm 95e7483e -- crates/tear-run crates/tear-cli crates/tear-mbt-core mbt examples
git diff 95e7483e 8328eeb7 -- pbt
```

Then:

- `crates/tear-run/Cargo.toml`: `[features] vm = ["dep:tear-vm"]` and `tear-vm = { path = "../tear-vm", optional = true }`; `pub mod vm;` behind `#[cfg(feature = "vm")]` in `lib.rs` and `services/mod.rs`; the `use_vm` branches in `stepping/cli_ops.rs` and `cli_campaign.rs`, `with_vm_spec`, `vm-image` and `has_vm` (see the diff above).
- `crates/tear-cli/Cargo.toml`: `tear-run` with `features = ["vm"]` and `tear-vm = { path = "../tear-vm" }`; `mod boxing; mod vm_cmd;` and the `"vm"` arm in `main.rs`; `--vm` and `--record <FILE>` in `mbt_cmd.rs` and `mbt_format.rs`; `compile_host` in `ts_worker.rs` and `host-entry` in `mbt/typescript/src/cli.ts`. `libc` is already a `cfg(unix)` dependency.
- `UndeclaredCall`: restore `HostAdapter::take_undeclared_calls`, `Acted`/`Idle::undeclared` and `GuidedFailureKind::UndeclaredCall` from the tag if the sealed network should fail steps again.
- PBT: either keep the libraries decoupled (`tear vm test` can pass `PBT_SEED`/`PBT_REPLAY` per run without a snapshot handshake), or revert D31 in `pbt/spec` and all four runners in one step, rebuild `bun run --cwd pbt/typescript build:wasm` and `bun pbt/swift/scripts/build-core.ts`, and check `tear pbt verify` at 100%.
- Examples: re-add `tear-vm` and `features = ["vm"]` to each example that had VM tests, and refresh its `Cargo.lock`.
- Provision and check, on Linux x86-64 with read/write access to `/dev/kvm`:

  ```sh
  tear vm setup        # downloads the vm-artifacts-v0.1.0 assets and checks their SHA-256
  tear vm doctor
  TEAR_VM_LOCK="$TMPDIR/tear-vm.lock" cargo test -p tear-run --all-features -p tear-vm -p tear-vm-guest -p tear-vm-wire -p tear-cli -- --test-threads=1
  ```

  Run VM test suites one at a time per machine (`TEAR_VM_LOCK` makes every VM take the lock).
