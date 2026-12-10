import { describe, expect, test } from "bun:test";
import { Effect } from "effect";
import { EffectHostScheduler } from "../../src/effect/index.ts";
import { TEAR_EPOCH_NS, raw } from "../../src/system/index.ts";
const rawDelay = (ms: number) => new Promise<void>((r) => raw.setTimeout(r, ms));

const T = TEAR_EPOCH_NS;
const SECOND = 1_000_000_000n;

describe("purge kills the generation (review SF4)", () => {
  test("an unwrapped Effect.promise resolving after purge never runs its continuation", async () => {
    const sched = new EffectHostScheduler({ autoAdvance: false, runtime: { absoluteNs: true }, startNs: T });
    sched.begin(undefined);
    const log: string[] = [];
    const unwrapped = (name: string) =>
      Effect.ensuring(
        Effect.andThen(
          Effect.promise(() => rawDelay(10)),
          Effect.sync(() => log.push(`${name} resumed`)),
        ),
        Effect.sync(() => log.push(`${name} finalizer`)),
      );
    sched.runtime.fork(unwrapped("root"));
    sched.runtime.fork(Effect.all([unwrapped("child-1"), unwrapped("child-2")], { concurrency: "unbounded" }));
    for (let i = 0; i < 4; i++) {
      sched.runtime.pump(64);
      await Promise.resolve();
    }
    expect(sched.runtime.pendingWork()).toMatchObject({ runnableTasks: 0 });

    sched.purge();
    await rawDelay(30);
    expect(sched.runtime.pendingWork()).toMatchObject({ runnableTasks: 0, unfinishedTasks: 0, hasPendingTimers: false });
    await sched.catchUp(T + SECOND);
    expect(log).toEqual([]);
    sched.teardown();
  });

  test("fibers started after a purge still resume from their callbacks", async () => {
    const sched = new EffectHostScheduler({ autoAdvance: false, runtime: { absoluteNs: true }, startNs: T });
    sched.begin(undefined);
    sched.purge();
    const ran = await sched.start(Effect.as(Effect.promise(() => Promise.resolve()), "alive"));
    expect(ran).toEqual({ done: true, value: "alive" });
    sched.teardown();
  });
});
