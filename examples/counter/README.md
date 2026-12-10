# counter: a bounded counter as a Rust test host

A counter with `Increment`, `Decrement` and `Reset`, capped at four and never below zero.
`--plant-bug` turns on `stale-reset`: a reset at two or more forgets to zero the counter, so
it returns the count it should have cleared.

## The app

`Counter` keeps a count and a cap. `Increment` adds one up to the cap, `Decrement` takes one
down to zero, and `Reset` zeroes it. Every action returns the count the app shows after it.

## The test

`src/main.rs` is the app and the test, served with `tear_host::serve_tests`.

- `choices` reads the counter: `Increment` and `Reset` always, `Decrement` once the count is
  positive.
- `act` applies the action, updates the oracle `CounterState` the same way, and asserts the
  action's reply against it.
- `check` asserts at quiet that the app's count agrees with the oracle and stays within the cap.
- `observe` reports `{ count, cap }` to recordings and the viewer.

The oracle is what catches the planted bug: after two increments a reset must return zero, but
the buggy app returns two. tear finds the bug, shrinks it to `Increment, Increment, Reset`, and
the printed token replays it.

## Running

```sh
tear test examples/counter/Cargo.toml --plant-bug --runs 100
tear test examples/counter/Cargo.toml --fixed --runs 100
cargo test --manifest-path examples/counter/Cargo.toml
```
