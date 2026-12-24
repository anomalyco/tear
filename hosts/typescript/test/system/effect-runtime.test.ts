import { describe, expect, test } from "bun:test";
import { Clock, Duration, Effect, Exit, Fiber, Latch } from "effect";
import { TestClock } from "effect/testing";
import {
  EffectHostScheduler,
  createEffectVirtualClock,
  effectRuntime,
  labelTask,
} from "../../src/effect/index.ts";
import { TEAR_EPOCH_NS, raw } from "../../src/system/index.ts";
const rawDelay = (ms: number) => new Promise<void>((r) => raw.setTimeout(r, ms));

const T = TEAR_EPOCH_NS;
const SECOND = 1_000_000_000n;

describe("the Effect clock on tear's absolute T (B3)", () => {
  const driver = (now: () => bigint) => ({
    getNowNs: now,
    advanceToNs: () => {},
    registerSleep: () => () => {},
    yieldAfterAdjust: () => Effect.void,
  });

  test("absoluteNs reads 2026-01-01T00:00:00Z, not an epoch added twice", () => {
    const clock = createEffectVirtualClock(driver(() => T), { absoluteNs: true });
    expect(new Date(clock.currentTimeMillisUnsafe()).toISOString()).toBe("2026-01-01T00:00:00.000Z");
    expect(clock.currentTimeNanosUnsafe()).toBe(T);
    expect(clock.monotonicTimeNanosUnsafe()).toBe(0n);
    // An epoch of its own on top of an absolute T lands in 2082.
    const doubled = createEffectVirtualClock(driver(() => T), 1_767_225_600_000);
    expect(new Date(doubled.currentTimeMillisUnsafe()).toISOString()).toBe("2082-01-01T00:00:00.000Z");
    expect(() => createEffectVirtualClock(driver(() => T), { absoluteNs: true, epochMillis: 5 })).toThrow(/takes no epochMillis/);
  });

  test("stateUnsafe lists pending sleeps soonest first, and drops one that wakes or is interrupted", async () => {
    const wakes: Array<() => void> = [];
    const clock = createEffectVirtualClock(
      {
        getNowNs: () => 0n,
        advanceToNs: () => {},
        registerSleep: (_dueNs, wake) => {
          wakes.push(wake);
          return () => {};
        },
        yieldAfterAdjust: () => Effect.void,
      },
      0,
    );
    // TestClock.stateUnsafe is effect 4.2+'s, so its type isn't in every supported version.
    type Sleeps = ReadonlyArray<[number, Latch.Latch]>;
    const state = () => (clock as unknown as { stateUnsafe(): { timestamp: number; sleeps: Sleeps } }).stateUnsafe();
    const isOpen = (latch: Latch.Latch) => Exit.isSuccess(Effect.runSyncExit(latch.await));

    const slow = Effect.runFork(clock.sleep(Duration.seconds(2)));
    const first = Effect.runFork(clock.sleep(Duration.seconds(1)));
    const tie = Effect.runFork(clock.sleep(Duration.seconds(1)));
    await rawDelay(0);
    const before = state();
    expect(before.timestamp).toBe(0);
    expect(before.sleeps.map(([at]) => at)).toEqual([1000, 1000, 2000]);
    const [[, firstLatch], [, tieLatch], [, slowLatch]] = before.sleeps as [Sleeps[0], Sleeps[0], Sleeps[0]];
    expect(isOpen(firstLatch)).toBe(false);

    wakes[1]!();
    await Effect.runPromise(Fiber.join(first));
    expect(isOpen(firstLatch)).toBe(true);
    await Effect.runPromise(Fiber.interrupt(slow));
    expect(state().sleeps).toEqual([[1000, tieLatch]]);
    expect(isOpen(slowLatch)).toBe(false);
    await Effect.runPromise(Fiber.interrupt(tie));
    expect(state().sleeps).toEqual([]);
  });

  test("EffectRuntime with absoluteNs: Clock, Date.now and sleeps all read T", async () => {
    const rt = effectRuntime({ absoluteNs: true, seedWallClockAndCrypto: true });
    try {
      rt.attachTrial({ trialSeed: 1n });
      rt.advanceClockToNs(T);
      const millis = await rt.runEffect(Clock.currentTimeMillis, { yieldBeforeStart: false });
      expect(new Date(millis).toISOString()).toBe("2026-01-01T00:00:00.000Z");
      expect(new Date(Date.now()).toISOString()).toBe("2026-01-01T00:00:00.000Z");
      rt.fork(Effect.sleep("2 seconds"));
      await rt.drain(T);
      expect(rt.nextTimerNs()).toBe(T + 2n * SECOND);
    } finally {
      rt.teardown();
    }
  });

  test("refuseAdjust: under a system only tear moves time", async () => {
    const rt = effectRuntime({ absoluteNs: true, refuseAdjust: true });
    rt.attachTrial({ trialSeed: 1n });
    rt.advanceClockToNs(T);
    const adjust = Effect.provideService(TestClock.adjust("1 second"), Clock.Clock, rt.clock);
    await expect(rt.runEffect(adjust, { yieldBeforeStart: false })).rejects.toThrow(/refused/);
    expect(rt.nowNs()).toBe(T);
    rt.teardown();
  });
});

describe("EffectHostScheduler on raw primitives (B1)", () => {
  test("its pump runs while setTimeout, setImmediate and performance.now are escape-watch traps", async () => {
    const sched = new EffectHostScheduler({ ioDeadlineMs: 1_000 });
    sched.begin(undefined);
    const g = globalThis as unknown as Record<string, unknown>;
    const saved = { setTimeout: g["setTimeout"], setImmediate: g["setImmediate"], now: performance.now };
    const escapes: string[] = [];
    const trap = (name: string) => () => {
      escapes.push(name);
      throw new Error(`unhooked-time: ${name}`);
    };
    g["setTimeout"] = trap("setTimeout");
    g["setImmediate"] = trap("setImmediate");
    Object.defineProperty(performance, "now", { value: trap("performance.now"), configurable: true, writable: true });
    try {
      // Waiting on open I/O (the deadline loop), then on a completed callback (the macrotask turn).
      const io = sched.ioPromise(() => new Promise<number>((resolve) => raw.setTimeout(() => resolve(20), 20)), "file");
      expect(await sched.run(Effect.map(io, (n) => n + 1))).toBe(21);
      const report = await sched.settle();
      expect(report.settled).toBe(true);
    } finally {
      g["setTimeout"] = saved.setTimeout;
      g["setImmediate"] = saved.setImmediate;
      Object.defineProperty(performance, "now", { value: saved.now, configurable: true, writable: true });
      sched.teardown();
    }
    expect(escapes).toEqual([]);
  });
});

describe("EffectHostScheduler drains pending I/O before every choice (SF4)", () => {
  test("I/O already completed joins the choice instead of racing runnable fibers", async () => {
    const sched = new EffectHostScheduler();
    sched.begin(undefined);
    const order: string[] = [];
    const io = labelTask(
      "io",
      Effect.gen(function* () {
        // Completes in the next turn of the event loop, like a finished local file read.
        yield* sched.localIo(() => new Promise<void>((resolve) => raw.setImmediate!(resolve)), "file");
        order.push("io-done");
      }),
    );
    const cpu = (name: string) =>
      labelTask(
        name,
        Effect.gen(function* () {
          for (let i = 0; i < 20; i++) yield* Effect.yieldNow;
          order.push(name);
        }),
      );
    await sched.run(Effect.all([io, cpu("b"), cpu("c")], { concurrency: "unbounded" }));
    sched.teardown();
    // The I/O fiber is first in the default order, so once its I/O has landed it runs first.
    expect(order).toEqual(["io-done", "b", "c"]);
  });
});

describe("EffectHostScheduler waits for I/O with no fiber runnable", () => {
  test("a read that starts just after the last one settled is waited for too", async () => {
    // How many microtasks after the first read the second one starts.
    for (let gap = 0; gap < 32; gap++) {
      const sched = new EffectHostScheduler();
      sched.begin(undefined);
      const read = () => {
        const done = new Promise<void>((resolve) => raw.setImmediate!(resolve));
        sched.trackLocalIo(done, "read");
        return done;
      };
      const twice = async () => {
        await read();
        for (let i = 0; i < gap; i++) await Promise.resolve();
        await read();
        return "read twice";
      };
      expect(await sched.run(Effect.promise(twice)).catch(String), `gap ${gap}`).toBe("read twice");
      sched.teardown();
    }
  });
});

describe("EffectHostScheduler under a system: autoAdvance off, catchUp, purge", () => {
  const fresh = () => {
    const sched = new EffectHostScheduler({ autoAdvance: false, runtime: { absoluteNs: true } });
    sched.begin(undefined);
    sched.runtime.advanceClockToNs(T);
    return sched;
  };

  test("never moves the clock by itself; an effect waiting on a timer is pending at quiet", async () => {
    const sched = fresh();
    const ran = await sched.start(
      Effect.gen(function* () {
        yield* Effect.sleep("2 seconds");
        return "woke";
      }),
    );
    expect(ran.done).toBe(false);
    expect(sched.runtime.nowNs()).toBe(T);
    expect(sched.quiet()).toEqual({ idle: true, nextTimerNs: T + 2n * SECOND });
    expect(sched.nextSleepDueNs()).toBe(T + 2n * SECOND);

    const settled = await sched.settle();
    expect(settled).toMatchObject({ settled: true, nextTimerNs: T + 2n * SECOND });
    expect(sched.runtime.nowNs()).toBe(T);

    await sched.catchUp(T + SECOND);
    expect(sched.runtime.nowNs()).toBe(T + SECOND);
    await sched.catchUp(T + 2n * SECOND);
    expect(sched.quiet()).toEqual({ idle: true, nextTimerNs: null });
    if (!ran.done) expect(await ran.result).toBe("woke");

    // A finished effect resolves at once, and failures before quiet reject.
    expect(await sched.start(Effect.succeed(1))).toEqual({ done: true, value: 1 });
    await expect(sched.start(Effect.fail(new Error("boom")))).rejects.toThrow("boom");
    sched.teardown();
  });

  test("the default (autoAdvance on) still fast-forwards for single-node hosts", async () => {
    const sched = new EffectHostScheduler();
    sched.begin(undefined);
    expect(await sched.run(Effect.as(Effect.sleep("5 seconds"), "woke"))).toBe("woke");
    expect(sched.runtime.nowNs()).toBe(5n * SECOND);
    sched.teardown();
  });

  test("purge drops fibers, sleeps and I/O without running finalizers", async () => {
    const sched = fresh();
    const log: string[] = [];
    const sleeper = Effect.ensuring(
      Effect.andThen(Effect.sleep("1 second"), Effect.sync(() => log.push("slept"))),
      Effect.sync(() => log.push("finalizer")),
    );
    const waiter = Effect.ensuring(
      Effect.andThen(sched.ioPromise(() => rawDelay(10), "peer"), Effect.sync(() => log.push("io resumed"))),
      Effect.sync(() => log.push("io finalizer")),
    );
    const a = await sched.start(sleeper);
    expect(a.done).toBe(false);
    sched.runtime.fork(waiter);
    sched.runtime.pump(16); // the waiter starts its I/O and suspends on it
    expect(sched.nextSleepDueNs()).toBe(T + SECOND);
    expect(sched.runtime.pendingWork()).toMatchObject({ runnableTasks: 0, unfinishedTasks: 2 });

    sched.purge();
    expect(sched.quiet()).toEqual({ idle: true, nextTimerNs: null });
    await rawDelay(30);
    await sched.catchUp(T + 5n * SECOND);
    expect(log).toEqual([]);
    expect(sched.runtime.pendingWork()).toMatchObject({ runnableTasks: 0, unfinishedTasks: 0, hasPendingTimers: false });

    // The runtime keeps working for new fibers after a purge.
    expect(await sched.start(Effect.succeed("after"))).toEqual({ done: true, value: "after" });
    sched.teardown();
  });
});
