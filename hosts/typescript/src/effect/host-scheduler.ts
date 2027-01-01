import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import type { HostScheduler } from "../index.ts";
import type { Schedule, ScheduleLog } from "../protocol.ts";
import { StepScheduler, type SchedulerProgress, type StepSchedulerOptions, type TaskRef } from "../schedule.ts";
import type { Ran } from "../system/contract.ts";
import { raw, rawMacrotask } from "../system/raw.ts";
import { isRing1Active, tearShm } from "../system/tear-shm.ts";
import { EffectRuntime, type EffectRuntimeOptions } from "./index.ts";
import type { StepSchedPicker } from "./schedule.ts";

/** A task label for the fibers of an effect: the name saved schedules address it by. */
export const TaskLabel = /* @__PURE__ */ Context.Reference<string | null>("@tear/host/effect/TaskLabel", {
  defaultValue: () => null,
});

/** Runs `effect` with `label` as its fibers' task label (`Effect.withSpan` names work too). */
export function labelTask<A, E, R>(label: string, effect: Effect.Effect<A, E, R>): Effect.Effect<A, E, R> {
  return Effect.provideService(effect, TaskLabel, label);
}

export interface EffectHostSchedulerOptions extends StepSchedulerOptions {
  /** Seeds the runtime's deterministic globals, when enabled in `runtime` (default 0). */
  readonly seed?: bigint;
  /** Fiber operation budget before an automatic yield (default 2048, Effect's own default). */
  readonly maxOpsBeforeYield?: number;
  /** Safety cap on scheduler quanta per `run` or `settle` (default 100000). */
  readonly maxQuanta?: number;
  /** How long to wait, in real milliseconds, for pending I/O when no fiber can run (default 2000). */
  readonly ioDeadlineMs?: number;
  /** How far `settle` may move the virtual clock to fire timers, in milliseconds (default 60000). */
  readonly settleHorizonMs?: number;
  /**
   * Whether the scheduler moves the virtual clock to the next timer by itself when nothing can run
   * (default true, for single-node hosts). Under a system tear owns the clock: pass `false`, and
   * the scheduler only fires timers already due, catching up with {@link EffectHostScheduler.catchUp}.
   */
  readonly autoAdvance?: boolean;
  /**
   * The virtual time the run starts at (default 0). Under a system, tear's `T` at `open`, with
   * `runtime: { absoluteNs: true }`: the clock reads Unix time and monotonic time counts from 0.
   */
  readonly startNs?: bigint;
  /** Passed to the underlying runtime. */
  readonly runtime?: Omit<EffectRuntimeOptions, "maxOpsBeforeYield" | "onDispatcher" | "quantaPerStep">;
}

/** Why `settle` returned. */
export interface SettleReport {
  /** No fiber runnable, no timer due, and no I/O open beyond the expected (`due`) calls. */
  readonly settled: boolean;
  /** `idle`, `io` (I/O still open at the deadline) or `quanta` (the safety cap). */
  readonly reason: "idle" | "io" | "quanta";
  /** Keys of the I/O still open, other than the calls the model says are owed (`due`). */
  readonly pendingIo: readonly string[];
  /** The earliest pending timer, in virtual nanoseconds, if any. */
  readonly nextTimerNs: bigint | null;
}

interface PumpOutcome {
  readonly done: boolean;
  readonly reason: "done" | "idle" | "io" | "quanta";
  readonly pendingIo: readonly string[];
}

/** An open I/O operation. */
interface OpenIo {
  readonly key: string;
  /** Local OS work (`localIo`): awaited before every choice point. */
  readonly local: boolean;
  /** Settles when the underlying promise or Effect completes/interrupts. */
  settled: Promise<void> | null;
  resolveSettled?: () => void;
  /** The underlying promise has settled (its fiber may not have resumed yet). */
  done: boolean;
}

interface Running {
  done: boolean;
  fail: (err: Error) => void;
  readonly blocked: Promise<never>;
}

const microtasks = async (n = 4): Promise<void> => {
  for (let i = 0; i < n; i++) await Promise.resolve();
};

/**
 * Runs Effect programs in-process with every choice between runnable fibers decided by a
 * `StepScheduler` that follows tear's schedule for the step. Task ids are dispatcher ids (one per
 * fiber, in creation order); task labels come from `labelTask`, else the fiber's span name.
 *
 * Return it from `Host.scheduler` and the host library drives it: `begin(schedule)` on each step,
 * `settle(due)` before `observe`, `log()` on every reply and `teardown()` at `close`. Your
 * `act` runs the step's effects with `run(effect)` (a round's calls start together once every
 * call that can still arrive has: see {@link EffectHostScheduler.expectCalls}).
 * When no fiber can run: open I/O (wrapped in `io`) is awaited up to a deadline; with none open,
 * the virtual clock moves to the next timer (unless `autoAdvance` is off). Before each choice
 * between runnable fibers, open I/O is drained first, so what completes in the background joins
 * the choice instead of racing it. The scheduler's own waiting runs on the raw primitives saved
 * before any patching (`@tear/host/preload`), never on the app's globals.
 */
export class EffectHostScheduler implements HostScheduler {
  readonly runtime: EffectRuntime;
  readonly steps: StepScheduler;
  private readonly labels = new Map<number, string>();
  private readonly pendingIo = new Map<number, OpenIo>();
  private nextIo = 1;
  private running: Running[] = [];
  /** How many calls `run` waits for before it starts them. */
  private expected = 1;
  /** The `pump` loops waiting for their turn; null while no loop is taking one. */
  private turns: { readonly until: () => boolean; readonly go: () => void }[] | null = null;
  private readonly maxQuanta: number;
  private readonly ioDeadlineMs: number;
  private readonly settleHorizonNs: bigint;
  private readonly autoAdvance: boolean;
  private readonly picker: StepSchedPicker;

  constructor(opts: EffectHostSchedulerOptions = {}) {
    this.steps = new StepScheduler(opts);
    this.maxQuanta = opts.maxQuanta ?? 100_000;
    this.ioDeadlineMs = opts.ioDeadlineMs ?? 2_000;
    this.settleHorizonNs = BigInt(Math.round((opts.settleHorizonMs ?? 60_000) * 1_000_000));
    this.autoAdvance = opts.autoAdvance ?? true;
    this.runtime = new EffectRuntime({
      ...opts.runtime,
      // Without autoAdvance only tear moves time, so TestClock.adjust/setTime are refused.
      refuseAdjust: opts.runtime?.refuseAdjust ?? !this.autoAdvance,
      maxOpsBeforeYield: opts.maxOpsBeforeYield ?? 2048,
      onDispatcher: (id) => {
        const fiber = Fiber.getCurrent();
        const label =
          fiber?.getRef(TaskLabel) ??
          (fiber as unknown as { currentSpanLocal?: { name?: string } } | undefined)?.currentSpanLocal?.name;
        if (label) this.labels.set(id, label);
      },
    });
    this.runtime.attachTrial(
      opts.startNs === undefined ? { trialSeed: opts.seed ?? 0n } : { trialSeed: opts.seed ?? 0n, startNs: opts.startNs },
    );
    const steps = this.steps;
    const labels = this.labels;
    this.picker = {
      rawPicks: [],
      nonZeroPicks: [],
      pickTask(ready: readonly number[]) {
        const refs: TaskRef[] = ready.map((id) => {
          const label = labels.get(id);
          return label === undefined ? { id: String(id) } : { id: String(id), label };
        });
        const ordered = steps.order(refs);
        const chosen = steps.pick(refs);
        const chosenIndex = ordered.findIndex((r) => r.id === chosen.id);
        return {
          orderedReady: ordered.map((r) => Number(r.id)),
          chosenTaskId: Number(chosen.id),
          chosenIndex: chosenIndex >= 0 ? chosenIndex : 0,
          width: ordered.length,
        };
      },
    };
  }

  /** Starts a request of a step (the library passes `continuation` for its turn). */
  begin(schedule: Schedule | undefined, continuation = false): void {
    this.steps.begin(schedule, continuation);
    this.running = [];
    this.expected = this.steps.expectedCalls();
  }

  /**
   * Sets how many calls `run` waits for in a concurrent round, at most one per action of the round.
   * The library passes how many acts of the hosts that use this scheduler haven't ended. A host
   * whose own `round` makes fewer calls at once sets it itself, for example `expectCalls(1)` before
   * running one effect at a time.
   */
  expectCalls(calls: number): void {
    this.expected = Math.min(calls, this.steps.expectedCalls());
    if (this.running.length > 0 && this.running.length >= this.expected) void this.startCalls();
  }

  /**
   * Wraps an effect that waits on the outside world (a reply from a stand-in service, a peer, a
   * socket), so that when no fiber can run the scheduler waits for it instead of reporting the
   * step stuck. `key` names it, for example the call the model expects (`settle`'s `due`). A
   * choice point never waits for it: what it waits on may need the runnable fibers to move first.
   * For local OS work that completes by itself (a file read), use {@link localIo}.
   */
  io<A, E, R>(effect: Effect.Effect<A, E, R>, key = "io"): Effect.Effect<A, E, R> {
    return this.track(key, false, () => effect);
  }

  /** `io` for a promise-returning function. */
  ioPromise<A>(run: () => Promise<A>, key = "io"): Effect.Effect<A> {
    return this.track(key, false, (entry) => Effect.promise(() => this.watch(entry, run)));
  }

  /**
   * Local OS work that completes by itself, without the fibers (`fs.promises.*`, a SQLite call on
   * a worker thread). Every choice point first waits for it, up to `ioDeadlineMs`, so the order of
   * the fibers never depends on how fast the disk is.
   */
  localIo<A>(run: () => Promise<A>, key = "local-io"): Effect.Effect<A> {
    return this.track(key, true, (entry) => Effect.promise(() => this.watch(entry, run)));
  }

  /**
   * Counts local OS work started outside a fiber's `localIo` (a patched `node:fs` callback,
   * `Bun.file`, WebCrypto) as open until `work` settles, so choice points wait for it as they
   * do for {@link localIo}. Work that already settled, or rejects, is let go the same way.
   */
  trackLocalIo(work: Promise<unknown>, key = "local-io"): void {
    const id = this.nextIo++;
    const entry: OpenIo = { key, local: true, settled: null, done: false };
    this.pendingIo.set(id, entry);
    const end = () => {
      entry.done = true;
      this.pendingIo.delete(id);
    };
    entry.settled = work.then(end, end);
  }

  private track<A, E, R>(key: string, local: boolean, make: (entry: OpenIo) => Effect.Effect<A, E, R>): Effect.Effect<A, E, R> {
    return Effect.suspend(() => {
      const id = this.nextIo++;
      let resolveSettled!: () => void;
      const settled = new Promise<void>((resolve) => {
        resolveSettled = resolve;
      });
      const entry: OpenIo = { key, local, settled, resolveSettled, done: false };
      this.pendingIo.set(id, entry);
      return Effect.ensuring(
        make(entry),
        Effect.sync(() => {
          entry.done = true;
          this.pendingIo.delete(id);
          entry.resolveSettled?.();
        }),
      );
    });
  }

  /** Starts `run` and records when its promise settles (before the fiber resumes on it). */
  private watch<A>(entry: OpenIo, run: () => Promise<A>): Promise<A> {
    const promise = run();
    const finish = () => {
      entry.done = true;
      entry.resolveSettled?.();
    };
    void promise.then(finish, finish);
    return promise;
  }

  /**
   * Forks `effect` and runs the scheduler until it completes (with a round, until every call
   * it waits for has arrived and completed). Throws when it can't complete: no fiber runnable, no
   * timer pending and no I/O arriving before the deadline. With `autoAdvance` off, an effect
   * waiting on a timer that isn't due (or on something tear hasn't delivered) isn't stuck: the
   * scheduler returns control once quiet and the promise stays pending until a later turn.
   */
  async run<A, E>(effect: Effect.Effect<A, E, never>, opts: { readonly label?: string } = {}): Promise<A> {
    const body = Effect.andThen(Effect.yieldNow, effect);
    const wrapped = opts.label === undefined ? body : labelTask(opts.label, body);
    let fail: (err: Error) => void = () => {};
    const blocked = new Promise<never>((_, reject) => {
      fail = reject;
    });
    void blocked.catch(() => {});
    const entry: Running = { done: false, fail, blocked };
    const result = this.runtime.runEffect(wrapped, { yieldBeforeStart: false });
    void result.then(
      () => {
        entry.done = true;
      },
      () => {
        entry.done = true;
      },
    );
    this.running.push(entry);
    if (this.running.length >= this.expected) await this.startCalls();
    return Promise.race([result, entry.blocked]);
  }

  /** Runs the scheduler until the calls that have arrived complete, or fails those that can't. */
  private async startCalls(): Promise<void> {
    const batch = this.running;
    this.running = [];
    let out: PumpOutcome;
    try {
      out = await this.pump(() => batch.every((e) => e.done), { advanceTimers: this.autoAdvance, due: [] });
    } catch (err) {
      for (const e of batch) if (!e.done) e.fail(err as Error);
      return;
    }
    if (!out.done && !(out.reason === "idle" && !this.autoAdvance)) {
      const why =
        out.reason === "io"
          ? `I/O still open after ${this.ioDeadlineMs}ms: ${out.pendingIo.join(", ")}`
          : out.reason === "quanta"
            ? `no result after ${this.maxQuanta} scheduler quanta`
            : "no fiber runnable, no timer pending and no I/O open";
      for (const e of batch) if (!e.done) e.fail(new Error(`effect is blocked: ${why}`));
    }
  }

  /**
   * Forks `effect` and runs the scheduler until the effect completes or nothing more can happen
   * without tear (no fiber runnable, no timer due, no I/O open): what a system's runtime adapter
   * needs, since an invocation may wait on a peer's reply or a later timer. Resolves at quiet with
   * the value, or with the still-pending result; rejects if the effect failed before then.
   */
  async start<A, E>(effect: Effect.Effect<A, E, never>, opts: { readonly label?: string } = {}): Promise<Ran<A>> {
    const body = Effect.andThen(Effect.yieldNow, effect);
    const wrapped = opts.label === undefined ? body : labelTask(opts.label, body);
    type State = { done: false } | { done: true; ok: true; value: A } | { done: true; ok: false; error: unknown };
    const holder: { state: State } = { state: { done: false } };
    const result = this.runtime.runEffect(wrapped, { yieldBeforeStart: false });
    result.then(
      (value) => {
        holder.state = { done: true, ok: true, value };
      },
      (error: unknown) => {
        holder.state = { done: true, ok: false, error };
      },
    );
    const out = await this.pump(() => holder.state.done, { advanceTimers: this.autoAdvance, due: [] });
    await microtasks();
    const state = holder.state;
    if (state.done) {
      if (!state.ok) throw state.error;
      return { done: true, value: state.value };
    }
    if (out.reason === "idle") return { done: false, result };
    throw new Error(
      out.reason === "io"
        ? `effect is blocked: I/O still open after ${this.ioDeadlineMs}ms: ${out.pendingIo.join(", ")}`
        : `effect is blocked: no result after ${this.maxQuanta} scheduler quanta`,
    );
  }

  /**
   * Runs the step's remaining work until it settles: no fiber runnable, no timer due, and only
   * the expected open calls (`due`) left as I/O. Without `due`, timers fire by moving the
   * virtual clock forward (up to `settleHorizonMs`); with `due`, it doesn't, since the model says
   * the app owes those calls behind a timer.
   */
  async settle(due: readonly string[] = []): Promise<SettleReport> {
    const horizon = this.runtime.nowNs() + this.settleHorizonNs;
    const out = await this.pump(() => false, { advanceTimers: this.autoAdvance && due.length === 0, due, horizonNs: horizon });
    return {
      settled: out.reason === "idle",
      reason: out.reason === "done" ? "idle" : out.reason,
      pendingIo: out.pendingIo,
      nextTimerNs: this.nextSleepDueNs(),
    };
  }

  /**
   * Catches the virtual clock up to `nowNs` (tear's `T`), stepping event-by-event over
   * `min(nextSleepNs, nextDormantNs)` and pumping woken fibers to quiet at each exact deadline
   * so self-rescheduling `Effect.sleep` loops (`Schedule.spaced`, retries) and dormant `unref()`'d
   * timers interleave in exact chronological order (T06). Never moves the clock past `nowNs`.
   */
  async catchUp(
    nowNs: bigint,
    hooks?: {
      readonly nextDormantNs?: () => bigint | null;
      readonly onStepStart?: (targetNs: bigint) => void;
      readonly fireDormantAt?: (targetNs: bigint) => void;
      readonly onStepEnd?: () => void;
      readonly shouldStop?: () => boolean;
    },
  ): Promise<SettleReport> {
    const earliestDue = (): bigint | null => {
      const s = this.runtime.nextTimerNs();
      const d = hooks?.nextDormantNs?.() ?? null;
      const sDue = s !== null && s <= nowNs ? s : null;
      const dDue = d !== null && d <= nowNs ? d : null;
      if (sDue === null) return dDue;
      if (dDue === null) return sDue;
      return sDue <= dDue ? sDue : dDue;
    };
    try {
      let steps = 0;
      for (; steps < this.maxQuanta; steps++) {
        if (hooks?.shouldStop?.()) {
          return { settled: true, reason: "idle", pendingIo: [], nextTimerNs: this.nextSleepDueNs() };
        }
        const next = earliestDue();
        if (next === null) break;
        const target = next > this.runtime.nowNs() ? next : this.runtime.nowNs();
        hooks?.onStepStart?.(target);
        try {
          tearShm()?.writeRealtimeNs(target);
          this.runtime.advanceClockToNs(target);
          hooks?.fireDormantAt?.(target);
          if (hooks?.shouldStop?.()) {
            return { settled: true, reason: "idle", pendingIo: [], nextTimerNs: this.nextSleepDueNs() };
          }
          const out = await this.pump(() => false, { advanceTimers: false, due: [] });
          if (out.reason !== "idle" && out.reason !== "done") {
            return {
              settled: false,
              reason: out.reason,
              pendingIo: out.pendingIo,
              nextTimerNs: this.nextSleepDueNs(),
            };
          }
        } finally {
          hooks?.onStepEnd?.();
        }
      }
      if (steps >= this.maxQuanta && earliestDue() !== null) {
        return {
          settled: false,
          reason: "quanta",
          pendingIo: [],
          nextTimerNs: this.nextSleepDueNs(),
        };
      }
      if (hooks?.shouldStop?.()) {
        return { settled: true, reason: "idle", pendingIo: [], nextTimerNs: this.nextSleepDueNs() };
      }
      hooks?.onStepStart?.(nowNs);
      try {
        if (nowNs > this.runtime.nowNs()) {
          tearShm()?.writeRealtimeNs(nowNs);
          this.runtime.advanceClockToNs(nowNs);
        }
        hooks?.fireDormantAt?.(nowNs);
        if (hooks?.shouldStop?.()) {
          return { settled: true, reason: "idle", pendingIo: [], nextTimerNs: this.nextSleepDueNs() };
        }
        const out = await this.pump(() => false, { advanceTimers: false, due: [] });
        return {
          settled: out.reason === "idle",
          reason: out.reason === "done" ? "idle" : out.reason,
          pendingIo: out.pendingIo,
          nextTimerNs: this.nextSleepDueNs(),
        };
      } finally {
        hooks?.onStepEnd?.();
      }
    } finally {
      tearShm()?.writeRealtimeNs(nowNs);
    }
  }

  /** The earliest pending sleep, in virtual nanoseconds, if any (clamped to valid i64/u64). */
  nextSleepDueNs(): bigint | null {
    const next = this.runtime.nextSleepDueNs();
    if (next === null) return null;
    const MAX_DUE_NS = (1n << 63n) - 1n;
    return next > MAX_DUE_NS ? MAX_DUE_NS : next;
  }

  /** No fiber runnable and no sleep due at the current virtual time; the earliest sleep. */
  quiet(): { idle: boolean; nextTimerNs: bigint | null } {
    const next = this.nextSleepDueNs();
    return { idle: this.runnable() === 0 && (next === null || next > this.runtime.nowNs()), nextTimerNs: next };
  }

  /**
   * Drops every fiber, sleep, open I/O and pending run without running finalizers (an evicted
   * node). Runs still awaited reject.
   */
  purge(): void {
    const running = this.running;
    this.running = [];
    this.pendingIo.clear();
    this.runtime.purge();
    for (const e of running) if (!e.done) e.fail(new Error("the node was purged"));
  }

  /** The current step's schedule log. */
  log(): ScheduleLog {
    return this.steps.log();
  }

  /** Cheap scheduling progress counters, without copying the log. */
  progress(): SchedulerProgress {
    return this.steps.progress();
  }

  /** Ends the trial: open I/O and task labels are dropped too, so none of it reaches the next. */
  teardown(): void {
    this.pendingIo.clear();
    this.labels.clear();
    this.runtime.teardown();
  }

  private runnable(): number {
    return this.runtime.pendingWork().runnableTasks;
  }

  /**
   * Runs fibers and moves the clock until `until` holds or nothing more can happen. Calls that
   * don't start together each have a loop here. The loops take turns, so none of them moves the
   * clock or reports the step stuck while another is in the middle of a fiber's turn. A loop that
   * waits for open I/O lets the others go on, since that I/O may need their fibers. The clock
   * doesn't move while a waiting loop is done, since its caller may run more.
   */
  private async pump(
    until: () => boolean,
    mode: { readonly advanceTimers: boolean; readonly due: readonly string[]; readonly horizonNs?: bigint },
  ): Promise<PumpOutcome> {
    const open = () => [...this.pendingIo.values()].map((e) => e.key).filter((k) => !mode.due.includes(k));
    const more = () => until() || this.runnable() > 0 || this.turns!.some((t) => t.until());
    for (let q = 0; q < this.maxQuanta; q++) {
      if (this.turns === null) this.turns = [];
      else await new Promise<void>((resolve) => this.turns!.push({ until, go: resolve }));
      try {
        if (until()) return { done: true, reason: "done", pendingIo: [] };
        if (this.runnable() > 0) {
          // Local I/O completing in the background joins this choice instead of racing it.
          await this.drainLocalIo();
          await this.runtime.settleStep(this.picker);
          continue;
        }
        await microtasks();
        if (more()) continue;
        // Due timers fire at the current virtual time.
        const now = this.runtime.nowNs();
        const due = this.runtime.nextTimerNs();
        if (due !== null && due <= now) {
          this.runtime.advanceClockToNs(now);
          continue;
        }
        if (open().length === 0) {
          // Callbacks of I/O nobody wrapped in `io` that already completed. They may start I/O too.
          await rawMacrotask();
          await microtasks();
          if (more() || open().length > 0) continue;
          const next = this.runtime.nextTimerNs();
          if (mode.advanceTimers && next !== null && (mode.horizonNs === undefined || next <= mode.horizonNs)) {
            this.runtime.advanceClockToNs(next);
            continue;
          }
          return { done: until(), reason: until() ? "done" : "idle", pendingIo: [] };
        }
      } finally {
        this.endTurn();
      }
      const gaveUp = await this.waitOpenIo(until, mode.due);
      if (this.runnable() > 0 || until()) continue;
      // Without giving up, what is open now started after the last of it settled.
      if (gaveUp && open().length > 0) return { done: false, reason: "io", pendingIo: open() };
    }
    return { done: until(), reason: until() ? "done" : "quanta", pendingIo: open() };
  }

  /** Hands the turn to the loop that has waited longest, if one has. */
  private endTurn(): void {
    const next = this.turns!.shift();
    if (next === undefined) this.turns = null;
    else next.go();
  }

  /**
   * Before a choice point, waits for local OS work in flight (`localIo`) to settle, up to
   * `ioDeadlineMs`, and lets its fibers resume, so they join the choice instead of racing it. Other
   * open I/O (`io`, `ioPromise`: peers, stand-ins, deferreds) is never waited for here: the choice
   * goes ahead at once, with no wall-clock time spent.
   */
  /**
   * Waits for open non-due I/O without `rawDelay(1)` polling (which deadlocks under Ring-1 frozen
   * `CLOCK_MONOTONIC`). Under Ring 1, uses bounded `rawMacrotask()` turns; in standalone unit tests
   * outside Ring 1, races the pending I/O promises against a single `ioDeadlineMs` timeout. Returns
   * whether it gave up on I/O that was still open.
   */
  private async waitOpenIo(until: () => boolean, due: readonly string[]): Promise<boolean> {
    const activeEntries = () => [...this.pendingIo.values()].filter((e) => !due.includes(e.key));
    if (isRing1Active()) {
      let idleTurns = 0;
      while (this.runnable() === 0 && !until() && activeEntries().length > 0) {
        const settled = activeEntries().flatMap((e) => (!e.done && e.settled !== null ? [e.settled] : []));
        if (settled.length > 0) {
          idleTurns = 0;
          await Promise.race(settled);
        } else {
          if (++idleTurns > 256) return true;
          await rawMacrotask();
        }
        await microtasks();
      }
      return false;
    }
    let timedOut = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const deadline = new Promise<void>((resolve) => {
      timer = raw.setTimeout(() => {
        timedOut = true;
        resolve();
      }, this.ioDeadlineMs);
    });
    try {
      let idleTurns = 0;
      while (!timedOut && this.runnable() === 0 && !until() && activeEntries().length > 0) {
        const settled = activeEntries().flatMap((e) => (!e.done && e.settled !== null ? [e.settled] : []));
        if (settled.length > 0) {
          idleTurns = 0;
          await Promise.race([Promise.race(settled), deadline]);
        } else {
          if (++idleTurns > 64) return true;
          await Promise.race([rawMacrotask(), deadline]);
        }
        await microtasks();
      }
      return timedOut;
    } finally {
      raw.clearTimeout(timer);
    }
  }

  private async drainLocalIo(): Promise<void> {
    const inFlight: Promise<void>[] = [];
    for (const entry of this.pendingIo.values()) {
      if (entry.local && !entry.done && entry.settled !== null) inFlight.push(entry.settled);
    }
    if (inFlight.length === 0) return;
    if (isRing1Active()) {
      await Promise.all(inFlight);
      await microtasks();
      return;
    }
    let timer: ReturnType<typeof setTimeout> | undefined;
    const deadline = new Promise<void>((resolve) => {
      timer = raw.setTimeout(resolve, this.ioDeadlineMs);
    });
    try {
      await Promise.race([Promise.all(inFlight), deadline]);
    } finally {
      raw.clearTimeout(timer);
    }
    await microtasks();
  }
}
