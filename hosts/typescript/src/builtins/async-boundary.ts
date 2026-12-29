/**
 * Pre-execution async boundary scheduler for `builtins()` (Phase 2A / Spike 3).
 *
 * When `--schedule` is active on `runtime:<node>`, concurrent local async I/O operations
 * (`node:fs/promises`, `FileHandle`, `node:fs` callbacks, `Bun.file`/`Bun.write`, async
 * `node:zlib`, async `node:crypto`/`subtle`, `Atomics.waitAsync`) and equal-deadline timers
 * are held *before* OS execution and picked one at a time via `StepScheduler`.
 *
 * Enforces all 3 Spike-3 soundness rules:
 * 1. Scoped strictly to `builtins()` (never runs ahead of `EffectHostScheduler.drainLocalIo()`).
 * 2. Wraps `FileHandle` methods on `fsp.open()` and supports `withoutGate()` for host I/O.
 * 3. Includes caller `file:line` in op labels (paired with `StepScheduler`'s `resolveLabel` dup indexing).
 */
import { AsyncLocalStorage } from "node:async_hooks";
import type { Schedule, ScheduleLog } from "../protocol.ts";
import { StepScheduler, type TaskRef } from "../schedule.ts";

export interface ReadyAsyncOp extends TaskRef {
  readonly id: string;
  readonly label: string;
  run(): Promise<void>;
}

const STORES_KEY = Symbol.for("@tear/host/builtins/stores");
type ProcessWithStores = typeof process & { [STORES_KEY]?: Map<string, AsyncLocalStorage<unknown>> };

/**
 * tear's own stores, by name. They're on `process` because a Jest test file loads its own copy of
 * this module in a `vm` context, while the timer hooks run in the outer realm's: both must see the
 * same stores, and `globalThis` differs between them.
 */
const tearStores = ((process as ProcessWithStores)[STORES_KEY] ??= new Map());

function storeByKey<T>(key: string): AsyncLocalStorage<T> {
  let store = tearStores.get(key);
  if (store === undefined) tearStores.set(key, (store = new AsyncLocalStorage<unknown>()));
  return store as AsyncLocalStorage<T>;
}

/**
 * The `AsyncLocalStorage` for a piece of tear's own state, which `captureContext()` leaves out.
 * Every copy of the module that asks for `name` gets the same one.
 */
export function tearStorage<T>(name: string): AsyncLocalStorage<T> {
  return storeByKey<T>(`tear:${name}`);
}

/**
 * `tearStorage()` for a package outside `@tear/host`. `pkg` and `name` are encoded as a JSON pair
 * in a disjoint namespace, so no `(pkg, name)` pair can collide with tear's internal stores or with
 * a different `(pkg, name)` pair even if either contains `/` or `:`.
 */
export function packageStorage<T>(pkg: string, name: string): AsyncLocalStorage<T> {
  return storeByKey<T>(`pkg:${JSON.stringify([pkg, name])}`);
}

const bypassStorage = tearStorage<boolean>("withoutGate");
let bypassDepth = 0;

/**
 * Runs `fn` bypassing `AsyncBoundaryScheduler` gating (for `tear`'s own PNG recorder / IPC I/O).
 * Retains bypass across `await` boundaries via `AsyncLocalStorage` as well as synchronous calls.
 */
export function withoutGate<T>(fn: () => T): T {
  bypassDepth++;
  try {
    return bypassStorage.run(true, fn);
  } finally {
    bypassDepth--;
  }
}

export function isGateBypassed(): boolean {
  return bypassDepth > 0 || bypassStorage.getStore() === true;
}

/**
 * The app's async context, for running a callback later: every `AsyncLocalStorage` store as it is
 * now, except tear's own (`tearStorage()`). Those stay as they are where the callback runs, so a
 * timer doesn't take a `withoutGate()` bypass, a `gates.task()` name (part of the labels replay
 * matches on), a `withSchedule()` scope or a Durable Object's transaction with it.
 */
export function captureContext(): <R>(fn: () => R) => R {
  const inContext = AsyncLocalStorage.snapshot();
  return <R>(fn: () => R): R => {
    const current = Array.from(tearStores.values(), (store) => [store, store.getStore()] as const);
    return inContext(() => {
      let run = fn;
      for (const [store, value] of current) {
        if (store.getStore() === value) continue;
        const next = run;
        run = () => store.run(value, next);
      }
      return run();
    });
  };
}

/**
 * Pre-execution async I/O and equal-deadline timer scheduler for one `builtins()` node.
 * Inactive (zero overhead, direct execution) when `schedule === undefined`.
 */
export interface SavedScheduleState {
  readonly steps: StepScheduler;
  readonly active: boolean;
  readonly nextId: number;
  readonly drainedDecisions: number;
  readonly drainedForced: number;
}

export class AsyncBoundaryScheduler {
  private _steps: StepScheduler;
  private active = false;
  private nextId = 1;
  private ready: ReadyAsyncOp[] = [];
  private drainedDecisions = 0;
  private drainedForced = 0;

  constructor(steps = new StepScheduler()) {
    this._steps = steps;
  }

  get steps(): StepScheduler {
    return this._steps;
  }

  get enabled(): boolean {
    return this.active;
  }

  begin(schedule: Schedule | undefined): void {
    this.active = schedule !== undefined;
    this.nextId = 1;
    this._steps.begin(schedule);
    this.drainedDecisions = 0;
    this.drainedForced = 0;
  }

  /** Pushes a nested schedule onto a fresh StepScheduler, returning the outer state to restore verbatim. */
  pushSchedule(schedule: Schedule): SavedScheduleState {
    // Validate the incoming schedule before mutating any outer state.
    const nextSteps = new StepScheduler();
    nextSteps.begin(schedule);
    const saved: SavedScheduleState = {
      steps: this._steps,
      active: this.active,
      nextId: this.nextId,
      drainedDecisions: this.drainedDecisions,
      drainedForced: this.drainedForced,
    };
    this._steps = nextSteps;
    this.active = true;
    this.nextId = 1;
    this.drainedDecisions = 0;
    this.drainedForced = 0;
    return saved;
  }

  /** Restores an outer StepScheduler instance and cursor saved by {@link pushSchedule}. */
  restoreSchedule(saved: SavedScheduleState): void {
    this._steps = saved.steps;
    this.active = saved.active;
    this.nextId = saved.nextId;
    this.drainedDecisions = saved.drainedDecisions;
    this.drainedForced = saved.drainedForced;
  }

  hasReadyOps(): boolean {
    return this.ready.length > 0;
  }

  pendingCount(): number {
    return this.ready.length;
  }

  /**
   * Enqueues a pre-execution async I/O thunk. When gating is disabled or bypassed via
   * `withoutGate()`, invokes `rawThunk` immediately and tracks it via `trackInFlight`.
   * If `signal` aborts while the op is queued, removes it from `ready` and rejects immediately.
   */
  enqueue<T>(
    label: string,
    rawThunk: () => Promise<T>,
    trackInFlight: (work: Promise<unknown>) => void,
    signal?: AbortSignal,
  ): Promise<T> {
    if (!this.active || isGateBypassed()) {
      const p = rawThunk();
      trackInFlight(p);
      return p;
    }
    if (signal?.aborted) {
      return Promise.reject(signal.reason ?? new DOMException("The operation was aborted", "AbortError"));
    }
    const id = `io:${String(this.nextId++).padStart(8, "0")}`;
    let resolveOut!: (v: T) => void;
    let rejectOut!: (e: unknown) => void;
    const out = new Promise<T>((res, rej) => {
      resolveOut = res;
      rejectOut = rej;
    });
    let finished = false;
    const onAbort = () => {
      if (finished) return;
      finished = true;
      this.ready = this.ready.filter((x) => x !== op);
      rejectOut(signal!.reason ?? new DOMException("The operation was aborted", "AbortError"));
    };
    const op: ReadyAsyncOp = {
      id,
      label,
      run: async () => {
        if (finished) return;
        finished = true;
        signal?.removeEventListener("abort", onAbort);
        try {
          // Run rawThunk inside withoutGate() so nested internal FS calls (e.g. Bun fsp.opendir
          // calling fs.opendir, Node fsp.cp({ recursive: true }) calling readdir/lstat/copyFile)
          // never re-enter the gate and deadlock stepNext().
          const res = await withoutGate(() => {
            const p = rawThunk();
            trackInFlight(p);
            return p;
          });
          resolveOut(res);
        } catch (err) {
          rejectOut(err);
        }
      },
    };
    if (signal !== undefined) signal.addEventListener("abort", onAbort, { once: true });
    this.ready.push(op);
    return out;
  }

  /** Picks one ready async op via `StepScheduler` and executes it to completion. */
  async stepNext(): Promise<boolean> {
    if (this.ready.length === 0) return false;
    const chosen = this.steps.pick(this.ready);
    this.ready = this.ready.filter((op) => op !== chosen);
    await chosen.run();
    return true;
  }

  /** Picks one timer among equal-deadline due timers via `StepScheduler`. */
  pickEqualTimer<T extends TaskRef>(batch: readonly T[]): T {
    if (!this.active || batch.length <= 1) return batch[0]!;
    return this.steps.pick(batch);
  }

  drainDecisions(): ScheduleLog {
    const log = this.steps.log();
    const forced = log.forced ?? 0;
    const out: ScheduleLog = {
      decisions: log.decisions.slice(this.drainedDecisions),
      forced: forced - this.drainedForced,
    };
    const ids = new Set(out.decisions.flatMap((d) => d.runnable));
    const labels = Object.entries(log.labels ?? {}).filter(([id]) => ids.has(id));
    if (labels.length > 0) out.labels = Object.fromEntries(labels);
    this.drainedDecisions = log.decisions.length;
    this.drainedForced = forced;
    return out;
  }

  clear(): void {
    this.ready = [];
    this.active = false;
    this.nextId = 1;
    this.drainedDecisions = 0;
    this.drainedForced = 0;
  }
}
