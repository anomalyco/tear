# Hosts API: tests compose hosts; act sends, reply receives, check asserts

Status: binding design (branch `feat/hosts-api`). Builds on the unified tests (`docs/plans/done/unified-tests.md`, merged). No compatibility shims: change APIs directly, update every example, test and doc.

## Goal

One declaration, `test()`, for every kind of test. A test composes **hosts** (each one starts and drives one real app) and adds the test logic: what can happen next (`choices`), how an action is carried out (`act`), what to do with each reply (`reply`), and the invariants (`check`). State changes only in `act` and `reply`. `check` is read-only. `system()` and `component()` are deleted; `after`, test-level `open/act/observe/close/round/quiet`, `holdTime`, `rounds`/`round`, and `ctx.inRound` are deleted.

## The API (TypeScript, `@tear/mbt`)

```ts
export default test<Act, State>({
  id: "seat-booking",
  description?: "…",
  maxSteps?: 12,
  bug?: "alarm-races-pay",             // planted bug name (--plant-bug)
  services?: ["payments"],             // fake/stand-in services
  links?: { client: ["edge"], edge: ["payments"] },   // process hosts only
  horizonMs?: 250,                     // process hosts only; 0 = time never flows at quiet (was holdTime)
  concurrency?: 3,                     // >= 2: up to n actions drawn per step, all acted in the same tick (was rounds)
  allowPending?: false,                // sends still pending at trial end are OK (else pending-act failure)
  hosts: { client: clientHost, edge: edgeHost },  // ALL local hosts or ALL process hosts (mixing: refused for now)

  state?: () => State,                 // JSON-serializable reference state; w.state
  choices(w): Choice<Act>[],           // sync, read-only; empty list ends the trial (pass)
  act?(w, action): void | Promise<void>,          // sends; may update w.state; default below
  reply?(w, sent, reply): void | Promise<void>,   // one call per host reply; may update w.state and assert
  check?(w): void | Promise<void>,     // read-only invariants at quiet after boot and every step
})
```

### Hosts
- **Local host** (runs in the test's own process), declared with `host()`:
  ```ts
  export const runnerHost = host<App, Action, Reply, Snap>({
    open(ctx): App | Promise<App>,          // ctx: seed, bug, services (name→URL), dataDir, sharedDir?, recordDir?, clock?
    act(app, action, ctx): Reply | Promise<Reply>,
    observe?(app, ctx): Snap | Promise<Snap>, // at quiet; becomes w.snapshots.<name>; async allowed
    settle?(app, ctx): void | Promise<void>,  // was quiet: await work tear can't see
    scheduler?(app): HostScheduler | undefined,
    close?(app, ctx): void | Promise<void>,
    clock?: "virtual",                       // not with scheduler
    round?(app, actions, ctx): Reply[] | Promise<Reply[]>, // custom concurrent runner; default: act each in the same tick
    maxTrials?: number,                      // fresh process after n trials (local hosts share the test process)
  })
  ```
  Local hosts expose the live app at `w.apps.<name>` (read-only use in choices/check).
- **Process hosts**: `js()`, `effectHost()`, `browser()` (`@anomaly/tear-browser`), `cloudflare()` (`@anomaly/tear-cloudflare`), unchanged except they're placed in `hosts`. A component is `hosts: { ui: browser({ build, mount… }) }` plus the file's `export function mount(root, ctx)` as today; component build/cache logic stays, keyed off the host being a browser host with a mount.
- Mixing local and process hosts in one test is refused with a clear error.

### The world `w` (same object in choices, act, reply, check)
`state`, `step` (0 at boot, then 1, 2, …), `seed`, `bug`, `nowNs`, `snapshots` (typed from hosts' `observe`/snapshot types), `apps` (local hosts only), `calls` (open service calls `{ id: "llm#1", service, method, path, headers, body, started }`, fresh at every hook), `events` (emitted this step, with `node`, `name`, `tNs`, `data`), `deliveries` (process hosts: switch deliveries this step), and command handles used by `act`:
- `w.hosts.<name>.send(action)` → returns the `Sent` record (`{ id, step, host, action }`); the reply arrives via `reply()`.
- `w.services.<name>.reply(callId, part)` (`part` from `reply.*` builders: `sseHead()`, `sseJson()`, `json()`, `end()`, `cut()`, …; a plain `{ status, json | text, headers? }` response shorthand is also accepted).
- `w.env.hold(link)`, `w.env.release(link)`, `w.env.advance(ms)`, `w.env.cut(link)`, `w.env.restart(host)`, `w.env.evict(node)` (process hosts; `advance` also works for local hosts with `clock:"virtual"`).
- `w.emit(name, data?)`.

Commands from `act` are recorded and performed **after `act` returns, in call order** (deterministic). `act` may be async but must not await a reply (`send` returns immediately).

### Default `act`
If `act` is omitted: an action `{ <host>: x }` → `w.hosts.<host>.send(x)`; `{ <service>: { call, part } }` → `w.services.<service>.reply(call, part)`; `{ env: { kind, … } }` → the matching `w.env.*`. Action builders: `env.hold(link)`, `env.release(link)`, `env.advance(ms)`, `env.cut(link)`, `env.restart(host)`, `env.evict(node)`, `service(name, callId, part)` return those action objects.

### Per-step order
`choices(w)` → draw on the tape (concurrency: up to n actions, never mixing service/env actions into a round) → `act(w, action)` (each, same tick for a round) → tear performs the recorded commands → settle to quiet (hosts' `settle`, switch, timers within `horizonMs`) → observe snapshots → **`reply(w, sent, reply)` once per host reply that arrived during this step, in completion order** (for local hosts that's the same step; for process hosts maybe a later step) → `check(w)`. Boot: open hosts → settle → observe → `check`. First failure ends the trial; tear shrinks it and prints the replay command. A failure inside `reply` is reported at the step the reply arrived, naming the sent step: `reply to client/pay (sent in step 2)`.
At trial end, sends still pending fail with `pending-act:<host>:<tag>` unless `allowPending: true`.

### Assertions
`expect(actual, name).toEqual(x) | .toMatch(partial)` (**name required**), `assert(cond, name, message?)`, `fail(name, message?)`, `knownBug(name)`. Identities unchanged: `assert:<name>`, `assert:<name>@<path>`, `known-bug:<name>`, `error:<phase>` (phases: open, choices, act, reply, check, settle, close).

### State
JSON only. A non-JSON value (bigint, Map, Set, function, undefined in arrays, cycles) fails with `error:state` naming the path (`state.held[2] is a Set`). `check` receives a read-only (frozen) view; assigning to `w.state` in `check` throws `error:check: check is read-only`.

### Choices
`choice(action, weight = 1)`, `generated(name, gen, weight = 1)` (same positional weight). `g.object` uses `const` generics so literals don't widen.

### Composition
`test()` accepts a spread of another test: `test({ ...base, id: "base-triaged", check(w) { base.check?.(w); … } })` must type-check (`test()`'s input type tolerates the `kind` field). Hosts are reusable values.

## Where things run
- **Local hosts**: the test file runs as ONE host process (`@tear/mbt/cli host <file>`), protocol v3 single-host ops, as today. Inside that process the test runtime (hosts/typescript `serveTests`, rewritten) does: open = open every local host (ctx per host), settle+observe all, check; choices; act → commands → perform local sends (call host.act, possibly a round) / record service replies and env commands for the engine; settle; reply hooks; check. Service replies and env commands that the engine must perform are returned to the engine in the act reply (`commands` field) and performed by tear-run (native stand-ins) before settle; `ServiceStep` as a separate need disappears (the engine performs commands listed by the host).
- **Process hosts**: system hosts are unchanged; the test runs in the driver process (`@tear/mbt/cli driver <file>`). Driver ops: describe, open{seed,bug} (state()), choices{world}, act{world, actions} → `{ commands: [send{host, action, id} | serviceReply{service, call, part} | env{...}] , state }`, reply{world, sent, reply} → state, check{world}, close. The engine performs commands (route sends to nodes as acts, service replies through the fabric, env through the switch), tracks each send id until its `done` entry arrives, then calls driver reply. Replaces DriverAfter.

## Protocol
Protocol v4 (`tear-protocol` wire.rs + driver.rs, TS protocol.ts, Swift Protocol.swift): bump version; single-host `act` reply may carry `commands` (service replies, env advance for virtual clock) and per-host replies are internal to the host process; `describe` TestInfo adds `hosts: string[]`, `concurrency`, `allowPending`; driver ops `act` (returns commands) and `reply` replace `after`; DriverWorld unchanged plus `apps` absent. Round-trip tests for every new/changed frame.

## Rust and Swift (after TypeScript)
Same split. Rust `tear-host`: a `Host` trait (open/act/observe/settle/scheduler/close/round, associated App/Action/Reply/Snap) and a `Test` trait over a set of named local hosts (`fn hosts(&self) -> Hosts`, `state()` (no `Default` requirement), `choices(&self, w)`, `act(&self, w, action)` with `w.send(host, action)`, `w.reply_service(...)`, `reply(&self, w, sent, reply)`, `check(&self, w)`), `serve_tests`. Swift `TearHost`: `TearHostApp` + `TearTest` likewise, plus `expect`/`assert` helpers with (actual, name) order. Required assertion names everywhere.

## Done when
1. Every example and fixture uses the new API (single-host local tests, systems, components, Rust, Swift); each planted bug is found, shrunk and replayed; fixed variants pass; systems pass `--twice`. `examples/seat-booking` uses `reply` for its pending `pay`/`cancel`.
2. `tear view` / `--record` / `tear view --explore` / `tear export` / `tear pin` / `@tear/host/dst` (`openHost` → `openTest` over local hosts; `openSystem` runs the test's act/reply/check) work with the new API.
3. The book, README, AGENTS, PRINCIPLES and overview describe only this API; `check-docs.sh`, links and the book build pass.
4. fmt, clippy -D warnings, wasm32 build of the engines, all Rust tests, TS typecheck + tests (host, mbt, browser, examples), Swift tests, `tear pbt verify` pass.
