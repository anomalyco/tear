import type { HostScheduler, SchedulerSettle } from "./index.ts";
import type { Schedule, ScheduleLog } from "./protocol.ts";
import { StepScheduler, type SchedulerProgress, type StepSchedulerOptions } from "./schedule.ts";
import { raw, rawMacrotask } from "./system/raw.ts";

/** The virtual clock's start: 2026-01-01T00:00:00Z, in Unix-epoch milliseconds. */
export const TASK_EPOCH_MS = 1_767_225_600_000;

const IDLE_QUIET_TURNS = 2;
const ACTIVE_QUIET_TURNS = 8;
const MAX_DRAIN_TURNS = 64;

export interface TaskHostSchedulerOptions extends StepSchedulerOptions {
  /** How far settling may move the virtual clock to fire timers, in milliseconds (default 60 000). */
  readonly settleHorizonMs?: number;
  /** A safety cap on scheduler quanta per `run` or `settle` (default 100 000). */
  readonly maxQuanta?: number;
  /** How long `run()` waits, in real milliseconds, while its own work is pending and a picked task is in flight (default 2000). `settle()` reports idle immediately when no `run()` is active; when it joins an active `run()` whose picked task stalls, it waits with that run up to `ioDeadlineMs` and returns `{ settled: false, reason: "io", pendingIo: [active ∪ held labels] }`. */
  readonly ioDeadlineMs?: number;
}

interface PendingTask {
  readonly id: string;
  readonly label: string;
  readonly run: () => unknown;
  readonly resolve: (value: unknown) => void;
  readonly reject: (error: unknown) => void;
}

interface Timer {
  readonly due: number;
  readonly resolve: () => void;
  readonly reject: (error: unknown) => void;
}

type DriverReason = "done" | "idle" | "io" | "quanta" | "teardown";

/**
 * Runs a plain promise-based app's tasks in-process, letting a `StepScheduler` decide which
 * runnable task runs at each choice point. The app registers a unit of work with
 * `defer(label, fn)`; it runs only when chosen, and its promise settles with the result.
 *
 * Task ids are increasing integers as strings, so without a schedule tasks run in FIFO order.
 * Labels are what schedules and replays address. `hold(prefix)` keeps tasks whose label starts
 * with a prefix unpickable until `release(prefix)` (a delayed link, say).
 *
 * Only this scheduler's own clock is virtual: `now()` starts at 2026-01-01T00:00:00Z and
 * `sleep(ms)` is a timer the loop fires by moving that clock. A host with `scheduler` cannot use
 * `clock: "virtual"` (which adds the builtins runtime and Ring-1 `libtear_det`), so `tear test`
 * runs it in a warm Bun process with Ring-2 engine flags only: the engine PRNG is seeded once at
 * process start rather than per trial, and `Date.now()`, `setTimeout`, and `crypto` are not
 * virtualized. Apps must read time through `now()`, wait through `sleep(ms)`, and use a PRNG
 * seeded from `open`'s `req.seed`.
 *
 * Return it from `Host.scheduler` and the host library starts it each step, sends its decisions,
 * and settles it before `observe`. In `act`, wrap the app's work in `run(...)`.
 */
export class TaskHostScheduler implements HostScheduler {
  readonly steps: StepScheduler;
  private readonly horizonMs: number;
  private readonly maxQuanta: number;
  private readonly ioDeadlineMs: number;
  private readonly tasks = new Map<string, PendingTask>();
  private readonly activeTasks = new Map<string, string>();
  private readonly activityWaiters = new Set<() => void>();
  private timers: Timer[] = [];
  private held: string[] = [];
  private nextId = 0;
  private clock = TASK_EPOCH_MS;
  private driverPromise: Promise<DriverReason> | null = null;
  private pumpHorizon = -Infinity;
  private waiters = 0;
  private settleWaiters = 0;
  private active = 0;
  private activity = 0;
  /** Activity that marks real progress (a task finishing, deferred or picked, or a timer firing). */
  private progressTicks = 0;
  private idleActivity = -1;
  private generation = 0;

  constructor(opts: TaskHostSchedulerOptions = {}) {
    this.steps = new StepScheduler(opts);
    this.horizonMs = opts.settleHorizonMs ?? 60_000;
    this.maxQuanta = opts.maxQuanta ?? 100_000;
    this.ioDeadlineMs = opts.ioDeadlineMs ?? 2_000;
  }

  /** The virtual clock, in Unix-epoch milliseconds. */
  now(): number {
    return this.clock;
  }

  /** Registers `fn` as a task, to run when the scheduler picks it; its promise settles with the result. */
  defer<T>(label: string, fn: () => T | Promise<T>): Promise<T> {
    const id = String(++this.nextId);
    let resolve!: (value: T | PromiseLike<T>) => void;
    let reject!: (error: unknown) => void;
    const promise = new Promise<T>((res, rej) => {
      resolve = res;
      reject = rej;
    });
    // A fire-and-forget task (a push, say) must not crash the host with an unhandled rejection.
    promise.catch(() => {});
    this.tasks.set(id, { id, label, run: fn, resolve: resolve as (value: unknown) => void, reject });
    this.progressTicks++;
    this.bump();
    return promise;
  }

  /** Keeps tasks whose label starts with `prefix` from running until `release(prefix)`. */
  hold(prefix: string): void {
    if (!this.held.includes(prefix)) this.held.push(prefix);
  }

  /** Makes tasks held by `prefix` runnable again. */
  release(prefix: string): void {
    this.held = this.held.filter((held) => held !== prefix);
  }

  /** A virtual timer: resolves when the loop moves the clock to its due time. */
  sleep(ms: number): Promise<void> {
    if (!Number.isFinite(ms) || ms < 0) throw new RangeError(`sleep needs a non-negative number of ms, got ${ms}`);
    let resolve!: () => void;
    let reject!: (error: unknown) => void;
    const promise = new Promise<void>((res, rej) => {
      resolve = res;
      reject = rej;
    });
    // A fire-and-forget sleep must not crash the host with an unhandled rejection on teardown.
    promise.catch(() => {});
    this.timers.push({ due: this.clock + ms, resolve, reject });
    this.bump();
    return promise;
  }

  /** Moves the virtual clock forward by `ms`, firing every timer due on the way, in order. */
  advance(ms: number): void {
    if (!Number.isFinite(ms) || ms < 0) throw new RangeError(`advance needs a non-negative number of ms, got ${ms}`);
    this.moveTo(this.clock + ms);
  }

  /** Starts a request of a step with tear's schedule for it (its turn is a continuation). */
  begin(schedule: Schedule | undefined, continuation = false): void {
    this.steps.begin(schedule, continuation);
  }

  /** Runs `work` and drives the loop until its promise settles. Overlapping calls share one driver and resolve independently. */
  async run<T>(work: () => T | Promise<T>): Promise<T> {
    type State = { done: false } | { done: true; ok: true; value: T } | { done: true; ok: false; error: unknown };
    const holder: { state: State } = { state: { done: false } };
    const gen = this.generation;
    let counted = true;
    const releaseWaiter = () => {
      if (!counted) return;
      counted = false;
      if (this.generation === gen) {
        this.waiters = Math.max(0, this.waiters - 1);
        this.bump();
      }
    };
    let notifyDone!: () => void;
    const workDone = new Promise<"work">((resolve) => {
      notifyDone = () => resolve("work");
    });
    this.waiters++;
    this.bump();
    let result: Promise<T>;
    try {
      result = Promise.resolve(work());
    } catch (error) {
      result = Promise.reject(error);
    }
    result.then(
      (value) => {
        holder.state = { done: true, ok: true, value };
        releaseWaiter();
        notifyDone();
      },
      (error: unknown) => {
        holder.state = { done: true, ok: false, error };
        releaseWaiter();
        notifyDone();
      },
    );
    try {
      let reason: DriverReason = "done";
      const horizon = this.clock + this.horizonMs;
      while (!holder.state.done) {
        if (this.generation !== gen) {
          reason = "teardown";
          break;
        }
        const driver = this.ensureDriver(gen, horizon);
        const winner = await Promise.race([workDone, driver]);
        if (winner === "work" || holder.state.done) break;
        reason = winner;
        if (reason === "idle") {
          // Work awaiting settle() or a peer run() resumes on the microtasks after the driver finishes.
          await Promise.resolve();
          await Promise.resolve();
          if (holder.state.done) break;
          if (this.generation === gen && this.activity !== this.idleActivity) continue;
          break;
        }
        if (reason !== "done") break;
      }
      const state = holder.state;
      if (state.done) {
        if (state.ok) return state.value;
        throw state.error;
      }
      if (reason === "teardown" || this.generation !== gen) {
        throw new Error("TaskHostScheduler: the trial was torn down");
      }
      const after = reason === "io" ? ` after ${this.ioDeadlineMs} ms` : "";
      throw new Error(`TaskHostScheduler.run: the work is blocked (${reason})${after}${this.pendingSummary()}`);
    } finally {
      releaseWaiter();
    }
  }

  /**
   * Runs the step's remaining work until no task is runnable and no timer is due within the horizon.
   * If `run()` is driving the loop, joins it and keeps pumping until idle after active runs settle.
   */
  async settle(): Promise<SchedulerSettle> {
    const gen = this.generation;
    const horizon = this.clock + this.horizonMs;
    this.settleWaiters++;
    let reason: DriverReason = "idle";
    try {
      for (;;) {
        if (this.generation !== gen) {
          reason = "teardown";
          break;
        }
        reason = await this.ensureDriver(gen, horizon);
        if (this.generation !== gen) {
          reason = "teardown";
          break;
        }
        if (reason !== "done") break;
      }
    } finally {
      if (this.generation === gen) {
        this.settleWaiters = Math.max(0, this.settleWaiters - 1);
        this.bump();
      }
    }
    if (reason === "teardown" || this.generation !== gen) {
      return {
        settled: false,
        reason: "teardown",
        pendingIo: [],
        nextTimerNs: null,
      };
    }
    const io = reason === "io";
    return {
      settled: reason !== "quanta" && !io,
      reason,
      pendingIo: io ? [...new Set([...this.activeLabels(), ...this.heldLabels()])] : this.heldLabels(),
      nextTimerNs: this.nextTimerNs(),
    };
  }

  /** The current step's schedule log. */
  log(): ScheduleLog {
    return this.steps.log();
  }

  /** Cheap scheduling progress counters, without copying the log. */
  progress(): SchedulerProgress {
    return this.steps.progress();
  }

  /** Drops every pending task and timer, rejecting their promises. */
  teardown(): void {
    const tasks = [...this.tasks.values()];
    const timers = this.timers;
    this.tasks.clear();
    this.activeTasks.clear();
    this.timers = [];
    this.held = [];
    this.driverPromise = null;
    this.pumpHorizon = -Infinity;
    this.waiters = 0;
    this.settleWaiters = 0;
    this.generation++;
    this.active = 0;
    this.bump();
    this.idleActivity = -1;
    const err = new Error("TaskHostScheduler: the trial was torn down");
    for (const task of tasks) task.reject(err);
    for (const timer of timers) timer.reject(err);
  }

  private ensureDriver(gen: number, horizon: number): Promise<DriverReason> {
    this.pumpHorizon = Math.max(this.pumpHorizon, horizon);
    if (this.driverPromise === null) {
      let p!: Promise<DriverReason>;
      p = (async () => {
        try {
          return await this.pump(gen);
        } finally {
          if (this.driverPromise === p) {
            this.driverPromise = null;
            this.pumpHorizon = -Infinity;
          }
        }
      })();
      this.driverPromise = p;
    }
    return this.driverPromise;
  }

  private shouldStop(gen: number): boolean {
    return this.generation !== gen || (this.waiters === 0 && this.settleWaiters === 0);
  }

  private async pump(gen: number): Promise<DriverReason> {
    let timerFired = false;
    let stallDeadline: number | null = null;
    let seenProgress = this.progressTicks;
    const clearStallOnProgress = () => {
      if (this.progressTicks !== seenProgress) {
        seenProgress = this.progressTicks;
        stallDeadline = null;
      }
    };
    for (let quantum = 0; quantum < this.maxQuanta; quantum++) {
      if (this.generation !== gen) return "teardown";
      if (this.waiters === 0 && this.settleWaiters === 0) return "done";
      clearStallOnProgress();
      await this.drain(gen, timerFired);
      timerFired = false;
      if (this.generation !== gen) return "teardown";
      if (this.waiters === 0 && this.settleWaiters === 0) return "done";
      clearStallOnProgress();
      const runnable = [...this.tasks.values()].filter((task) => !this.isHeld(task.label));
      if (runnable.length > 0) {
        const chosen = this.steps.pick(runnable.map((task) => ({ id: task.id, label: task.label })));
        const task = this.tasks.get(chosen.id)!;
        this.tasks.delete(task.id);
        this.active++;
        this.activeTasks.set(task.id, task.label);
        this.progressTicks++;
        let finished = false;
        const finish = () => {
          if (finished) return;
          finished = true;
          if (this.generation === gen) {
            this.active = Math.max(0, this.active - 1);
            this.activeTasks.delete(task.id);
            this.progressTicks++;
            this.bump();
          }
        };
        try {
          Promise.resolve(task.run()).then(
            (value) => {
              finish();
              task.resolve(value);
            },
            (error: unknown) => {
              finish();
              task.reject(error);
            },
          );
        } catch (error) {
          finish();
          task.reject(error);
        }
        continue;
      }
      const next = this.earliestTimer();
      if (next !== null && next.due <= this.pumpHorizon) {
        this.moveTo(next.due);
        timerFired = true;
        continue;
      }
      if (this.active > 0 && this.waiters > 0 && this.tasks.size === 0 && next === null) {
        clearStallOnProgress();
        if (stallDeadline === null) stallDeadline = raw.performanceNow() + this.ioDeadlineMs;
        const remaining = stallDeadline - raw.performanceNow();
        if (remaining <= 0) return "io";
        const waited = await this.waitActive(remaining);
        if (this.generation !== gen) return "teardown";
        clearStallOnProgress();
        if (waited === "timeout") {
          if (stallDeadline === null) continue;
          if (this.active > 0 && this.waiters > 0 && this.tasks.size === 0 && this.earliestTimer() === null) return "io";
        }
        continue;
      }
      stallDeadline = null;
      this.idleActivity = this.activity;
      return "idle";
    }
    return "quanta";
  }

  /**
   * Lets pending promise continuations and macrotasks run until activity settles. Tracks picked
   * tasks, in-flight `run()` work, and freshly fired timers, requiring consecutive quiet macrotasks
   * (more while work is active, bounded at `MAX_DRAIN_TURNS` so work awaiting another deferred
   * task or timer yields back to `pump`). When nothing else can run and `run()` is awaiting its
   * work while a picked task is pending with no held task or timer blocking it, `pump` waits for
   * that task up to `ioDeadlineMs` instead of reporting idle. `settle()` reports idle
   * immediately when no `run()` is active; when it joins an active `run()` whose picked task
   * stalls, it waits with that run up to `ioDeadlineMs` and returns
   * `{ settled: false, reason: "io", pendingIo: [active ∪ held labels] }`. Work waiting on real
   * I/O outside any picked task is not seen.
   */
  private async drain(gen: number, timerFired: boolean): Promise<void> {
    let seen = this.activity;
    let quiet = 0;
    for (let turn = 0; turn < MAX_DRAIN_TURNS; turn++) {
      if (this.shouldStop(gen)) return;
      await rawMacrotask();
      if (this.shouldStop(gen)) return;
      if (this.activity !== seen) {
        seen = this.activity;
        quiet = 0;
      } else {
        quiet++;
        const limit = timerFired || this.active > 0 || this.waiters > 0 ? ACTIVE_QUIET_TURNS : IDLE_QUIET_TURNS;
        if (quiet >= limit) return;
      }
    }
  }

  /** Moves the clock to `target`, firing due timers in order at their own times. */
  private moveTo(target: number): void {
    for (;;) {
      const next = this.earliestTimer();
      if (next === null || next.due > target) break;
      this.timers = this.timers.filter((timer) => timer !== next);
      if (next.due > this.clock) this.clock = next.due;
      this.progressTicks++;
      this.bump();
      next.resolve();
    }
    if (target > this.clock) this.clock = target;
  }

  private earliestTimer(): Timer | null {
    let earliest: Timer | null = null;
    for (const timer of this.timers) if (earliest === null || timer.due < earliest.due) earliest = timer;
    return earliest;
  }

  private bump(): void {
    this.activity++;
    if (this.activityWaiters.size === 0) return;
    const waiters = [...this.activityWaiters];
    this.activityWaiters.clear();
    for (const wake of waiters) wake();
  }

  /** Waits for the next activity bump or `ms`, whichever comes first. */
  private async waitActive(ms: number): Promise<"changed" | "timeout"> {
    let wake!: () => void;
    const changed = new Promise<"changed">((resolve) => {
      wake = () => resolve("changed");
    });
    this.activityWaiters.add(wake);
    let timer: ReturnType<typeof setTimeout> | undefined;
    let timedOut = false;
    const deadline = new Promise<"timeout">((resolve) => {
      timer = raw.setTimeout(() => {
        timedOut = true;
        resolve("timeout");
      }, ms);
    });
    try {
      await Promise.race([changed, deadline]);
    } finally {
      this.activityWaiters.delete(wake);
      if (timer !== undefined) raw.clearTimeout(timer);
    }
    return timedOut ? "timeout" : "changed";
  }

  private isHeld(label: string): boolean {
    return this.held.some((prefix) => label.startsWith(prefix));
  }

  private heldLabels(): string[] {
    const labels = new Set<string>();
    for (const task of this.tasks.values()) if (this.isHeld(task.label)) labels.add(task.label);
    return [...labels];
  }

  private activeLabels(): string[] {
    return [...this.activeTasks.values()];
  }

  private nextTimerNs(): bigint | null {
    const next = this.earliestTimer();
    if (next === null) return null;
    const whole = Math.trunc(next.due);
    return BigInt(whole) * 1_000_000n + BigInt(Math.round((next.due - whole) * 1e6));
  }

  private pendingSummary(): string {
    const parts: string[] = [];
    const active = this.activeLabels();
    if (active.length > 0) parts.push(`active: ${active.join(", ")}`);
    const held = this.heldLabels();
    if (this.tasks.size > 0) {
      parts.push(`${this.tasks.size} task(s) pending${held.length === 0 ? "" : `, held: ${held.join(", ")}`}`);
    }
    const next = this.earliestTimer();
    if (next !== null) parts.push(`next timer in ${next.due - this.clock} ms`);
    return parts.length === 0 ? "" : `: ${parts.join("; ")}`;
  }
}
