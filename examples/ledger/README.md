# Ledger Example

One small ledger app, implemented five times — Rust, TypeScript, Swift, Kotlin and Blood — with one tear
test per implementation. Each test opens the real app, lists the deposits and withdrawals its balance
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

The five tests are the same test in five languages:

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
  Swift starts both actions on global queues, Blood
  forks a task per action on a thread pool, TypeScript's default round starts both acts in one
  tick, and Kotlin starts one thread per action behind a `CountDownLatch`. The balance invariant
  covers the race.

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

# Kotlin: build the JVM launcher once, then run it as the host
# (the launcher speaks protocol v4 on TEAR_CHANNEL_FDS=3,4, so its stdout stays free for logs)
(cd examples/ledger/hosts/kotlin && ./gradlew --offline installDist)
tear test --host examples/ledger/hosts/kotlin/build/install/ledger-kotlin/bin/ledger-kotlin --plant-bug --runs 100
tear test --host examples/ledger/hosts/kotlin/build/install/ledger-kotlin/bin/ledger-kotlin --bug-name withdraw --runs 100
tear test --host examples/ledger/hosts/kotlin/build/install/ledger-kotlin/bin/ledger-kotlin --runs 100

# Blood: build it, then run it as the host (needs Blood; see hosts/blood/README.md)
(cd examples/ledger/hosts/blood && blood build ledger.main -o build/ledger-blood)
tear test --host examples/ledger/hosts/blood/build/ledger-blood --plant-bug --runs 100
tear test --host examples/ledger/hosts/blood/build/ledger-blood --bug-name withdraw --runs 100
tear test --host examples/ledger/hosts/blood/build/ledger-blood --runs 100

# A chatty host proves the channel is isolated from stdout: the log lands on tear's stderr,
# behind [host ledger-kotlin], and no protocol frame is ever printed.
LEDGER_CHATTY=1 tear test --host examples/ledger/hosts/kotlin/build/install/ledger-kotlin/bin/ledger-kotlin --host-stderr --runs 20
```

The Kotlin host is skipped on machines without a JVM: the example's Rust suite
(`examples/ledger/tests/kotlin_host.rs`) runs `TEAR_SKIP_KOTLIN_HOST=1` as a skip, and treats a
missing `java` the same way. It builds the launcher at most once per test binary and only when a
source file is newer than it.

The Blood host is skipped the same way (`examples/ledger/tests/blood_host.rs`): when
`TEAR_SKIP_BLOOD_HOST=1`, or `blood` isn't installed, or there is no `tear` binary. A build that fails with `blood` installed
fails the tests.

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
(cd examples/ledger/hosts/kotlin && ./gradlew --offline test)
```

The Kotlin suite (`LedgerHostTest`) drives `LedgerTest` through `serveTestsOn`, the same way the
Swift suite serves raw v4 frames, covering the clean app and all four bugs. The example's Rust
suite (`tests/kotlin_host.rs`) then runs the installed launcher through the real `tear`: the clean
app at `--runs 50`, each bug at `--runs 100` with its failure identity, its shrink and its replay,
and the chatty-stdout run. `tests/blood_host.rs` does the same with the Blood host.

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
| `hosts/kotlin/src/main/kotlin/dev/tear/examples/ledger/Ledger.kt` | the Kotlin app (`TearHostApp`, one thread per action in a round) |
| `hosts/kotlin/src/main/kotlin/dev/tear/examples/ledger/LedgerTest.kt` | the Kotlin test (`TearTest`) |
| `hosts/kotlin/src/main/kotlin/dev/tear/examples/ledger/Main.kt` | the Kotlin host: `serveTests(LedgerTest())` |
| `hosts/kotlin/src/test/kotlin/dev/tear/examples/ledger/LedgerHostTest.kt` | the Kotlin example's own JUnit 4 tests |
| `hosts/kotlin/build/install/ledger-kotlin/bin/ledger-kotlin` | the launcher `tear test --host` runs (`./gradlew installDist`) |
| `tests/kotlin_host.rs` | the Rust suite that drives the Kotlin host through the real `tear` |
| `hosts/blood/ledger.blood` | the Blood app |
| `hosts/blood/main.blood` | the Blood test (a `tear.Test` layer) and its host |
| `tests/blood_host.rs` | the Rust suite that drives the Blood host through the real `tear` |
