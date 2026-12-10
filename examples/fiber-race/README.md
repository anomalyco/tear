# fiber-race: in-process scheduling of Effect fibers

A wallet whose actions run concurrent Effect fibers, with two planted races that no ordering of
external events shows: only a different interleaving of the fibers inside one step does.

- **Lost update** (`Purchase`): the charge and, for premium customers (10 or more deposited in
  total), a cashback fiber each read the balance, yield, and write what they read plus their
  change. Effect's own scheduler always runs the charge's write before the cashback reads. One
  deviation from the default order shows it.
- **Double hold** (`Withdraw`): the withdrawal places a hold, yields, then takes the money and
  releases the hold, while an audit fiber reads the hold, yields, reads the balance, and freezes
  the account if balance minus hold is negative. Only the audit reading the hold inside the
  withdrawal's window and the balance after it counts the withdrawal twice: two deviations at two
  specific choice points among nine.

```sh
# the TypeScript test: both races, or one by name
tear test examples/fiber-race/host/wallet.tear.ts --plant-bug --schedule random
tear test examples/fiber-race/host/wallet.tear.ts --bug-name double-hold --schedule random
tear test examples/fiber-race/host/wallet.tear.ts --fixed --schedule random   # passes

# the Rust host: the lost update on tear_host::StepScheduler
tear test examples/fiber-race/Cargo.toml --plant-bug --schedule random
cargo test --manifest-path examples/fiber-race/Cargo.toml

# the wallet's own interleaving tests, and its scripts (fixed passes; both races are found)
bun run --cwd examples/fiber-race/host test
bun run --cwd examples/fiber-race/host typecheck
bun run --cwd examples/fiber-race/host test:tear
bun run --cwd examples/fiber-race/host test:tear:bugs
```

`--schedule pct` and `--schedule pct:3` explore the same deviations with PCT; without
`--schedule`, the host's default order never loses an update. A failure prints a `tpbt1_`
token, and its `replay:` command reproduces the same interleaving.

The TypeScript test (`host/wallet.tear.ts`) composes the real wallet (`host/wallet.ts`) as a
local host (`host/wallet-host.ts`): `open` starts it on an `EffectHostScheduler`, `scheduler`
hands that scheduler to tear each step, and `observe` snapshots it at quiet. Each step sends one
action; `reply` applies the oracle and compares the wallet's reply, and `check` compares the
snapshot at quiet. `TEAR_FIBER_RACE_SCHED=none` runs it on Effect's own scheduler instead and
gives tear no schedule control, so neither race shows. The test's optional state is its oracle:
the balance and deposits the wallet must show after every action.

`src/main.rs` is the same wallet's purchase as a Rust test on `tear_host::StepScheduler`: the
charge and cashback tasks report what is runnable at each yield and ask tear which one runs.
`tests/socket.rs` starts that host outside tear and lets it dial in on `TEAR_SOCKET`, so the
same schedules arrive over a socket and every trial runs on the host's one connection.
`TEAR_FIBER_RACE_FIXED=1` serves the fixed wallet.

```sh
cargo run --release --bin measure -- find random --runs 50 --seeds 20
cargo run --release --bin measure -- find pct --runs 50 --seeds 20
cargo run --release --bin measure -- replay --mode random
cargo run --release --bin measure -- shrink --mode random --seeds 3
(cd examples/fiber-race/host && bun bench.ts 3000)   # in-process cost per step
```

Results are in `docs/plans/done/host-scheduler.md`.
