# mysql-host-ts

[db-gates-ts](../db-gates-ts) with the gates moved out of the app: a tiny bank
(\`src/bank.ts\`) on MySQL through \`drizzle-orm/mysql2\`, talking to **tear's own MySQL server
through a wire-protocol proxy**. The app builds an ordinary pool from \`trial.url\`; nothing in the
app or in mysql2 is patched. The proxy parses each connection's commands, and every statement that
comes to rest at the head of a connection is a choice point on the \`db\` decision stream, so
\`tear test --schedule\` explores the order two transactions' statements reach InnoDB, and the order
is recorded, shrunk and replayed exactly.

The proxy owns one unmodified \`mysqld\` 8.4 per host process: a gated listener the app connects
to, an ungated admin listener for seeding and observation, and one database per trial reset to the
template the \`setup\` callback builds. InnoDB still does the locking; tear decides when each
statement is admitted.

A test that uses this host counts as two processes for \`--jobs\` (its host process and the
\`mysqld\` it owns), so the default CPU count runs at most half as many of them at once, and
\`--jobs 2\` on a two-core box runs one at a time. A fresh host process gets 120 seconds for its
first \`open\` (\`TEAR_OPEN_TIMEOUT_MS\`), starting the server and running migrations included.

The test declares the bank as a local host: \`open\` takes a trial, seeds alice with 100 through
\`trial.query\`, and makes the pool; \`act\` withdraws; \`observe\` reads alice's balance through
\`trial.query\` (never a choice point); \`close\` closes the trial and then ends the pool, so a
statement the server is still running cannot hold up the pool's quit. \`concurrency: 2\`
lets a step draw two withdrawals, which the host runs in the same tick. The test tracks the
withdrawals that went through, and at quiet \`check\` compares the real balance with what is left of
100 and asserts it is never negative.

| File | What it is |
|---|---|
| \`src/bank.ts\` | \`bank(pool, { lockRows })\`: \`withdraw(account, amount)\` reads the balance in a \`db.transaction\`, declines below the amount, else debits with \`UPDATE accounts SET balance = balance - amount\`; \`lockRows\` makes the read \`SELECT ... FOR UPDATE\` |
| \`bank.tear.ts\` | \`mysqlServer({ setup })\`, the host (\`open\`, \`act\`, \`observe\`, \`close\`, \`scheduler: (app) => app.trial.gates\`) and the \`bank-mysql-host\` test |
| \`test/bank.test.ts\` | the declaration and hooks without MySQL, then the real \`tear test\` when \`TEAR_MYSQLD\` is set |
| \`test/liveness.test.ts\` | a stuck row lock fails as \`no-quiet\` and replays, and the default \`onStuck\` gives the waiter \`ER_LOCK_WAIT_TIMEOUT\` |
| \`test/fixtures/\` | the stuck-lock and never-answering probes, skipped by \`tear test\` discovery (they fail by design) |

**The planted bug.** With \`lockRows\` off, the read is a plain SELECT, so two concurrent
withdrawals both read 100 before either debits: both pass the check and both spend. The balance
still equals \`100 - withdrawn\`, so the equality check agrees; the failure is the invariant
\`assert(balance >= 0, "no-overdraft")\`. With \`lockRows\` on (\`--fixed\`), the second transaction's
\`SELECT ... FOR UPDATE\` blocks on the first's row lock; the gates see it waiting and release the
first's \`COMMIT\`, so the second reads the remaining balance and declines.

## Requirements

An unmodified **MySQL 8.4.3 or newer** \`mysqld\`. tear starts and stops its own server, so no
database URL and no running server are needed; point \`TEAR_MYSQLD\` at the binary:

\`\`\`sh
export TEAR_MYSQLD=$HOME/mysql84/usr/sbin/mysqld
# Only for Oracle's tarball: its musl/glibc build needs libaio from its own lib directory.
export LD_LIBRARY_PATH=$HOME/mysql84/lib
\`\`\`

The server runs on tmpfs in a \`0700\` root, reachable only through its Unix socket, with the app's
database cloned from the template for every trial. \`trial.url\` carries a random per-host password
that the proxy checks (a wrong one gets \`ER_ACCESS_DENIED_ERROR\`), and file import/export is
disabled. When the migrations are slow, \`mysqlServer({ setup, templateKey })\` shares the
setup-built datadir across host processes: the first process with that key runs \`setup\`, and the
rest copy its datadir instead. The cache keeps the three most recent templates, and its lock names
the holding process, so a builder that dies does not block the next run. Older servers are refused: before 8.4.3
\`performance_schema.data_lock_waits\` takes a global mutex.

## Run it

\`\`\`sh
bun run typecheck
bun test          # the declared hooks, then the real tear tests (skipped without TEAR_MYSQLD)
\`\`\`

### The planted bug, in the default order

The gates run one transaction to its \`COMMIT\` before the other connection's next statement, so
only one withdrawal spends:

\`\`\`sh
tear test examples/mysql-host-ts/bank.tear.ts --plant-bug --runs 50
#   PASS test bank-mysql-host (examples/mysql-host-ts/bank.tear.ts) — 50/50 passed, 0 failed (200 steps)
\`\`\`

### Under a schedule

\`--schedule random\` (or \`pct\`) interleaves the statements. Both reads run before either update,
and the second withdrawal spends money that is already gone:

\`\`\`sh
tear test examples/mysql-host-ts/bank.tear.ts --plant-bug --schedule random --runs 100
#   FAIL test bank-mysql-host (examples/mysql-host-ts/bank.tear.ts) — 0/1 passed, 1 failed (2 steps)
#     failed: assert:no-overdraft (assert)
#       check assertion no-overdraft failed at step 1: alice holds -20: two withdrawals spent the same balance
#       shrunk from 2 to 1 steps in 22 trials
#     steps:
#       1. [bank({"amount":60,"op":"withdraw"}) | bank({"amount":60,"op":"withdraw"})]
#          reply: [{"ok":true}, {"ok":true}]
#          state: {"withdrawn":120}
#          failure: assert:no-overdraft (no-overdraft): alice holds -20: two withdrawals spent the same balance
#     replay: tear test examples/mysql-host-ts/bank.tear.ts --test bank-mysql-host --plant-bug --replay tpbt1_VFBCVAEBsxiADk5zZUMBQAADAAAAAgECAAADAAEGZGI6YXBwAQIBAQITYzE6IFVQREFURSBhY2NvdW50cwljMjogQkVHSU5sZV29
\`\`\`

The same with \`--schedule pct\` fails the same way (the token differs, since pct makes different
admissions):

\`\`\`sh
tear test examples/mysql-host-ts/bank.tear.ts --plant-bug --schedule pct --runs 100
#   ...failed: assert:no-overdraft (assert) — 0/1 passed, 1 failed (2 steps), shrunk from 2 to 1 steps in 19 trials
\`\`\`

The failure is one concurrent step of two withdrawals. The step's \`schedules\` in the JSON report
carry the \`db:app\` decisions that made both reads happen first. The printed token replays it, and
\`--twice\` compares every exchange of two replays:

\`\`\`sh
tear test examples/mysql-host-ts/bank.tear.ts --plant-bug --replay tpbt1_VFBCVAEBsxiADk5zZUMBQAADAAAAAgECAAADAAEGZGI6YXBwAQIBAQITYzE6IFVQREFURSBhY2NvdW50cwljMjogQkVHSU5sZV29 --twice
#   FAIL test bank-mysql-host replay — reproduced the failure (1 steps)
#     failed: assert:no-overdraft (assert)
#       check assertion no-overdraft failed at step 1: alice holds -20: two withdrawals spent the same balance
#     steps:
#       1. [bank({"amount":60,"op":"withdraw"}) | bank({"amount":60,"op":"withdraw"})]
#     ...
#   --json: {"status":"fail","reproducedFailure":true,"identical":true,...}
\`\`\`

### The fixed bank

\`--fixed\` turns the plain SELECT into \`SELECT ... FOR UPDATE\`. A locking read the server blocks
is reported to the gates, which release the holder's \`COMMIT\` instead of hanging; no run overdraws:

\`\`\`sh
tear test examples/mysql-host-ts/bank.tear.ts --fixed --schedule random --runs 100
#   PASS test bank-mysql-host (examples/mysql-host-ts/bank.tear.ts) — 100/100 passed, 0 failed (400 steps)
tear test examples/mysql-host-ts/bank.tear.ts --fixed --schedule pct --runs 100
#   PASS test bank-mysql-host (examples/mysql-host-ts/bank.tear.ts) — 100/100 passed, 0 failed (400 steps)
\`\`\`

### A stuck statement

A step whose transaction holds a row lock while another connection waits on that row never reaches
quiet. With \`onStuck: "fail"\` (the \`test/fixtures/stuck.tear.ts\` probe) tear reports it from the
lock probe, with no wall clock to wait on, naming the blocked statement:

\`\`\`sh
tear test examples/mysql-host-ts/test/fixtures/stuck.tear.ts --runs 1
#   FAIL test mysql-stuck (examples/mysql-host-ts/test/fixtures/stuck.tear.ts) — 0/1 passed, 1 failed (1 steps)
#     failed: no-quiet (noQuiet)
#       turn didn't go quiet at step 1: turn (id 6): host error (no-quiet): the app didn't go quiet: I/O still open: c2: SELECT accounts FOR UPDATE waits on a lock held by c1
#     steps:
#       1. start
#          reply: {"ok":true}
#          state: 0
#          failure: no-quiet (no-quiet): turn (id 6): host error (no-quiet): the app didn't go quiet: I/O still open: c2: SELECT accounts FOR UPDATE waits on a lock held by c1
#     replay: ... --replay tpbt1_VFBCVAEBAAAAAAAAAAEBAAABAAAAAIGmGt4
\`\`\`

The run takes about a second including server startup, far below the 5 s I/O deadline and the
10 s host call timeout, and the token replays the stuck step. With the default \`onStuck: "timeout"\`
(\`test/fixtures/lock-timeout.tear.ts\`) tear instead picks the waiter as the victim, kills its query
and rewrites the server's 1317 into **1205 \`ER_LOCK_WAIT_TIMEOUT\`**; the fixture's check asserts the
client saw exactly that. Only a statement that may take a row lock is ever that victim (a locking
read, DML, DDL, \`LOCK TABLES\`, \`GET_LOCK\`, a CTE over DML, a multi-statement \`COM_QUERY\`, \`CALL\`);
a plain \`SELECT\` reported waiting fails the step as \`no-quiet\` naming it, since a read takes no row
lock.

A statement the server never answers is caught the same way while the act still waits on it. The
\`test/fixtures/sleep.tear.ts\` probe runs \`SELECT SLEEP(20)\`: five seconds into the act (the
default I/O deadline) tear names \`c1: SELECT\` and fails the step as \`no-quiet\`, well before the
10 s host call timeout, and the token replays it.

## Speed

On the build box, with a debug \`tear\` and a warm template datadir (timings include ~0.8 s of
starting \`mysqld\` once per host process):

| Run | Wall | Per trial |
|---|---|---|
| \`--plant-bug --runs 50\` | 2.5 s | ~33 ms |
| \`--fixed --schedule random --runs 100\` | 3.9 s | ~30 ms |

Each trial resets the database to the template, reconnects the app's pool, and runs the statements
through the proxy; schedule exploration costs the same order as the default order.
