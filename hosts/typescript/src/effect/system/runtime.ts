/**
 * The `effect()` runtime adapter (plan §14.1, §14.3): one {@link EffectHostScheduler} per node, on
 * tear's clock `T`, deciding fiber order with each request's runtime schedule.
 *
 * - **Pure `effect()`** (the default): nothing is patched. The node's Effect code gets tear's
 *   `Scheduler`, `Clock`, `Random`, `SecureRandom`, `WebCrypto` and `Tracer` as context
 *   (`tear.runtime`), and the globals are only **watched**: a direct call during a run fails the
 *   request as `unhooked-time` or `unhooked-traffic`, naming the call site.
 * - **`effect({ patchBuiltins: true })`** (a mixed host): the same layers, and the globals go to the
 *   same clock, seed and switch: `setTimeout` is an `Effect.sleep` on the node's scheduler (so it
 *   counts in `nextTimerNs` and fires on tear's `T`), `Date` reads `T`, `fetch` is the node's
 *   switch `fetch`.
 */
import * as Context from "effect/Context";
import * as Clock from "effect/Clock";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import type * as Fiber from "effect/Fiber";
import * as Random from "effect/Random";
import * as Scheduler from "effect/Scheduler";
import * as Tracer from "effect/Tracer";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as WebCrypto from "effect/crypto/WebCrypto";
import type { Ran, RuntimeAdapter, RuntimeQuiet, VirtualClock } from "../../system/contract.ts";
import { SystemFailure } from "../../system/contract.ts";
import type { EffectRuntimeAdapterOptions, TearRuntimeServices } from "../../system/effect-surface.ts";
import { tearRuntimeLayer } from "../../system/effect-layers.ts";
import type { Schedule, ScheduleLog } from "../../system/protocol.ts";
import { raw, rawMacrotask } from "../../system/raw.ts";
import { tearShm } from "../../system/tear-shm.ts";
import { EffectHostScheduler } from "../host-scheduler.ts";
import { clearStateForHandler, clearStateForOwner, installHooks, uninstallHooks, uuidV4From } from "../../system/hooks.ts";
import {
  type Escape,
  type GlobalsHandler,
  type VirtualTimerHandle,
  describeEscape,
  fallbackHandler,
  setFallbackHandler,
  withHandler,
} from "./escape-watch.ts";
import { acquireHashCaches, releaseHashCaches, seedHashes } from "./hash.ts";
import { SEED_TAGS, SeededBytes, nodeSeed, seededRandom, seededSecureRandom, seededTracer, seededWebCrypto } from "./seeded.ts";

/** One node's runtime in the current trial. */
export interface EffectRuntimeNode {
  readonly node: string;
  /** The node's seed: `(trialSeed, node)`. */
  readonly seed: bigint;
  /** `T` when the node's runtime started (monotonic time and `performance.now` count from it). */
  readonly startNs: bigint;
  readonly scheduler: EffectHostScheduler;
  readonly services: TearRuntimeServices;
  /** `tear.runtime` as a context: what every fiber of the node runs with. */
  readonly context: Context.Context<SecureRandom.SecureRandom>;
  /** Escapes the watch caught since the last check. */
  readonly escapes: Escape[];
  /** Errors thrown by plain callbacks (patched timers) since the last check. */
  readonly errors: unknown[];
}

/** An unref'd patched timer: no sleep on the scheduler; it fires when a request passes its due time. */
interface DormantTimer {
  dueNs: bigint;
  readonly periodNs: bigint | null;
  readonly callback: () => void;
  readonly handle: VirtualTimer;
}

interface NodeState extends EffectRuntimeNode {
  readonly handler: GlobalsHandler;
  /** Unref'd patched timers (mixed mode), by registration order. */
  readonly dormant: DormantTimer[];
  /** Timers that fired and were not cleared since: `refresh()` starts them again. A purge forgets them. */
  spent: WeakSet<VirtualTimerHandle>;
  /** The patched timer whose callback is running: a one-shot has left `timers`, but can still be cleared by id. */
  firing: VirtualTimer | null;
  /** Patched timers by numeric id, so `clearTimeout(+handle)` works. */
  readonly timers: Map<number, VirtualTimer>;
  /** While a dormant timer fires: its due time, which is what the node reads as now. */
  cursorNs: bigint | null;
  /** Local OS I/O the node's plain code has in flight (mixed mode): drained before quiet. */
  readonly local: Set<Promise<unknown>>;
  fetch: typeof globalThis.fetch | null;
  drainedDecisions: number;
  drainedForced: number;
  authorizedRandDraws: bigint;
  authorizedRealtimeClockReads: bigint;
}

interface VirtualTimer extends VirtualTimerHandle {
  fiber: Fiber.Fiber<unknown, unknown> | null;
  /** When it fires next (Unix-epoch ns). */
  dueNs: bigint;
}

function isPromiseLike(v: unknown): v is PromiseLike<unknown> {
  return typeof v === "object" && v !== null && typeof (v as { then?: unknown }).then === "function";
}

/** The `effect()` runtime adapter. One instance serves every node of the host. */
export class EffectRuntimeAdapter implements RuntimeAdapter {
  readonly kind = "effect" as const;
  readonly patchBuiltins: boolean;
  readonly maxOpsBeforeYield: number;
  /** Passed to each node's scheduler (its default when unset). */
  private readonly ioDeadlineMs: number | undefined;
  private clock: VirtualClock | null = null;
  private trialSeed = 0n;
  private readonly nodes = new Map<string, NodeState>();
  /** Patched timers' numeric ids; never reset, so an id an app kept from an earlier trial names nothing. */
  private timerIds = 1;
  /** Whether this adapter holds the global hooks (from `install` until `uninstall`). */
  private holding = false;

  constructor(opts: EffectRuntimeAdapterOptions = {}) {
    this.patchBuiltins = opts.patchBuiltins === true;
    this.maxOpsBeforeYield = Math.max(1, opts.maxOpsBeforeYield ?? 16);
    this.ioDeadlineMs = opts.ioDeadlineMs;
  }

  /**
   * Starts a trial: drops every node's fibers and sleeps (no finalizers) and takes a hold on the
   * global hooks (installing them if no runtime holds them).
   */
  install(seed: bigint, clock: VirtualClock): void {
    this.dropNodes();
    this.trialSeed = seed;
    this.clock = clock;
    if (!this.holding) {
      acquireHashCaches();
      try {
        installHooks(this);
      } catch (error) {
        releaseHashCaches();
        throw error;
      }
      this.holding = true;
    }
  }

  /**
   * Ends the adapter's trial: drops every node (no finalizers), clears its fallback handler, and
   * releases its hold on the hooks; the last runtime to release them restores every global.
   */
  uninstall(): void {
    this.dropNodes();
    this.clock = null;
    if (this.holding) {
      this.holding = false;
      releaseHashCaches();
      uninstallHooks(this);
    }
  }

  private dropNodes(): void {
    clearStateForOwner(this);
    const fallback = fallbackHandler();
    for (const n of this.nodes.values()) {
      n.scheduler.purge();
      if (fallback === n.handler) setFallbackHandler(null);
    }
    this.nodes.clear();
  }

  /** tear's clock for this trial. */
  get virtualClock(): VirtualClock {
    if (this.clock === null) throw new SystemFailure("not-open", "the effect() runtime isn't installed: open a trial first");
    return this.clock;
  }

  /**
   * The node's runtime, created at the clock's now on first use in a trial (a platform calls this
   * from `open` for its static nodes, and when it creates a dynamic node).
   */
  attach(node: string): EffectRuntimeNode {
    return this.state(node);
  }

  /** Whether the node has a runtime in this trial. */
  has(node: string): boolean {
    return this.nodes.has(node);
  }

  /** Routes the node's patched `fetch` (mixed mode) to its platform's switch `fetch`. */
  bindFetch(node: string, fetch: typeof globalThis.fetch): void {
    this.state(node).fetch = fetch;
  }

  begin(node: string, schedule: Schedule | undefined): void {
    const n = this.state(node);
    n.scheduler.begin(schedule);
    n.drainedDecisions = 0;
    n.drainedForced = 0;
  }

  run<A>(node: string, invoke: () => A | Promise<A>, nowNs: bigint): Promise<Ran<A>> {
    const eff = Effect.suspend(() => {
      const v = invoke();
      return isPromiseLike(v) ? Effect.promise(() => Promise.resolve(v as Promise<A>)) : Effect.succeed(v as A);
    });
    return this.runEffect(node, eff, nowNs);
  }

  /**
   * Runs `effect` on the node's scheduler with `tear.runtime` as its context, after catching up
   * to `nowNs` (due sleeps fire), until the node is quiet. Resolves with the value, or with the
   * still-pending result (the effect waits on a peer or a later timer). Rejects on an escape, or
   * when the effect failed before the node went quiet.
   */
  runEffect<A, E>(
    node: string,
    effect: Effect.Effect<A, E, SecureRandom.SecureRandom>,
    nowNs: bigint,
    opts: { observe?: boolean } = {},
  ): Promise<Ran<A>> {
    const n = this.state(node);
    return withHandler(n.handler, async () => {
      const shm = !this.patchBuiltins ? tearShm() : null;
      const before = shm?.readWatchCounters() ?? null;
      const authBefore = n.authorizedRandDraws;
      const authClockBefore = n.authorizedRealtimeClockReads;
      const checkShmWatch = () => {
        if (shm === null || before === null || n.escapes.length > 0) return;
        const after = shm.readWatchCounters();
        const authorizedRand = n.authorizedRandDraws - authBefore;
        const authorizedClock = n.authorizedRealtimeClockReads - authClockBefore;
        if (after.realtimeClock > before.realtimeClock + authorizedClock) {
          n.escapes.push({
            kind: "unhooked-time",
            api: "native CLOCK_REALTIME (e.g. SQLite datetime('now') or native addon)",
            site: "at <native>",
          });
        } else if (after.rand > before.rand + authorizedRand) {
          n.escapes.push({
            kind: "unhooked-time",
            api: "native randomness (e.g. SQLite randomblob() or native addon)",
            site: "at <native>",
          });
        }
      };
      // An observation fires no unref'd timer tear moved time past: the next act or turn does.
      const catchRep = await n.scheduler.catchUp(nowNs, this.catchUpHooks(n, opts.observe === true));
      if (!catchRep.settled) {
        throw new SystemFailure("no-quiet", `${n.node} didn't go quiet while catching up (reason: ${catchRep.reason})`);
      }
      checkShmWatch();
      this.check(n);
      let ran: Ran<A>;
      try {
        ran = await n.scheduler.start(Effect.provideContext(effect, n.context));
      } catch (err) {
        checkShmWatch();
        this.check(n);
        throw err;
      }
      checkShmWatch();
      this.check(n);
      // Draining may finish it (it waited on local work: a file read, a WebCrypto digest).
      let settled: { ok: true; value: A } | { ok: false; error: unknown } | null = null;
      if (!ran.done) {
        ran.result.then(
          (value) => void (settled = { ok: true, value }),
          (error: unknown) => void (settled = { ok: false, error }),
        );
      }
      await this.drain(n, nowNs, opts.observe === true);
      checkShmWatch();
      this.check(n);
      const s = settled as { ok: true; value: A } | { ok: false; error: unknown } | null;
      if (s !== null) {
        if (!s.ok) throw s.error;
        return { done: true, value: s.value };
      }
      return ran;
    });
  }

  /**
   * Runs the node to quiet after its invocation finished or suspended: other fibers it woke or
   * forked (`forkDetach`), and plain continuations (a `.then()` chain of any depth, which a
   * macrotask turn on the raw primitives lets finish) and the zero-delay timers they set.
   */
  private async drain(n: NodeState, nowNs: bigint, observe = false, maxRounds = 1000): Promise<void> {
    const hooks = this.catchUpHooks(n, observe);
    for (let round = 0; ; round++) {
      await rawMacrotask();
      if (n.local.size > 0) await Promise.all([...n.local]);
      const rep = await n.scheduler.catchUp(nowNs, hooks);
      if (!rep.settled) {
        throw new SystemFailure("no-quiet", `${n.node} didn't go quiet during drain (reason: ${rep.reason})`);
      }
      this.check(n);
      if (this.quiet(n.node).idle) return;
      if (round >= maxRounds) throw new SystemFailure("no-quiet", `${n.node} didn't go quiet within ${maxRounds} drain rounds`);
    }
  }

  /**
   * Lets the node's work move without running anything new: catches up to `nowNs`, fires the
   * unref'd timers due by then, and drains the node to quiet. Unlike `run(() => undefined)` it
   * forks no fiber, so a platform polling on wall-clock time (`js()` while its start-up loads
   * modules) takes no task id per poll, and the app's task ids don't depend on how long it waited.
   */
  poll(node: string, nowNs: bigint): Promise<void> {
    const n = this.state(node);
    return withHandler(n.handler, async () => {
      const rep = await n.scheduler.catchUp(nowNs, this.catchUpHooks(n, false));
      if (!rep.settled) {
        throw new SystemFailure("no-quiet", `${n.node} didn't go quiet during poll (reason: ${rep.reason})`);
      }
      this.check(n);
      await this.drain(n, nowNs, false);
    });
  }

  /** An observation (`settle`) on a `js()` platform: unref'd timers already due stay unfired. */
  observe<A>(node: string, invoke: () => A | Promise<A>, nowNs: bigint): Promise<Ran<A>> {
    const eff = Effect.suspend(() => {
      const v = invoke();
      return isPromiseLike(v) ? Effect.promise(() => Promise.resolve(v as Promise<A>)) : Effect.succeed(v as A);
    });
    return this.runEffect(node, eff, nowNs, { observe: true });
  }

  private nextDormantNs(n: NodeState): bigint | null {
    let next: bigint | null = null;
    for (const d of n.dormant) if (next === null || d.dueNs < next) next = d.dueNs;
    return next;
  }

  private catchUpHooks(n: NodeState, observe: boolean) {
    return {
      nextDormantNs: observe ? undefined : () => this.nextDormantNs(n),
      onStepStart: (targetNs: bigint) => {
        n.cursorNs = targetNs;
      },
      fireDormantAt: observe ? undefined : (targetNs: bigint) => this.fireDormant(n, targetNs),
      onStepEnd: () => {
        n.cursorNs = null;
      },
      shouldStop: () => n.errors.length > 0 || n.escapes.length > 0,
    };
  }

  /** Fires the unref'd timers due by `nowNs`, by due time then registration order, each at its due time. */
  private fireDormant(n: NodeState, nowNs: bigint): void {
    const prevCursor = n.cursorNs;
    for (;;) {
      if (n.errors.length > 0 || n.escapes.length > 0) return;
      let next: DormantTimer | null = null;
      for (const d of n.dormant) if (d.dueNs <= nowNs && (next === null || d.dueNs < next.dueNs)) next = d;
      if (next === null) return;
      n.cursorNs = next.dueNs;
      tearShm()?.writeRealtimeNs(next.dueNs);
      if (next.periodNs === null) n.dormant.splice(n.dormant.indexOf(next), 1);
      else next.dueNs += next.periodNs;
      next.handle.dueNs = next.dueNs;
      try {
        next.callback();
      } catch (err) {
        n.errors.push(err);
      } finally {
        n.cursorNs = prevCursor;
        tearShm()?.writeRealtimeNs(prevCursor ?? nowNs);
      }
    }
  }

  /** Runs `fn` with the node's globals handler current (for platform work outside a fiber). */
  within<A>(node: string, fn: () => Promise<A>): Promise<A> {
    const n = this.state(node);
    return withHandler(n.handler, async () => {
      const out = await fn();
      this.check(n);
      return out;
    });
  }

  /** Local I/O operations the node has in flight (for tests and diagnostics). */
  pendingLocalIo(node: string): number {
    return this.nodes.get(node)?.local.size ?? 0;
  }

  quiet(node: string): RuntimeQuiet {
    const n = this.nodes.get(node);
    if (n === undefined) return { idle: true, nextTimerNs: null };
    const runnable = n.scheduler.runtime.pendingWork().runnableTasks;
    const next = n.scheduler.nextSleepDueNs();
    const now = this.clock?.nowNs() ?? n.scheduler.runtime.nowNs();
    return { idle: runnable === 0 && n.local.size === 0 && (next === null || next > now), nextTimerNs: next };
  }

  drainDecisions(node: string): ScheduleLog {
    const n = this.nodes.get(node);
    if (n === undefined) return { decisions: [], forced: 0 };
    const log = n.scheduler.log();
    const forced = log.forced ?? 0;
    const out: ScheduleLog = { decisions: log.decisions.slice(n.drainedDecisions), forced: forced - n.drainedForced };
    // Only the labels of tasks this log's decisions name.
    const ids = new Set(out.decisions.flatMap((d) => d.runnable));
    const labels = Object.entries(log.labels ?? {}).filter(([id]) => ids.has(id));
    if (labels.length > 0) out.labels = Object.fromEntries(labels);
    n.drainedDecisions = log.decisions.length;
    n.drainedForced = forced;
    return out;
  }

  /**
   * Puts the node's scheduler back on the default order with an empty log, outside any request
   * (before `observe`, so it never draws from or consumes the last request's schedule).
   */
  resetSchedule(node: string): void {
    const n = this.state(node);
    n.scheduler.begin(undefined);
    n.drainedDecisions = 0;
    n.drainedForced = 0;
  }

  /**
   * Ends the node's runtime for the trial (`close`): its fibers and sleeps are dropped without
   * finalizers, and a mixed host's plain callbacks stop going to it.
   */
  release(node: string): void {
    const n = this.nodes.get(node);
    if (n === undefined) return;
    n.scheduler.purge();
    if (fallbackHandler() === n.handler) setFallbackHandler(null);
    this.nodes.delete(node);
  }

  /**
   * Drops the node's fibers, sleeps and timers without running finalizers (an evicted node): its
   * unref'd timers never fire after it wakes, and the local I/O, escapes and errors it left don't
   * count against the node it wakes as.
   */
  purge(node: string): void {
    const n = this.nodes.get(node);
    if (n === undefined) return;
    clearStateForHandler(n.handler);
    n.scheduler.purge();
    for (const t of n.timers.values()) t.fiber = null;
    n.timers.clear();
    n.dormant.length = 0;
    n.spent = new WeakSet();
    n.local.clear();
    n.escapes.length = 0;
    n.errors.length = 0;
    n.cursorNs = null;
  }

  /** Fails the request if the node escaped (or a patched timer's callback threw). */
  private check(n: NodeState): void {
    const escape = n.escapes.shift();
    if (escape !== undefined) {
      n.escapes.length = 0;
      throw new SystemFailure(escape.kind, describeEscape(escape));
    }
    const error = n.errors.shift();
    if (error !== undefined) {
      n.errors.length = 0;
      throw error instanceof Error ? error : new Error(String(error));
    }
  }

  private state(node: string): NodeState {
    const existing = this.nodes.get(node);
    if (existing !== undefined) return existing;
    const clock = this.virtualClock;
    const startNs = clock.nowNs();
    const seed = nodeSeed(this.trialSeed, node);
    const scheduler = new EffectHostScheduler({
      seed,
      startNs,
      autoAdvance: false,
      maxOpsBeforeYield: this.maxOpsBeforeYield,
      ...(this.ioDeadlineMs === undefined ? {} : { ioDeadlineMs: this.ioDeadlineMs }),
      runtime: { absoluteNs: true, refuseAdjust: true },
    });
    const escapes: Escape[] = [];
    const local = new Set<Promise<unknown>>();
    const trackLocal = (work: Promise<unknown>) => {
      // The scheduler waits for it before every choice point, so fibers never race the disk.
      scheduler.trackLocalIo(work);
      const tracked = work.then(
        () => {},
        () => {},
      );
      local.add(tracked);
      void tracked.then(() => local.delete(tracked));
    };
    const services: TearRuntimeServices = {
      scheduler: scheduler.runtime.scheduler,
      maxOpsBeforeYield: this.maxOpsBeforeYield,
      clock: scheduler.runtime.clock,
      random: seededRandom(seed),
      secureRandom: seededSecureRandom(seed),
      webCrypto: seededWebCrypto(
        seed,
        globalThis.crypto.subtle,
        (e) => escapes.push(e),
        trackLocal,
        (delta) => {
          if (holder.n !== null) holder.n.authorizedRandDraws += delta;
        },
      ),
      tracer: seededTracer(seed),
    };
    const context = Context.make(SecureRandom.SecureRandom, services.secureRandom).pipe(
      Context.add(Scheduler.Scheduler, services.scheduler),
      Context.add(Scheduler.MaxOpsBeforeYield, services.maxOpsBeforeYield),
      Context.add(Clock.Clock, services.clock),
      Context.add(Random.Random, services.random),
      Context.add(WebCrypto.WebCrypto, services.webCrypto),
      Context.add(Tracer.Tracer, services.tracer),
    );
    const errors: unknown[] = [];
    const globals = new SeededBytes(seed, SEED_TAGS.globals);
    // The state is filled in below; the handler reads it lazily.
    const holder: { n: NodeState | null } = { n: null };
    const v7 = { ms: -1, seq: 0 };
    const owner = this;
    const handler: GlobalsHandler = this.patchBuiltins
      ? {
          mode: "patch",
          owner,
          node,
          refuseUnseeded: true,
          originNs: startNs,
          escape: (e) => escapes.push(e),
          onMicrotaskError: (err) => errors.push(err),
          nowNs: () => holder.n?.cursorNs ?? clock.nowNs(),
          random: () => globals.double(),
          fill: (bytes) => {
            globals.fill(bytes);
          },
          uuid: () => uuidV4From((b) => globals.fill(b)),
          uuidV7: (ms) => uuidV7From(globals, ms, v7),
          timer: (_kind, callback, ms, repeat) => this.setTimer(holder.n!, callback, ms, repeat),
          clear: (id) => {
            if (typeof id !== "number" || holder.n === null) return false;
            const { firing, timers } = holder.n;
            const t = firing !== null && Number(firing) === id ? firing : timers.get(id);
            if (t === undefined) return false;
            t.close();
            return true;
          },
          // Only once a platform bound its switch (`effectHost`): under `js()` the platform routes
          // `fetch` itself, and refuses it between turns.
          get fetch() {
            return holder.n?.fetch ?? undefined;
          },
          localIo: trackLocal,
        }
      : {
          mode: "watch",
          owner,
          node,
          refuseUnseeded: true,
          localIo: trackLocal,
          originNs: startNs,
          escape: (e) => escapes.push(e),
          onMicrotaskError: (err) => errors.push(err),
          authorizedRealtimeClock: (delta) => {
            if (holder.n !== null) holder.n.authorizedRealtimeClockReads += delta;
          },
          authorizedRand: (delta) => {
            if (holder.n !== null) holder.n.authorizedRandDraws += delta;
          },
          nowNs: () => clock.nowNs(),
          random: () => raw.mathRandom(),
          fill: (bytes) => {
            raw.getRandomValues(bytes);
          },
          uuid: () => raw.randomUUID(),
          uuidV7: () => {
            throw new SystemFailure("unhooked-time", "Bun.randomUUIDv7 is watched under effect()");
          },
          timer: () => {
            throw new SystemFailure("unhooked-time", "timers are watched under effect()");
          },
          clear: () => false,
        };
    seedHashes(handler, seed);
    const n: NodeState = {
      node,
      seed,
      startNs,
      scheduler,
      services,
      context,
      escapes,
      errors,
      handler,
      dormant: [],
      spent: new WeakSet(),
      firing: null,
      timers: new Map(),
      cursorNs: null,
      local,
      fetch: null,
      drainedDecisions: 0,
      drainedForced: 0,
      authorizedRandDraws: 0n,
      authorizedRealtimeClockReads: 0n,
    };
    holder.n = n;
    this.nodes.set(node, n);
    // A mixed host's plain callbacks between requests go to its first node.
    if (this.patchBuiltins && fallbackHandler() === null) setFallbackHandler(handler);
    return n;
  }

  /**
   * A patched timer: an `Effect.sleep` on the node's scheduler, then the callback. `unref()`
   * takes its sleep off the scheduler (it no longer counts toward `nextTimerNs`) and keeps it as
   * a dormant timer that fires when a request passes its due time, never in an observation;
   * `ref()` puts the sleep back. The rule `builtins()` follows too.
   */
  private setTimer(n: NodeState, callback: (() => void) | null, ms: number, repeat: boolean): VirtualTimerHandle {
    const clamped = !Number.isFinite(ms) ? (ms > 0 ? 1 : 0) : ms > 2_147_483_647 ? 1 : ms > 0 ? ms : 0;
    const delay = repeat ? Math.max(1, clamped) : clamped;
    const periodNs = BigInt(Math.round(delay * 1e6));
    const clockNow = () => n.cursorNs ?? this.virtualClock.nowNs();
    let refd = true;
    let dormant: DormantTimer | null = null;
    const run = () => {
      // A one-shot timer that fired is spent: unref() on it later keeps nothing dormant.
      if (!repeat) {
        handle.fiber = null;
        dormant = null;
        n.timers.delete(id);
        n.spent.add(handle);
      }
      const outer = n.firing;
      n.firing = handle;
      try {
        callback?.();
      } finally {
        n.firing = outer;
      }
    };
    const fire = Effect.sync(() => {
      handle.dueNs += periodNs;
      try {
        run();
      } catch (err) {
        n.errors.push(err);
      }
    });
    const arm = (firstMs: number) => {
      const first = Effect.andThen(Effect.sleep(Duration.millis(Math.max(0, firstMs))), fire);
      const body = repeat ? Effect.andThen(first, Effect.forever(Effect.andThen(Effect.sleep(Duration.millis(delay)), fire))) : first;
      // A delayed timer registers its sleep at once (no runnable task); a zero-delay one waits its turn.
      handle.fiber = n.scheduler.runtime.fork(Effect.provideContext(body, n.context), { yieldBeforeStart: firstMs <= 0 }) as Fiber.Fiber<unknown, unknown>;
    };
    const drop = () => {
      // A purge may have dropped it already.
      const at = dormant === null ? -1 : n.dormant.indexOf(dormant);
      if (at !== -1) n.dormant.splice(at, 1);
      dormant = null;
    };
    const id = this.timerIds++;
    const keep = (dueNs: bigint) => {
      dormant = {
        dueNs,
        periodNs: repeat ? periodNs : null,
        callback: run,
        handle,
      };
      n.dormant.push(dormant);
    };
    const handle: VirtualTimer = {
      tearVirtualTimer: true,
      tearTimer: true,
      fiber: null,
      dueNs: clockNow() + periodNs,
      close: () => {
        handle.fiber?.interruptUnsafe();
        handle.fiber = null;
        drop();
        n.timers.delete(id);
        n.spent.delete(handle);
        callback = null;
        return handle;
      },
      ref: () => {
        if (refd) return handle;
        refd = true;
        // A timer the node's purge dropped stays dropped.
        if (dormant !== null && n.timers.has(id)) {
          drop();
          arm(Number(handle.dueNs - clockNow()) / 1e6);
        }
        return handle;
      },
      unref: () => {
        if (!refd) return handle;
        refd = false;
        if (handle.fiber !== null) {
          handle.fiber.interruptUnsafe();
          handle.fiber = null;
          keep(handle.dueNs);
        }
        return handle;
      },
      hasRef: () => refd,
      /** Starts the timer over: due `delay` from now, ref'd or not as it was. Not after its node or trial ended. */
      refresh: () => {
        if (this.nodes.get(n.node) !== n || (!n.timers.has(id) && !n.spent.has(handle))) return handle;
        n.spent.delete(handle);
        n.timers.set(id, handle);
        handle.fiber?.interruptUnsafe();
        handle.fiber = null;
        drop();
        // Never 0: a 0 ms timer that refreshes itself would refire forever within one turn.
        handle.dueNs = clockNow() + (periodNs || 1_000_000n);
        if (refd) arm(delay || 1);
        else keep(handle.dueNs);
        return handle;
      },
      [Symbol.toPrimitive]: () => id,
      [Symbol.dispose]: () => {
        handle.close();
      },
    };
    n.timers.set(id, handle);
    arm(delay);
    return handle;
  }

  /** `tear.runtime` for the node, as a layer. */
  runtimeLayer(node: string) {
    return tearRuntimeLayer(this.state(node).services);
  }
}

/**
 * The `effect()` runtime adapter (plan §14.3). Pure by default: Effect code gets tear's services as
 * layers and the globals are watched; `patchBuiltins: true` routes the globals to the same clock,
 * seed and switch, for a mixed host.
 */
export function effect(opts: EffectRuntimeAdapterOptions = {}): EffectRuntimeAdapter {
  return new EffectRuntimeAdapter(opts);
}

/** A UUIDv7 (RFC 9562, method 1 counter) from seeded bytes, monotonic within one node. */
function uuidV7From(bytes: SeededBytes, unixMs: number, state: { ms: number; seq: number }): Uint8Array {
  let now = Math.max(0, Math.floor(unixMs), state.ms);
  let seq: number;
  if (now === state.ms && state.seq < 0xfff) {
    seq = state.seq + 1;
  } else {
    if (now === state.ms) now += 1;
    seq = Number(bytes.u64() & 0x7ffn);
  }
  state.ms = now;
  state.seq = seq;
  const b = bytes.bytes(16);
  let ms = BigInt(now);
  for (let i = 5; i >= 0; i--) {
    b[i] = Number(ms & 0xffn);
    ms >>= 8n;
  }
  b[6] = 0x70 | (seq >> 8);
  b[7] = seq & 0xff;
  b[8] = (b[8]! & 0x3f) | 0x80;
  return b;
}
