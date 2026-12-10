# two-host-race

A plain Bun chat server and a plain TypeScript client run as one deterministic test: two
`js()` hosts on tear's default `builtins()` runtime, with the LLM as a fake service. Nothing in
`app/` imports tear.

| File | What it is |
|---|---|
| `app/server.ts` | `Bun.serve`: `GET /event` (SSE), `POST /session/:id/message` (streams the LLM reply), `POST /session/:id/abort` |
| `app/client.ts` | `fetch` + SSE + a 10 ms UI batch flush; planted bugs `response-clobbers-sse`, `abort-before-prompt` and `slow-idle-flush` |
| `hosts/*.ts` | `js({ … })` for each node; the app loads by path or dynamically. The client records its chat screen with `@anomaly/tear/host/record` under `--record` |
| `chat.system.ts` | `test({ hosts, links, services, choices, act, reply, check })`: the one test, run by tear's driver |
| `test/system.test.ts` | the example's own tests: the declaration, the choices reading the apps, the reply oracle, the checks failing with their identities, and each planted bug found and replayed |

## The test

`chat.system.ts` holds one test, `two-host-chat`. It composes the client and server hosts and
declares who may reach whom (`client → server → llm`) and the fake LLM. Its choices read the real
apps instead of a shadow model:

- a prompt (`client/type`) when the client is neither busy nor still sending a prompt;
- Esc (`client/esc`) when the client is busy or its prompt is on its way;
- a reply part for every open LLM call in `w.calls`, addressed by the engine's call id: the
  stream head first, then chunks and the end (or a cut);
- `env/hold` and `env/release` of `client>server`, and `env/advance`.

`act` carries an action out: it sends to the client host, answers the LLM call through
`w.services.llm`, or moves the environment. It also records which LLM streams got their head, in
the test's small state. `reply` receives each host's reply and asserts it (`{ submitted: true }`
or `{ aborting: true }`), recording whether the user cancelled the prompt they typed (the oracle
for `abort-before-prompt`). `check` is read-only and runs at global quiet: the client's busy
indicator agrees with the server's session (`busy-agrees`), a cancelled prompt leaves no run and
no open call, the transcripts agree once both are idle, and every LLM call is the streaming chat
completion the prompt asked for.

The `idle-reaches-client` temporal intent is measured on the client's own virtual clock. When its
SSE reader receives a `session.idle` frame it records the arrival time, and when the busy
indicator finally goes off it records that too; its snapshot carries both moments. `check`
requires the indicator to go off within 100 ms of the frame, so an app that batches or delays the
idle UI cannot escape it. Time advances at quiet (`horizonMs: 250`), which runs both the 10 ms UI
batch and a late flush.

## Run it

```sh
bun install          # at the repository root: the example is a workspace, @anomaly/tear is a workspace dependency
bun run typecheck
bun test             # the example's own tests
bun run test:tear    # the same exploration this README shows
tear test chat.system.ts --schedule pct --runs 50
```

Without `--schedule`, every stream runs its default order (messages oldest first) and this app
happens to stay correct, so pass `--schedule pct` (or `random`) to explore the switch's orderings.

### The planted bugs

```sh
tear test chat.system.ts --plant-bug --schedule pct --runs 20
tear test chat.system.ts --bug-name abort-before-prompt --schedule pct --runs 30
tear test chat.system.ts --bug-name slow-idle-flush --schedule pct --runs 30
```

`--plant-bug` plants the test's declared bug (`response-clobbers-sse`: the prompt's HTTP
response marks the session not busy, clobbering the `session.busy` event when the event wins the
race). `--bug-name abort-before-prompt` plants the second: Esc sends the abort at once, so it
can overtake the prompt it was meant to cancel. `--bug-name slow-idle-flush` plants the third:
the client shows the server's idle 150 ms after its frame arrives, past the 100 ms deadline, and
fails as `assert:idle-reaches-client`. Each fails, shrinks, and prints a replay command:

```text
replay: tear test chat.system.ts --test two-host-chat --plant-bug --replay tpbt1_...
```

Run the printed command to reproduce the same failure. The fixed app (no `--plant-bug` or
`--bug-name`) passes the same exploration; add `--twice` to compare every exchange of two runs:

```sh
tear test chat.system.ts --schedule pct --runs 20 --twice
```

### Watch it

```sh
tear test chat.system.ts --plant-bug --schedule pct --record rec
tear view rec --info           # the summary
tear view rec                  # the player; --video race.mp4 with ffmpeg
```

The client host records the chat screen it shows at every observation; `--record` replays the
trial a run ends on with every host recording.
