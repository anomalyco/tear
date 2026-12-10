import * as Clock from "effect/Clock";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import type { TestClock } from "effect/testing/TestClock";

import { type EntrySource } from "./timeline.ts";

export interface ScheduledEffectSleep {
  readonly id: number;
  readonly dueNs: bigint;
  readonly source: EntrySource | null;
  cancelled: boolean;
  readonly wake: () => void;
}

export interface ClockDriverCallbacks {
  getNowNs(): bigint;
  advanceToNs(targetNs: bigint): void;
  registerSleep(dueNs: bigint, wake: () => void): () => void;
  yieldAfterAdjust(): Effect.Effect<void>;
}

export const DEFAULT_EPOCH_MILLIS = 1_700_000_000_000;

/** Upper bound for a virtual sleep deadline: fits signed i64 & protocol u64 (~year 2262). */
const MAX_SLEEP_DUE_NS = (1n << 63n) - 1n;

export interface EffectVirtualClockOptions {
  /** Unix milliseconds at driver time 0 (default {@link DEFAULT_EPOCH_MILLIS}). */
  readonly epochMillis?: number;
  /**
   * The driver's `getNowNs` is already Unix-epoch nanoseconds (tear's system clock `T`), so the
   * clock adds no epoch of its own. Can't be combined with a non-zero `epochMillis`.
   */
  readonly absoluteNs?: boolean;
  /**
   * Refuse `TestClock.adjust` and `setTime`: under a system only tear moves time (default false).
   */
  readonly refuseAdjust?: boolean;
  /**
   * Where monotonic time counts from: `monotonicTimeNanos` reads `getNowNs() - originNs()`.
   * Defaults to 0 (the driver's time as is), or with `absoluteNs` to the driver's time when the
   * clock is made, so monotonic time starts at 0 instead of at Unix time.
   */
  readonly originNs?: () => bigint;
}

/**
 * Deterministic virtual Clock + TestClock for Effect 4.x backed by the runtime timeline's tNs.
 * The second argument is the epoch in Unix milliseconds, or {@link EffectVirtualClockOptions}.
 */
export function createEffectVirtualClock(
  driver: ClockDriverCallbacks,
  options: number | EffectVirtualClockOptions = DEFAULT_EPOCH_MILLIS,
): TestClock {
  const opts: EffectVirtualClockOptions = typeof options === "number" ? { epochMillis: options } : options;
  if (opts.absoluteNs === true && opts.epochMillis !== undefined && opts.epochMillis !== 0) {
    throw new RangeError("absoluteNs reads the driver's time as Unix nanoseconds: it takes no epochMillis");
  }
  const epochMillis = opts.absoluteNs === true ? 0 : (opts.epochMillis ?? DEFAULT_EPOCH_MILLIS);
  if (!Number.isSafeInteger(epochMillis) || epochMillis < 0) {
    throw new RangeError(`epochMillis must be a non-negative safe integer, got ${epochMillis}`);
  }
  const refuse = (what: string): Effect.Effect<void> =>
    Effect.die(new Error(`TestClock.${what} is refused: under a system only tear moves the clock (env.advance)`));
  const epochNs = BigInt(epochMillis) * 1_000_000n;
  const liveClock = Clock.Clock.defaultValue();

  const currentTimeNanosUnsafe = (): bigint => epochNs + driver.getNowNs();
  const currentTimeMillisUnsafe = (): number =>
    epochMillis + Number(driver.getNowNs() / 1_000_000n);
  const startNs = driver.getNowNs();
  const originNs = opts.originNs ?? (opts.absoluteNs === true ? () => startNs : () => 0n);
  const monotonicTimeNanosUnsafe = (): bigint => driver.getNowNs() - originNs();

  const testClock: TestClock = {
    currentTimeMillisUnsafe,
    currentTimeMillis: Effect.sync(currentTimeMillisUnsafe),
    currentTimeNanosUnsafe,
    currentTimeNanos: Effect.sync(currentTimeNanosUnsafe),
    monotonicTimeNanosUnsafe,
    monotonicTimeNanos: Effect.sync(monotonicTimeNanosUnsafe),
    sleep(duration: Duration.Duration): Effect.Effect<void> {
      if (Duration.isZero(duration) || Duration.isNegative(duration)) {
        return Effect.void;
      }
      if (!Duration.isFinite(duration)) {
        return Effect.never;
      }
      const deltaNs = Duration.toNanosUnsafe(duration);
      return Effect.callback<void>((resume) => {
        const rawDueNs = driver.getNowNs() + deltaNs;
        const dueNs = rawDueNs > MAX_SLEEP_DUE_NS ? MAX_SLEEP_DUE_NS : rawDueNs;
        const cancel = driver.registerSleep(dueNs, () => {
          resume(Effect.void);
        });
        return Effect.sync(cancel);
      });
    },
    adjust(duration: Duration.Input): Effect.Effect<void> {
      if (opts.refuseAdjust === true) return refuse("adjust");
      return Effect.gen(function* () {
        const dur = Duration.fromInputUnsafe(duration);
        if (Duration.isPositive(dur) && Duration.isFinite(dur)) {
          const deltaNs = Duration.toNanosUnsafe(dur);
          driver.advanceToNs(driver.getNowNs() + deltaNs);
        }
        yield* driver.yieldAfterAdjust();
      });
    },
    setTime(timestampMillis: number): Effect.Effect<void> {
      if (opts.refuseAdjust === true) return refuse("setTime");
      return Effect.gen(function* () {
        const relMs = Math.max(0, timestampMillis - epochMillis);
        const targetNs = BigInt(Math.floor(relMs)) * 1_000_000n;
        if (targetNs > driver.getNowNs()) {
          driver.advanceToNs(targetNs);
        }
        yield* driver.yieldAfterAdjust();
      });
    },
    withLive<A, E, R>(eff: Effect.Effect<A, E, R>): Effect.Effect<A, E, R> {
      // The live clock reads the OS clock (`Date.now`, `process.hrtime`): never under a system.
      if (opts.refuseAdjust === true) return refuse("withLive") as Effect.Effect<never>;
      return Effect.provideService(eff, Clock.Clock, liveClock);
    },
  };

  return testClock;
}
