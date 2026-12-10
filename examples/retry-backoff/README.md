# Retry-Backoff Example

A chat app that retries a dropped model call once, after a 500 ms backoff. The interesting
window is inside that backoff: an interrupt there must still finish the reply's entry as
`"aborted"`. The planted bug (`orphan_row`) stops the retry but leaves the entry unfinished.

## The app

- **`Send { text }`** adds an unfinished entry and sends `POST /v1/chat` with
  `{"prompt", "attempt": 0}` in the background.
- The reply streams as server-sent events (`data: {"delta": ...}`) into the entry; a clean end
  marks it `"done"`.
- A call dropped before any text is retried once with `"attempt": 1`, after 500 ms, reusing the
  entry. A drop after text, or of the retry, marks it `"error"`.
- **`Interrupt`** stops the open request or the backoff timer and marks the entry `"aborted"`.
- **`Read`** returns the entries and whether a reply is running; the snapshot reports
  `{ entries, busy, backingOff }`.

The app is `ts/chat-app.ts` and, byte for byte in behaviour, `src/main.rs`.

## The test

`ts/retry.tear.ts` and `src/main.rs` are the same test in TypeScript and Rust: it composes the
real app as one host and declares the `llm` stand-in service it calls. `choices` offers the
app's actions plus replies to the call the app holds open (from `calls`, addressed by call id).
`act` records the chosen send, or the service reply part, and updates the test's small oracle:
each entry's finished status and whether a reply is running. `reply` checks each action's answer
— `Read` compares the transcript, so the bug shows up as `[null]` where the oracle expects
`["aborted"]` — and `check` asserts the entry count at quiet.

The host's `settle` waits until the app stops changing, or is backing off: the retry is a
scheduled call, so the next step lands inside the window instead of waiting it out. tear finds
the bug, shrinks it to `Send, Cut, Interrupt, Read`, and the printed token replays it.

## Running

```sh
tear test examples/retry-backoff/ts/retry.tear.ts --plant-bug --runs 40
tear test examples/retry-backoff/Cargo.toml --plant-bug --runs 40
```

Drop `--plant-bug` (or pass `--fixed`) for the fixed app, which passes. The example's own tests
check the test objects and then run `tear test` itself:

```sh
(cd examples/retry-backoff/ts && bun run typecheck && bun test)
cargo test --manifest-path examples/retry-backoff/Cargo.toml
```
