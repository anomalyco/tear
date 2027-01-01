# Cloudflare verification probes and platform model

The evidence that `@anomaly/tear-cloudflare` behaves as Cloudflare does (plan §15): twelve probes of
Cloudflare semantics and a platform model of seeded random traces, each run against real
`workerd` through Miniflare and against `@anomaly/tear-cloudflare`, with the probes' outcomes recorded
from `workerd` in `golden/workerd.json`. The unmodified app and `wrangler.toml` under
`@anomaly/tear-cloudflare` match the golden traces and a live workerd run 12/12, the 20 model traces agree
step for step, and the planted bugs fail on both sides.

| Probe | What it checks |
|---|---|
| `storage-transaction` | A thrown `storage.transaction` commits neither key (and sees its own writes inside); a committed one persists both |
| `alarm-fires` | `getAlarm` returns what `setAlarm` set; a second `setAlarm` replaces the first; the alarm fires once, is cleared, and `getAlarm()` is already `null` inside `alarm()` |
| `eviction-keeps-storage` | A workerd restart on the same storage, and `ctx.abort()`, drop memory and keep storage and the pending alarm |
| `input-gate-holds` | A request sent while another is inside `blockConcurrencyWhile` (even across an outbound `fetch`) enters only after it ends |
| `outbound-fetch` | The outbound request arrives exactly as sent and its response comes back; while the object awaits it, the input gate opens and a second request runs to completion |
| `d1` | `prepare`/`bind`/`all`/`first`/`run`/`raw`, `exec` (one query per line), `batch` rolled back as a whole on an error, error messages, SQLite's clock and random functions |
| `kv` | `put`/`get`/`getWithMetadata`/`delete`/`list` (prefix, limit, cursor), metadata, validation errors |
| `queues` | `send` and `sendBatch` reach the consumer's `queue()`; a retried message comes back with `attempts + 1` |
| `hibernating-websockets` | `ctx.acceptWebSocket` with tags, `webSocketMessage`, `serializeAttachment`; after hibernation a new instance gets the same socket and attachment; client and server closes |
| `wait-until` | Work passed to `ctx.waitUntil` (a stub request, a D1-then-KV chain) completes after the response |
| `worker-websockets` | A Worker serving its own `WebSocketPair`: text and binary echo, a frame sent before the `101`, a close from either side with its code and reason, a listener that throws; a listener's timer runs while the socket is open, and work left is dropped once every socket closed (workerd drops each socket's as it closes) |
| `workers-module` | The names `cloudflare:workers` exports; a method of a class that extends `DurableObject`; the arguments its constructor takes and refuses; the imported `env`, changed in one request and read in the next, and its KV refused at the top of the file |

The concurrent probes force their order through the app's own I/O, never a sleep: request B is
sent from inside the outbound handler while A is known to be suspended, and in
`input-gate-holds` A is released only once the Worker reports (with a fetch of its own) that B
left for the object. Hibernation is workerd's ten idle seconds on the real side (the
`hibernating-websockets` probe waits them out) and an eviction on the emulated side.

**The platform model** (`src/platform-model.ts`) generates traces from a seed over Durable Object
storage (`get`, `put`, `delete` and their batch forms, `list`, `deleteAll`), transactions that
commit or throw (`transaction` and `transactionSync`), `sql.exec`, alarms (set, get, delete, fire),
eviction (a restart, `ctx.abort`), D1 and KV, and runs each one serially on both targets.
Building it caught four places where the emulator differed from workerd, all fixed in `@anomaly/tear-cloudflare`: `sql.exec` errors carry the
SQLite result code (`: SQLITE_CONSTRAINT (extended: …)`); a SQLite-backed `deleteAll()` also drops
the object's SQL tables and its alarm; `setAlarm` needs an `alarm()` handler; and a server's
WebSocket close waits for the client's answering close before `webSocketClose` runs.

The example stays out of the root workspaces: Miniflare brings `workerd`'s native binary and
its own dependency tree, which no other package needs. It has its own `bun.lock`, and reaches
`@anomaly/tear/host`, `@anomaly/tear-cloudflare` and `effect` through `tsconfig.json` `paths` (so
run `bun install` at the repository root first).

```sh
bun install
bun run typecheck
bun test            # 12/12 probes vs golden on both sides, 20 model traces, planted-bug controls
bun run record      # re-record golden/workerd.json (3 runs must agree)
```

Files:

- `probes/worker.ts`, `wrangler.toml`: the probe app, plain Workers API (a Durable Object class, KV, D1, a queue).
- `src/ops.ts`: the operations the probes and the platform model send to the app.
- `src/target.ts`: `ProbeTarget`, `ProbeDriver`, the probes, `runAllProbes` and `diffGolden`.
- `src/platform-model.ts`: the seeded trace generator and runner.
- `src/cloudflare.ts`: the emulated side. `@anomaly/tear-cloudflare` on `effect({ patchBuiltins: true })` behind its `SystemHostDispatcher`, driven by a small in-process switch: outbound fetches go to the probe's handler (which may send request B while A waits), `sleep` moves tear's clock and fires due timers, `restart` reopens with `restart: true` on the same data directory, `hibernate` evicts every object, and WebSockets are `ws-*` messages from `client`.
- `src/workerd.ts`: the real side. One Miniflare per probe or trace, a temporary directory persisting Durable Objects, KV and D1, `outboundService` routed to the probe's handler, and restart by dispose and boot on the same directory.
