# stream-race: an atomic stream cell as a Rust test host

A stream cell that publishes text in chunks. `Deliver { chunk }` appends the chunk and marks
the publication complete; `Read` returns the text and whether it is complete. A round runs its
actions as tasks polled in a seeded order, so a reader can interleave with a publication.

`--plant-bug` turns on `torn-publication`: a deliver writes its text, yields, then marks it
complete, so a read polled in between sees non-empty text it reports as incomplete.

## The app

`Stream` keeps the text and a `complete` flag in a cell shared with the tasks a round starts.
`publish` appends the chunk and marks it complete; a read clones the cell. A deliver yields
once so the round's poller can interleave a read with it.

## The test

`src/main.rs` is the app and the test, served with `tear_host::serve_tests`.

- `choices` reads the cell: a generated printable chunk, and `Read` weighted up once there is
  text to read.
- `act` performs one action and asserts that a read's snapshot is atomic
  (`published-atomically`): text that exists is complete.
- `round` polls the actions as tasks in a seeded order and checks every reply the same way.
  The planted bug only shows here, between a deliver's two polls.
- `check` asserts at quiet that a settled cell is never non-empty and incomplete.
- `observe` reports `{ text, complete }` to recordings and the viewer.

The atomic-snapshot assertion is what catches the planted bug: tear finds it, shrinks it to one
round of `Deliver` and `Read`, and the printed token replays the same interleaving.

## Running

```sh
cargo test --manifest-path examples/stream-race/Cargo.toml       # the test's own unit tests
tear test examples/stream-race --runs 200                        # the fixed app: passes
tear test examples/stream-race --plant-bug --runs 200            # torn-publication: found and shrunk
```

The replay command tear prints reruns the shrunk failure and exits 1.
