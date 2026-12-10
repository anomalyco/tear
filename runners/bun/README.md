# `@anomaly/tear/bun`

Transparent `bun test` deterministic simulation testing (DST) runner powered by **tear** (Rings 0–3).

Add one line to `bunfig.toml`, then run plain `bun test` (including `bun test --parallel`):
- Plain unit tests run untouched at 100% native Bun speed.
- DST test files run inside isolated `tear det exec` child workers with per-file `TEAR_SHM`, virtual time, seeded randomness, deterministic `bun:sqlite`, and loopback network isolation.

## Setup

Add `@anomaly/tear/bun/preload` to your `bunfig.toml`:

```toml
[test]
preload = ["@anomaly/tear/bun/preload"]
```

Then run `bun test` as usual:

```sh
bun test
bun test --parallel=4
```

## How it works

1. In the outer `bun test` process, `@anomaly/tear/bun/preload` registers a `Bun.plugin` `onLoad` hook for `*.test.*` and `*.spec.*` files.
2. Files that do not use Tear DST are returned untouched with zero overhead.
3. Matched DST files are executed inside an isolated `tear det exec --engine bun` child process with:
   - An ephemeral per-file `TEAR_SHM` page, `dataDir`, `homeDir`, `sharedDir`, and deterministic virtual PID.
   - `--timeout=0` so virtual clock jumps (`dst.advanceMs(300_000)`) never falsely trip Bun's wall-clock test timeout.
   - `--preload @anomaly/tear/bun/worker-preload`, which initializes `initDstWorker()` before top-level imports, syncs `process.pid` from `TEAR_SHM`, and wraps each test in `_beginTest()` / `_endTest()`.
   - An outer real wall-clock watchdog (`TEAR_DST_WATCHDOG_MS`, default `60000` ms) that terminates hung workers cleanly.
4. The child emits JUnit XML inside its ephemeral sandbox; the outer plugin parses it and synthesizes native `bun:test` results so Bun's reporter, exit code, and `--parallel` work natively.

## File detection rules

A `*.test.*` / `*.spec.*` file is isolated in `tear det exec` when **any** of the following match (unless opted out):

| Rule | Example | Behavior |
|---|---|---|
| Opt-out comment (highest priority) | `// @tear-no-dst` or `/* @tear-no-dst */` | Runs natively without `tear det exec` |
| Opt-in comment | `// @tear-dst` or `/* @tear-dst */` | Isolated in `tear det exec` |
| Filename convention | `*.dst.test.ts`, `*.dst.spec.ts` | Isolated in `tear det exec` |
| DST import/require | `import ... from "@anomaly/tear/dst"` or `"@anomaly/tear/bun"` (static, dynamic `import()`, or `require()`) | Isolated in `tear det exec` |

## Examples

### Inline Bun DST test (virtual clock + `bun:sqlite`)

```ts
import { Database } from "bun:sqlite";
import { expect, test } from "bun:test";
import { dst } from "@anomaly/tear/dst";

test("virtual timers and bun:sqlite are deterministic", async () => {
  const t0 = Date.now();
  const fired: string[] = [];
  setTimeout(() => fired.push("later"), 5000);
  setTimeout(() => fired.push("sooner"), 1000);

  await dst.advanceMs(6000);
  expect(Date.now() - t0).toBe(6000);
  expect(fired).toEqual(["sooner", "later"]);

  const db = new Database(":memory:");
  const row = db.query("SELECT random() AS r, hex(randomblob(8)) AS b").get();
  db.close();
  expect(row).toBeDefined();
});
```

### Exported `tear export --runner bun` regression test

```sh
tear export examples/query-cache-ts/gc.tear.ts \
  --plant-bug \
  --replay tpbt1_... \
  --runner bun \
  --out gc.dst.test.ts

bun test gc.dst.test.ts
```

Works for local-host `*.tear.ts` (`openTest`), process-host `*.system.ts` (`openSystem`), component `*.tear.tsx` (`openComponent`), and batch `tear export --pins --runner bun`.

## Environment variables

| Variable | Default | Meaning |
|---|---|---|
| `TEAR_BIN` | Auto-detected (`node_modules/.bin/tear` or `PATH`) | Path to the `tear` CLI binary. |
| `TEAR_DST_SEED` | `1` | 64-bit suite seed used to derive per-test seeds. |
| `TEAR_DST_EPOCH_NS` | `1767225600000000000` (`2026-01-01T00:00:00Z`) | Default virtual starting epoch in nanoseconds. |
| `TEAR_DST_WATCHDOG_MS` | `60000` | Real wall-clock watchdog timeout (ms) enforced by the outer Bun process per DST file. |
| `TEAR_DST_FAIL_ON_LEAKED_TIMERS` | `0` | Set to `1` to fail any test that leaves ref'd virtual timers pending on teardown. |
| `TEAR_DST_NO_NAMESPACES` | `0` | Set to `1` to pass `--no-namespaces` to `tear det exec` on Linux. |
| `TEAR_BUN_VERBOSE` | `0` | Set to `1` to print inner worker stdout/stderr on passing runs. |

## Troubleshooting

- **`tear` binary not found**: Ensure `tear` is on `PATH`, installed in `node_modules/.bin/tear`, or pass `TEAR_BIN=/path/to/tear`.
- **Test killed by watchdog timeout**: Virtual time is frozen until your test calls `dst.advanceMs()` / `dst.runAllTimers()`. A real infinite loop or unresolved promise hits `TEAR_DST_WATCHDOG_MS`; increase it for slow multi-host/component tests or check for unawaited promises.
- **Skipping DST for a specific file**: Add `// @tear-no-dst` anywhere in the file to opt out even if it imports `@anomaly/tear/dst`.
