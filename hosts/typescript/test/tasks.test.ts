import { describe, expect, test } from "bun:test";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { TASK_EPOCH_MS, TaskHostScheduler } from "../src/index.ts";
import type { Schedule } from "../src/protocol.ts";
import { addressed } from "../src/schedule.ts";

const LABELS = ["a", "b", "c"] as const;

/** Starts a step with `schedule`, registers `labels` as tasks, and waits for all of them. */
async function runTasks(schedule: Schedule | undefined, labels: readonly string[] = LABELS) {
  const sched = new TaskHostScheduler();
  sched.begin(schedule);
  const order: string[] = [];
  const pending = labels.map((label) => sched.defer(label, () => void order.push(label)));
  await sched.run(() => Promise.all(pending));
  return { sched, order, log: sched.log() };
}

describe("TaskHostScheduler", () => {
  test("defaults to FIFO: increasing task ids run in registration order", async () => {
    const { order, log, sched } = await runTasks(undefined);
    expect(sched.now()).toBe(TASK_EPOCH_MS);
    expect(order).toEqual(["a", "b", "c"]);
    expect(log.decisions[0]).toEqual({ pick: 0, runnable: ["1", "2", "3"] });
  });

  test("a random schedule changes the order, deterministically per seed", async () => {
    const orders = new Set<string>();
    for (let seed = 0n; seed < 16n; seed++) {
      const first = await runTasks({ strategy: "random", seed });
      const again = await runTasks({ strategy: "random", seed });
      expect(again.order).toEqual(first.order);
      if (first.log.decisions.length > 0) expect(again.log).toEqual(first.log);
      orders.add(first.order.join(""));
    }
    // A scheduler that ignored the schedule would only ever produce "abc" here.
    expect(orders.size).toBeGreaterThan(1);
    expect(orders.has("abc")).toBe(true);
  });

  test("pct schedules are deterministic and can reorder too", async () => {
    const orders = new Set<string>();
    for (let seed = 0n; seed < 128n; seed++) {
      const first = await runTasks({ strategy: "pct", seed, depth: 3, points: 4 });
      const again = await runTasks({ strategy: "pct", seed, depth: 3, points: 4 });
      expect(again.order).toEqual(first.order);
      orders.add(first.order.join(""));
    }
    // A scheduler that ignored the schedule would only ever produce "abc" here.
    expect(orders.size).toBeGreaterThan(1);
  });

  test("replaying the log reproduces the same order exactly", async () => {
    for (const schedule of [
      { strategy: "random", seed: 0n },
      { strategy: "pct", seed: 0n, depth: 3, points: 4 },
    ] as const) {
      const first = await runTasks(schedule);
      expect(first.order.join("")).not.toBe("abc");
      const replayed = await runTasks({ replay: addressed(first.log) });
      expect(replayed.order).toEqual(first.order);
      expect(addressed(replayed.log)).toEqual(addressed(first.log));
    }
  });

  test("held tasks do not run until released, and settle reports their labels", async () => {
    const sched = new TaskHostScheduler();
    sched.hold("link:");
    const order: string[] = [];
    void sched.defer("link:a", () => void order.push("a"));
    void sched.defer("other:b", () => void order.push("b"));

    await sched.run(async () => {});
    expect(order).toEqual([]);
    const held = await sched.settle();
    expect(order).toEqual(["b"]);
    expect(held).toEqual({ settled: true, reason: "idle", pendingIo: ["link:a"], nextTimerNs: null });

    sched.release("link:");
    await sched.settle();
    expect(order).toEqual(["b", "a"]);
    expect(await sched.settle()).toEqual({ settled: true, reason: "idle", pendingIo: [], nextTimerNs: null });
  });

  test("sleep is a timer in virtual time, and run resolves when the work completes", async () => {
    const sched = new TaskHostScheduler();
    const started = sched.now();
    const value = await sched.run(async () => {
      await sched.sleep(150);
      return { elapsed: sched.now() - started, ready: true };
    });
    expect(value).toEqual({ elapsed: 150, ready: true });
    expect(sched.now()).toBe(started + 150);
    expect(() => sched.sleep(-1)).toThrow("non-negative");
    expect(() => sched.advance(-1)).toThrow("non-negative");
  });

  test("settle fires timers within the horizon and reports later ones", async () => {
    const sched = new TaskHostScheduler({ settleHorizonMs: 100 });
    let near = false;
    let far = false;
    void sched.sleep(50).then(() => {
      near = true;
    });
    void sched.sleep(1000).then(() => {
      far = true;
    });

    const out = await sched.settle();
    expect(near).toBe(true);
    expect(far).toBe(false);
    expect(out.settled).toBe(true);
    expect(out.nextTimerNs).toBe(BigInt(TASK_EPOCH_MS + 1000) * 1_000_000n);

    sched.advance(1000);
    await Promise.resolve();
    expect(far).toBe(true);
    expect(await sched.settle()).toEqual({ settled: true, reason: "idle", pendingIo: [], nextTimerNs: null });
  });

  test("run fails when its work waits on a held task or a timer past the horizon", async () => {
    const heldSched = new TaskHostScheduler();
    heldSched.hold("link:");
    const push = heldSched.defer("link:push", () => 1);
    await expect(heldSched.run(() => push)).rejects.toThrow("held: link:push");

    const farSched = new TaskHostScheduler({ settleHorizonMs: 10 });
    await expect(
      farSched.run(async () => {
        await farSched.sleep(100);
      }),
    ).rejects.toThrow("blocked (idle): next timer in 100 ms");
  });

  test("settle sees a follow-up deferred after several macrotasks inside a task", async () => {
    const sched = new TaskHostScheduler();
    const ran: string[] = [];
    void sched.defer("outer", async () => {
      ran.push("outer");
      for (let i = 0; i < 5; i++) {
        await new Promise<void>((resolve) => setImmediate(resolve));
      }
      void sched.defer("followup", () => void ran.push("followup"));
    });

    const out = await sched.settle();
    expect(out).toEqual({ settled: true, reason: "idle", pendingIo: [], nextTimerNs: null });
    expect(ran).toEqual(["outer", "followup"]);
  });

  test("run() sees a defer after several macrotasks, and sleep().then sees one too", async () => {
    const sched = new TaskHostScheduler();
    const value = await sched.run(async () => {
      for (let i = 0; i < 5; i++) {
        await new Promise<void>((resolve) => setImmediate(resolve));
      }
      return sched.defer("late", () => "ok");
    });
    expect(value).toBe("ok");

    const ran: string[] = [];
    void sched.sleep(10).then(async () => {
      for (let i = 0; i < 5; i++) {
        await new Promise<void>((resolve) => setImmediate(resolve));
      }
      void sched.defer("after-sleep", () => void ran.push("after-sleep"));
    });
    const out = await sched.settle();
    expect(out).toEqual({ settled: true, reason: "idle", pendingIo: [], nextTimerNs: null });
    expect(ran).toEqual(["after-sleep"]);
  });

  test("overlapping run() calls follow the schedule order and replay identically (rounds: true)", async () => {
    async function runRound(schedule: Schedule | undefined) {
      const sched = new TaskHostScheduler();
      sched.begin(schedule);
      const order: string[] = [];
      const first = sched.run(async () => {
        const v = await sched.defer("act:1", () => {
          order.push("1");
          return "one";
        });
        await sched.sleep(10);
        return v;
      });
      const second = sched.run(async () => {
        const v = await sched.defer("act:2", () => {
          order.push("2");
          return "two";
        });
        await sched.sleep(20);
        return v;
      });
      const values = await Promise.all([first, second]);
      return { values, order, now: sched.now(), log: sched.log() };
    }

    const orders = new Set<string>();
    let flipped: Awaited<ReturnType<typeof runRound>> | null = null;
    for (let seed = 0n; seed < 16n; seed++) {
      const res = await runRound({ strategy: "random", seed });
      expect(res.values).toEqual(["one", "two"]);
      expect(res.now).toBe(TASK_EPOCH_MS + 20);
      orders.add(res.order.join(""));
      if (res.order.join("") === "21" && flipped === null) flipped = res;
    }
    expect(orders).toEqual(new Set(["12", "21"]));
    expect(flipped).not.toBeNull();
    const replayed = await runRound({ replay: addressed(flipped!.log) });
    expect(replayed.order).toEqual(["2", "1"]);
    expect(addressed(replayed.log)).toEqual(addressed(flipped!.log));
  });

  test("overlapping run() calls resolve independently as soon as their own work settles", async () => {
    const sched = new TaskHostScheduler();
    const events: string[] = [];
    const fast = sched
      .run(async () => {
        await sched.sleep(10);
        return "fast";
      })
      .then((value) => {
        events.push(`fast@${sched.now() - TASK_EPOCH_MS}`);
        return value;
      });
    const slow = sched
      .run(async () => {
        await sched.sleep(50);
        return "slow";
      })
      .then((value) => {
        events.push(`slow@${sched.now() - TASK_EPOCH_MS}`);
        return value;
      });

    expect(await Promise.all([fast, slow])).toEqual(["fast", "slow"]);
    expect(events).toEqual(["fast@10", "slow@50"]);
  });

  test("overlapping run() can await an earlier run() without deadlocking", async () => {
    const sched = new TaskHostScheduler();
    const p1 = sched.run(async () => {
      await sched.defer("first", () => {});
      return "from-p1";
    });
    const p2 = sched.run(async () => {
      const value = await p1;
      await sched.defer("second", () => {});
      return `${value}+p2`;
    });

    expect(await Promise.all([p1, p2])).toEqual(["from-p1", "from-p1+p2"]);
  });

  test("joining an active pump extends the timer horizon from the current virtual clock", async () => {
    const sched = new TaskHostScheduler({ settleHorizonMs: 100 });
    const elapsed = await sched.run(async () => {
      await sched.sleep(80);
      return sched.run(async () => {
        await sched.sleep(80);
        return sched.now() - TASK_EPOCH_MS;
      });
    });
    expect(elapsed).toBe(160);

    const sched2 = new TaskHostScheduler({ settleHorizonMs: 100 });
    let settledFired = false;
    const settled = await sched2.run(async () => {
      await sched2.sleep(80);
      void sched2.sleep(80).then(() => {
        settledFired = true;
      });
      return sched2.settle();
    });
    expect(settledFired).toBe(true);
    expect(settled).toEqual({ settled: true, reason: "idle", pendingIo: [], nextTimerNs: null });
    expect(sched2.now()).toBe(TASK_EPOCH_MS + 160);
  });

  test("run() awaiting settle() through an async helper continues driving follow-up deferred work", async () => {
    const sched = new TaskHostScheduler();
    async function flushAndCheck(s: TaskHostScheduler) {
      return (await s.settle()).settled;
    }

    const result = await sched.run(async () => {
      await sched.sleep(10);
      const settled = await flushAndCheck(sched);
      const value = await sched.defer("after-settle", () => 42);
      return { settled, value };
    });

    expect(result).toEqual({ settled: true, value: 42 });
    expect(sched.now()).toBe(TASK_EPOCH_MS + 10);
  });

  test("settle() called while run() is driving joins the loop and drains trailing work", async () => {
    const sched = new TaskHostScheduler();
    const done: string[] = [];
    const running = sched.run(async () => {
      await sched.defer("main", () => {
        done.push("main");
        void sched.defer("trailing", () => void done.push("trailing"));
      });
      return "ok";
    });
    const settled = sched.settle();

    expect(await running).toBe("ok");
    expect(await settled).toEqual({ settled: true, reason: "idle", pendingIo: [], nextTimerNs: null });
    expect(done).toEqual(["main", "trailing"]);
  });

  test("a picked task may await local I/O (crypto.subtle.digest)", async () => {
    const sched = new TaskHostScheduler();
    const data = new Uint8Array(8 * 1024 * 1024);
    const value = await sched.run(() =>
      sched.defer("hash", async () => {
        const digest = await crypto.subtle.digest("SHA-256", data);
        return digest.byteLength;
      }),
    );
    expect(value).toBe(32);
  });

  test("a picked task may await local I/O (fs.promises.readFile)", async () => {
    const dir = await mkdtemp(join(tmpdir(), "tear-tasks-"));
    try {
      const file = join(dir, "data");
      const data = new Uint8Array(8 * 1024 * 1024);
      await writeFile(file, data);
      const sched = new TaskHostScheduler();
      const size = await sched.run(() =>
        sched.defer("read", async () => (await readFile(file)).byteLength),
      );
      expect(size).toBe(data.byteLength);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  test("a picked task past the io deadline fails naming its label", async () => {
    const sched = new TaskHostScheduler({ ioDeadlineMs: 25 });
    const stuck = sched.defer("never-settles", () => new Promise<never>(() => {}));
    await expect(sched.run(() => stuck)).rejects.toThrow(/never-settles/);
  });

  test("settle joining a run whose picked task hits the io deadline reports io unsettled", async () => {
    const sched = new TaskHostScheduler({ ioDeadlineMs: 100 });
    const stuck = sched.defer("stuck", () => new Promise<never>(() => {}));
    const began = performance.now();
    const running = sched.run(() => stuck);
    const settling = sched.settle();
    const [runErr, out] = await Promise.all([
      running.then(
        () => null,
        (err: unknown) => err,
      ),
      settling,
    ]);
    expect(performance.now() - began).toBeGreaterThanOrEqual(90);
    expect(runErr).toBeInstanceOf(Error);
    expect((runErr as Error).message).toContain("blocked (io) after 100 ms: active: stuck");
    expect(out).toEqual({ settled: false, reason: "io", pendingIo: ["stuck"], nextTimerNs: null });
  });

  test("run's io wait deadline is not reset by activity from another run", async () => {
    const sched = new TaskHostScheduler({ ioDeadlineMs: 200 });
    const stuck = sched.defer("stuck", () => new Promise<never>(() => {}));
    const began = performance.now();
    const slow = sched.run(() => stuck);
    // A peer run settling on a real timer bumps activity partway through the stall.
    const peer = sched.run(() => new Promise<void>((resolve) => setTimeout(resolve, 150)));
    try {
      const err = await slow.then(
        () => null,
        (e: unknown) => e,
      );
      const elapsed = performance.now() - began;
      expect(err).toBeInstanceOf(Error);
      expect((err as Error).message).toContain("blocked (io) after 200 ms: active: stuck");
      expect(elapsed).toBeLessThan(320);
    } finally {
      await peer;
    }
  });

  test("settle returns idle immediately with a picked task awaiting a later gate", async () => {
    const sched = new TaskHostScheduler();
    let open!: () => void;
    const gate = new Promise<void>((resolve) => {
      open = resolve;
    });
    let started = false;
    const task = sched.defer("waiter", async () => {
      started = true;
      await gate;
      return "done";
    });
    const began = performance.now();
    const out = await sched.settle();
    expect(performance.now() - began).toBeLessThan(1_000);
    expect(started).toBe(true);
    expect(out).toEqual({ settled: true, reason: "idle", pendingIo: [], nextTimerNs: null });
    open();
    expect(await task).toBe("done");
    expect(await sched.settle()).toEqual({ settled: true, reason: "idle", pendingIo: [], nextTimerNs: null });
  });

  test("settle returns idle immediately with a picked task awaiting a held task", async () => {
    const sched = new TaskHostScheduler();
    sched.hold("link:");
    const held = sched.defer("link:delayed", () => 1);
    void sched.defer("waiter", () => held);
    const began = performance.now();
    const out = await sched.settle();
    expect(performance.now() - began).toBeLessThan(1_000);
    expect(out).toEqual({ settled: true, reason: "idle", pendingIo: ["link:delayed"], nextTimerNs: null });
  });

  test("run fails blocked (idle) when a picked task awaits a held task", async () => {
    const sched = new TaskHostScheduler();
    sched.hold("link:");
    const held = sched.defer("link:delayed", () => 1);
    const waiter = sched.defer("waiter", () => held);
    const began = performance.now();
    await expect(sched.run(() => waiter)).rejects.toThrow("blocked (idle)");
    expect(performance.now() - began).toBeLessThan(1_000);
  });

  test("teardown drops pending tasks and sleeps without unhandled rejections", async () => {
    const sched = new TaskHostScheduler();
    const pending = sched.defer("late", () => 1);
    const sleeping = sched.sleep(1000);
    // Fire-and-forget sleep must not trigger an unhandled rejection when torn down.
    void sched.sleep(5000);
    sched.teardown();
    await expect(pending).rejects.toThrow("torn down");
    await expect(sleeping).rejects.toThrow("torn down");
    expect(await sched.settle()).toEqual({ settled: true, reason: "idle", pendingIo: [], nextTimerNs: null });
  });

  test("teardown while run() and settle() are active rejects unfinished run and exits settle cleanly", async () => {
    const sched = new TaskHostScheduler();
    const stuckRun = sched.run(() => new Promise<never>(() => {}));
    const taskRun = sched.run(() => sched.defer("never-picked", () => 1));
    const activeSettle = sched.settle();
    const stuckResult = stuckRun.then(
      () => null,
      (err: unknown) => err,
    );
    const taskResult = taskRun.then(
      () => null,
      (err: unknown) => err,
    );

    sched.teardown();

    const stuckErr = await stuckResult;
    const taskErr = await taskResult;
    expect(stuckErr).toBeInstanceOf(Error);
    expect((stuckErr as Error).message).toContain("TaskHostScheduler: the trial was torn down");
    expect(taskErr).toBeInstanceOf(Error);
    expect((taskErr as Error).message).toContain("TaskHostScheduler: the trial was torn down");
    expect(await activeSettle).toEqual({ settled: false, reason: "teardown", pendingIo: [], nextTimerNs: null });
    expect(await sched.settle()).toEqual({ settled: true, reason: "idle", pendingIo: [], nextTimerNs: null });
  });

  test("settle reports nextTimerNs for fractional-millisecond timer deadlines", async () => {
    const sched = new TaskHostScheduler({ settleHorizonMs: 50 });
    void sched.sleep(100.5);
    expect(await sched.settle()).toEqual({
      settled: true,
      reason: "idle",
      pendingIo: [],
      nextTimerNs: BigInt(TASK_EPOCH_MS) * 1_000_000n + 100_500_000n,
    });

    const offset = new TaskHostScheduler({ settleHorizonMs: 50 });
    offset.advance(0.25);
    void offset.sleep(100);
    expect(await offset.settle()).toEqual({
      settled: true,
      reason: "idle",
      pendingIo: [],
      nextTimerNs: BigInt(TASK_EPOCH_MS) * 1_000_000n + 100_250_000n,
    });
  });
});
