# postgres-host-ts

A small bank (`src/bank.ts`) on PostgreSQL through `pg` and `drizzle-orm/node-postgres`, talking to **tear's own PostgreSQL server through a wire-protocol proxy**. The app builds an ordinary pool from `trial.url`; the app, `pg`, and Drizzle are not patched. Each nonempty simple `Query` gives one choice on the `db` decision stream. An extended batch through `Sync` gives one choice if it contains `Execute`. tear cannot schedule statements within a unit separately. `tear test --schedule` explores the order in which the two transactions' units reach PostgreSQL, and records, shrinks, and replays that order.

The proxy owns one unmodified PostgreSQL server per host process. It uses a gated listener for the app and an ungated listener for setup, seeding, and observation. The `setup` callback builds a template database. Each trial gets a database cloned from that template and reset to the same state.

A test with this host counts as three processes for `--jobs`: the host, the PostgreSQL postmaster and its guard. A budget of `--jobs 3` fits one such test at a time.

The test declares the bank as a local host. `open` creates a trial, seeds alice with 100 through `trial.query`, and opens one pool connection per actor in a fixed order. `act` withdraws; `observe` reads alice's balance through `trial.query`, outside the choice points. `close` closes the trial before releasing connections and ending the pool. `concurrency: 2` lets a step draw two withdrawals, which the host runs in the same tick. The test tracks successful withdrawals and, at quiet `check`, compares the real balance with the amount left from 100 and asserts that it is not negative.

| File | What it is |
|---|---|
| `src/bank.ts` | `bank(connection, { lockRows })`: `withdraw(account, amount)` reads the balance in a Drizzle transaction, declines below the amount, else debits with `UPDATE`; `lockRows` adds `SELECT ... FOR UPDATE` |
| `bank.tear.ts` | `postgresServer({ setup })`, the host (`open`, `act`, `round`, `observe`, `close`, `scheduler: (app) => app.trial.gates`) and the `bank-postgres-host` test |
| `test/bank.test.ts` | The declaration and hooks without PostgreSQL, then real `tear test` runs when `TEAR_POSTGRES` is set |
| `test/liveness.test.ts` | A stuck row lock fails as `no-quiet` and replays; chosen lock timeout, `pg_sleep`, deadlock, and refusal probes exercise liveness and server errors |
| `test/fixtures/` | Stuck, lock-timeout, sleep, deadlock, and refused `COPY` probes; skipped by `tear test` discovery because they fail or pass by design |

**The planted bug.** With `lockRows` off, the read is a plain `SELECT`. Two concurrent withdrawals can both read 100 before either debits, so both pass the check and both spend. The balance still equals `100 - withdrawn`, so the equality check agrees; the failure is `assert(balance >= 0, "no-overdraft")`. With `lockRows` on (`--fixed`), the second transaction's `SELECT ... FOR UPDATE` waits for the first row lock. The gates see the wait and release the first transaction's `COMMIT`; the second then reads the remaining balance and declines if needed.

## Requirements

An unmodified **PostgreSQL 16 or newer** installation. `tear` starts and stops its own server, so no database URL or running server is needed. Point `TEAR_POSTGRES` at the `postgres` binary; `initdb` must be beside it:

```sh
export TEAR_POSTGRES=/path/to/postgresql-16/bin/postgres
```

The measured run used PostgreSQL 16.16. The owned server uses a private data directory and local sockets. The app connects through the gated listener using the normal `trial.url` PostgreSQL URL.

## Run it

Run these commands from the repository root with `tear` on `PATH`. Without `TEAR_POSTGRES`, the hook tests still run and the server tests skip.

```sh
bun run typecheck:postgres-host-ts
bun run test:postgres-host-ts
```

### The planted bug, in the default order

In the default order, one transaction can commit before the second reads the balance. Two withdrawals of 60 then spend only 60:

```sh
tear test examples/postgres-host-ts/bank.tear.ts --plant-bug --runs 50
# PASS test bank-postgres-host (examples/postgres-host-ts/bank.tear.ts) — 50/50 passed, 0 failed (200 steps)
```

This run passes despite the planted bug. It shows that this default order did not find the bad interleaving; it does not show that the bank is safe.

### Under a schedule

`--schedule random` (or `pct`) interleaves statements. Both reads can run before either update, and the second withdrawal can spend money that is already gone. One of ten separate process runs reported:

```sh
tear test examples/postgres-host-ts/bank.tear.ts --plant-bug --schedule random --runs 100
# FAIL test bank-postgres-host (examples/postgres-host-ts/bank.tear.ts) — 0/1 passed, 1 failed (2 steps)
#   failed: assert:no-overdraft (assert)
#     check assertion no-overdraft failed at step 1: alice holds -20: two withdrawals spent the same balance
#     shrunk from 2 to 1 steps in 22 trials
#   steps:
#     1. [bank({"amount":60,"op":"withdraw"}) | bank({"amount":60,"op":"withdraw"})]
#        reply: [{"ok":true}, {"ok":true}]
#        state: {"withdrawn":120}
#        failure: assert:no-overdraft (no-overdraft): alice holds -20: two withdrawals spent the same balance
```

All 10 of 10 separate process runs found and shrank the bug on their first run. These are ten process runs with the same settings, not ten seeds. Each reduced the failure from two steps to one in 22 shrink trials. The printed replay token reproduces the failure. `--twice` compares two replays and checks that they are identical:

```sh
tear test examples/postgres-host-ts/bank.tear.ts --test bank-postgres-host --plant-bug --replay tpbt1_VFBCVAEBsxiADk5zZUMBQAADAAAAAgECAAADAAEGZGI6YXBwAQIBAQITYzE6IFVQREFURSBhY2NvdW50cwljMjogQkVHSU5sZV29 --twice
```

Use the token from your own failing run if it differs. The `pct` schedule also found the double spend. Replay depends on stable connection order and at most one waiter per written row. A deadlock needs the cycle-closing statement to arrive within `lockSettleMs` (100 ms by default).

### The fixed bank

`--fixed` enables `SELECT ... FOR UPDATE`. The server blocks the second transaction's locking read; the gates release the first transaction's commit, and the second read sees the remaining balance. The measured random-schedule run passed:

```sh
tear test examples/postgres-host-ts/bank.tear.ts --fixed --schedule random --runs 100
# PASS test bank-postgres-host (examples/postgres-host-ts/bank.tear.ts) — 100/100 passed, 0 failed (400 steps)
```

The recorded full example test run also passed 100/100 under `pct` with the fixed bank. A passing sample checks these runs and settings; it does not prove safety for every possible application or schedule.

### A stuck statement

If a transaction holds a row lock and never releases it, another connection waiting for that row cannot finish. The `test/fixtures/stuck.tear.ts` probe uses `onStuck: "fail"`; tear reports `no-quiet` and names the blocked statement. Its test replays the report with `--twice` and checks both replays are identical.

The `test/fixtures/lock-timeout.tear.ts` probe lets tear choose a lock timeout. The app handles PostgreSQL SQLSTATE `55P03`, and the fixture passes. `test/fixtures/sleep.tear.ts` runs `pg_sleep`: the statement is busy but is not in a lock wait, so it completes without a lock timeout. `test/fixtures/deadlock.tear.ts` checks that the app handles PostgreSQL's `40P01` deadlock error.

The `test/fixtures/refusal.tear.ts` probe sends `COPY accounts FROM STDIN`. The proxy refuses it before forwarding it to PostgreSQL. Even though the app catches `0A000`, the test expects a failing `no-quiet` report containing `tear: COPY is not supported; use ordinary queries instead`.

## Speed

Measured with PostgreSQL 16.16. Times include starting and stopping the owned server and running the trials:

| Run | Wall | Result |
|---|---:|---|
| `--plant-bug --runs 50` | 83.60 s | 50/50 passed, 200 steps; the default order did not expose the planted bug |
| `--fixed --schedule random --runs 100` | 166.73 s | 100/100 passed, 400 steps |

The fixed 100-run measurement is from an earlier measured run. These timings describe this machine and configuration; they are not a general performance guarantee.
