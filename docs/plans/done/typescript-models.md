# Models in TypeScript, run by tear test (Phase 3, 23 Nov 2026)

A model can be written in TypeScript (`@tear/mbt`, `*.tear.ts`) and run by `tear test` against a host in any language. tear's one engine does everything else; the model answers pure questions over the model protocol (since removed by [unified tests](unified-tests.md)). Ported from the spike branch `model-protocol` onto the Phase 1 crate split and the Phase 2 runner, without its sidecar.

## What was built

- **Engine side (`tear-mbt-core/src/remote/`, I/O-free):** `RemoteModel` , declarative generators drawn on the engine's tape, expectations (`Expect::Matches`, `Expect::All` ), outgoing calls, service steps, declarative temporal JSON, generator legality checks, cached `initial` , and choices bundled on `initial` /`step` replies (one model round-trip per
  step). `tear-run/src/remote.rs` provides the channel transport and `remote_suite` .
- **`tear test` drives `*.tear.ts` and `*.model.ts` files itself** through the `Worker` trait (`tear-cli` `ts_worker.rs` ): the model in a Bun process of its own from its verified-pure bundle, the host in another, kept warm for every trial, or compiled for the VM. The `tear mbt` commands find the same models. A model's error is the run's error, with the
  model's source line. `--bug-name NAME` plants a named bug, also on a host that dials in; a suite names its planted bug (`with_bug`).
- **`@tear/mbt` (`mbt/typescript`):** `model`, `g.*`, expectations, idle rules, temporal JSON, `extend`/`extendHost`, `host`, and static bundle purity enforcement via Bun's metafile (refusing app imports or unresolvable dynamic `import()`/`require()`). Models are discovered without executing the file and have no `@tear/pbt` dependency.
- **Hosts are `open`/`act`/`observe`** in `@tear/host`, with the library settling (a turn of the event loop without a scheduler) and a `quiet` hook; Rust and Swift follow in Phase 4.
- **Conformance** (`mbt/spec`): `bun run verify:mbt` and `tear-run` `tests/model_protocol.rs`.

## Results

| Check | Result |
|---|---|
| Conformance, seeds 1–5 | runs to find 1, 31, 3, 2, 17; tokens identical for the Rust model, the TypeScript model on its channel, and the TypeScript model through `tear test`; replays 5/5 |
| `rare-path-ts`, seeds 1–5, 300 runs | runs to find 1, 44, 6, 7, 13 with the Rust model's tokens; shrinks to `Begin, Chunk, Commit, Begin, Chunk, Abort`; replays 10/10 |
| `rare-path-ts --vm`, seed 1 | found in run 1 with the Rust model's seed-1 token |
| `fiber-race-ts`, `--schedule random` | the lost update, shrunk to `Deposit, Purchase` with one deviation, replays 10/10 |
| `retry-backoff-ts`, `ledger-ts`, the receipts extension | found, shrunk and replayed |
| Per step, fixed rare-path app (seed 7, 200 runs, release `tear`) | about 137 µs in the run (162 µs before one request per step); a one-run `tear test` about 180 ms |

Bugs found on the way: the spike's purity check let app code through when run from the model's own directory, and missed paths outside the nearest `package.json`, workspace symlinks, spaces, JSON and computed imports.
