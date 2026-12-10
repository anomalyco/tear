# two-host-race-effect

Two Effect 4.1 chat apps on tear's `effect()` runtime: a server with an SSE event stream and a
client that follows it, plus a fake LLM. `effectHost()` composes tear's layers where
`app/main.ts` would provide the real ones; nothing in `app/` imports tear.

The mixed client is the same UI written as plain code: it batches events and re-renders on a 10 ms
`setTimeout` flush, and submits with the global `fetch`. Its host runs on
`effect({ patchBuiltins: true })`, so those plain timers and requests share the system's clock,
seed and switch with its Effect fibers.

| File | What |
|---|---|
| `app/server.ts` | `HttpRouter` routes (`GET /event` SSE, `POST /session/:id/message`), `Sessions`, `Llm` over `HttpClient` |
| `app/client.ts` | `ChatClient` (pure Effect) and `MixedClient` (plain `setTimeout` flush and `fetch`, fed by an Effect SSE fiber) |
| `hosts/server.ts`, `hosts/client.ts` | `effectHost({ layer })`; the mixed client on `effect({ patchBuiltins: true })` |
| `chat.system.ts` | The pure-client system and its test |
| `mixed.system.ts` | The mixed client beside the same server, under its own test id |
| `test/chat.test.ts` | The app's response handling, the mixed client's batching, and the declarations |

## The test

`test({ hosts, links, services, … })` composes the two `effectHost()` processes and declares
the fake `llm` service and the links between them. It drives the real apps: a choice posts a
prompt while the client has nothing in flight and no model call is open, or answers one of the
calls the server actually opened, addressed by the call id the engine assigned (`llm#1`, …). It
keeps no test state: every decision reads `w.snapshots` and `w.calls`. A service action carries
the response's bytes: `reply.json(...)` builds the HTTP text.

The `reply` hook runs once per host reply. For the client's `submit` it checks the reply
(`{ submitted: true }`) and that the server has taken the prompt.

The checks at global quiet are the planted bugs' oracles:

- `busy-while-llm-call`: a session is busy exactly while one of its prompts waits on the model.
- `busy-agrees`: the client shows the same busy flag.
- `server-answered`: every assistant line in the server's transcript is the model's answer.
- `transcripts-agree`: once nothing is in flight, the client and server transcripts are equal.

The traffic between the two nodes isn't encoded in the test: the switch explores its orderings,
and a race is an ordering that settles somewhere the checks reject.

## Planted bugs

Bug names go to the apps through `PLANTED_BUG`:

- `response-clobbers-sse` (client): the prompt's response sets `busy = false`, clobbering the
  server's `session.busy` event when the event arrives first. One switch decision.
- `server-fiber-race` (server): the usage fiber reads the session, yields, and writes it back
  whole, losing a concurrent activation. One fiber decision.
- `stale-response-busy` (both): the response reports a `busy` snapshot taken before activation,
  and the client applies it after the event. Needs one switch decision and one fiber decision;
  either alone passes.
- `escape-date-now`, `escape-math-random`, `escape-fetch` (server): direct globals, reported by
  the escape watch as `unhooked-time` / `unhooked-traffic` with the call site.

```sh
tear test chat.system.ts --twice
tear test mixed.system.ts --twice

# Each race: found, shrunk, and replayable with the printed command.
tear test chat.system.ts --bug-name response-clobbers-sse --schedule switch=random --runs 50
tear test chat.system.ts --bug-name server-fiber-race --schedule runtime=random --runs 50
tear test chat.system.ts --bug-name stale-response-busy --schedule random --runs 200

# The fixed variant passes at the same schedules.
tear test chat.system.ts --fixed --schedule switch=random --runs 100
tear test chat.system.ts --fixed --schedule runtime=random --runs 200

# Escapes are found on the first run, with their call site.
tear test chat.system.ts --bug-name escape-date-now --runs 1
tear test chat.system.ts --bug-name escape-math-random --runs 1
tear test chat.system.ts --bug-name escape-fetch --runs 1

# The mixed client's 10 ms render batching makes response-clobbers-sse harmless.
tear test mixed.system.ts --bug-name response-clobbers-sse --schedule random --runs 200
```

## Checks

```sh
bun run typecheck && bun test
bun run test:tear
```

`test:tear` runs both declarations under `tear test --twice`, which runs each twice on fresh
hosts and checks that both runs reported the same outcome.

The example is a root workspace: `bun install` at the repository root links `@anomaly/tear`
(`workspace:*`) and the one copy of `effect` it shares.
