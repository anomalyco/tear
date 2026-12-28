/**
 * `clock: "virtual"` for a single-node host: the app runs on the `builtins()` runtime's patched
 * globals, its timers on a virtual clock that moves only when the host moves it. A 300 000 ms
 * timeout costs nothing: `clock.advanceMs(300_000)` fires every timer due on the way, in due order,
 * each reading its own due time as now.
 */
import { createVirtualClock, type VirtualClock } from "./system/contract.ts";
import type { TimerKind } from "./system/hooks.ts";
import type { BuiltinsRuntime } from "./builtins/runtime.ts";
import { rawMacrotask } from "./system/raw.ts";

export type { TimerKind };

/**
 * The virtual clock a `clock: "virtual"` host's `open` gets (`req.clock`). Its moves
 * (`advanceMs`, `advanceToNextTimer`, `runAllTimers`) run one at a time in call order, so two
 * started together (a concurrent step's acts) take turns, each from where the one before left it.
 */
export interface VirtualHostClock {
  /** Virtual now, Unix-epoch milliseconds (what `Date.now()` reads in the app). */
  nowMs(): number;
  /** Virtual now, Unix-epoch nanoseconds. */
  nowNs(): bigint;
  /** Moves the clock `ms` ahead, firing every timer due on the way. */
  advanceMs(ms: number): Promise<void>;
  /** Moves the clock to the earliest pending timer and fires it: how far it moved, in ms, or `null` with none pending. */
  advanceToNextTimer(): Promise<number | null>;
  /**
   * Fires pending timers, earliest first, until none is left: how many fired. Stops with an
   * error past `maxTimers` (default 10 000; an interval never runs out) or once the next timer is
   * more than `maxMs` ahead of where it started (it stays pending).
   */
  runAllTimers(opts?: { maxMs?: number; maxTimers?: number }): Promise<number>;
  /** The node's pending timers, earliest first; `dueMs` is Unix-epoch milliseconds. */
  pendingTimers(): { kind: TimerKind; dueMs: number; refd: boolean }[];
}

const MS = 1_000_000n;
const MAX_U64_NS = (1n << 64n) - 1n;

/** A trial's virtual clock: the clock `T` the runtime reads, and the handle the host gets. */
export interface VirtualTrialClock {
  readonly clock: VirtualClock;
  readonly handle: VirtualHostClock;
}

/** The clock for a trial opened at `startNs`, driving `runtime`'s node `node`. */
export function virtualTrialClock(runtime: BuiltinsRuntime, node: string, startNs: bigint): VirtualTrialClock {
  const clock = createVirtualClock(startNs);
  /** The clock follows each timer as it fires, so `nowMs()` is what `Date.now()` reads in it. */
  const onFire = (dueNs: bigint) => {
    if (dueNs > clock.nowNs()) clock.setNowNs(dueNs);
  };
  /** Fires the timers due by `target`, then reaches it (not when a timer threw): how many fired. */
  const advanceTo = async (target: bigint, maxTimers?: number): Promise<number> => {
    const fired = await runtime.advance(node, target > clock.nowNs() ? target : clock.nowNs(), maxTimers === undefined ? { onFire } : { onFire, maxTimers });
    if (target > clock.nowNs()) clock.setNowNs(target);
    return fired;
  };
  const next = (): bigint | null => {
    let due: bigint | null = null;
    for (const t of runtime.pendingTimers(node)) if (due === null || t.dueNs < due) due = t.dueNs;
    return due;
  };
  /** The earliest due time once the microtasks already queued have run: they may still set, clear or refresh a timer. */
  const settledNext = async (): Promise<bigint | null> => {
    if (next() !== null) await rawMacrotask();
    return next();
  };
  const duration = (what: string, ms: number) => {
    if (!Number.isFinite(ms) || ms < 0) throw new RangeError(`${what}: ${ms} isn't a duration (a finite number of ms, 0 or more)`);
    const whole = Math.trunc(ms);
    if (whole > 18_446_744_073_709) throw new RangeError(`${what}: ${ms}ms exceeds u64 nanosecond clock limit`);
    const ns = BigInt(whole) * MS + BigInt(Math.round((ms - whole) * 1e6));
    if (ns > MAX_U64_NS) throw new RangeError(`${what}: ${ms}ms exceeds u64 nanosecond clock limit`);
    return ns;
  };
  /**
   * Moves run one at a time, in call order (two acts of a concurrent step may both move the clock
   * in one tick): each starts from where the one before it left the clock. Arguments are checked
   * at the call.
   */
  const queued = <A>(move: () => Promise<A>): Promise<A> => runtime.serialize(node, move);
  const handle: VirtualHostClock = {
    nowMs: () => Number(clock.nowNs() / MS),
    nowNs: () => clock.nowNs(),
    async advanceMs(ms) {
      const by = duration("clock.advanceMs", ms);
      await queued(async () => {
        const target = clock.nowNs() + by;
        if (target > MAX_U64_NS) {
          throw new RangeError(`clock.advanceMs: advancing by ${ms}ms would exceed u64 nanosecond clock limit`);
        }
        await advanceTo(target);
      });
    },
    async advanceToNextTimer() {
      return queued(async () => {
        const due = await settledNext();
        if (due === null) return null;
        const from = clock.nowNs();
        await advanceTo(due);
        return Number((due > from ? due - from : 0n) / MS);
      });
    },
    async runAllTimers(opts = {}) {
      const maxTimers = opts.maxTimers ?? 10_000;
      if (!Number.isInteger(maxTimers) || maxTimers < 0) throw new RangeError(`clock.runAllTimers: maxTimers ${maxTimers} isn't a count`);
      const maxMs = opts.maxMs === undefined ? null : duration("clock.runAllTimers: maxMs", opts.maxMs);
      return queued(async () => {
        const limit = maxMs === null ? null : clock.nowNs() + maxMs;
        let fired = 0;
        for (let due = await settledNext(); ; due = next()) {
          if (due === null || (limit !== null && due > limit)) return fired;
          if (fired >= maxTimers) {
            throw new Error(`clock.runAllTimers: fired ${maxTimers} timers and still more pending (an interval never runs out; pass maxMs)`);
          }
          try {
            fired += await advanceTo(due, maxTimers - fired);
          } catch (err) {
            if (err instanceof Error && /^builtins\(\): node .+ fired \d+ timers/.test(err.message)) {
              throw new Error(`clock.runAllTimers: fired ${maxTimers} timers and still more pending (an interval never runs out; pass maxMs)`);
            }
            throw err;
          }
        }
      });
    },
    pendingTimers: () => runtime.pendingTimers(node).map((t) => ({ kind: t.kind, dueMs: Number(t.dueNs / MS), refd: t.refd })),
  };
  return { clock, handle };
}
