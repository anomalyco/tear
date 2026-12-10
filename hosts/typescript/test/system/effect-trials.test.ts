import { describe, expect, test } from "bun:test";
import { Clock, Effect } from "effect";
import { EffectHostScheduler, effectRuntime } from "../../src/effect/index.ts";
import { TEAR_EPOCH_NS, raw } from "../../src/system/index.ts";
const rawDelay = (ms: number) => new Promise<void>((r) => raw.setTimeout(r, ms));

const T = TEAR_EPOCH_NS;
const SECOND = 1_000_000_000n;

describe("trials are isolated (review v2 SF5)", () => {
  test("absoluteNs without startNs starts at T: wall time 2026-01-01, monotonic time from 0", async () => {
    const rt = effectRuntime({ absoluteNs: true });
    rt.attachTrial({ trialSeed: 1n });
    expect(rt.nowNs()).toBe(T);
    const [millis, mono] = await rt.runEffect(
      Effect.all([Clock.currentTimeMillis, Effect.clockWith((c) => Effect.sync(() => c.monotonicTimeNanosUnsafe()))]),
      { yieldBeforeStart: false },
    );
    expect(new Date(millis).toISOString()).toBe("2026-01-01T00:00:00.000Z");
    expect(mono).toBe(0n);
    rt.teardown();

    const sched = new EffectHostScheduler({ autoAdvance: false, runtime: { absoluteNs: true } });
    expect(sched.runtime.nowNs()).toBe(T);
    sched.teardown();
  });

  test("a new trial after an aborted one (no teardown) never runs the old trial's fibers or sleeps", async () => {
    const rt = effectRuntime();
    rt.attachTrial({ trialSeed: 1n });
    const log: string[] = [];
    rt.fork(
      Effect.ensuring(
        Effect.andThen(Effect.promise(() => rawDelay(10)), Effect.sync(() => log.push("old fiber resumed"))),
        Effect.sync(() => log.push("old finalizer")),
      ),
    );
    rt.fork(Effect.andThen(Effect.sleep("1 second"), Effect.sync(() => log.push("old sleep woke"))));
    for (let i = 0; i < 4; i++) {
      rt.pump(64);
      await Promise.resolve();
    }
    expect(rt.pendingWork()).toMatchObject({ runnableTasks: 0, hasPendingTimers: true });

    // The trial is abandoned: the next one starts without teardown.
    rt.attachTrial({ trialSeed: 2n });
    await rawDelay(30);
    expect(rt.pendingWork()).toMatchObject({ runnableTasks: 0, unfinishedTasks: 0, hasPendingTimers: false });
    rt.advanceClockToNs(5n * SECOND);
    rt.pump(64);
    expect(log).toEqual([]);

    // The new trial runs normally.
    expect(await rt.runEffect(Effect.as(Effect.promise(() => rawDelay(1)), "new"), { yieldBeforeStart: false })).toBe("new");
    rt.teardown();
  });
});
