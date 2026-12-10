# Ledger Example

One small ledger app, implemented three times — Rust, TypeScript and Swift — with one tear test
per implementation. Each test opens the real app, lists the deposits and withdrawals its balance
allows, sends the chosen one, checks the reply it receives, and checks the app at quiet.

## App Specification

- **State:** `balance` (integer, starts `0`); `audit` (list of signed integers, starts empty).
- **Actions (JSON):** `{"Deposit":{"n":N}}` and `{"Withdraw":{"n":N}}`, with `1 <= N <= 50`.
- **Replies (JSON):** `{"Ok":{"balance":B}}` and `{"Insufficient":{"balance":B}}`.
- **`deposit(n)`:** atomically `balance += n`, push `+n` to `audit`, emit `deposited` with
  `{"n":n}`, reply `Ok { balance }`.
- **`withdraw(n)`:** atomically, if `n <= balance`: `balance -= n`, push `-n` to `audit`, emit
  `withdrew` with `{"n":n}`, reply `Ok { balance }`. Otherwise reply `Insufficient { balance }`
  and change nothing.
- **Snapshot:** `{"balance":B,"auditTotal":<sum of audit>}`, what `observe` records.
- **`open`:** starts an empty ledger with the planted bug `ctx.bug` names (unset or unknown runs
  the clean implementation); `seed` and `services` are unused.

## Planted Bugs

`--plant-bug` plants the test's declared bug, `race`; `--bug-name NAME` plants any of these
(and implies `--plant-bug`):

| Name | Bug | Caught by |
|---|---|---|
| `withdraw` | Uses `n < balance` instead of `n <= balance`, refusing to withdraw the exact balance. | `reply`'s withdrawal check (`assert:reply`, a variant change) |
| `race` | `deposit` reads the balance, waits 10 ms, then writes what it read plus `n`, losing one of two concurrent deposits; the audit still records both. | `check`'s balance invariant (`assert:balance-agrees`) |
| `audit` | A successful withdraw with `n > 40` omits its entry from `audit`. | `check`'s audit invariant (`assert:audit-agrees`) |
| `event` | A successful withdraw leaving `balance == 0` also emits `overdrawn` with `{}`. | `check`'s event check (`assert:no-overdrawn`) |

## The Tests

The three tests are the same test in three languages:

- **Choices read the app.** A deposit is always offered; once `balance > 0`, withdrawing the whole
  balance (capped at 50) and a generated withdrawal are offered too.
- **`act` sends; `reply` keeps the oracle local.** Each withdrawal's reply is asserted against the
  balance the oracle has before it, then every successful reply adds its signed amount to
  `w.state.balance`. The withdraw bug therefore shows up as a reply mismatch. A deposit's reply is
  left to the balance invariant, so a round of deposits is caught by `check`.
- **Optional state is the balance oracle.** A lost concurrent deposit makes the app's balance
  disagree with the sum of the replies the test saw.
- **`check` runs at quiet after boot and every step.** The balance must equal the oracle's sum (the
  race bug), the audit total must equal the balance (the audit bug), and no `overdrawn` event may
  be in the step's events (the event bug).
- **`concurrency: 2`.** A step may be two actions started together. Rust uses `parallel_round`,
  Swift starts both actions on global queues, and TypeScript's default round starts both acts in
  one tick. The balance invariant covers the race.

## Running

```sh
# Rust: the crate's binary is its test host
tear test examples/ledger/Cargo.toml --plant-bug --runs 100
tear test examples/ledger/Cargo.toml --bug-name withdraw --runs 100
tear test examples/ledger/Cargo.toml --bug-name audit --runs 100
tear test examples/ledger/Cargo.toml --bug-name event --runs 100
tear test examples/ledger/Cargo.toml --runs 100                 # fixed variant

# TypeScript
tear test examples/ledger/hosts/typescript/ledger.tear.ts --plant-bug --runs 100
tear test examples/ledger/hosts/typescript/ledger.tear.ts --bug-name withdraw --runs 100
tear test examples/ledger/hosts/typescript/ledger.tear.ts --bug-name audit --runs 100
tear test examples/ledger/hosts/typescript/ledger.tear.ts --bug-name event --runs 100
tear test examples/ledger/hosts/typescript/ledger.tear.ts --runs 100

# Swift: build it, then run it as the host
swift build -j 2 --package-path examples/ledger/hosts/swift
tear test --host examples/ledger/hosts/swift/.build/debug/ledger-host --plant-bug --runs 50
tear test --host examples/ledger/hosts/swift/.build/debug/ledger-host --bug-name withdraw --runs 50
tear test --host examples/ledger/hosts/swift/.build/debug/ledger-host --runs 50
```

A failing run prints the shrunk steps and a replay command; rerunning it reproduces the same
failure (exit 1). For example:

```sh
tear test examples/ledger/hosts/typescript/ledger.tear.ts --bug-name withdraw --runs 100
#   FAIL test ledger-ts ... failed: assert:reply:variant:Insufficient
#   replay: tear test examples/ledger/hosts/typescript/ledger.tear.ts ledger-ts --bug-name withdraw --replay tpbt1_...
tear test examples/ledger/hosts/typescript/ledger.tear.ts ledger-ts --bug-name withdraw --replay tpbt1_...
```

## The Example's Own Tests

```sh
cargo test --manifest-path examples/ledger/Cargo.toml
bun test examples/ledger/hosts/typescript
swift test -j 2 --package-path examples/ledger/hosts/swift
```

The Rust unit tests drive the host and test objects directly, the Swift suite serves the test
over the host protocol, and the TypeScript suite drives the test's world in process. When
`TEAR_BIN` points at a tear that runs `*.tear.ts` (or a build is in the repository's `target`),
the TypeScript suite also runs the real `tear test`: every planted bug is found, shrunk and its
printed replay reproduces (twice, identically), and the fixed app passes:

```sh
TEAR_BIN=/path/to/tear bun test examples/ledger/hosts/typescript
```

## Files

| File | What it is |
|---|---|
| `src/main.rs` | the Rust app, `LedgerTest`, `serve_tests`, and its unit tests |
| `hosts/typescript/ledger.ts` | the TypeScript app |
| `hosts/typescript/ledger.tear.ts` | the TypeScript test (`export default test({...})`) |
| `hosts/typescript/ledger.test.ts` | the TypeScript example's own tests |
| `hosts/swift/Sources/LedgerCore/Ledger.swift` | the Swift app |
| `hosts/swift/Sources/LedgerCore/LedgerTest.swift` | the Swift test (`TearTest`) |
| `hosts/swift/Sources/ledger-host/main.swift` | the Swift host: `serveTests(LedgerTest())` |
| `hosts/swift/Tests/LedgerHostTests` | the Swift example's own tests |
