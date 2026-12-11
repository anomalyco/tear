# Ledger in Kotlin

The ledger app and its tear test on the JVM, written against `dev.tear:tear-host:0.1.0` (the
repository's Kotlin host helper, composed as an included build). It speaks tear's host protocol v4
on the channel tear gives it — `TEAR_CHANNEL_FDS=3,4` — so it can be started as a process host:

```sh
cd examples/ledger/hosts/kotlin
./gradlew --offline installDist
tear test --host build/install/ledger-kotlin/bin/ledger-kotlin --plant-bug --runs 100
```

## The app

- **State:** `balance` (integer, starts `0`); `audit` (signed integers, starts empty).
- **Actions:** `{"Deposit":{"n":N}}` and `{"Withdraw":{"n":N}}`, with `1 <= N <= 50`. Anything
  else throws a `defect` host error with `invalid action`.
- **Replies:** `{"Ok":{"balance":B}}` or `{"Insufficient":{"balance":B}}`.
- **Snapshot:** `{"balance":B,"auditTotal":A}`.
- **A round** starts one thread per action behind a `CountDownLatch`, so two deposits really
  overlap — sequentially the race below would never fire.

## The four bugs

`--plant-bug` plants the test's declared bug, `race`; `--bug-name NAME` plants any of them.

| Name | Bug | Caught by |
|---|---|---|
| `withdraw` | `n < balance` instead of `n <= balance`, refusing the exact balance. | `assert:reply` (phase `reply`) |
| `race` | `deposit` reads the balance under the lock, releases it, sleeps 10 ms, then writes `read + n`, losing one of two concurrent deposits. | `assert:balance-agrees` |
| `audit` | A successful withdraw with `n > 40` omits its `-n` from the audit log. | `assert:audit-agrees` |
| `event` | A successful withdraw leaving `balance == 0` also emits `overdrawn` with `{}`. | `assert:no-overdrawn` |

## Running

```sh
./gradlew --offline installDist                      # once; --offline uses the cached Kotlin 2.4.21
tear test --host build/install/ledger-kotlin/bin/ledger-kotlin --runs 100              # fixed
tear test --host build/install/ledger-kotlin/bin/ledger-kotlin --plant-bug --runs 100  # race
tear test --host build/install/ledger-kotlin/bin/ledger-kotlin --bug-name audit --runs 100
```

From the repository root, prefix the launcher path with `examples/ledger/hosts/kotlin/`. A failing
run prints the shrunk steps and a replay command that reproduces it.

## Chatty stdout

With `LEDGER_CHATTY=1` the host prints a line on open and on every act. The protocol lives on fds
3 and 4, so nothing printed reaches a frame:

```sh
LEDGER_CHATTY=1 tear test --host build/install/ledger-kotlin/bin/ledger-kotlin --host-stderr --runs 20
```

tear echoes each line on its stderr behind `[host ledger-kotlin] `.

## Tests

```sh
./gradlew --offline test
```

`LedgerHostTest` (JUnit 4) drives `LedgerTest` through `serveTestsOn`: the clean app, each of the
four bugs, and an invalid action as a `defect`. The example's Rust suite
(`examples/ledger/tests/kotlin_host.rs`) runs the installed launcher through the real `tear` and
covers the same six scenarios as the other hosts.

`TEAR_SKIP_KOTLIN_HOST=1` skips that Rust suite without touching Gradle; a JVM-less machine skips
it too. Build once with network access (or a warm `~/.gradle` cache); the suite's own build is
`--offline` and runs at most once per `cargo test` binary.
