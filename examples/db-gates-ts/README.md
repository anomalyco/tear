# db-gates-ts

A tiny bank (`src/bank.ts`) on MySQL through `drizzle-orm/mysql2`, with its connection pool routed
through tear's database gates (`@anomaly/tear/host/db`: `DbGates` and `gateMysql2`). Every statement a
transaction sends is a choice point on the `db` decision stream, so `tear test --schedule` explores
the order two transactions' statements reach an ordinary MySQL server, and the order is recorded,
shrunk and replayed exactly.

The test declares the bank as a local host: `open` makes a database of its own, seeds alice with
100, and gates the pool; `act` withdraws; `observe` reads alice's balance through an ungated admin
connection; `close` ends the pool and drops the database. `concurrency: 2` lets a step draw two
withdrawals, which the host runs in the same tick. The test tracks the withdrawals that went
through, and at quiet `check` compares the real balance with what is left of 100 and asserts it is
never negative.

| File | What it is |
|---|---|
| `src/bank.ts` | `bank(pool, { lockRows })`: `withdraw(account, amount)` reads the balance in a `db.transaction`, declines below the amount, else debits with `UPDATE accounts SET balance = balance - amount`; `lockRows` makes the read `SELECT ... FOR UPDATE` |
| `bank.tear.ts` | the host (`open`, `act`, `observe`, `close`, `scheduler: (app) => app.gates`) and the `bank-db-gates` test |
| `test/bank.test.ts` | the declaration and hooks without a database, then the real `tear test` when `TEAR_MYSQL_URL` is set |

**The planted bug.** With `lockRows` off, the read is a plain SELECT, so two concurrent
withdrawals both read 100 before either debits: both pass the check and both spend. The balance
still equals `100 - withdrawn`, so the equality check agrees; the failure is the invariant
`assert(balance >= 0, "no-overdraft")`. With `lockRows` on (`--fixed`), the second transaction's
`SELECT ... FOR UPDATE` blocks on the first's row lock; the gates see it waiting and release the
first's `COMMIT`, so the second reads the remaining balance and declines.

## Run it

MySQL 8 is needed, with a user that may create and drop databases and read `performance_schema`
(`root` below). Every trial creates `tear_bank_<pid>_<n>`, so trials are isolated; the SQL text
never names the database, which keeps the statements' labels identical in every run.

```sh
export TEAR_MYSQL_URL=mysql://root:tear@127.0.0.1:3306/tear
bun run typecheck
bun test          # the declared hooks, then the real tear test (skipped without TEAR_MYSQL_URL)
```

### The planted bug, in the default order

The gates run one transaction to its `COMMIT` before the other connection's next statement, so
only one withdrawal spends:

```sh
tear test examples/db-gates-ts/bank.tear.ts --plant-bug --runs 50
#   PASS test bank-db-gates (examples/db-gates-ts/bank.tear.ts) — 50/50 passed, 0 failed (200 steps)
```

### Under a schedule

`--schedule random` (or `pct`) interleaves the statements. Both reads run before either update,
and the second withdrawal spends money that is already gone:

```sh
tear test examples/db-gates-ts/bank.tear.ts --plant-bug --schedule random --runs 100
#   FAIL test bank-db-gates (examples/db-gates-ts/bank.tear.ts) — 0/1 passed, 1 failed (2 steps)
#     failed: assert:no-overdraft (assert)
#       check assertion no-overdraft failed at step 1: alice holds -20: two withdrawals spent the same balance
#       shrunk from 2 to 1 steps in 22 trials
#     steps:
#       1. [bank({"amount":60,"op":"withdraw"}) | bank({"amount":60,"op":"withdraw"})]
#          reply: [{"ok":true}, {"ok":true}]
#          state: {"withdrawn":120}
#          failure: assert:no-overdraft (no-overdraft): alice holds -20: two withdrawals spent the same balance
#     replay: tear test examples/db-gates-ts/bank.tear.ts --test bank-db-gates --plant-bug --replay tpbt1_...
```

The failure is one concurrent step of two withdrawals; the step's `schedules` in the JSON report
carry the `db:app` deviations that made both reads happen first. The printed token replays it, and
`--twice` compares every exchange of two replays:

```sh
tear test examples/db-gates-ts/bank.tear.ts --plant-bug --replay tpbt1_VFBCVAEBsxiADk5zZUMBQAADAAAAAgECAAADAAEGZGI6YXBwAQIBAQITYzE6IFVQREFURSBhY2NvdW50cwljMjogQkVHSU5sZV29 --twice
#   FAIL test bank-db-gates replay — reproduced the failure (1 steps)
#     ...
#     steps:
#       1. [bank({"amount":60,"op":"withdraw"}) | bank({"amount":60,"op":"withdraw"})]
```

### Replay the race in a Bun test

From the repository root, set `TOKEN` to the replay token above. Use a local MySQL instance
with `TEAR_MYSQL_URL` pointing to `127.0.0.1`, as in the setup above.

```sh
tear export examples/db-gates-ts/bank.tear.ts --plant-bug --include-bug --replay "$TOKEN" --runner bun --out examples/db-gates-ts/bank.dst.test.ts
```

The runner isolates network connections. In the generated test, just after `dst.configure(...)`,
allow the port of your local test database for this test:

```ts
const url = new URL(process.env["TEAR_MYSQL_URL"]!);
dst.allowLoopbackPort(Number(url.port || "3306"));
```

Run `bun test --preload ./runners/bun/src/preload.ts ./examples/db-gates-ts/bank.dst.test.ts`.
The `h.withDbSchedule(...).round(...)` call makes both withdrawals read 100 before either
debits. Check that the failure says `alice holds -20`. Remove the `bug` option from `openTest`
to run the same step against the locking bank. It should pass.

### The fixed bank

`--fixed` turns the plain SELECT into `SELECT ... FOR UPDATE`. A locking read the server blocks
is reported to the gates, which release the holder's `COMMIT` instead of hanging; no run overdraws:

```sh
tear test examples/db-gates-ts/bank.tear.ts --fixed --schedule random --runs 100
#   PASS test bank-db-gates (examples/db-gates-ts/bank.tear.ts) — 100/100 passed, 0 failed (400 steps)
```
