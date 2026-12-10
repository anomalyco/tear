# Unified tests: merge models into hosts, delete pure-model testing

Status: final design (branch `feat/unified-test-api`), revised after the Carbon review. **Where "Final decisions" below and earlier sections disagree, "Final decisions" wins.**

## Goal

One kind of test. A test opens the real app, lists the choices for the next step (choices may read the real app), performs the chosen action on the app, and checks invariants and assertions against the real app. It may keep **optional user state** (a reference model the author updates and compares against). Determinism, the seeded choice tape, shrinking, replay tokens, systems (switch, global clock, schedulers, env faults, fake services), recording, the viewer and the live tree explorer all stay.

Everything that exists only for pure models is deleted: separate `Model` state machines, exhaustive exploration (BFS), deadlock and liveness checking, canonicalization, sampling, the model protocol and its separate model process, the purity split and bundling, reply/snapshot/call prediction (`Expect`, `idleSnapshot`, expected calls, `due`), the stepping API and the hybrid visualizer.

### Done when

1. `tear test` runs single-host tests (`*.tear.ts`), systems (`*.system.ts`), components (`*.tear.tsx`), and Rust/Swift test hosts, finds planted bugs, shrinks, prints replay tokens, and `--replay` reproduces them.
2. Every kept example is converted and its planted bug is found, shrunk and replayed by `tear test`; its fixed variant passes.
3. `tear view` plays recordings; `tear view --explore` works on single-host tests, systems and components (live tree, past and future branches, frames on hover).
4. `tear export` / `tear pin` produce regression tests that fail on the bug and pass when fixed.
5. The deleted code is gone (no dead modules, flags, docs, fixtures). The book, README, PRINCIPLES, AGENTS and `docs/architecture/overview.md` describe only the new design; `web/book/scripts/check-docs.sh` passes.
6. Local checks pass: `cargo fmt --check`, `cargo clippy --workspace --all-targets -D warnings`, targeted `cargo test` for changed crates, the engines still build for `wasm32-unknown-unknown`, TS typecheck/tests for changed packages, `tear pbt verify` unchanged at 100%.

## The user API (TypeScript, `@tear/mbt`)

The package name and `@anomaly/tear/mbt` subpath stay (renaming is out of scope).

### Single-host test: `test()`

```ts
import { test, choice, generated, g, expect, assert, knownBug, type Ctx } from "@tear/mbt";

interface Ref { committed: number; chunks: number; open: boolean } // optional user state

export default test<UploadStore, Act, Ref>({
  id: "rare-path-ts",
  description: "uploads with a bug six steps deep",
  maxSteps: 24,
  bug: "abort_drops_commit",          // planted bug name (as today)
  services: [],                        // stand-in services (as today)
  rounds: 0,                           // concurrent acts per round (0/1 = none)
  // host capabilities, unchanged from today's Host: clock?: "virtual", scheduler?(app), quiet?(app), close?(app)

  state: () => ({ committed: 0, chunks: 0, open: false }),   // optional; omitted => ctx.state is undefined
  open: (ctx) => new UploadStore(ctx.bug === "abort_drops_commit"),
  choices: (store, ctx) => [                                  // may read the real app and ctx.state / ctx.calls
    ...(store.isOpen() ? [choice({ op: "Commit" }, 3)] : [choice({ op: "Begin" }, 3)]),
    generated("note", g.object({ op: "Note" as const, text: g.alphanumeric() }), { weight: 10 }),
  ],
  async act(store, a, ctx) {                                  // performs the action; may assert; updates ctx.state
    const reply = await store.apply(a);
    if (a.op === "Commit") ctx.state.committed += 1;
    expect(reply, "reply").toEqual({ committed: ctx.state.committed, chunks: ctx.state.chunks });
    return reply;                                             // recorded as the step's reply
  },
  check(store, ctx) {                                         // at quiet after every step (and after open)
    assert(store.committed() === ctx.state.committed, "committed-agrees");
  },
  observe: (store) => ({ committed: store.committed() }),     // snapshot for recordings/viewer (optional)
});
```

- `Ctx<S>`: `{ state: S; step: number; seed: bigint; bug?: string; services: Record<string,string>; calls: OpenCall[]; dataDir; sharedDir?; recordDir?; clock?: VirtualHostClock; emit(name, data?) }`. `ctx.state` is created by `state()` at `open` and lives in the host process for the trial.
- `choices` returns `Choice<A>[]` (`choice(action, weight?)`, `generated(name, gen, { weight? })`; `representatives` is gone). An empty list ends the trial early (passes).
- Assertions throw a `TestFailure`:
  - `expect(actual, name?).toEqual(expected)` / `.toMatch(pattern)` (pattern = deep partial) / `.toBeOneOf([...])`
  - `assert(cond, name, message?)`
  - `fail(name, message?)`
  - `knownBug(name)`: marks the step as a known bug (today's `mask`); the engine skips/stops per `--masks`.
- `TestFailure` carries `{ name, message, expected?, observed?, pattern? }`; the host sends it structured. Any other thrown error is an `error` failure (`act` / `check` / `choices` / `open`).
- Several tests may be exported from one file (named exports); the default export is the file's test when there's one. `tear test file.tear.ts [ID]`.

### System: `system()`

```ts
export default system({
  hosts: { client: clientHost, server: serverHost },   // unchanged SystemHost values (js(), browser(), cloudflare(), effectHost(), ...)
  links: { client: ["server"], server: ["llm"] },
  services: ["llm"],                                    // fake services (moved here from the model)
  holdTime: false,                                      // static now (was model.holdTime(state))
  test: {
    id: "two-host-chat", maxSteps: 12, bug: "response-clobbers-sse",
    state: () => ({ prompts: 0 }),                      // optional, lives in the driver process
    choices: (w) => [
      choice({ client: { kind: "type", text: "hi" } }),
      ...w.calls.filter((c) => c.service === "llm").flatMap((c) => [
        choice({ llm: { call: c.id, part: reply.sseJson({ delta: "Hel" }) } }),
        choice({ llm: { call: c.id, part: { kind: "end" } } }),
        choice({ llm: { call: c.id, part: { kind: "cut" } } }),
      ]),
      choice({ env: { kind: "hold", link: "client>server" } }),
    ],
    after(w, action, reply) { /* update w.state; assert on the node's reply */ },
    check(w) {                                          // at global quiet after boot and every step
      expect(w.snapshots.client.busy, "busy-agrees").toEqual(w.snapshots.server.sessions.s1?.busy ?? false);
    },
  },
});
```

- `World<S>`: `{ state: S; step: number; snapshots: Record<node, unknown>; calls: OpenCall[]; nowNs: bigint; bug?: string }`.
- `OpenCall`: `{ id: string; service: string; method: string; path: string; headers: Record<string,string|string[]>; body: unknown; started: boolean }`. `id` is assigned by the engine in arrival order (`llm#1`, `llm#2`, …), deterministic under the switch. Service actions are `{ <service>: { call: id, part: ReplyPart } }` (`ReplyPart` and `reply.*` builders stay).
- `env` actions are unchanged (`hold`, `release`, `advance`, `cut`, `restart`, `evict`).
- The test runs in a **driver process** (`TEAR_ROLE=driver`) that imports the system file normally (no purity rule, no bundling). Hosts are unchanged.

### Component: `component()` (`*.tear.tsx`)

`component({ host, node?, horizonMs?, epochNs?, holdTime?: true, services?, test: { ...same as system test... } })`. It is a one-node system; the AST browser/host slicing stays, the model slice and purity bundling go.

### Optional state in the viewer

The step's `state` (after `act`/`after`) is sent to the engine and recorded per step as `state`. The viewer's `Model` pill shows it (Before/After, Inline diff); with no state the pill is hidden. The `Model`/`Conformance` header badge goes (there is one kind now).

## The user API (Rust, `tear-host`)

Rust tests are host binaries. `tear-host` gains a `Test` trait; `tear_host::serve_tests(vec![...])` serves one or more tests.

```rust
pub trait Test: Send + Sync + 'static {
    type App: Send;
    type Action: Serialize + DeserializeOwned + Send;
    type Reply: Serialize;
    type State: Serialize + Send + Default;          // () when unused
    fn info(&self) -> TestInfo;                       // id, description, max_steps, bug, services, rounds
    fn open(&self, ctx: &mut Ctx<Self::State>) -> Result<Self::App, Failure>;
    fn choices(&self, app: &Self::App, ctx: &Ctx<Self::State>) -> Vec<Choice<Self::Action>>;
    fn act(&self, app: &mut Self::App, action: Self::Action, ctx: &mut Ctx<Self::State>) -> Result<Self::Reply, Failure>;
    fn check(&self, _app: &Self::App, _ctx: &Ctx<Self::State>) -> Result<(), Failure> { Ok(()) }
    fn observe(&self, _app: &Self::App) -> serde_json::Value { serde_json::Value::Null }
    // scheduler/quiet/clock hooks: as today's tear_host::Host
}
```

`Choice<A>` is `Choice::exact(a).weight(n)` or `Choice::generated(name, GenDesc).weight(n)`; `tear_host::g` builds `GenDesc` JSON (same descriptions as TS `g.*`). `Failure` mirrors `TestFailure` (`Failure::assert(name, msg)`, `Failure::mismatch(name, expected, observed)`, `Failure::known_bug(name)`), with `tear_host::expect_eq!(name, observed, expected)`. `tear test path/to/Cargo.toml` (or a crate dir) builds the crate's binary and runs it as the host; `tear test --host '<cmd>' [ID]` runs any host command.

Swift `TearHost` gets the same: a `TearTest` protocol (`choices`, `act` throwing `TestFailure`, `check`), served by `serveTests`.

There is no in-process Rust test path: `tear-mbt-core` no longer has `Model` or typed `HostAdapter<M>`.

## The protocol (host protocol v3)

`crates/tear-protocol/src/wire.rs` and `hosts/typescript/src/system/protocol.ts` (and Swift `Protocol.swift`) move to `v: 3`. All v2 ops/fields stay except `due` (removed). New:

| Op | Request | Reply (`ok: true`) |
|---|---|---|
| `describe` | `{op:"describe"}` | `result: { tests: [TestInfo] }`, `TestInfo = { id, description?, maxSteps?, bug?, services?: string[], rounds?: number }` |
| `open` | adds `test: string` (single-host hosts; ignored by system hosts) | as today |
| `choices` | `{op:"choices", calls: OpenCall[]}` | `result: { choices: ChoiceWire[] }`, `ChoiceWire = {weight?, action} \| {weight?, name, gen: GenDesc}` |
| `act` | as today | as today; on assertion failure `ok:false` with `error: {kind:"assert", message, failure: FailureWire}` |
| `check` | `{op:"check", calls: OpenCall[]}` | `result: { failures: FailureWire[], state?: unknown }` |

`FailureWire = { name, message, expected?, observed?, pattern?, knownBug?: true }`. `act` replies also carry `state` (after the act) when the test has state.

The **driver** (systems/components) speaks the same framing with ops `describe`, `open {seed, bug}`, `choices {world}`, `after {world, action, route, reply}`, `check {world}`, `close`, where `world = {step, snapshots, calls, nowNs}` (state lives in the driver). The driver replies like a host (`choices`, `failures`, `state`).

## The engine (`tear-mbt-core`)

Untyped JSON throughout: actions, replies, snapshots and state are `serde_json::Value`. No `Model` trait.

- **New `test.rs`**: `TestInfo`, `ChoiceWire` → drawable choices (exact or `GenDesc` via the existing `remote/gen.rs`, moved to `gen_desc.rs`), `FailureWire`, `OpenCall`.
- **Needs** (`run.rs`): single-host `Need::{Open{test}, Choices{calls}, Act{action}, Round{actions}, Turn, Settle, Check{calls}, ServiceStep{call, part}, Close}`; systems keep `SystemNeed` and add `DriverChoices{world}`, `DriverAfter{world, action, route, reply}`, `DriverCheck{world}`.
- **Trial (single-host)**: open → settle → check → for each step: choices (empty ⇒ stop) → draw on the tape (`tape_walk::draw_step_frame` over drawable choices) → act (or a service step when the action's route is a declared service, or a round of `rounds` actions drawn from the same choices) → turn/settle → check → stop at the first failure (masked ⇒ skip/stop per `--masks`).
- **Trial (system)**: as today, with `model.*` replaced by driver needs; `holdTime` from config; no `idleSnapshot`, `drain`, `waitingForCaller`; service actions address `OpenCall.id`.
- **Failures and identities** (`FailureOrigin.operator`): `assert:{name}`; mismatch with `expected/observed` → `assert:{name}@{first diff path}` (diff engine = today's `reply_diff::diff_values`, renamed `assert_diff.rs`; `pattern` uses the partial diff); `error:{phase}`; `known-bug:{name}` (masked); system built-ins unchanged (`no-quiet`, `timer-storm`, `unhooked-*`, `node:*`, `pending-act:*`, `unknown-route`). Shrinking targets these as today.
- **Kept unchanged**: `tape.rs`, `shrink/`, `schedule/`, `services/`, `system/{config,fabric,label,message,run}.rs`, token format.
- **Deleted**: `model.rs` (except the `Choice`/route helpers moved into `test.rs`), `explore.rs`, `liveness/`, `sample.rs` (sampler; weighting helpers move into `tape_walk.rs` if needed), `remote/` (except `gen.rs`), `pools.rs`, `stepping.rs`, `round.rs` (linearizability), `temporal/`, `campaign/`, `guided/calls.rs` (call prediction), `guided/prefix.rs` (start prefixes), idle rules (`adapter.rs` `IdleRule`, `RequestLog`), coverage, novelty, subsets, drain, `waitingForCaller`, `canonicalize`, `Expect`, `ExpectedCall`.

## The runner and CLI

- `tear-run`: `LinkHost` drives the new single-host needs over `ProcessLink`/`SocketLink` (no `M: Model` generics); native stand-ins stay and report open calls; `system/` gains the driver process. Delete `remote.rs`, `stepping/` (registry, HTTP, rpc, `cli_ops`, `cli_campaign`; keep only what `tear test` needs, moved into `tear-run::test`), `campaign.rs`, `identity.rs` if only campaigns use it.
- `tear test`: files (`*.tear.ts`, `*.system.ts`, `*.tear.tsx`), Rust crates (`Cargo.toml` or a crate dir), `--host '<cmd>'`; flags kept: `--runs --seed --seeds --max-steps --weight --schedule --rounds --masks --keep-going --quiet-runs --no-shrink --max-trials --max-stalls --plant-bug --bug-name --fixed --replay --shrink --twice --host-stderr --no-build --record --jobs --listen --conditions`. Deleted: `--manifest --bin --novelty --subsets --start --campaign --progress --base`.
- Deleted commands: the whole `tear mbt` group (`list`, `explore`, `sample`, `serve`, `campaign`). `tear init --kind mbt` is replaced by `--kind test` (TS `*.tear.ts` scaffold) and the Rust/Swift host scaffolds gain the `Test` trait.
- `tear view` (static) unchanged except the pure-model mode and the badge; `recording.rs` writes `state` instead of `modelState`/`expectReply`/expected snapshots.
- `tear view --explore`: `ActiveSystem` for systems/components; new `ActiveTest` for single-host tests (prefix replay on a warm host, like `SystemStepper`: a `TestStepper` in `guided/`); `PureModelDriver` deleted.
- `tear export` / `tear pin`: replay through the test; generated regression tests open the test with `@tear/host/dst` `openHost(test)` (the test object is host-shaped) and run the recorded actions, so assertions inside `act`/`check` fail on the bug.
- `web/visualizer/hybrid` and `crates/tear-cli`'s `mbt_*` modules are deleted.

## TypeScript packages

- `@tear/mbt`: `test`, `system`, `component`, `choice`, `generated`, `g`, `expect`, `assert`, `fail`, `knownBug`, `reply` (service parts), types. `cli.ts` roles: `describe <file>` (tests and system/component metadata), `host <file> <id>`, `driver <file>`, `system-host <file> <host>`. Delete `model.ts` (pure parts), `host.ts`, `serve-model.ts`, `split.ts` (move `formatError` out), the model slice of `ast-split.ts`, `explore.ts`, `liveness.ts`, `extend.ts`, temporal builders (`sel`/`check`/`prop`), expectation builders, escape-watch, `mbt/spec/`.
- `@tear/host`: `serveOn` serves a `test()` object (describe/open/choices/act/check/turn/settle/close); protocol v3; `due` removed; `dst` `openHost` takes the test object.

## Examples

Converted: `two-host-race`, `two-host-race-effect`, `browser-chat`, `node-http-race`, `ws-race`, `shell-runner`, `seat-booking`, `component-app`, `query-cache-ts`, `rare-path-ts` (without `split/`, `fixtures/leaky.tear.ts`, `receipts.tear.ts`), `replica-push-ts`, `retry-backoff` (TS + Rust), `fiber-race` (TS + Rust), `ledger` (TS + Rust + Swift), `llm-chat` (Rust), `counter` (Rust), `git-index` (Rust), `stream-race` (Rust, rounds). Deleted: `embedded`, `rare-path` (Rust), `editor`, `ticket-flow`, and the model-only variants (`counter-masked`, `stream-race-torn`, `ticket-flow-buggy`). `cloudflare-probes` is untouched (adapter conformance, no tear test).

## Docs

Book: rewrite `start/*`, `mbt/overview`, a new `mbt/writing-tests` (replacing `writing-a-model`, `typescript-models`, `extending`, `when-model-and-product-disagree`), `mbt/systems`, `mbt/components`, `mbt/hosts`, `mbt/external-services`, `mbt/concurrency` (rounds without linearizability), `mbt/failures`, `mbt/guided-runs` (→ runs, shrinking, replay), `mbt/visualizer` (→ `tear view`), `reference/cli`, `reference/host-protocol` (v3), `reference/rust-api` (tear-host `Test`), `reference/glossary`, `guides/*`. Delete `mbt/exploring`, `mbt/idle-rules-and-temporal`, `mbt/campaigns`, `reference/model-protocol`, `reference/stepping-api`. Update `check-docs.sh` steps. Repo docs: README, PRINCIPLES (layer 1 rewritten: tests drive the real app; no shadow model required, optional state allowed), AGENTS, `docs/architecture/overview.md`; delete `docs/architecture/model-protocol.md`.

## Implementation phases

1. **Protocol v3** (Rust `tear-protocol` + TS `protocol.ts` + Swift `Protocol.swift` + wire byte tests).
2. **Engine** (`tear-mbt-core`): deletions, `test.rs`, single-host trial, system trial with driver needs, identities, `TestStepper`; unit tests with in-memory fake hosts answering needs.
3. **TS packages** (`@tear/mbt` `test/system/component`, assertions, `cli.ts` roles, `@tear/host` `serveOn` for tests, `dst`). Can run in parallel with 2 once 1 lands.
4. **Runner + CLI** (`tear-run` LinkHost/driver/native stand-ins, `tear test`, deletions of `tear mbt`, `init`, recording, viewer, explore, export, pin).
5. **Rust/Swift host helpers** (`tear-host` `Test`, `TearHost` `TearTest`).
6. **Examples** (one agent per example).
7. **Docs** (book pages split across agents; repo docs).
8. **Final review** (Carbon high) and fixes until every "done when" item holds.

## Final decisions (override everything above)

1. **Rounds.** Tests get an optional `round` hook.
   - TS `test()`: `round?(app, actions, ctx)`; the default starts `act(app, a, ctx)` for every action in the same tick (`Promise.all`) with `ctx.inRound === true`. Authors assert exact replies only when `!ctx.inRound` and rely on `check` for round races.
   - Rust `Test`: `fn round(&self, app: &mut Self::App, actions: Vec<Self::Action>, ctx: &mut Ctx<Self::State>) -> Result<Vec<Self::Reply>, Failure>`, default = sequential `act` in order; helper `tear_host::parallel_round(app, actions, f)` (scoped threads, `App: Sync`). `stream-race` implements `round` itself.
   - Swift `TearTest`: `round` with the same default.
   - The engine draws a round from one `choices` list (keep today's `sched_tape` layout) and never mixes service-routed choices into a round.
2. **System `after`.** `after?(w, action, step)` runs after global settle + observe on every step, with `step = { pending: boolean, reply: unknown, completed: { step: number, action, route, reply }[] }` (`completed` = earlier pending acts that finished during this step). Wire: `DriverAfter { world, action, route, outcome: "replied"|"pending"|"none", reply?, completed }`.
3. **Single-host services.** `test()` gets `after?(app, action, ctx)`, called for service-routed actions (the engine sends `serviceAction` on the `check` that follows the service step); Rust/Swift likewise. `NativeServices`: wait (bounded 500 ms) for in-flight readers before snapshotting `OpenCall[]`; prune connections whose peer closed (nonblocking peek); track `started` (first send).
4. **Export / pin.** `@tear/host/dst` `openHost(test)` builds `ctx` (state, events, calls), passes it to `open/act/round/after`, and runs `check` at quiet after open and every step. `openSystem`/`openComponent` load the system's `test` in-process (driver role; for `.tear.tsx` the AST host entry) and run `state/after/check` around every step. `export_system.rs` drops all `Expect` rendering. Single-host replay records executed service steps (service, method, path, call, part) so `export_cmd.rs` still emits stand-ins.
5. **`observe` returns a bare snapshot** everywhere (TS single-host, `dst`, Rust, Swift); events come from `ctx.emit`.
6. **Components.** One shape only: `export default component({ host, services?, horizonMs?, holdTime?, test })` + `export function mount(root, ctx)`. The driver, `system-host` and `openComponent` load the AST-sliced host entry (no CSS/DOM). The 3-export legacy convention is deleted.
7. **`knownBug(name)`.** Thrown anywhere (open/choices/act/after/check): under `--masks skip` (default) or `stop`, the trial ends cleanly and counts `masked[name]`; under `--masks run` it fails with identity `known-bug:{name}` (shrinkable). No choice-level masks. Keep one `knownBug` export in `examples/rare-path-ts`.
8. **Protocol v3 failures and state.** One encoding for every op (host and driver: open, choices, act, round, after, check): `ok:false, error:{ kind:"assert", message, stack?, failure: FailureWire }`, `FailureWire = { name?, message, expected?, observed?, pattern?, knownBug?: true }`. On pass `after`/`check` reply plain `ok:true`. Every reply may carry `state` (ok or not). `describe` is allowed before `open` and needs no `node`/`nowNs`; single-host `choices`/`check` carry `nowNs`. `OpenCall.body`: `null` if empty; parsed JSON if content-type contains `json` and it parses; UTF-8 string if valid; else `{ bytes: base64 }`.
9. **Determinism of `choices`/`check`.** Run inside the same read-only observation guard as `observe` (virtual time reads the trial clock; scheduling work or messages fails with `settle-did-work`). `choices` is synchronous. `quiet` receives ctx: TS `quiet?(app, ctx)`, Rust/Swift likewise.
10. **Events.** `ctx.events` (events emitted during the current step) and `world.events`; Rust/Swift `ctx.emit(name, data)`. Delete `examples/ledger/campaigns/` and `tests/campaign.rs`.
11. **Identities.** `name` defaults to the action tag (act/after/round) or the phase (`open`, `check`, `choices`). Operator: `assert:{name}`; with a diff `assert:{name}@{path}` (no `@` when the path is empty) plus `:variant:{observed}` when the diff is a variant change. `.toBeOneOf` is cut.
12. **Cut further.** `holdTime` is TS sugar for `horizonMs: 0` (engine `hold_time`/`boot_hold_time` deleted). Delete `tear-run/src/live.rs`, `InFlightReplies`/`NativeInFlight`, `tear-run/src/identity.rs` + `HostLink::identity`, and `tear-mbt-core/src/adapter.rs` (keep the error type in `run.rs`). Delete the `liveness` feature and unused `sha2` deps. Engines must stay wasm32-clean (no `Instant`, no OS I/O).
13. **CLI targets.** Rust crate discovery keys on `tear-host` (freshness watches `crates/tear-host/src`, `crates/tear-protocol/src`); example host bins merge into each crate's `src/main.rs`. Positionals that exist on disk or end in `.ts/.tsx/.jsx`/`Cargo.toml` are targets, anything else filters test ids.
14. **Book.** Update `web/book/astro.config.mjs`; `bun run --cwd web/book links` and `build` join Done-When #5.

## Task waves (final)

- **Wave 1, protocol v3:** T1.1 Rust `crates/tear-protocol`; T1.2 TS `hosts/typescript/src/system/protocol.ts` (+ its tests); T1.3 Swift `hosts/swift/Sources/TearHost/Protocol.swift`.
- **Wave 2 (parallel, disjoint):** T2.1 engine `crates/tear-mbt-core/src` (+ `Cargo.toml`); T2.2 engine tests `crates/tear-mbt-core/tests` (after T2.1); T2.3 `crates/tear-host`; T2.4 Swift `hosts/swift` (except Protocol.swift); T2.5 `hosts/typescript` (`index.ts`, `dst/*`, tests); T2.6 `mbt/typescript` + delete `mbt/spec` + root `package.json`.
- **Wave 3:** T3.1 `crates/tear-run` (impl + tests).
- **Wave 4 (tear-cli, disjoint files):** T4.1 test/system/init/mbt removal; T4.2 recording + viewer + delete hybrid; T4.3 explore; T4.4 export/pin; T4.5 CLI integration tests; T4.6 system fixtures + `system_runner.rs`.
- **Wave 5 (parallel):** T5.0 delete dropped examples; one task per kept example; T5.19 npm + DST runners.
- **Wave 6 (parallel):** repo docs; book start; book mbt part 1; book mbt part 2; guides; reference; checker + links + build.
- **Wave 7:** all Done-When gates; Carbon high final review; fix until clean.

## Appendix A: TypeScript contract between `@tear/host` and `@tear/mbt` (binding for Wave 2)

`@tear/host` (hosts/typescript/src/test.ts, exported from `@tear/host` and re-exported by `@tear/mbt`) owns the runtime shape and serving:

```ts
export interface Ctx<S = undefined> {
  state: S;                       // from test.state() at open (undefined when absent)
  readonly step: number;          // 0 at open, then 1, 2, ...
  readonly seed: bigint;
  readonly bug?: string;
  readonly services: Readonly<Record<string, string>>; // stand-in base URLs
  readonly calls: readonly OpenCall[];                 // open stand-in calls (protocol OpenCall)
  readonly events: readonly HostEvent[];               // emitted during the current step
  readonly inRound: boolean;
  readonly dataDir: string; readonly sharedDir?: string; readonly recordDir?: string;
  readonly clock?: VirtualHostClock;
  emit(name: string, data?: unknown): void;
}
export type Choice<A> = { weight?: number; action: A } | { weight?: number; name: string; gen: Gen<A> };
export interface Test<App = unknown, A = unknown, S = undefined, R = unknown> {
  readonly kind: "tear-test";
  id: string; description?: string; maxSteps?: number; bug?: string; services?: string[]; rounds?: number;
  clock?: "virtual";
  state?(): S;
  open(ctx: Ctx<S>): App | Promise<App>;
  choices(app: App, ctx: Ctx<S>): Choice<A>[];                       // synchronous, read-only
  act(app: App, action: A, ctx: Ctx<S>): R | Promise<R>;
  round?(app: App, actions: A[], ctx: Ctx<S>): R[] | Promise<R[]>;
  after?(app: App, action: A, ctx: Ctx<S>): void | Promise<void>;     // service-routed actions
  check?(app: App, ctx: Ctx<S>): void | Promise<void>;
  observe?(app: App): unknown;                                         // bare snapshot
  quiet?(app: App, ctx: Ctx<S>): void | Promise<void>;
  scheduler?(app: App): HostScheduler | undefined;
  close?(app: App): void | Promise<void>;
}
export class TestFailure extends Error { readonly failure: FailureWire }
export function expect<T>(actual: T, name?: string): { toEqual(expected: T): void; toMatch(pattern: DeepPartial<T>): void };
export function assert(cond: unknown, name: string, message?: string): asserts cond;
export function fail(name: string, message?: string): never;
export function knownBug(name: string): never;
export async function serveTests(tests: readonly Test[]): Promise<void>;          // over TEAR_CHANNEL_FDS, protocol v3
export async function serveTestsOn(tests: readonly Test[], lines: AsyncIterable<string>, write: (frame: string) => void): Promise<void>;
```

`Gen<A>`, `g.*`, `choice(action, weight?)`, `generated(name, gen, { weight? })` move into `@tear/host` too (`hosts/typescript/src/gen.ts`, moved from `mbt/typescript/src/gen.ts`; `generated` has no representatives) so a host package needs nothing else. The old `Host`/`serve`/`serveOn` single-node API (`open`/`act`/`observe` without choices) is deleted: every single-host process serves tests.

`@tear/mbt` owns authoring and declarations: `test(spec) => Test` (validates: id non-empty, `clock:"virtual"` not with `scheduler`, rounds ≥ 0; sets `kind`), `system({ hosts, links, services?, horizonMs?, holdTime?, epochNs?, test: SystemTest })`, `component({ host, node?, services?, horizonMs?, holdTime?, epochNs?, test: SystemTest })`, `reply.*` builders, and re-exports everything above. `SystemTest<S, A> = { id, description?, maxSteps?, bug?, state?(): S; choices(w: World<S>): Choice<A>[]; after?(w: World<S>, action: A, step: { pending: boolean; reply: unknown; completed: { step: number; action: A; route: string; reply: unknown }[] }): void; check?(w: World<S>): void }`, `World<S> = { state: S; step: number; snapshots: Record<string, unknown>; calls: OpenCall[]; events: SystemEvent[]; nowNs: bigint; bug?: string }`. The driver server (`serveDriver(system)`) lives in `mbt/typescript/src/driver.ts` and speaks the protocol v3 driver ops via `@tear/host/system` codecs.

## Appendix B: engine needs (binding for Wave 2/3)

Single-host (`tear_mbt_core::run`): `Need::{Describe, Open{test, seed, bug, services}, Choices{now_ns, calls}, Act{action}, Round{actions}, ServiceStep{call, part}, Turn, Settle, Check{now_ns, calls, service_action}, Close}` answered by `Reply` variants carrying the protocol v3 results (choices, act result or `FailureWire`, check failures, `state`, events, snapshot, open calls). Systems keep `SystemNeed` and add `DriverOpen{seed, bug}`, `DriverChoices{world}`, `DriverAfter{world, action, route, outcome, reply, completed}`, `DriverCheck{world}`, `DriverClose`. All payloads are `serde_json::Value` / protocol v3 types from `tear-protocol`.
