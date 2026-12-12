# @tear/host

The TypeScript helper for tear's host protocol ([the host protocol](../../web/book/src/content/docs/reference/host-protocol.mdx)). It belongs to **model-based testing**, separate from the property-testing package (`@anomaly/tear/pbt`). A host process drives a real TypeScript or JavaScript product for a test (essentially always written with `@tear/mbt`) over JSON lines on the channel tear gives it (`TEAR_CHANNEL_FDS`).

## Minimal hosts and a test

A local host starts and drives one real app in the test's own process:

```ts
import { host } from "@tear/host";

type Action = { Deposit: { n: number } } | { Withdraw: { n: number } };
type App = { balance: number };

export const ledgerHost = host<App, Action, { ok: boolean; balance: number }, { balance: number }>({
  open: () => ({ balance: 0 }),
  act(app, action) {
    if ("Deposit" in action) {
      app.balance += action.Deposit.n;
      return { ok: true, balance: app.balance };
    }
    if (action.Withdraw.n > app.balance) return { ok: false, balance: app.balance };
    app.balance -= action.Withdraw.n;
    return { ok: true, balance: app.balance };
  },
  observe: (app) => ({ balance: app.balance }),
  close: () => {},
});
```

A test (written with `@tear/mbt`) composes hosts and adds the logic: the choices for the next
step, how an action is carried out (`act`), what to do with each host reply (`reply`), and the
invariants at quiet (`check`):

```ts
import { assert, choice, expect, test } from "@tear/mbt";
import { serveTests } from "@tear/host";
import { ledgerHost } from "./ledger-host.ts";

type Action = { ledger: { Deposit: { n: number } } | { Withdraw: { n: number } } };

export default test<Action, { balance: number }>({
  id: "ledger",
  hosts: { ledger: ledgerHost },
  state: () => ({ balance: 0 }),
  choices: (w) => [
    choice({ ledger: { Deposit: { n: 5 } } }),
    choice({ ledger: { Withdraw: { n: 3 } } }),
    ...(w.state.balance >= 1 ? [choice({ ledger: { Withdraw: { n: 1 } } })] : []),
  ],
  act(w, action) {
    w.hosts.ledger.send(action.ledger);
  },
  reply(w, sent, reply) {
    const r = reply as { ok: boolean; balance: number };
    if ("Deposit" in sent.action || r.ok) w.state.balance = r.balance;
    expect(r, "reply").toMatch({ balance: w.state.balance });
  },
  check(w) {
    assert(w.apps.ledger.balance === w.state.balance, "balance-agrees");
  },
});

await serveTests([ledger]);
```

`host()` takes `open` (the real app for one trial; one process serves every trial of a run),
`act` (one action, returning its reply), `observe` (a bare snapshot at quiet for recordings),
`settle` (await work tear can't see), `scheduler`, `close`, `clock: "virtual"`, `round` and
`maxTrials`. Its `ctx` carries the seed, planted bug, service URLs and dirs. The test's world
`w` has `state`, `step`, `seed`, `bug`, `nowNs`, `snapshots`, `apps`, `calls`, `events`,
`hosts.<name>.send(action)`, `services.<name>.reply(call, part)`, `env.*` and
`emit(name, data)`. State changes only in `act` and `reply`; `check` is read-only.

Assertions throw a `TestFailure` the host sends structured: `expect(actual, name)` with
`.toEqual` and `.toMatch` (deep partial; the name is required), `assert(cond, name, message?)`,
`fail(name, message?)` and `knownBug(name, { issue? })`.

The host library settles between steps: with a `scheduler` (below), until no task can run, no
timer is due and no I/O is open; without one, once the step's sends have replied. Then it
observes every host and runs `check`.

A test with `concurrency: 2` or more accepts concurrent steps: the engine sends its acts back
to back, and the default starts every host's acts in one tick. Provide `round(app, actions, ctx)`
on a host to decide its interleaving yourself. A test without `concurrency` refuses a step of
more than one act with a protocol error.

## Deterministic Effect code: `@tear/host/effect`

For a product written with [Effect](https://effect.website) 4.x, `@tear/host/effect` gives the host a seeded, replayable runtime instead of Effect's default scheduler and clock:

- a scheduler that runs ready fibers in the order a picker chooses, `"uniform"` or PCT (`{ kind: "pct", depth }`), with Effect's ops-before-yield lowered (16 by default) so fibers interleave often;
- a virtual `Clock` / `TestClock` driven by a timeline, so `Effect.sleep` takes no real time;
- optionally, seeded `Date.now()`, `crypto.getRandomValues()` and `crypto.randomUUID()` (`seedWallClockAndCrypto: true`), and `inMemoryFetch(handler)` in place of `fetch`.

```ts
import { Effect } from "effect";
import { SplitMix64, effectRuntime } from "@tear/host/effect";

const rt = effectRuntime({ strategy: { kind: "pct", depth: 3 } });
rt.attachTrial({ trialSeed: 42n });                // per run: resets state, returns the timeline
const done = rt.runEffect(Effect.succeed("work")); // or rt.spawnAction(callId, label, () => effect)
const picker = rt.schedController().createExplorationStepPicker(new SplitMix64(42n));
await rt.settleStep(picker);                       // run ready fibers in the picker's order
await rt.drain(10_000_000_000n);                   // finish everything due within 10 s of virtual time
console.log(await done, picker.rawPicks);          // replay with createReplayStepPicker(rawPicks)
rt.teardown();                                     // restores Date.now, crypto and fetch
```

The picks a run made (`picker.rawPicks`) replay the same interleaving with `createReplayStepPicker(picks)`. Record scheduler and clock entries on your own timeline by passing `attachTrial({ history })` any object with `nowNs` and `append(entry, { tNs })`; by default a `VirtualTimeline` collects them. `effect` is an optional peer dependency: install it only if you use this entry point.

## Letting tear schedule your tasks

A test whose `scheduler(app)` returns a `HostScheduler` lets tear choose how the app's tasks interleave. The library starts the scheduler on each step's schedule (a seeded `random` or `pct` strategy, or recorded decisions to replay), sends the decisions made in each request with its reply (`decisions.runtime`, on every `act` and `turn` reply, errors included), settles it on `turn` before `settle` observes, and tears it down at `close`. `EffectHostScheduler` is one for Effect programs; for a runtime of your own, implement `HostScheduler` around `StepScheduler` (`@tear/host/schedule`):

```ts
import { EffectHostScheduler, labelTask } from "@tear/host/effect";

const wallet: Test<{ wallet: Wallet; sched: EffectHostScheduler }, Action> = {
  kind: "tear-test",
  id: "wallet",
  open: () => ({ wallet: new Wallet(), sched: new EffectHostScheduler() }),
  choices: () => [],
  act: (app, a) =>
    app.sched.run(
      Effect.all([labelTask("charge", charge(app, a)), labelTask("cashback", cashback(app, a))], { concurrency: "unbounded" }),
    ),
  observe: (app) => ({ balance: app.wallet.balance }),
  scheduler: (app) => app.sched,
};
```

Label tasks with `labelTask` (or `Effect.withSpan`): saved schedules address tasks by label. Wrap effects that wait on the outside world in `sched.io(effect, key)` so the scheduler waits for them (up to `ioDeadlineMs`, default 2000) instead of reporting the step stuck; with nothing to wait for, it moves the virtual clock to the next timer. `examples/fiber-race` is a complete host; the book's Hosts chapter covers the protocol and strategies.

## Stdout protection

The protocol has its own channel: `serveTests` reads requests from and writes frames to the descriptors in `TEAR_CHANNEL_FDS`, so nothing the app writes to stdout (`console.*`, `Bun.stdout`, `fs.writeSync(1)`, a log while modules load, a child process) can reach it, and `serveTests` doesn't patch `console` or `process.stdout`. tear keeps the app's stdout and stderr as the trial's log. With `TEAR_SOCKET` set, it dials tear's socket instead, carrying the run's `TEAR_SOCKET_TOKEN` in its hello; with neither, it serves on stdin and stdout for driving a host by hand.

## A virtual clock: `clock: "virtual"`

With `clock: "virtual"`, the host runs each trial on the `builtins()` runtime: the app's timers, `Date`, `performance.now()` and randomness are the trial's (seeded, starting at `open`'s `nowNs`), and every request is drained to quiet (microtasks, 0 ms timers, `setImmediate`, `MessageChannel`, local I/O). Future timers wait for the test to move the clock with an `env.advance` action; the host's own code can also use `ctx.clock` (`advanceMs`, `advanceToNextTimer`, `runAllTimers`, `pendingTimers`), each firing at its own due time. A timer that throws rejects the move there. A request still waiting once the app is quiet gets `VIRTUAL_WAIT_MS` (2 s) for real I/O, then fails as `no-quiet`; `choices`, `check` and `observe` that wait fail at once. Every reply carries the trial's clock (`nowNs`), so tear's deadlines see the time the host moved. Traffic other than `fetch` fails as `unhooked-traffic` (use a `*.system.ts` system to stand services in). Not with `scheduler`; the globals are restored at `close`.

## Systems (in progress): `@tear/host/system` and `@tear/host/preload`

For deterministic multi-node systems (`docs/plans/done/deterministic-systems.md`), a host process is a
**platform adapter** (entry points, nodes, all I/O) plus a **runtime adapter** (clock,
randomness, task order). `@tear/host/system` has:

- the system protocol (version 4) types and strict codecs: `describe` (a system host lists no
  tests of its own), `open`, `act` (a `result`, or `pending` with a later `done`), `turn`
  (`deliver` a message or `timers`), observe-only `settle`, `evict` and `close`, with failure
  replies that still carry `out`, `events`, `decisions`, `nodes` and timers, and the driver
  protocol (`choices`, `act`, `reply`, `check`) run by the test's own process. A single-host
  `act` reply carries `commands` (service replies and environment changes) for tear to perform.
  u64 fields are decimal strings, read as `bigint`;
- the `PlatformAdapter` / `RuntimeAdapter` contract and `VirtualClock` (Unix-epoch
  nanoseconds from `2026-01-01T00:00:00Z`);
- `SystemHostDispatcher` and `serveSystem(platform, runtime)`, which keep the node list
  (static and dynamic, evicted or live) and reply only when
  `platform.quiet(node) && runtime.quiet(node).idle`;
- the Effect layer surface as types (`TearEffectLayers`, `EffectHostContext`).

Per `act` or `turn`, the dispatcher calls `runtime.begin(node, schedule)` once (every
`runtime.run` in the request shares its schedule cursor) and drains both streams'
`ScheduleLog`s into the reply. A platform may keep timers of its own (`nextTimerNs`, such as
storage alarms that survive `evict`). In `EffectHostScheduler`, wrap local OS work in
`localIo` (awaited at choice points) and waits on peers or other fibers in `io` (never awaited
there).

Hosts on patched runtimes start with `bun --preload @tear/host/preload`: it saves the raw
primitives before any app module loads, and `registerPreloadHook` / `importApp` install the
adapters' patches before the app is imported. `EffectHostScheduler` takes `autoAdvance: false`
under a system (tear owns the clock; `catchUp(nowNs)` fires what's due), and its runtime takes
`absoluteNs: true` so its clock reads tear's `T` as is.
