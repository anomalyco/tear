import { describe, expect, test } from "bun:test";
import { Clock, Deferred, Effect } from "effect";
import { TestClock } from "effect/testing";
import { EffectHostScheduler, createEffectVirtualClock, effectRuntime, labelTask } from "../../src/effect/index.ts";
import { TEAR_EPOCH_NS, raw } from "../../src/system/index.ts";

const T = TEAR_EPOCH_NS;
const SECOND = 1_000_000_000n;

describe("choice points never wait in wall-clock time (review B2)", () => {
  /** A fiber waits on in-band I/O that another runnable fiber completes. */
  const program = (sched: EffectHostScheduler) =>
    Effect.gen(function* () {
      const d = yield* Deferred.make<string>();
      const spin = (name: string, n: number) =>
        labelTask(
          name,
          Effect.gen(function* () {
            for (let i = 0; i < n; i++) yield* Effect.yieldNow;
          }),
        );
      const [got] = yield* Effect.all(
        [
          labelTask("waiter", sched.io(Deferred.await(d), "peer")),
          Effect.andThen(spin("producer", 10), Deferred.succeed(d, "reply")),
          spin("bystander", 10),
        ],
        { concurrency: "unbounded" },
      );
      return got;
    });

  test("an open wait that depends on a runnable fiber adds no stall, and replays the same decisions", async () => {
    const runs: { elapsed: number; points: number; log: unknown }[] = [];
    for (let i = 0; i < 3; i++) {
      const sched = new EffectHostScheduler({ ioDeadlineMs: 50 });
      sched.begin({ strategy: "random", seed: 11n });
      const t = raw.performanceNow();
      expect(await sched.run(program(sched))).toBe("reply");
      const elapsed = raw.performanceNow() - t;
      const log = sched.log();
      runs.push({ elapsed, points: log.decisions.length, log });
      sched.teardown();
    }
    for (const r of runs) {
      expect(r.points).toBeGreaterThan(5);
      // Each choice point costs well under 5 ms (the old drain waited up to ioDeadlineMs at each).
      expect(r.elapsed / r.points).toBeLessThan(5);
      expect(r.elapsed).toBeLessThan(40);
    }
    expect(runs[1]!.log).toEqual(runs[0]!.log);
    expect(runs[2]!.log).toEqual(runs[0]!.log);
  });
});

describe("absoluteNs clock (review B2)", () => {
  test("monotonic time starts at 0n and moves by elapsed time; wall time reads T", () => {
    let now = T;
    const clock = createEffectVirtualClock(
      { getNowNs: () => now, advanceToNs: () => {}, registerSleep: () => () => {}, yieldAfterAdjust: () => Effect.void },
      { absoluteNs: true },
    );
    expect(clock.monotonicTimeNanosUnsafe()).toBe(0n);
    expect(new Date(clock.currentTimeMillisUnsafe()).toISOString()).toBe("2026-01-01T00:00:00.000Z");
    now = T + 1_500_000n;
    expect(clock.monotonicTimeNanosUnsafe()).toBe(1_500_000n);
    expect(clock.currentTimeNanosUnsafe()).toBe(T + 1_500_000n);
  });

  test("an EffectRuntime trial starting at T: monotonic from 0n, Clock at 2026-01-01", async () => {
    const rt = effectRuntime({ absoluteNs: true });
    rt.attachTrial({ trialSeed: 1n, startNs: T });
    expect(rt.nowNs()).toBe(T);
    const read = Effect.all([Clock.currentTimeMillis, Effect.clockWith((c) => Effect.sync(() => c.monotonicTimeNanosUnsafe()))]);
    const [millis, mono] = await rt.runEffect(read, { yieldBeforeStart: false });
    expect(new Date(millis).toISOString()).toBe("2026-01-01T00:00:00.000Z");
    expect(mono).toBe(0n);
    rt.advanceClockToNs(T + 2n * SECOND);
    const [, mono2] = await rt.runEffect(read, { yieldBeforeStart: false });
    expect(mono2).toBe(2n * SECOND);
    rt.teardown();
  });
});

describe("TestClock under autoAdvance: false (review B2)", () => {
  test("adjust and setTime are refused: only tear moves time", async () => {
    const sched = new EffectHostScheduler({ autoAdvance: false, runtime: { absoluteNs: true }, startNs: T });
    sched.begin(undefined);
    const withClock = <A, E>(e: Effect.Effect<A, E>) => Effect.provideService(e, Clock.Clock, sched.runtime.clock);
    await expect(sched.start(withClock(TestClock.adjust("1 second")))).rejects.toThrow(/refused/);
    await expect(sched.start(withClock(TestClock.setTime(Date.UTC(2030, 0, 1))))).rejects.toThrow(/refused/);
    expect(sched.runtime.nowNs()).toBe(T);
    sched.teardown();
  });
});
