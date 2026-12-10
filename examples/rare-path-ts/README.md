# rare-path-ts

A plain upload store (`src/upload-store.ts`) and two tests over it. The base test composes the
store as a local host (`host({...})`), so the store runs in the test's own process: the test opens
it, lists the actions it has now through `w.apps.store`, sends the chosen one, asserts the reply
the host gives back, and compares the snapshot at quiet with its small oracle. There is no shadow
model; the test keeps a little optional state only as the oracle that catches the planted bug.

| File | What it is |
|---|---|
| `src/upload-store.ts` | `begin`, `chunk`, `commit`, `abort`, `note` over an asynchronous disk, and `status()`/`isOpen()`; the constructor's `buggy` flag plants `abort_drops_commit` |
| `rare-path.tear.ts` | `uploadHost` opens, drives and observes the store; `test({...})` composes it, its choices read `w.apps.store`, `act` sends and updates the oracle, `reply` asserts each host reply, `check` compares `w.snapshots.store` at quiet |
| `rare-path-triaged.tear.ts` | the base test spread into a new id, except `reply` files an abort that drops a commit as a known bug: default `--masks skip` passes and counts it, `--masks run` reports `known-bug:abort_drops_commit` |
| `test/rare-path.test.ts` | the example's own tests: the declaration, the choices reading the store through its host, the oracle's reply and check, then the real `tear test` |
| `bench/measure.ts` | per-step cost and runs to the first find, with `TEAR_BIN` |

**The bug.** Aborting an upload with chunks also drops the last committed one. The test's
optional state says what `status()` must become after each action, so the abort's reply shows
the lost commit. The test needs `Begin, Chunk, Commit, Begin, Chunk, Abort` to reach it.

## Run it

```sh
bun run typecheck
bun test             # in process, then the real tear test when TEAR_BIN or a build is found
tear test rare-path.tear.ts --runs 300
```

### The planted bug

```sh
tear test rare-path.tear.ts --seed 3 --runs 300 --plant-bug
#   FAIL test rare-path-ts — 5/6 passed, 1 failed
#   failed: assert:reply@/committed
#     reply assertion reply failed at step 6: reply to store/Abort (sent in step 6):
#       expected { committed: 1, chunks: 0 }, observed { committed: 0, chunks: 0 }
#     shrunk from 22 to 6 steps
#   replay: tear test rare-path.tear.ts --test rare-path-ts --plant-bug --replay tpbt1_...
tear test rare-path.tear.ts --test rare-path-ts --plant-bug --replay tpbt1_...   # reproduces it, exit 1
tear test rare-path.tear.ts --seed 3 --runs 300                                  # the fixed store: 300/300 pass
```

With 300 runs, seeds 1-5 find the bug in 1, 44, 6, 7 and 13 runs.

### The triaged variant

```sh
tear test rare-path-triaged.tear.ts --seed 3 --runs 300 --plant-bug
#   PASS (masked) ... 300/300 passed
#   masked: abort_drops_commit x11 (known bugs hit and skipped; --masks run fails on them)
tear test rare-path-triaged.tear.ts --seed 3 --runs 300 --plant-bug --masks run
#   FAIL ... failed: known-bug:abort_drops_commit
```

Under the default masks the known bug ends a trial cleanly and is counted; `--masks run` fails
and shrinks it like any other bug.
