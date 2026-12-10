# llm-chat

A streamed chat app that calls an external `llm` HTTP service, tested with one tear test.
The test opens the real app, sends prompts, answers the `llm` call the app holds open with
streamed Server-Sent Events, and keeps a reference transcript to compare against the app.

## The app (`src/main.rs`)

- **`Send { text }`:** adds the user message and, in the background, posts `/v1/chat` with
  `{"prompt": <text>, "history": <messages before this one>}`. Non-200 responses set
  `Failed { reason: "server error <code>" }`. A 200 is read as SSE: each
  `data: {"delta": "..."}` appends to the partial reply; `data: [DONE]` followed by a clean
  end appends the assistant message and returns to `Idle`; an end without `[DONE]` or a read
  error fails the reply with `connection lost`.
- **`Read`:** the transcript: the messages so far and the reply's status.
- **settle:** waits until the reply thread has been quiet for 30 ms (capped at 2 s), and until
  the request is on the wire. Its snapshot is `{"messages": n, "streaming": bool}`.

## The test (`ChatTest`)

- **choices** read the app and the open calls: when no reply is streaming it offers a generated
  printable prompt, `hi` and `why?`; while one is, it answers the open `/v1/chat` call by
  id: a 200 head (or a 500/429 response) before the head arrives, then a chunk, `[DONE]`
  or a cut, and a clean end after `[DONE]`. `Read` is always offered.
- **act:** `Send` records the request the service must receive; `Read` compares the whole
  transcript with the reference one.
- **after** updates the reference transcript from each reply part the engine delivered: the
  head, deltas, `[DONE]`, an error code, a cut or a clean end.
- **check** asserts the app's status agrees with the reference, and that the open `llm`
  calls are exactly the expected requests (method, path, content type and decoded body).

The test's state is the oracle: it is what catches each planted bug.

## Planted bugs

| `--plant-bug` / `--bug-name` | Bug | Caught by | Shrunk to |
|---|---|---|---|
| `cut` (the declared bug) | A dropped connection keeps a non-empty partial reply as a complete message. | `status-agrees` at the cut | `Send, head, chunk, cut` (4 steps) |
| `prompt` | Always sends `history: 0`. | `llm-calls` at `/0/body/history` | `Send, 500, Send` (3 steps) |
| `extra` | Also posts `/v1/telemetry` with `{}` on every send. | `llm-calls` (an extra open call) | `Send` (1 step) |
| `unwired` | Ignores `services["llm"]` and connects to `0.0.0.0:9`. | `status-agrees` (the reply fails instead of waiting) | `Send` (1 step) |

## Running

```sh
cargo test --manifest-path examples/llm-chat/Cargo.toml       # the test's own unit tests
tear test examples/llm-chat --runs 100                       # the fixed app: passes
tear test examples/llm-chat --plant-bug --runs 30            # cut: found and shrunk
tear test examples/llm-chat --bug-name prompt --runs 100     # prompt: found and shrunk
tear test examples/llm-chat --bug-name extra --runs 50
tear test examples/llm-chat --bug-name unwired --runs 50
```

`--plant-bug` plants the test's declared bug (`cut`); `--bug-name` plants any named
one. The replay command tear prints reruns the shrunk failure and exits 1.
