# replica-push-ts

A tiny primary/replica store for plain promise-based TypeScript (`src/replica-store.ts`): the
primary applies a write, replies, then pushes `{ key, value, version }` to the replica through
`TaskHostScheduler.defer("primary>replica:push", ...)`. The replica applies a push only if its
version is newer, so a delayed or reordered link converges.

`replica.tear.ts` declares the store as a local host (`host({...})`), so it runs in the test's
own process: `open` makes the store, `act` runs each `write`, `read`, `hold` or `release`
on the store's own scheduler, `observe` reads the replica, and `scheduler` hands tear that
scheduler. The test composes it as `hosts: { store: storeHost }`: `choices` reads
`w.apps.store`, `act` sends the chosen action and keeps the version the replica should hold,
`reply` asserts the answer the host gives, and `check` compares `w.snapshots.store` with that
oracle after every step. tear starts the scheduler each step with `--schedule` and shrinks a
failing run.

Its planted bug, `no-version-check`, drops the version check: with two writes queued behind a held
link, an out-of-order delivery applies the older push last and a replica read returns a stale
value. The release action lets the queued pushes run in this step's settle, so their order
belongs to the step's schedule and its replay. tear finds the bug under a seed-driven schedule
and shrinks it to the hold, the two writes and the release, with the one deviation that reorders
the pushes.

```sh
tear test examples/replica-push-ts/replica.tear.ts --seed 1 --plant-bug --schedule random --runs 300
tear test examples/replica-push-ts/replica.tear.ts --schedule pct --runs 300   # fixed: passes
bun run --cwd examples/replica-push-ts typecheck
bun run --cwd examples/replica-push-ts test
```

`bun test` checks the store with a scheduler directly, the declared host and test, and the
oracle's `reply` and `check`; when `TEAR_BIN` or a repository build is found it also runs the
real `tear test`: the planted bug is found, shrunk, its printed replay command reproduces it,
and the fixed store passes. The store's own tests stay at the newest push for every seed on the
fixed store, and leave the replica stale on the buggy one.
