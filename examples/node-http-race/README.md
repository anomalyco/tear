# node-http-race

A planted race between two plain Node.js apps (`node:http`, `node:crypto` and `fetch`, no Bun
APIs and no tear imports in `app/`), run as one test of two process hosts, both on real Node.js:
`js({ engine: "node" })`, on its default `builtins()` runtime.

| File | What it is |
|---|---|
| `app/server.ts` | `http.createServer`: `GET /events` (SSE), `POST /orders` (answers with the order's `randomUUID()` id, and announces it confirmed on the stream in the same moment) |
| `app/client.ts` | `fetch` + SSE + a 5 ms UI batch; planted bug `response-clobbers-confirm` |
| `hosts/*.ts` | `js({ engine: "node", … })` for each node |
| `orders.system.ts` | `test({ hosts, links })`: place an order, check the client's reply, and at global quiet check the real apps |

**The race.** An order's status reaches the client two ways: `placed` in the response to
`POST /orders`, and `confirmed` on the event stream. The server sends both in the same turn, so
either may arrive first. The buggy client applies the response whatever the order's status;
when the confirmation is delivered first, the late response moves the order back to `placed`
for good. The fix never moves a status backwards. The test's `check` reads both snapshots at
global quiet: every order the server took is `confirmed` on the client. The bug fails it at
`assert:statuses@/0` (expected `["confirmed"]`, observed `["placed"]`).

```sh
bun install                     # at the repository root: the example is a workspace
bun run typecheck
tear test orders.system.ts --plant-bug --schedule pct
#   failed: node-orders ... assert:statuses@/0
tear test orders.system.ts --plant-bug --replay <TOKEN> --twice
tear test orders.system.ts --schedule pct --runs 50 --twice    # the fixed apps
```

`tear test` runs both hosts with `node` (or `TEAR_NODE`); `tear doctor` shows which. The
end-to-end checks are in `crates/tear-cli/tests/system_runner.rs`
(`node_http_race_example_is_found_replayed_twice_and_fixed`).
