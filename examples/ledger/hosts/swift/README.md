# Swift Ledger Host

A small Swift ledger app (`Sources/LedgerCore/Ledger.swift`) and its tear test
(`Sources/LedgerCore/LedgerTest.swift`), served as one test by `serveTests(LedgerTest())` in
`Sources/ledger-host/main.swift`.

## Build and run

```sh
swift build -j 2 --package-path examples/ledger/hosts/swift
tear test --host examples/ledger/hosts/swift/.build/debug/ledger-host --plant-bug --runs 50
tear test --host examples/ledger/hosts/swift/.build/debug/ledger-host --bug-name withdraw --runs 50
tear test --host examples/ledger/hosts/swift/.build/debug/ledger-host --runs 50
```

`--plant-bug` plants the test's declared `race` bug; `--bug-name` plants any of the four.

## Planted bugs

Passed to the test in `open`'s `bug` field (`--plant-bug` / `--bug-name`; unset or empty runs the
clean implementation):

- `withdraw`: refuses withdrawing the full remaining balance (`n < balance` instead of `n <= balance`).
- `race`: releases the state lock for 10 ms during `Deposit`, allowing concurrent deposits to
  lose an update while both stay in the audit.
- `audit`: omits withdrawals with `n > 40` from the audit log.
- `event`: emits an extra `overdrawn` event when a withdrawal leaves `balance == 0`.

## Test

```sh
swift test -j 2 --package-path examples/ledger/hosts/swift
```

The suite drives the test object over the host protocol with `serveTestsOn`: describe, open with
each planted bug, act, check and close, and asserts the replies and failures the app produces.
