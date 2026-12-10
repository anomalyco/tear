# TypeScript Ledger Host

A tiny ledger app (`ledger.ts`) and its tear test (`ledger.tear.ts`) in one package. The test
composes the ledger as a local host, reads its balance to choose the next action, checks each
withdrawal's reply against its oracle balance, and checks the audit total and events at quiet.

## Running

```sh
tear test examples/ledger/hosts/typescript/ledger.tear.ts --plant-bug --runs 100
tear test examples/ledger/hosts/typescript/ledger.tear.ts --bug-name withdraw --runs 100
tear test examples/ledger/hosts/typescript/ledger.tear.ts --bug-name audit --runs 100
tear test examples/ledger/hosts/typescript/ledger.tear.ts --bug-name event --runs 100
tear test examples/ledger/hosts/typescript/ledger.tear.ts --runs 100
```

`--plant-bug` plants the test's declared `race` bug; `--bug-name` plants any of the four.

## Planted bugs

Passed to the test in `open`'s `bug` field (`--plant-bug` / `--bug-name`; unset or empty runs the
clean implementation):

- `withdraw`: checks `n < balance` instead of `n <= balance`, rejecting exact-balance withdrawals.
- `race`: waits 10 ms between reading and writing `balance` on deposit, causing concurrent
  deposits to lose an update while both stay in the audit.
- `audit`: omits the audit entry on successful withdrawals with `n > 40`.
- `event`: emits an extra `overdrawn` event when a withdrawal brings `balance` to `0`.

## Testing

```sh
bun test examples/ledger/hosts/typescript
TEAR_BIN=/path/to/tear bun test examples/ledger/hosts/typescript
```

The first command drives the test's world and app in process; the second also runs the real
`tear test` for every planted bug and the fixed app. `bun run test:tear:bugs` runs each planted
bug against the real `tear`, expecting it to fail.

```sh
bun run --cwd examples/ledger/hosts/typescript typecheck
```
