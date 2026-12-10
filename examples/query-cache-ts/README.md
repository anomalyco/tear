# query-cache-ts

A small query cache in the style of TanStack Query (`src/query-cache.ts`), tested with two local-host
tests. Each one declares a `host()` that opens the real cache in the test's own process,
offers the calls the cache can take now (`choices`), records the chosen send (`act`), reads each
host reply (`reply`) and asserts at quiet (`check`); a planted bug is the only thing that makes a
check fail.

- **`retryer.tear.ts`: calls in the same tick.** `cancel()` clears the query's retryer a
  microtask late (`same-tick-cancel`), so a `fetch()` called right after it, in the same tick,
  loses its retryer and the query stays `fetching` forever. With one microtask between the two
  calls nothing goes wrong. The test declares `concurrency: 3`: a step may draw up to three sends
  and `act` records them all, which the host performs one after another in one tick. `reply`
  confirms each fetch starts, and `check` asserts the real `fetchStatus` is `idle` at quiet. tear
  shrinks the failure to a single step of `Cancel` and `Fetch`.
- **`gc.tear.ts`: timers minutes out.** A fetch's 2 000 ms retry timer is kept in the slot of the
  query's 300 000 ms garbage-collection timer (`stale-gc`), so re-subscribing cancels the retry and
  the stale gc timer removes a query that's still observed. The cache's host declares
  `clock: "virtual"`: the app's timers (even `const _st = setTimeout`, captured when its module
  loads) run on a clock that `w.env.advance(ms)` moves, so five minutes pass in no time. Its state
  is the observer count it saw in the replies; `check` compares it with the real cache, which is
  what catches the planted removal.

```sh
bun run typecheck
bun test                                          # the app's tests, then the tests under tear
bun run test:tear                                 # the fixed cache, 200 runs each

tear test retryer.tear.ts --runs 200              # fixed: passes
tear test retryer.tear.ts --plant-bug --runs 200  # found and shrunk to one step of two sends
tear test gc.tear.ts --runs 200                   # fixed: passes
tear test gc.tear.ts --seed 9 --plant-bug --runs 200
```

When a run fails, tear prints its replay command (`--test <id> --plant-bug --replay tpbt1_...`)
and that command reruns the shrunk failure; add `--twice` to replay it twice and compare every
exchange. The gc replay moves the app's clock 300 000 ms and still finishes in milliseconds.
