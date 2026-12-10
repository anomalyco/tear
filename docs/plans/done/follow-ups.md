# Plan: follow-ups after the model-based testing features

*Status: **done** (19 Nov 2026). What's left was deferred to [unplanned/README.md](../unplanned/README.md#deferred-from-the-build-19-nov-2026).*

The five features in [mbt-features.md](mbt-features.md) are built. These are the problems found while building them and while writing the documentation book.

## Deferred

The TypeScript host in the VM and the flaky campaign test are recorded in [unplanned/README.md](../unplanned/README.md#deferred-from-the-build-19-nov-2026).

## Done (18 Nov 2026)

- **VM teardown race** (`revamp-fu-vm-race`): when a traced multi-threaded child exited, reaping it raced with the parent thread its closed pipe had just woken, so `SIGCHLD` could land on a different parent thread. The guest now waits for every live task to settle before reaping zombies, in `vtid` order. The 50-seed exact-clock replay is 50 of 50 at paths of
  different lengths, with a 64-round regression test.
- **CLI help matches behaviour** (`revamp-fu-cli`): every subcommand listed; separate flag sets for `guided`, `replay` and `shrink`; per-subcommand and per-campaign-action help; `tear vm diff`, `trap` and `run` help; record files under the system temp directory; the `stream-race` replay hint; `docs/04` trigger and fault-target names.
- **A `bug` field on `open`** (`revamp-fu-open-bug`) replaces the reserved `_bug` services key, in the protocol, the three helpers, both adapters and the ledger hosts.
- **Model-based testing behaviour** (`revamp-fu-mbt`): sampling's quiet runs count only runs with no new coverage; variants tagged by any shared identifier field are recognised; the CLI's guided default is 50 runs (measured: 100% of 30 seeds find the planted ticket bug, against 77% at 20); harvested secondary failures shrink to their own minimum.
- **Property-based testing** (`revamp-fu-pbt`): the Swift `tear init` template works and shrinks failures; Rust properties default to their test's name; Rust replays keep the original seed; the mailbox example's real bug (a lazily polled `open`) is fixed for any step quanta; `API.md` marks the Tokio crate and Swift macros as not provided.
