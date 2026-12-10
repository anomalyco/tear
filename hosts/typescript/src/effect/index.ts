import * as Cause from "effect/Cause";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Scheduler from "effect/Scheduler";
import type { TestClock } from "effect/testing/TestClock";
import { type TimeHandler, installHooks, setTimeHandler, uninstallHooks, uuidV4From } from "../system/hooks.ts";
import { SplitMix64, deriveSubseed } from "./prng.ts";

export interface DeterministicGlobalsOptions {
  /**
   * When true, routes global Date.now(), new Date(), Date(), Math.random(),
   * crypto.getRandomValues(), and crypto.randomUUID() through tear's shared hook table
   * for the duration of each trial and restores them on teardown().
   */
  readonly seedWallClockAndCrypto?: boolean;
  /** Base Unix epoch milliseconds corresponding to virtual tNs = 0 (default 1_700_000_000_000). */
  readonly epochMillis?: number;
  /** Optional deterministic fetch implementation installed on globalThis.fetch for the trial. */
  readonly fetch?: typeof globalThis.fetch;
}

/**
 * Wraps an in-process Request -> Response handler as a standard fetch function so
 * HTTP/SSE upstream InputModules execute deterministically without OS loopback sockets.
 */
export function inMemoryFetch(
  handler: (request: Request) => Response | Promise<Response>,
): typeof globalThis.fetch {
  const fn = async (input: string | URL | Request, init?: RequestInit): Promise<Response> => {
    let req: Request;
    if (input instanceof Request) {
      req = init === undefined ? input : new Request(input, init);
    } else {
      req = new Request(input instanceof URL ? input.toString() : input, init);
    }
    return await handler(req);
  };
  return fn as typeof globalThis.fetch;
}
import { DEFAULT_EPOCH_MILLIS, createEffectVirtualClock, type ScheduledEffectSleep } from "./clock.ts";
import {
  type DrainOutcome,
  RunSchedController,
  type SchedStrategy,
  type StepSchedPicker,
} from "./schedule.ts";
import { type EntrySource, type RuntimeTimeline, VirtualTimeline } from "./timeline.ts";
import { TEAR_EPOCH_NS } from "../system/protocol.ts";
import { tearShm } from "../system/tear-shm.ts";

export const RootCallId = /* @__PURE__ */ Context.Reference<number | null>("@tear/host/effect/RootCallId", {
  defaultValue: () => null,
});

export const DispatcherTaskId = /* @__PURE__ */ Context.Reference<number | null>(
  "@tear/host/effect/DispatcherTaskId",
  {
    defaultValue: () => null,
  },
);

interface QueuedDispatcherItem {
  readonly seq: number;
  readonly dispatcherId: number;
  readonly priority: number;
  readonly run: () => void;
}

export interface EffectRuntimeOptions extends DeterministicGlobalsOptions {
  /**
   * Fiber operation budget before automatic scheduler yield (default 16; Effect default is 2048).
   */
  readonly maxOpsBeforeYield?: number;
  /**
   * Scheduling strategy for pickers made by schedController() ("uniform" or { kind: "pct", depth }).
   */
  readonly strategy?: SchedStrategy;
  /**
   * Number of scheduler quanta executed per online step boundary (default 1).
   */
  readonly quantaPerStep?: number;
  /**
   * Safety cap on total quanta executed during Drain (default 16384).
   */
  readonly maxDrainQuanta?: number;
  /**
   * Called when a fiber gets its dispatcher (the scheduler's unit of runnable work), with the
   * dispatcher's task id. `Fiber.getCurrent()` is that fiber: a fiber creates its dispatcher the
   * first time it yields, so its own context (a task label, a span) is in place by then.
   */
  readonly onDispatcher?: (dispatcherTaskId: number) => void;
  /**
   * The timeline's time is already Unix-epoch nanoseconds (tear's system clock `T`): the clock
   * and the seeded `Date.now` add no epoch of their own. Can't be combined with `epochMillis`.
   */
  readonly absoluteNs?: boolean;
  /** Refuse `TestClock.adjust` and `setTime` (under a system only tear moves time). */
  readonly refuseAdjust?: boolean;
}

async function flushMicrotasks(rounds = 4): Promise<void> {
  for (let i = 0; i < rounds; i++) {
    await Promise.resolve();
  }
}

/**
 * Deterministic Effect 4.x runtime for hosts: a Scheduler plus a virtual Clock / TestClock.
 *
 * Intercepts fiber yield boundaries (with lowered maxOpsBeforeYield), runs ready dispatchers in
 * the order a {@link StepSchedPicker} chooses (uniform or PCT, seeded and replayable), drives
 * Effect.sleep / TestClock from the timeline's virtual time, and optionally seeds Date.now and
 * WebCrypto.
 */
export class EffectRuntime {
  public readonly id = "effect";
  public readonly strategy: SchedStrategy;
  public readonly maxOpsBeforeYield: number;
  public readonly scheduler: Scheduler.Scheduler;
  public readonly clock: TestClock;
  public readonly context: Context.Context<never>;
  public readonly layer: Layer.Layer<never>;

  private readonly quantaPerStep: number;
  private readonly maxDrainQuanta: number;
  private readonly onDispatcher: ((dispatcherTaskId: number) => void) | null;
  private readonly absoluteNs: boolean;
  private readonly globalOpts: DeterministicGlobalsOptions;
  private restoreGlobals: (() => void) | null = null;

  private history: RuntimeTimeline | null = null;
  private onIdlePoint: (() => void | Promise<void>) | null = null;
  private nextDispatcherId = 1;
  private nextItemSeq = 1;
  private nextSleepId = 1;
  private pendingForkRootCall: number | null = null;
  /** Bumped by `purge`: fibers of an earlier generation never run again. */
  private generation = 0;
  private readonly fiberGenerations = new WeakMap<object, number>();
  /** Each dispatcher's task id, by the dispatcher object a fiber keeps (`fiber.currentDispatcher`). */
  private readonly dispatcherIds = new WeakMap<object, number>();
  /** Where monotonic time counts from: the timeline's time when the trial started. */
  private originNs = 0n;

  private readonly queue: QueuedDispatcherItem[] = [];
  private readonly dispatcherRoots = new Map<number, number | null>();
  private readonly liveFibers = new Set<Fiber.Fiber<any, any>>();
  private readonly heldDispatchers = new Set<number>();
  private readonly sleeps: ScheduledEffectSleep[] = [];
  private activeSource: EntrySource | null = null;

  constructor(opts: EffectRuntimeOptions = {}) {
    this.strategy = opts.strategy ?? "uniform";
    this.maxOpsBeforeYield = Math.max(1, opts.maxOpsBeforeYield ?? 16);
    this.quantaPerStep = Math.max(1, opts.quantaPerStep ?? 1);
    this.maxDrainQuanta = Math.max(64, opts.maxDrainQuanta ?? 16_384);
    this.onDispatcher = opts.onDispatcher ?? null;
    this.absoluteNs = opts.absoluteNs === true;
    if (opts.absoluteNs === true && opts.epochMillis !== undefined && opts.epochMillis !== 0) {
      throw new RangeError("absoluteNs reads the timeline as Unix nanoseconds: it takes no epochMillis");
    }
    const epochMillis = opts.absoluteNs === true ? 0 : (opts.epochMillis ?? DEFAULT_EPOCH_MILLIS);
    this.globalOpts = {
      seedWallClockAndCrypto: opts.seedWallClockAndCrypto,
      epochMillis,
      fetch: opts.fetch,
    };

    // Effect v4's yieldNow/resume trampoline consumes 2 internal ops before executing a user op,
    // so capping below 3 would yield before making progress.
    const capOps = Math.max(3, this.maxOpsBeforeYield);
    this.scheduler = {
      executionMode: "async",
      // Called before every operation a fiber runs: a fiber of a purged generation, resumed by an
      // outside callback (a promise it awaited), yields at once, and its dispatcher drops it.
      shouldYield: (fiber) =>
        this.generationOf(fiber) < this.generation ||
        fiber.currentOpCount >= Math.max(3, Math.min(fiber.cache.maxOpsBeforeYield, capOps)),
      makeDispatcher: () => {
        const owner = Fiber.getCurrent();
        const generation = owner === undefined ? this.generation : this.generationOf(owner);
        if (generation < this.generation) {
          // A purged fiber's first dispatcher: everything it schedules is dropped.
          return { scheduleTask: () => {}, flush: () => {} };
        }
        const dispatcherId = this.nextDispatcherId++;
        const inheritedRoot =
          this.pendingForkRootCall ??
          Fiber.getCurrent()?.getRef(RootCallId) ??
          this.activeSource?.root ??
          null;
        this.dispatcherRoots.set(dispatcherId, inheritedRoot);
        this.history?.append({ type: "sched", task: dispatcherId, op: "spawned" });
        this.onDispatcher?.(dispatcherId);

        const dispatcher: Scheduler.SchedulerDispatcher = {
          scheduleTask: (task, priority) => {
            // A purged fiber woken by the outside world (a promise it awaited) stays dropped.
            if (generation < this.generation) return;
            this.queue.push({
              seq: this.nextItemSeq++,
              dispatcherId,
              priority,
              run: task,
            });
          },
          flush: () => {
            while (this.runHeadForDispatcher(dispatcherId)) {
              // Drain tasks queued on this specific dispatcher synchronously
            }
          },
        };
        this.dispatcherIds.set(dispatcher, dispatcherId);
        return dispatcher;
      },
    };

    this.clock = createEffectVirtualClock(
      {
        getNowNs: () => this.nowNs(),
        advanceToNs: (targetNs) => this.advanceClockToNs(targetNs),
        registerSleep: (dueNs, wake) => this.registerSleep(dueNs, wake),
        yieldAfterAdjust: () => Effect.yieldNow,
      },
      {
        ...(opts.absoluteNs === true ? { absoluteNs: true } : { epochMillis }),
        refuseAdjust: opts.refuseAdjust === true,
        originNs: () => this.originNs,
      },
    );

    const ctx = Context.make(Scheduler.Scheduler, this.scheduler).pipe(
      Context.add(Scheduler.MaxOpsBeforeYield, Math.max(3, this.maxOpsBeforeYield)),
      Context.add(Clock.Clock, this.clock),
    ) as unknown as Context.Context<never>;
    this.context = ctx;
    this.layer = Layer.succeedContext(ctx) as unknown as Layer.Layer<never>;
  }

  /**
   * Resets the runtime for one run. Entries go to `opts.history`, or to a fresh
   * {@link VirtualTimeline} (returned) when none is given.
   */
  attachTrial(opts: {
    readonly history?: RuntimeTimeline;
    readonly trialSeed: bigint;
    readonly onIdlePoint?: () => void | Promise<void>;
    /**
     * Where a fresh timeline starts: tear's `T` at `open` under a system. Defaults to
     * `TEAR_EPOCH_NS` (2026-01-01) with `absoluteNs`, so monotonic time counts from the trial's
     * start rather than from 1970, and to 0 otherwise.
     */
    readonly startNs?: bigint;
  }): RuntimeTimeline {
    if (opts.history !== undefined && opts.startNs !== undefined) {
      throw new RangeError("attachTrial takes a history or a startNs, not both");
    }
    const history = opts.history ?? new VirtualTimeline(opts.startNs ?? (this.absoluteNs ? TEAR_EPOCH_NS : 0n));
    this.originNs = history.nowNs;
    this.restoreGlobals?.();
    this.restoreGlobals = null;
    // A trial that ended without teardown (aborted) leaves fibers behind: end their generation so
    // a callback resuming one later can't run it in this trial, and cancel their sleeps.
    this.generation += 1;
    for (const s of this.sleeps) s.cancelled = true;
    this.history = history;
    this.onIdlePoint = opts.onIdlePoint ?? null;
    this.nextDispatcherId = 1;
    this.nextItemSeq = 1;
    this.nextSleepId = 1;
    this.pendingForkRootCall = null;
    this.queue.length = 0;
    this.dispatcherRoots.clear();
    this.liveFibers.clear();
    this.heldDispatchers.clear();
    this.sleeps.length = 0;
    this.activeSource = null;

    if (this.globalOpts.seedWallClockAndCrypto || this.globalOpts.fetch !== undefined) {
      const holder = {};
      const epochNs = BigInt(this.globalOpts.epochMillis ?? DEFAULT_EPOCH_MILLIS) * 1_000_000n;
      const mathRng = new SplitMix64(deriveSubseed(opts.trialSeed, 1n, 0x474C4F42414C53n));
      const byteRng = new SplitMix64(deriveSubseed(opts.trialSeed, 0n, 0x474C4F42414C53n));
      const fill = (target: Uint8Array) => {
        let i = 0;
        while (i < target.length) {
          let word = byteRng.nextU64();
          for (let k = 0; k < 8 && i < target.length; k++, i++) {
            target[i] = Number(word & 0xffn);
            word >>= 8n;
          }
        }
      };
      const handler: TimeHandler = {
        mode: "patch",
        owner: holder,
        escape: () => {},
        originNs: epochNs + this.originNs,
        nowNs: () => epochNs + this.nowNs(),
        timer: () => {
          throw new Error("EffectRuntime standalone globals do not patch timers");
        },
        clear: () => false,
        random: () => Number(mathRng.nextU64() >> 11n) / 2 ** 53,
        fill,
        uuid: () => uuidV4From(fill),
        uuidV7: () => new Uint8Array(16),
        ...(this.globalOpts.fetch === undefined ? {} : { fetch: this.globalOpts.fetch }),
      };
      installHooks(holder);
      setTimeHandler(handler);
      this.restoreGlobals = () => uninstallHooks(holder);
    }
    return history;
  }

  private registerSleep(dueNs: bigint, wake: () => void): () => void {
    const entry: ScheduledEffectSleep = {
      id: this.nextSleepId++,
      dueNs,
      source: this.currentSource(),
      cancelled: false,
      wake,
    };
    this.sleeps.push(entry);
    return () => {
      entry.cancelled = true;
    };
  }

  /** A fresh scheduling controller for one run, using this runtime's strategy. */
  schedController(): RunSchedController {
    return new RunSchedController(this.strategy);
  }

  currentSource(): EntrySource | null {
    const curFiber = Fiber.getCurrent();
    if (curFiber) {
      const fRoot = curFiber.getRef(RootCallId);
      if (this.activeSource) {
        return {
          task: this.activeSource.task,
          root: fRoot ?? this.activeSource.root,
        };
      }
      if (fRoot !== null) {
        return { task: null, root: fRoot };
      }
    }
    return this.activeSource;
  }

  nowNs(): bigint {
    return this.history ? this.history.nowNs : 0n;
  }

  advanceClockByNs(deltaNs: bigint): void {
    if (deltaNs < 0n) {
      throw new RangeError("Cannot advance virtual clock by negative delta: " + deltaNs.toString());
    }
    this.advanceClockToNs(this.nowNs() + deltaNs);
  }

  advanceClockByMs(deltaMs: number): void {
    this.advanceClockByNs(BigInt(Math.max(0, Math.round(deltaMs * 1_000_000))));
  }

  advanceClockToNs(targetNs: bigint): void {
    if (!this.history) return;
    if (targetNs < this.history.nowNs) {
      throw new RangeError("Cannot move virtual clock backwards to " + targetNs.toString());
    }
    while (true) {
      const nextDue = this.nextSleepDueNs();
      if (nextDue === null || nextDue > targetNs) break;
      if (nextDue > this.history.nowNs) {
        this.history.append({ type: "tick" }, { tNs: nextDue });
      }
      this.wakeDueSleeps();
    }
    if (targetNs > this.history.nowNs) {
      this.history.append({ type: "tick" }, { tNs: targetNs });
    }
    if (this.absoluteNs) tearShm()?.writeRealtimeNs(this.history.nowNs);
    this.wakeDueSleeps();
  }

  /** The virtual time of the earliest pending timer (`Effect.sleep`), if any. */
  nextTimerNs(): bigint | null {
    return this.nextSleepDueNs();
  }

  /** The virtual time of the earliest pending `Effect.sleep`, if any (same as {@link nextTimerNs}). */
  nextSleepDueNs(): bigint | null {
    let best: bigint | null = null;
    for (let i = 0; i < this.sleeps.length; i++) {
      const s = this.sleeps[i]!;
      if (!s.cancelled && (best === null || s.dueNs < best)) {
        best = s.dueNs;
      }
    }
    return best;
  }

  private wakeDueSleeps(): void {
    const now = this.nowNs();
    this.sleeps.sort((a, b) => (a.dueNs < b.dueNs ? -1 : a.dueNs > b.dueNs ? 1 : a.id - b.id));
    while (this.sleeps.length > 0 && this.sleeps[0]!.dueNs <= now) {
      const s = this.sleeps.shift()!;
      if (!s.cancelled) {
        const prev = this.activeSource;
        this.activeSource = s.source;
        try {
          s.wake();
        } finally {
          this.activeSource = prev;
        }
      }
    }
  }

  holdTask(dispatcherTaskId: number): void {
    if (!this.heldDispatchers.has(dispatcherTaskId)) {
      this.heldDispatchers.add(dispatcherTaskId);
      this.history?.append({ type: "sched", task: dispatcherTaskId, op: "held" });
    }
  }

  releaseTask(dispatcherTaskId: number): void {
    if (this.heldDispatchers.delete(dispatcherTaskId)) {
      this.history?.append({ type: "sched", task: dispatcherTaskId, op: "released" });
    }
  }

  releaseAllHolds(): void {
    const held = Array.from(this.heldDispatchers).sort((a, b) => a - b);
    for (let i = 0; i < held.length; i++) {
      this.releaseTask(held[i]!);
    }
  }

  /**
   * Forks an Effect onto this deterministic runtime scheduler.
   * When yieldBeforeStart is true (default for action spawns), prepends Effect.yieldNow so
   * initial execution goes through the step picker rather than running eagerly before pickTask.
   */
  fork<A, E>(
    eff: Effect.Effect<A, E, never>,
    opts?: { readonly rootCallId?: number | null; readonly yieldBeforeStart?: boolean },
  ): Fiber.Fiber<A, E> {
    const rootCall = opts?.rootCallId ?? this.activeSource?.root ?? null;
    const wrapped =
      opts?.yieldBeforeStart !== false ? Effect.andThen(Effect.yieldNow, eff) : eff;
    const fiberCtx =
      rootCall !== null ? Context.add(this.context, RootCallId, rootCall) : this.context;

    const prevPending = this.pendingForkRootCall;
    this.pendingForkRootCall = rootCall;
    let fiber: Fiber.Fiber<A, E>;
    try {
      fiber = Effect.runForkWith(fiberCtx)(wrapped, { scheduler: this.scheduler });
    } finally {
      this.pendingForkRootCall = prevPending;
    }

    if (!fiber.pollUnsafe()) {
      this.liveFibers.add(fiber);
      const dispId = this.findDispatcherIdForFiber(fiber);
      fiber.addObserver(() => {
        this.liveFibers.delete(fiber);
        if (dispId !== null) {
          this.heldDispatchers.delete(dispId);
          this.history?.append({ type: "sched", task: dispId, op: "done" });
        }
      });
    }
    return fiber;
  }

  /**
   * The task id of the fiber's own dispatcher (created now if it has none yet): not the latest
   * one, which is a child's when the fiber forked one before its first yield.
   */
  private findDispatcherIdForFiber(fiber: Fiber.Fiber<any, any>): number | null {
    return this.dispatcherIds.get(fiber.currentDispatcher) ?? null;
  }

  /**
   * Forks an Effect on this deterministic scheduler and returns a Promise resolving with its value.
   */
  runEffect<A, E>(
    eff: Effect.Effect<A, E, never>,
    opts?: { readonly rootCallId?: number | null; readonly yieldBeforeStart?: boolean },
  ): Promise<A> {
    const fiber = this.fork(eff, opts);
    return new Promise<A>((resolve, reject) => {
      fiber.addObserver((exit) => {
        if (Exit.isSuccess(exit)) {
          resolve(exit.value);
        } else {
          const squashed = Cause.squash(exit.cause);
          reject(
            squashed instanceof Error ? squashed : new Error(Cause.pretty(exit.cause)),
          );
        }
      });
    });
  }

  spawnAction(callId: number, _label: string, fn: () => unknown | Promise<unknown>): void {
    const prevSource = this.activeSource;
    this.activeSource = { task: null, root: callId };
    try {
      const res = fn();
      if (Effect.isEffect(res)) {
        void this.runEffect(res as Effect.Effect<unknown, unknown, never>, {
          rootCallId: callId,
          yieldBeforeStart: true,
        }).catch(() => {});
      } else if (res && typeof (res as PromiseLike<unknown>).then === "function") {
        void (res as Promise<unknown>).catch(() => {});
      }
    } finally {
      this.activeSource = prevSource;
    }
  }

  private computeEligibleHeads(): QueuedDispatcherItem[] {
    const firstByDisp = new Map<number, QueuedDispatcherItem>();
    for (let i = 0; i < this.queue.length; i++) {
      const item = this.queue[i]!;
      if (this.heldDispatchers.has(item.dispatcherId)) continue;
      const cur = firstByDisp.get(item.dispatcherId);
      if (!cur || item.priority < cur.priority) {
        firstByDisp.set(item.dispatcherId, item);
      }
    }
    if (firstByDisp.size === 0) return [];
    let minPriority = Infinity;
    for (const h of firstByDisp.values()) {
      if (h.priority < minPriority) minPriority = h.priority;
    }
    const heads = Array.from(firstByDisp.values()).filter((h) => h.priority === minPriority);
    heads.sort((a, b) => a.dispatcherId - b.dispatcherId);
    return heads;
  }

  private executeQueueItem(item: QueuedDispatcherItem): void {
    const idx = this.queue.indexOf(item);
    if (idx !== -1) {
      this.queue.splice(idx, 1);
    }
    const prev = this.activeSource;
    this.activeSource = {
      task: item.dispatcherId,
      root: this.dispatcherRoots.get(item.dispatcherId) ?? null,
    };
    try {
      item.run();
    } finally {
      this.activeSource = prev;
    }
  }

  private runHeadForDispatcher(dispatcherId: number): boolean {
    let best: QueuedDispatcherItem | null = null;
    for (let i = 0; i < this.queue.length; i++) {
      const item = this.queue[i]!;
      if (item.dispatcherId !== dispatcherId) continue;
      if (!best || item.priority < best.priority) {
        best = item;
      }
    }
    if (!best) return false;
    this.executeQueueItem(best);
    return true;
  }

  pump(maxSteps = 256): number {
    let count = 0;
    while (count < maxSteps) {
      this.wakeDueSleeps();
      const heads = this.computeEligibleHeads();
      if (heads.length === 0) break;
      this.executeQueueItem(heads[0]!);
      count += 1;
    }
    return count;
  }

  async settleBoot(): Promise<void> {
    this.pump(this.maxDrainQuanta);
    await flushMicrotasks();
    this.pump(this.maxDrainQuanta);
  }

  async settleStep(picker: StepSchedPicker): Promise<void> {
    await flushMicrotasks();
    this.wakeDueSleeps();
    for (let q = 0; q < this.quantaPerStep; q++) {
      const heads = this.computeEligibleHeads();
      if (heads.length === 0) break;
      const decision = picker.pickTask(heads.map((h) => h.dispatcherId));
      const chosen = heads.find((h) => h.dispatcherId === decision.chosenTaskId)!;
      this.executeQueueItem(chosen);
      await flushMicrotasks();
      this.wakeDueSleeps();
    }
  }

  async drain(horizonNs: bigint): Promise<DrainOutcome> {
    let quanta = 0;
    while (quanta < this.maxDrainQuanta) {
      await flushMicrotasks();
      this.wakeDueSleeps();
      const heads = this.computeEligibleHeads();
      if (heads.length > 0) {
        this.executeQueueItem(heads[0]!);
        quanta += 1;
        continue;
      }
      const nextDue = this.nextSleepDueNs();
      if (nextDue !== null && nextDue <= horizonNs) {
        this.advanceClockToNs(nextDue);
        quanta += 1;
        continue;
      }
      break;
    }

    await flushMicrotasks();
    const remReady = this.computeEligibleHeads().length;
    const nextDueAfter = this.nextSleepDueNs();
    const unservicedTimer = nextDueAfter !== null && nextDueAfter <= horizonNs;
    const quiescent = remReady === 0 && this.liveFibers.size === 0 && !unservicedTimer;
    return {
      quiescent,
      remainingTasks: remReady,
      unservicedTimer,
    };
  }

  pendingWork() {
    return {
      runnableTasks: this.computeEligibleHeads().length,
      unfinishedTasks: this.liveFibers.size,
      hasPendingTimers: this.nextSleepDueNs() !== null,
      unservicedTimerAtOrBefore: (horizonNs: bigint) => {
        const nextDue = this.nextSleepDueNs();
        return nextDue !== null && nextDue <= horizonNs;
      },
    };
  }

  /**
   * Drops every fiber, queued task and sleep without running anything: no interruption, so no
   * `Scope` finalizer or `ensuring` runs (an evicted node's memory is gone, as in production).
   * The generation ends: a dropped fiber that an outside callback resumes later (an unwrapped
   * `Effect.promise`) yields before its next operation and is never scheduled again. (Code in
   * an Effect region that prevents yielding isn't covered.) The clock and the trial stay as they are.
   */
  purge(): void {
    for (const s of this.sleeps) s.cancelled = true;
    this.sleeps.length = 0;
    this.queue.length = 0;
    this.liveFibers.clear();
    this.heldDispatchers.clear();
    this.dispatcherRoots.clear();
    this.activeSource = null;
    this.pendingForkRootCall = null;
    this.generation += 1;
  }

  /** The generation a fiber belongs to: the current one when the runtime first sees it run. */
  private generationOf(fiber: object): number {
    let generation = this.fiberGenerations.get(fiber);
    if (generation === undefined) {
      generation = this.generation;
      this.fiberGenerations.set(fiber, generation);
    }
    return generation;
  }

  teardown(): void {
    try {
      for (const s of this.sleeps) {
        s.cancelled = true;
      }
      this.sleeps.length = 0;
      const fibers = Array.from(this.liveFibers);
      this.liveFibers.clear();
      for (let i = 0; i < fibers.length; i++) {
        try {
          fibers[i]!.interruptUnsafe();
        } catch {
          // Ignore teardown fiber interruption errors
        }
      }
      this.queue.length = 0;
      this.heldDispatchers.clear();
      this.activeSource = null;
    } finally {
      this.restoreGlobals?.();
      this.restoreGlobals = null;
    }
  }
}

export function effectRuntime(opts: EffectRuntimeOptions = {}): EffectRuntime {
  return new EffectRuntime(opts);
}


export { tearHttpClientLayer, tearRuntimeLayer } from "../system/effect-layers.ts";
export {
  type EffectHost,
  type EffectHostOptions,
  EffectPlatform,
  type EffectRuntimeNode,
  EffectRuntimeAdapter,
  type Escape,
  type EscapeKind,
  NodeNet,
  SeededBytes,
  effect,
  effectHost,
  globalHooksInstalled,
  nodeSeed,
  seededRandom,
  seededSecureRandom,
  seededTracer,
  seededWebCrypto,
  tearHttpServerLayer,
} from "./system/index.ts";
export {
  type ClockDriverCallbacks,
  DEFAULT_EPOCH_MILLIS,
  type EffectVirtualClockOptions,
  createEffectVirtualClock,
} from "./clock.ts";
export { SplitMix64, deriveSubseed } from "./prng.ts";
export {
  EffectHostScheduler,
  type EffectHostSchedulerOptions,
  type SettleReport,
  TaskLabel,
  labelTask,
} from "./host-scheduler.ts";
export {
  StepScheduler,
  type StepSchedulerOptions,
  type TaskRef,
  addressed,
} from "../schedule.ts";
export {
  type DrainOutcome,
  MAX_PRIO,
  type PickedTaskDecision,
  RunSchedController,
  type SchedStrategy,
  type StepSchedPicker,
  TAG_STEP_SCHED,
} from "./schedule.ts";
export {
  type EntrySource,
  type RuntimeEntry,
  type RuntimeTimeline,
  type SchedOp,
  type TimelineRecord,
  VirtualTimeline,
} from "./timeline.ts";
