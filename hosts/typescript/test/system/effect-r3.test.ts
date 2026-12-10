import { describe, expect, test } from "bun:test";
import { mkdtempSync, writeFileSync } from "node:fs";
import { readdir } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Deferred, Effect } from "effect";
import { EffectHostScheduler, labelTask } from "../../src/effect/index.ts";
import { raw } from "../../src/system/index.ts";

const dir = mkdtempSync(join(tmpdir(), "tear-local-io-"));
for (let i = 0; i < 64; i++) writeFileSync(join(dir, `f${i}`), "x");

const spin = (name: string, n: number, order: string[]) =>
  labelTask(
    name,
    Effect.gen(function* () {
      for (let i = 0; i < n; i++) yield* Effect.yieldNow;
      order.push(name);
    }),
  );

/** Local file I/O in flight beside runnable fibers, and a fiber waiting in-band on another. */
function program(sched: EffectHostScheduler, order: string[]) {
  return Effect.gen(function* () {
    const peer = yield* Deferred.make<string>();
    yield* Effect.all(
      [
        labelTask(
          "fs",
          Effect.gen(function* () {
            const files = yield* sched.localIo(() => readdir(dir), "readdir");
            order.push(`fs:${files.length}`);
          }),
        ),
        labelTask(
          "waiter",
          Effect.gen(function* () {
            order.push(`waiter:${yield* sched.io(Deferred.await(peer), "peer")}`);
          }),
        ),
        Effect.andThen(spin("producer", 60, order), Deferred.succeed(peer, "reply")),
        spin("a", 120, order),
        spin("b", 120, order),
      ],
      { concurrency: "unbounded" },
    );
  });
}

describe("local I/O vs in-band waits (review v2 SF4)", () => {
  test("in-flight fs.promises work never races the fibers: 10 runs, one schedule; in-band waits cost no time", async () => {
    const runs = new Set<string>();
    const perPoint: number[] = [];
    for (let i = 0; i < 10; i++) {
      const sched = new EffectHostScheduler();
      sched.begin({ strategy: "random", seed: 11n });
      const order: string[] = [];
      const t = raw.performanceNow();
      await sched.run(program(sched, order));
      const elapsed = raw.performanceNow() - t;
      const log = sched.log();
      perPoint.push(elapsed / log.decisions.length);
      runs.add(JSON.stringify({ log, order }));
      sched.teardown();
      // The read joins the fibers' choice points as soon as it's done, not after they all finish.
      expect(order.indexOf("fs:64")).toBeGreaterThanOrEqual(0);
      expect(order.indexOf("fs:64")).toBeLessThan(order.indexOf("a"));
      expect(order.indexOf("fs:64")).toBeLessThan(order.indexOf("b"));
      expect(order).toContain("waiter:reply");
    }
    expect(runs.size).toBe(1);
    // The peer wait never holds a choice point; only the disk read is waited for, once.
    for (const ms of perPoint) expect(ms).toBeLessThan(5);
  });

  test("an open in-band wait alone adds no wall-clock time at any choice point", async () => {
    const sched = new EffectHostScheduler({ ioDeadlineMs: 2_000 });
    sched.begin(undefined);
    const order: string[] = [];
    const t = raw.performanceNow();
    await sched.run(
      Effect.gen(function* () {
        const peer = yield* Deferred.make<string>();
        yield* Effect.all(
          [
            Effect.gen(function* () {
              order.push(yield* sched.io(Deferred.await(peer), "peer"));
            }),
            Effect.andThen(spin("producer", 40, order), Deferred.succeed(peer, "reply")),
            spin("a", 40, order),
          ],
          { concurrency: "unbounded" },
        );
      }),
    );
    const elapsed = raw.performanceNow() - t;
    sched.teardown();
    expect(order).toContain("reply");
    expect(elapsed).toBeLessThan(50);
  });
});
