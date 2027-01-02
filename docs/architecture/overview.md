# tear's internal architecture

How tear is put together on `dev`, for someone about to change the code. It describes structure and where things live; for what each feature does and how to use it, follow the links to the book (`web/book/src/content/docs/`), which is the user documentation. The rules for what goes into tear are in [PRINCIPLES.md](../../PRINCIPLES.md) and [AGENTS.md](../../AGENTS.md).

## The pieces and how they depend on each other

tear has three test layers: unit tests (the project's own runner, nothing from tear), **property-based testing** (one Rust engine, used natively by Rust and through WebAssembly by TypeScript, plus Swift's own library, all held to one spec), and **tests for real apps** (a Rust engine that drives a real app through a host process, one app at a time or a whole **deterministic system** of apps talking to each other). Deterministic systems and components run in process, natively on Linux and macOS: tear is their apps' only network, clock and scheduler.

There is one kind of test. A test opens the real app, lists the choices for the next step, performs the chosen action on the app, and checks assertions and invariants against the app at quiet. It may keep optional user state, a reference the author updates and compares against; it never needs a separate in-memory model of the app. The same test object is declared in TypeScript (`*.tear.ts`), Rust (`tear_host::Test`) or Swift (`TearTest`) and served by the language's host helper over one protocol.

The Rust engines are libraries with no I/O: `tear-pbt-core` and `tear-mbt-core` (and `tear-protocol`, the wire format they share with hosts) use no processes, sockets, files, threads, clock, environment or system randomness, and they build for `wasm32-unknown-unknown`. What touches the machine sits on top: `tear-pbt` runs properties under `cargo test` (environment variables, `.tear-failures/`, OS entropy), `tear-det` provides Ring 0–2 native determinism, and `tear-run` runs tests (host processes, stand-in services, system hosts and their driver, batches, replays, shrinking, the live stepper). Nothing depends the other way, so the compiler keeps I/O out of the engines.

```text
                         tear (crates/tear-cli)
                                  |
                                  v
                          crates/tear-run
     (process/socket host links, native stand-ins, system hosts
      and driver, batches, shrinking, live stepper)
                 |                    \
                 v                     v
        crates/tear-mbt-core       crates/tear-protocol <------ crates/tear-host
        (the test engine:   ----->  (host protocol v4, the      (tear_host::Host,
         Run, SystemRun)             driver protocol,           Hosts, Test, Failure,
                 |                   schedules, StepScheduler)   g/GenDesc)
                 v                                                     ^
        crates/tear-pbt-core <-- crates/tear-pbt <- tear-pbt-macros      |  JSON lines on TEAR_CHANNEL_FDS,
        (PRNG, choice source,      (cargo test: StdEnv,                |  or on a socket / loopback TCP dial-in (--listen)
         tapes, shrink passes,      .tear-failures/, PBT_*,            host process: tear_host::serve_tests (Rust)
         token framing, Gen)        #[tear_pbt::test], block_on)       | @tear/host (adapters) | TearHost (Swift)
                                                                       | tear-host (Kotlin), in an app too
                                                                       v
                                                               the real app under test

   pbt/spec  (spec, schemas, fixtures, Python reference, verify.ts)
     ^ held to by: pbt/typescript (@tear/pbt), crates/tear-pbt (tear-pbt), pbt/swift (TearPBT)
```

| Path | What it is | Depends on |
|---|---|---|
| `crates/tear-mbt-core` | The test engine, with no I/O: a single-host run is a `Run` and a system a `SystemRun`, each driven by its caller. Each await is a `Need` (`src/run.rs`), and one trial at a time is in `src/guided/` (guided batches, replay, shrink; `TestStepper` for the live tree). `src/test.rs` has `TestInfo`, drawable `Choice`, `FailureWire`, `OpenCall`, action tags and failure identities; `src/tape.rs` and `src/tape_walk.rs` the choice tape and tokens; `src/shrink/` the step-framed shrinker; `src/schedule/` host schedule strategies and their logs; `src/assert_diff.rs` assertion diffs; `src/gen_desc.rs` generator descriptions; `src/services/` HTTP request parsing and generic reply codecs. `src/system/` is deterministic systems: `SystemRun`, the switch, the global clock, route-keyed actions, the driver's `World`, and shrinking per stream. | `tear-pbt-core`, `tear-protocol`. |
| `crates/tear-run` | Tests on a real machine: `LinkHost` over a link that only carries frames (`host_link/`: `ProcessLink` keeps one host process warm for every trial, `SocketLink` takes a host that dials in, over a Unix socket or a loopback TCP listener), `NativeServices` stand-ins (`services/`), a system's host processes and driver process (`system/`, with `--twice` transcripts), and the CLI's batches, replays, shrinking, recording support and live stepper (`test.rs`). Channels are set up in `channel.rs`; per-step host schedules go through `schedule_channel.rs`. | `tear-mbt-core`, `tear-pbt-core`, `tear-protocol`, `tear-det`. |
| `crates/tear-protocol` | The wire between tear and the processes it drives, with no I/O: the one host protocol, version 4 (`wire.rs`: requests, replies, commands, `Hello`, limits, strict JSON-lines codecs), the process-host driver protocol (`driver.rs`: `DriverRequest`, `DriverReply`, `World`, `Sent`), host schedules and logs (`schedule.rs`), `StepScheduler` (`step.rs`) and `TEAR_CHANNEL_FDS` (`channel.rs`). A cross-language test holds `wire.rs` and the TypeScript codec to the same bytes. | `serde`, `serde_json`. |
| `crates/tear-host` | The Rust host helper: the `Host` trait (one app per trial: `open`/`act`/`round`/`observe`/`settle`/`scheduler`/`next_timer_ns`/`close`), the `Test` trait over named hosts (`hosts`/`state`/`choices`/`act`/`reply`/`check`), `World`, `Hosts`, `serve_tests` for one or more tests, `Choice`, `Failure` and `expect_eq!`, `g` and `GenDesc`, and `parallel_round`. Re-exports the schedule types. | `tear-protocol`, `serde`, `serde_json`; `libc` on Unix. |
| `crates/tear-det` | Ring 0–2 native determinism: a shared 4 KiB page holding the virtual clock, seed and RNG counters; typed sandbox, timer and network policy; embedded native shims; the environment and in-place launcher behind `tear det env` / `tear det exec`. | `libc` and the platform's shims. |
| `crates/tear-cli` | The `tear` binary. | `tear-run`, `tear-mbt-core`, `tear-pbt-core`, `tear-det`. |
| `hosts/typescript` | `@tear/host`: the protocol runtime for tests (`test.ts`: `host`, `serveTests`, `Host`, `Test`, `World`, assertions, `gen.ts`), the process-host contract, dispatcher and hook table (`system/`), the `js()` platform (`js/`), the `builtins()` runtime (`builtins/`), the Effect runtime and scheduler (`effect/`), virtual clock, task scheduler, database scheduling (`db/`: `DbGates`; `db/postgres/` is the PostgreSQL proxy host (`postgresServer()`); `db/mysql/` is the MySQL proxy host — `mysqlServer()`, the owned `mysqld`, handshake, response tracking, the client, the scoped lock probe and the relay; `gateMysql2` is the in-client adapter; the driver-neutral `LockProbe` contract in `db/types.ts`; exported as `@tear/host/db`), recording (`record/`) and the in-process DST helpers (`dst/`). | Nothing from tear's crates; it speaks the protocol. `effect` is an optional peer dependency. |
| `hosts/browser` | `@anomaly/tear-browser`: `browser()`, a Playwright/Chromium platform adapter for a web app or a `*.tear.tsx` component: one headless browser per host process, a fresh context per trial, tear's clock and randomness in the page, traffic through the switch, and screenshots under `--record`. | `@tear/host`, Playwright. |
| `hosts/cloudflare` | `@anomaly/tear-cloudflare`: `cloudflare()`, a Worker and its Durable Objects from its wrangler config in Bun, with Durable Object state and the input gate, storage over `bun:sqlite`, KV, D1, Queues and hibernating WebSockets. Verified against `workerd` in `examples/cloudflare-probes`. | `@tear/host`, `effect` (peers). |
| `hosts/swift` | `TearHost`: `TearHostApp`, `TearTest`, `HostCtx`, `World`, `Choice`, `TestFailure`, `serveTests`, the non-exiting `connectAndServe` and `serveOnTCP`, and the `MainActorTearHostApp` protocol with its `MainActorHostBox` adapter for a `@MainActor` model in an app, the `g` builders and `StepScheduler`. | Foundation. |
| `hosts/kotlin` | `tear-host` (Gradle `:tear-host`): the protocol runtime in pure Kotlin/JVM, mirroring the Swift helper — `TearHostApp`, `TearTest`, `World`, `HostCtx`, `Choice`, `g`, the assertions, `StepScheduler`, `HostClock`, `serveTests` (which returns instead of exiting), the dialing `connectAndServe` and `TearHostClient`, a hand-written strict JSON codec and the transport fallback (fds, TCP, Unix socket, stdio). The optional `:tear-host-android` adds `TearAndroidHostRunner` (the instrumentation runner on a daemon thread), `ComposeClockBridge` (a parked `MainTestClock`) and `AndroidScreenshotHook`. | `kotlin-stdlib` only; AndroidX Compose test and the SDK for the Android module. |
| `mbt/typescript` | `@tear/mbt`: the declarations `test`, `system` and `component`; the system/component `Driver` and `serveDriver`; `reply.*` builders for fake-service replies; the `*.tear.tsx` AST splitter (`ast-split.ts`) and component host entry (`component.ts`); `cli.ts` (the `describe`, `host`, `driver` and `system-host` roles `tear test` runs). | `@tear/host`, `@tear/host/system`; not `@tear/pbt`. |
| `crates/tear-pbt-core` | Rust property-based testing with no I/O (a run asks its `RunEnv` for settings, saved failures, entropy, the clock and output), and the parts the test engine reuses (SplitMix64, the choice source, plain tapes, the plain-tape shrink passes, `tpbt1_` token framing, `Gen`). | `serde`, `serde_json`. |
| `crates/tear-pbt`, `crates/tear-pbt-macros` | The crate a Rust user adds: `tear-pbt-core` re-exported, with `StdEnv` (`PBT_*`, `.tear-failures/` through `FileStore`, OS entropy), `block_on` and `#[tear_pbt::test]`. Macro output names only `::tear_pbt`. | `tear-pbt-core`, `tear-pbt-macros`. |
| `crates/tear-pbt-conformance` | The Rust conformance runner `pbt/spec/runners.json` builds and runs: JSON lines in, JSON lines out, over the same engine the Rust library uses. | `tear-pbt`, `tear-pbt-core`, `serde_json`. |
| `crates/tear-pbt-ffi` | `tear-pbt-core` behind a small hand-written C ABI (driven property runs, the PRNG stream in bulk, tokens), for language bindings: a WebAssembly module for TypeScript, a static library with a cbindgen header for Swift. | `tear-pbt-core`. |
| `pbt/typescript` | `@tear/pbt`: generators, the property, adapters, settings, failure-file I/O and report text in TypeScript; the engine is `tear-pbt-ffi`, built into `src/core/tear_pbt.wasm`. | `tear-pbt-ffi` (the committed module). |
| `pbt/swift` | `TearPBT` (plus `TearPBTSwiftTesting`, `TearPBTXCTest`): generators, the property, adapters, settings, failure-file I/O and report text in Swift; the engine is `tear-pbt-ffi`, linked from `Artifacts/` (an artifact bundle on Linux, an XCFramework on Apple platforms). | `tear-pbt-ffi` (the committed static libraries). |
| `pbt/spec` | The shared spec and its conformance suite. | – |
| `examples/*` | Standalone test hosts and tests (outside the root workspace). The Rust crates build a `tear_host` binary; the TypeScript packages hold tests, systems and components. `cloudflare-probes` is an adapter conformance package, not a tear test. | `tear-host`, `tear-mbt-core`, `tear-pbt`, often `@tear/mbt` and the adapters. |
| `web/book` | The user documentation. | – |

The root `Cargo.toml` workspace is `crates/*` — every Rust crate lives there, the property-testing crates included; `examples/` is excluded on purpose. The dependency rules that matter most: **the engines do no I/O** (only `tear-run`, `tear-det` and `tear-pbt` touch the machine), and **`tear-pbt-core` knows nothing about tests** (behaviour specific to the test engine belongs in `tear-mbt-core`, so `pbt/spec` stays stable).

## The test object

A test is one object. In TypeScript it is `test({...})` from `@tear/mbt`; in Rust a `tear_host::Test` implementation over one or more `tear_host::Host`s; in Swift a `TearTest` over `TearHostApp`s. A **local host** runs its app in the test's process; a **process host** runs it in its own, and the test runs in a driver. The hooks have the same names and meaning everywhere:

- `hosts` (Rust `hosts()`, Swift `hosts()`) names the real apps. A host's `open(ctx)` starts one for a trial; `act` performs an action and returns its reply; `round` runs a concurrent step's actions; `observe` returns a snapshot; `settle` waits for work tear can't see; `scheduler`/next-timer hooks give tear the app's task order and clock (a host may return one scheduler per decision stream, `runtime` and `db`); `close` ends the trial.
- `state?()` (Rust `state()`, Swift `state()`) makes the optional state at open.
- `choices(w)` lists what may happen next. It is synchronous and read-only, and it may read the apps, the snapshots and the test's state. Each choice is an exact action (`choice(action, weight?)`) or a named generator the engine draws on its tape (`generated(name, gen, { weight? })`). An empty list ends the trial early; it passes.
- `act(w, action)` records what carries the action out: `w.send(host, action)`, `w.replyService(...)`, `w.env.*`. It may update `w.state` and assert. Commands run after it returns, in call order.
- `reply(w, sent, reply)` runs once per host reply, in completion order; it may update `w.state` and assert.
- `check(w)` checks invariants at quiet, after boot and after every step; it is read-only.

`World` carries the state, the step (0 at boot, then 1, 2, …), the seed, the bug, the clock, every host's snapshot, every local app, the open calls, the step's events, deliveries, the hosts' send handles, the services' reply handles, `env`, and `emit(name, data)`. A host's `HostCtx` carries the seed, bug, service URLs, directories and (for `clock: "virtual"`) the clock.

```ts
import { choice, expect, host, test } from "@tear/mbt";

type App = { total: number; bug: boolean };
type Action = { Add: { n: number } };
interface Ref { promised: number }
type Snap = { total: number };

const counterHost = host<App, Action, Snap, Snap>({
  open: (ctx) => ({ total: 0, bug: ctx.bug === "skip" }),
  act(app, action) {
    app.total += action.Add.n;
    if (app.bug && app.total >= 3) app.total += 1;
    return { total: app.total };
  },
  observe: (app) => ({ total: app.total }),
});

export default test<Action, Ref, { counter: typeof counterHost }>({
  id: "counter",
  maxSteps: 12,
  bug: "skip",
  hosts: { counter: counterHost },
  state: () => ({ promised: 0 }),
  choices: () => [choice({ Add: { n: 1 } }, 3)],
  act(w, action) {
    w.state.promised += action.Add.n;
    w.hosts.counter.send(action);
  },
  reply(w, _sent, reply) {
    expect(reply, "total").toEqual({ total: w.state.promised });
  },
  check(w) {
    expect(w.snapshots.counter.total, "total-agrees").toEqual(w.state.promised);
  },
});
```

Assertions throw a structured failure: `expect(actual, name).toEqual(expected)` or `.toMatch(pattern)` (a deep partial pattern), `assert(cond, name, message?)`, `fail(name, message?)`, and `knownBug(name)` (a planted bug the engine skips or stops per `--masks`, or fails as `known-bug:{name}`). Every name is required. Any other thrown error is an `error` failure. The engine names a failure `assert:{name}`; when the values differ, `assert:{name}@{first diff path}`, with `:variant:{observed}` appended when the difference is a variant change.

Several tests may be exported from one `*.tear.ts` file; the default export comes first. `tear test file.tear.ts [ID]` chooses one.

## The engine: `crates/tear-mbt-core`

### A run is a state machine

A single-host run is a `Run`; a system is a `SystemRun`. Engine code is `async` and awaits a `Port`; each await is one `Need`, which is one thing only the host side can do. `Run::next` polls the future with a no-op waker and returns the pending need or the result; `Run::report` hands in the reply. Nothing else wakes it, so a run is plain data a caller drives from anywhere: `tear-run` over processes, or an in-memory host in a unit test.

```rust
pub enum Need {
    Describe,
    Open { test: String, seed: u64, bug: Option<String>, services: Vec<String> },
    Choices { now_ns: u64, calls: Vec<OpenCall> },
    Act { action: Value, schedule: Option<Schedule> },
    Round { actions: Vec<Value>, schedule: Option<Schedule> },
    ServiceReply { service: String, call: String, part: ReplyPart },
    Advance { by_ns: u64 },
    Turn { schedule: Option<Schedule> },
    Settle,
    Check { now_ns: u64, calls: Vec<OpenCall> },
    Close,
}
```

`Reply` answers a need with `Described`, `Opened`, `Choices`, `Acted`, `Rounded`, `Turned`, `Settled`, `Replied`, `Checked` or `Done` (a service reply, an advance and `close`), each carrying the host's result, plus the test's state, the step's events, the commands an act recorded, and the host's schedule log where they apply. `HostAdapter` answers needs; `drive(run, adapter)` is the loop. `Run::guided` is a batch, `Run::replay` a token, `Run::shrink` a token to shrink; `run_guided`, `replay_guided` and `shrink_token` are the same as functions.

### One local-host trial

`src/guided/trial.rs` runs one trial:

1. `open` the test, settle the host, and `check`.
2. For each step: `choices`; stop (pass) if empty; draw a step from the tape over the choices; call the host's `act` (or `round`); perform the commands it returned in call order; settle and observe; run the test's `reply` for each host reply that arrived; then `check`.
3. Stop at the first failure. A `knownBug` ends the trial cleanly under `--masks skip` or `stop`, and fails as `known-bug:{name}` under `run`.

A step is one action or a concurrent round. A round's actions are drawn from the same `choices` list; the engine never mixes a service or `env` choice into one. The host's `round` decides how they run: TypeScript's default starts them in one tick, Rust and Swift's runs them in order, and a host can provide its own.

### Tapes, shrinking and schedules

Every exploring step draws its choices on `src/tape_walk.rs`, which records a `StepFrame` on a `StatefulTape`. A frame keeps every stream's decisions (the switch's order for a system, a host scheduler's task choices, a host's database-statement choices). Because choices are drawn from the tape and recorded per step, a failure replays from a portable `tpbt1_` token and shrinks without one step's shrinking shifting the next. `src/shrink/` runs the step-framed passes; `src/schedule/` stores and shrinks host schedule deviations. Shrinking targets the failure's identities and keeps every other identity it meets.

`src/assert_diff.rs` turns a wrong reply into JSON Pointer differences and variant names; the first path, or the observed variant, becomes part of the identity. `src/gen_desc.rs` turns a generator description (`g.*` in TypeScript, `tear_host::g` in Rust, `TearHost.g` in Swift) into a `tear_pbt_core::Gen` the engine draws from its own tape. `src/services/` parses HTTP/1.1 requests and builds the generic response, stream and server-sent-event bytes a fake service sends.

### Deterministic systems

`src/system/` runs several nodes as one system. `SystemConfig` (`config.rs`) declares hosts, their static nodes, node patterns created on demand, fake services, links (with `*` and `|` patterns), the per-step horizon (250 ms by default) and the epoch (2026-01-01). `fabric.rs` is the switch: per-connection queues, held links, cuts, the ready set, node timers, the global clock `T`, and the bridge to fake services. `label.rs` gives messages stable labels (`server>client:chunk GET /event`, ids as `*`). `trial.rs` runs one trial:

- **Boot:** open every host; settle globally in the default order before step 1.
- **Steps:** choose a route-keyed action (`{"client": ...}`, `{"llm": ...}` or `{"env": ...}`), deliver it, then settle until globally quiet: deliver the head of a ready item, take a switch choice point when two or more items are ready, and move time to the earliest timer within the horizon unless the test holds time.
- **Observe, reply and check:** take every node's snapshot, the open fake-service calls and the step's events; deliver each send's reply to the driver's `reply`; then run the driver's `check` at global quiet.
- **Driver:** the test's own hooks run in a **driver process** (`TEAR_ROLE=driver`). It gets a `World` (`step`, `snapshots`, `calls`, `events`, `deliveries`, `nowNs`, and the planted `bug` when set) and holds the optional state; it holds the test's code, not the apps. `choices(w)` lists route-keyed actions from what the snapshots and open calls show; `act(w, actions)` returns the commands to perform; `reply(w, sent, reply)` receives each send's reply; `check(w)` runs at global quiet after boot and every step.
- **Pending sends:** a send may wait across steps while an open fake-service call, held traffic or a timer explains it; anything else fails as `pending-act:{host}:{tag}` at the end of the trial, unless the test sets `allowPending`.
- **Built-in failures:** `unhooked-traffic:{from}>{to}` (a node talked outside the links), `unhooked-time:{node}` (a node bypassed tear's clock), `settle-did-work:{node}` (a node worked while being observed), `no-quiet` (a step exceeded the turn limit), `timer-storm` (an `env.advance` jump fired too many timers), `unknown-route` (an action for no node, service or `env`) and `node:{node}` (a host failed or its link broke).
- **Streams and shrinking:** each step frame keeps the named streams `switch`, `platform:<node>` and `runtime:<node>`; shrinking goes coarse to fine (actions, then the switch's order, then platform and runtime decisions), starting with one-stream isolation probes.

`SystemRun` asks for one `SystemNeed` at a time: host needs (`Open`, `Act`, `Turn`, `Settle`, `Evict`, `Restart`, `Close`) and driver needs (`DriverOpen`, `DriverChoices`, `DriverAct`, `DriverReply`, `DriverCheck`, `DriverClose`). `SystemAnswer` says whether a host or the driver answered. `SystemStepper` (`trial.rs`) is the live, step-at-a-time tree the CLI's explorer uses.

## Running tests on a machine: `crates/tear-run`

`host_link/mod.rs` is `LinkHost`, the host protocol's tear side for a single-node host: request ids, `describe`, `open` with the stand-ins' addresses in `urls`, `choices`, `act` (or a round's acts, sent together), the service steps, `turn` to quiet, `settle` to observe, `check` and `close`, over a `HostLink` that only carries frames. A host's `ok: false` reply becomes a `HostError` naming its kind. `ProcessLink` starts the host as a child process on its own channel and keeps it warm across trials, restarting only if it exits or a planted bug's environment must change; `SocketLink` takes a host started elsewhere that dials a Unix socket or a loopback TCP listener and says hello (the listener is bound from `--listen`, loopback only, port `0` resolved and printed, `TCP_NODELAY` set on the accepted socket before the hello is read, and a 30-second absolute accept deadline). Stand-in services are bound once per link and reset between trials.

`services/native.rs` is `NativeServices`: one HTTP/1.1 listener per declared service. Every request the app makes is an open call `llm#1`, `llm#2`, … that the test lists and answers by id; `started` marks the first byte, the body is parsed JSON, a string, or `{ bytes }`, and a snapshot waits briefly for readers already in flight.

`system/` runs a system: `SystemHosts` keeps one process per host warm (each in its own process group; a host's `dataDir` is wiped by `open` and kept by `env.restart`; `maxTrials` retires a process after that many trials), `DriverProcess` runs the test's hooks in a warm driver, and `drive` answers every `SystemNeed`. A `Transcript` records every exchange, or compares each against an earlier run and stops at the first difference (`--twice`).

`test.rs` is what the CLI drives: `SingleTest` over a `LinkHost` with `BatchConfig`, `run`, `replay` and `shrink`; `SystemTest` over `SystemHosts` with the same three; and `LiveTest`, the parked trial the tree explorer steps and rewinds. `channel.rs` starts a process that talks on `TEAR_CHANNEL_FDS` (a loopback TCP socket on Windows) with its stdin, stdout and stderr left to the app; a host that starts itself connects back to the listener `--listen` bound instead.

## The host protocol, version 4, and the driver protocol

A host is a separate process, in any language, that runs the app for a test over JSON lines on a channel of its own (`TEAR_CHANNEL_FDS=3,4`, set up by `tear-run`'s `channel.rs`, or a Unix socket or loopback TCP connection it dials, named by `TEAR_SOCKET` and bound by `tear test --listen`); its stdout and stderr are kept as the trial's log. A host chooses its channel in one order: `TEAR_CHANNEL_FDS`, `TEAR_CHANNEL_ADDR`, `TEAR_SOCKET`, then stdio. There is **one protocol**, version 4, for every host, defined once in `crates/tear-protocol/src/wire.rs` and mirrored by `hosts/typescript/src/system/protocol.ts`, `hosts/swift/Sources/TearHost/Protocol.swift` and `hosts/kotlin/tear-host/src/main/kotlin/dev/tear/host/wire/` (`crates/tear-protocol/tests/v4.rs`, `wire.ts` and the Kotlin `WireConformanceTest.kt`, which transcribes the same frames, hold them to the same bytes). A local-host test's host serves every local host in one process; a process host holds one or more nodes.

Requests:

| Op | Request | Reply, `ok: true` |
|---|---|---|
| `describe` | `{op:"describe"}` | `result: { tests: [TestInfo] }`; allowed before `open`, with no node or clock |
| `open` | `seed`, `nowNs`, `nodes`, every peer's and service's `urls`, `dataDir`, `sharedDir`, `recordDir`, `bug`, `restart`, and `test` for a single-node host | opens the app; events and state |
| `choices` | `nowNs`, `calls: OpenCall[]` | `result: { choices: ChoiceWire[] }` |
| `act` | `node`, `nowNs`, `action`, the step's `schedules` | `result` (the reply) and `commands` (the service replies and environment changes the test recorded), or `error.kind: "assert"` with `error.failure` |
| `turn` | `node`, `nowNs`, one message or due timers, `schedules` | the node at quiet |
| `settle` | `node`, `nowNs` | an observation only: the node's snapshot |
| `check` | `nowNs`, `calls` | plain `ok: true`; an assertion fails the reply as `error.kind: "assert"` with `error.failure` |
| `reply` | `node`, `nowNs`, `calls` | plain `ok: true`; runs the test's reply hooks for the sends the last act made, after tear settled and observed |
| `evict` | `node`, `nowNs` | – |
| `close` | – | ends the trial |

A `TestInfo` is `{ id, description?, maxSteps?, bug?, services?, hosts, concurrency?, allowPending? }`; a `ChoiceWire` is `{ weight?, action }` or `{ weight?, name, gen }`; a `FailureWire` is `{ name?, message, expected?, observed?, pattern?, knownBug? }`; an `OpenCall` is `{ id, service, method, path, headers, body, started }`, with `id` assigned by the engine in arrival order (`llm#1`, `llm#2`, …). A command is exactly one of `{ send: { host, action, id } }`, `{ serviceReply: { service, call, part } }` or `{ env: { kind, … } }`. Replies always carry `idle`, `out` (messages sent), `nextTimerNs` and `timers`, `events` stamped `tNs`, `done` (pending acts finished), `decisions` (the platform and runtime streams, and the db stream when the host has database gates), `nodes` (nodes created) and `commands`, plus `result`, `pending` or a structured `error: { kind, message, stack?, failure? }`. Clock and sequence values are u64 decimal strings, app values travel as raw JSON byte for byte, and decoding is strict on both sides. Every reply, passed or failed, may carry the test's `state`.

The db stream arrived as optional fields: a request may carry `schedules.db`, and a reply carries `decisions.db` only when it made a database decision, so frames for a host without gates stay byte for byte what version 4 wrote.

Version 4 made a test's hosts the unit: `TestInfo` names them instead of listing rounds, an `act` reply carries the host's reply and the commands the test recorded, a `reply` op runs the reply hooks after tear settles, `check` no longer carries a service action, and the driver gained `act` returning commands and `reply`. The separate model process is gone.

The same framing carries the **driver protocol** (`driver.rs`): `describe`, `open {seed, bug}`, `choices {world}`, `act {world, actions}` → `{ commands }`, `reply {world, sent, reply}`, `check {world}` and `close`, where `world = { step, snapshots, calls, events, deliveries, nowNs }`. The driver replies like a host: a result or a failure, and the test's state.

A **local-host test's host** is served by the language helper: `tear_host::serve_tests` (`crates/tear-host/src/serve.rs`), `serveTests` from `@tear/host` (`hosts/typescript/src/test.ts`), `TearHost.serveTests` (`hosts/swift/Sources/TearHost/`) and `serveTests`/`connectAndServe` from `tear-host` (`hosts/kotlin/tear-host/src/main/kotlin/dev/tear/host/Serve.kt` and `Transport.kt`). Rust's and Swift's `serveTests` are the command-line form that exits with the process; Kotlin's `serveTests` (and `connectAndServe`) return when tear hangs up, for a host embedded in an app. `choices`, `check` and `observe` run in the same read-only observation guard: with a scheduler, work done while they run fails as `settle-did-work` (a database scheduler is the exception — during a read-only hook `DbGates` releases gated statements at once in default order, with no `pick`, no logged decision and no draw from the step's schedule, so a hook that reads through the app's own pool finishes); with `clock: "virtual"`, a timer scheduled while observing fails the same way. `@tear/mbt`'s `cli.ts` serves `*.tear.ts` files, and a Rust crate's own binary or any command given to `--host` serves Rust and other hosts.

A **process host** is served by `serveSystem` over a platform and a runtime adapter. A host process is a platform adapter (entry points, nodes, all I/O, the platform's own concurrency: `js()`, `effectHost()`, `browser()`, `cloudflare()`) and a runtime adapter (clock, randomness, task order, quiet: `builtins()`, `effect()`), joined by the contract in `hosts/typescript/src/system/contract.ts` and served by `SystemHostDispatcher` / `serveSystem` (`dispatcher.ts`). `hooks.ts` is the one hook table every adapter shares: a runtime's time handler and a platform's network target. Built-ins are wrapped once before the app loads (`js/index.ts`, with `TEAR_CHANNEL_FDS`-safe preloads). Effect apps are wired through layers in `effect/system/`. `@anomaly/tear-cloudflare` emulates the Workers input and output gates, storage, alarms, eviction, isolates, `waitUntil`, KV staleness, D1, Queues and hibernating WebSockets; `@anomaly/tear-browser` runs a page in headless Chromium with tear's clock, randomness and traffic.

## Database gates

A test's database statements get a decision stream of their own, `db`, next to `runtime` and `platform`: a single-node run's streams are `runtime:app` and `db:app`, and a system node's are `platform:<node>`, `runtime:<node>` and `db:<node>`. Shrinking goes coarse to fine: actions and the switch, then platform, then runtime, then db.

The control point is a database wire proxy in the host (Ring 3). MySQL and PostgreSQL use separate wire protocols and server hosts, with a shared dialect seam (`SqlDialect`, `LockProbe` and `DbGates`). `postgresServer()` (`db/postgres/host.ts`) owns one PostgreSQL server per host process, with gated and ungated listeners and a reset database per trial. Its default `lockSettleMs` is 100 ms (minimum 60 ms); `quietWindowMs` is 50 ms. It defaults `weightSettleMs` to 0 because PostgreSQL has no MySQL victim weights. Its own client polls `pg_stat_activity` and `pg_blocking_pids` on an ungated connection. A simple query or an extended batch ending in `Sync` is a single unit.

`DbGates` (`hosts/typescript/src/db/gates.ts`) is a `HostScheduler` with `stream: "db"`. A MySQL host uses `mysqlServer()` (`db/mysql/host.ts`): one owned `mysqld` per host process, one gated loopback listener and one ungated admin listener whose ports stay put for the host's life, and fresh gates and a reset database per trial. The proxy (`db/mysql/proxy.ts`) relays each client connection to one upstream session on the server's Unix socket, never multiplexing; `handshake.ts` terminates auth on both legs, `response.ts` classifies commands and its `ResponseTracker` decides where a response ends, `protocol.ts` frames packets and rebuilds ERR packets, `client.ts` is the minimal client behind the probe and admin sessions, `probe.ts` reads `performance_schema` scoped to the proxy's own sessions, and `server.ts` starts, configures and resets the owned server. Every gated command on every physical connection is a `DbGates` submission; the gates keep one statement in flight per connection and make every gated statement at the head of its connection a choice point, with ids from connection accept order (`c1`, `c2`, …) rather than arrival order.

The MySQL probe finds a lock wait by polling `performance_schema` from a separate, ungated monitor connection (the `LockProbe` contract in `hosts/typescript/src/db/types.ts`): waiting rows from `data_locks` (`LOCK_STATUS = 'WAITING'`, one per blocked table-intention lock), holder edges from `data_lock_waits`, and conflict-checked `metadata_locks` (`PENDING` only when a granted lock on the same object conflicts, or it queues behind another pending request), so the blocker's next statement can be released instead of hanging the trial. A deadlock is left for MySQL to break; when everything left waits on a lock, tear ends one statement with `KILL QUERY`, waits for the kill's own OK before releasing the victim's next command, and rewrites the server's `1317` to `ER_LOCK_WAIT_TIMEOUT` (1205); `onStuck: "fail"` reports no-quiet instead. The proxy also re-asserts the maximum lock timeouts after any statement that lowers them, and bounds a statement that is neither answered nor waiting by `ioDeadlineMs` (half the host call timeout). The in-client adapter `db/mysql2.ts` (`gateMysql2`) remains for a server the test does not own: it patches `addCommand` on every physical connection, which a pool, the promise wrapper and drizzle all reach, and raises `innodb_lock_wait_timeout`.

Only local hosts run gates today: a process host's dispatcher carries the `db` schedule and decisions on the wire, but the shipped platform adapters don't gate a database client.

## The TypeScript packages

`@tear/host` (`hosts/typescript`) owns the runtime a host process serves: `host`, `Host`, `Test`, `World`, `HostCtx`, `TestFailure`, `expect`, `assert`, `fail`, `knownBug`, `serveTests`, the `choice`/`generated` builders and `g.*` in `gen.ts`, the virtual clock, `TaskHostScheduler`, the Effect scheduler and database scheduling in `db/` (`DbGates`, the MySQL and PostgreSQL proxy hosts (`mysqlServer`, `db/mysql/`; `postgresServer`, `db/postgres/`), `gateMysql2` and the `LockProbe` contract, exported as `@tear/host/db`). It also has the system dispatcher and hook table, the `js()`/`builtins()`/`effect()` adapters, `record/` (frame series and terminal recordings), and `dst/` (the in-process launchers that exported regression tests use).

`@tear/mbt` (`mbt/typescript`) owns authoring: `test(spec)` validates and freezes a test object; `host` is re-exported from `@tear/host`; `env.*` and `service(...)` build the default-act actions; `reply.*` builds fake-service replies; `driver.ts` serves a process-host test in the driver process. A `*.tear.tsx` file has one shape: `export default test({ hosts: { ui: browser(...) }, ... })` plus `export function mount(root, ctx)`. `ast-split.ts` writes a browser-only slice (the `mount` side, CSS and UI imports) and a host-only slice (the `test()` declaration), so DOM-only code never runs in Bun. `crates/tear-cli`'s `component_build.rs` builds the browser entry once, content-addressed under `node_modules/.cache/tear/`.

## The CLI: `crates/tear-cli`

`src/main.rs` parses global flags (`--json`, `--out`) and dispatches; `src/output.rs` owns human and JSON output and the exit codes (0 pass, 1 fail, 2 bounded, inconclusive or broken, 3 usage or infrastructure error). Commands: `test`, `export`, `pin`, `view`, `det`, `pbt`, `doctor` and `init`.

`tear test` (`test_cmd.rs`) runs each target's tests, up to `--jobs` at a time. `test_targets.rs` classifies a target: a `*.tear.ts` file (`ts_worker.rs` reads it with `bun @tear/mbt/cli describe` and serves it with `bun @tear/mbt/cli host`), a `*.system.ts` or `*.tear.tsx` (`system_cmd.rs`: one process per host plus a driver process, `--twice`, recording, a pool of trials for `--jobs`), a Rust crate (`rust_host.rs`: a crate that depends on `tear-host` is built and its binary runs as the host), or `--host '<cmd>'` for any command. A positional that isn't a target filters test ids. `component_build.rs` builds and caches component entries. Flags cover runs and seeds, steps, weights, schedules, concurrency, masks, keep-going, shrinking limits, the planted bug, replay and shrink tokens, `--twice`, `--record`, `--jobs`, `--listen` and `--conditions`. `--listen` takes a Unix socket path or a loopback TCP address (`127.0.0.1:PORT`, `localhost:PORT`, `[::1]:PORT`, or port `0` for a free one), binds loopback only, prints the resolved address, and waits one host and one test.

`recording.rs` writes a recording of the trial a run ends on: `manifest.json` (steps with their action, reply, snapshot, the test's state, events and failures), each host's own files under `<DIR>/<host>/`, and a self-contained player `index.html`. `view_cmd.rs` serves the player, summarizes it (`--info`) or exports an MP4 (`--video`); `explore_view.rs` is `tear view --explore`, the live state tree over HTTP and server-sent events (a `TestStepper` for a local-host test, a `SystemStepper` for a process-host test or component).

`export_cmd.rs` compiles a `tpbt1_` token into a standalone Vitest, Jest or Bun test that replays the recorded actions through the test itself (`@tear/host/dst`'s `openTest`, `openSystem` and `openComponent`); `export_system.rs` emits a process-host test's actions. `pin_cmd.rs` keeps tokens in `tear.pins.json` and exports them in a batch. `init.rs` and `init_templates.rs` scaffold a `--kind test` TypeScript test, a `--kind pbt` property-testing setup or a `--kind host` host in TypeScript, Rust, Swift or Kotlin (`--lang kotlin` is host-only: it writes a Gradle project). `pbt_cmd.rs` runs `tear pbt verify` with Bun, and `doctor.rs` reports the OS and the toolchains.

## Property-based testing: three libraries and one spec

`pbt/spec/` is the contract all three libraries are held to: `SPEC.md` and `spec/*.md` (SplitMix64 choice tapes, generators, the shrinker, `tpbt1_` tokens, the failure database, the adapter contract and the runner protocol; §3 and §9–§11 were removed with stateful property testing, decision D29), `DECISIONS.md`, `API.md`, JSON `schemas/`, `fixtures/` in families (prng, generators, tokens, targeting, shrinking, loop, coverage), a Python stdlib reference that generates the fixtures (`reference/`), and `verify.ts`, which runs every runner listed in `runners.json` against every fixture. `tear pbt verify` (`crates/tear-cli/src/pbt_cmd.rs`) runs `verify.ts` with Bun. Conformance must stay at 100% in every language.

The engine is `crates/tear-pbt-core/src/` (`gen/`, `runner/` with `drive.rs`, the one Phase 1–5 loop, `run.rs`, the same loop driven one trial at a time as `PropertyRun`, and `env.rs`; `shrink/`, `token/`, `failure_db.rs`; `driven.rs` polls async engine code for a caller that answers its needs). Rust's `Property` drives the loop synchronously; `pbt/typescript/src/` drives `PropertyRun` through `crates/tear-pbt-ffi` (`core/` loads the module and speaks its ABI; `engine/` keeps the choice source, settings, failure-file I/O and report text; `gen/`, `adapters/` for Bun, Vitest, Jest and `node:test`). How the work is split is in [pbt-bindings.md](pbt-bindings.md). Rust's `cargo test` environment is in `crates/tear-pbt/src/` (`std_env.rs`, `block_on.rs`) with the conformance binary in `crates/tear-pbt-conformance/src/`, and `pbt/swift/Sources/TearPBT/` drives `PropertyRun` through the same crate linked natively (`Core/`, `CheckProperty.swift`). The libraries are pure property-based testing: no stateful suites, scheduler hooks or checks over time. Each has a conformance runner (`conformance-runner.ts`, the `tear-pbt-conformance` binary, `TearPBTConformance`); their language-specific readings of the spec are recorded in [history](history/README.md). User-facing detail: [Property-based testing](../../web/book/src/content/docs/pbt/overview.mdx) and [The shared spec](../../web/book/src/content/docs/pbt/spec.mdx).

## The book: `web/book`

The user documentation: Astro and Starlight, pages in `src/content/docs/`, published under the base path `/tear-docs/`. `BOOK.md` is the writers' outline and style guide. `scripts/check-links.mjs` checks every internal link and anchor in the built site (`bun run links`); `scripts/check-docs.sh` runs the book's marked code blocks (`{/* check: NAME */}`), its checked CLI walkthrough, and `scripts/check-cli-commands.mjs`, which checks that every `tear` command shown in a shell example names real subcommands and flags.

## Where state and artifacts live

| What | Where | Written by |
|---|---|---|
| Replay tokens | `tpbt2_…` strings for property tests: a versioned encoding of the seed, choice tape and the property's identity (`pbt/spec/spec/07-replay-tokens.md`), the same format in all three PBT libraries. The test engine's stateful tapes keep `tpbt1_…`; older property `tpbt1_` tokens still decode. They're printed and stored, never files of their own. | `tear-pbt-core` `token/` and its ports |
| Property-test failure database | `.tear-failures/<test-id>.jsonl` at the nearest ancestor with `.git`, `Cargo.toml`, `package.json` or `Package.swift`; `PBT_FAILURE_DIR` overrides it and `none` disables it. Replayed before random cases, pruned once fixed. | each PBT library's failure database (`tear-pbt`'s `std_env.rs` `FileStore`, `engine/failure-db.ts`, `FailureDatabase.swift`) |
| Pinned tokens | `tear.pins.json` beside the project, with the test file, token, bug, runner and output directory for each pin. | `tear pin` |
| Recordings | The directory given to `tear test --record <DIR>`: `manifest.json` (the trial's steps, state, failures, artifacts and pacing), `index.html` (a self-contained player), each host's files under `<DIR>/<host>/`. | `tear-cli` `recording.rs` and the hosts' recorders |
| Reports | stdout, or the file given to `--out`; `--json` for scripts. | the CLI |
| Component build cache | `node_modules/.cache/tear/builds/<cacheKey>/` (also `node_modules/.cache/tear/<hash>/` for the AST slices), content-addressed; `--no-build` reuses the latest build and `TEAR_NO_BUILD_CACHE=1` bypasses it. | `tear-cli` `component_build.rs` and `@tear/mbt` `component.ts` |
| Rust test host binaries | The crate's Cargo target directory: `CARGO_TARGET_DIR`, else `target/` at the enclosing Git checkout, else next to the manifest. | `tear-cli` `rust_host.rs` |

## Records

Plans, status and reviews are in [../plans/](../plans/README.md). All of them are records, not a design source.
