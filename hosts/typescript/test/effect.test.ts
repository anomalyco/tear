import { describe, expect, test } from "bun:test";
import { Clock, Deferred, Effect, Fiber, Ref } from "effect";
import { TestClock } from "effect/testing";
import {
  SplitMix64,
  type StepSchedPicker,
  VirtualTimeline,
  effectRuntime,
  inMemoryFetch,
} from "../src/effect/index.ts";

/** Two read-modify-write fibers; CPU-only work between the read and the write. */
async function racyIncrements(pick: (rt: ReturnType<typeof effectRuntime>) => StepSchedPicker) {
  const rt = effectRuntime({ maxOpsBeforeYield: 8, quantaPerStep: 256 });
  rt.attachTrial({ trialSeed: 1n });
  const ref = await rt.runEffect(Ref.make(0), { yieldBeforeStart: false });
  const inc = Effect.gen(function* () {
    const snap = yield* Ref.get(ref);
    for (let i = 0; i < 16; i++) {
      yield* Effect.sync(() => i);
    }
    yield* Ref.set(ref, snap + 1);
  });
  rt.spawnAction(1, "inc", () => inc);
  rt.spawnAction(2, "inc", () => inc);
  const picker = pick(rt);
  await rt.settleStep(picker);
  const drained = await rt.drain(0n);
  const count = await rt.runEffect(Ref.get(ref), { yieldBeforeStart: false });
  rt.teardown();
  return { count, picks: [...picker.rawPicks], quiescent: drained.quiescent };
}

describe("@tear/host/effect (Effect 4.x Scheduler, TestClock, maxOpsBeforeYield, seeded globals)", () => {
  test("preempts CPU-only Effect fibers via lowered maxOpsBeforeYield and replays the picks", async () => {
    let lost: { seed: bigint; picks: number[] } | null = null;
    for (let seed = 0n; seed < 64n && lost === null; seed++) {
      const run = await racyIncrements((rt) =>
        rt.schedController().createExplorationStepPicker(new SplitMix64(seed)),
      );
      expect(run.quiescent).toBe(true);
      if (run.count === 1) lost = { seed, picks: run.picks };
    }
    expect(lost).not.toBeNull();

    for (let r = 0; r < 5; r++) {
      const replay = await racyIncrements((rt) =>
        rt.schedController().createReplayStepPicker(lost!.picks),
      );
      expect(replay.count).toBe(1);
      expect(replay.picks).toEqual(lost!.picks);
    }

    const fifo = await racyIncrements((rt) => rt.schedController().createReplayStepPicker([]));
    expect(fifo.picks.every((p) => p === 0)).toBe(true);
  });

  test("drives Effect.sleep, TestClock.adjust, inMemoryFetch, Date.now, and WebCrypto deterministically", async () => {
    const origDateNow = Date.now;
    const origRandomUUID = crypto.randomUUID;
    const traces: string[] = [];

    for (let run = 0; run < 2; run++) {
      const rt = effectRuntime({
        maxOpsBeforeYield: 16,
        strategy: { kind: "pct", depth: 3 },
        seedWallClockAndCrypto: true,
        epochMillis: 1_750_000_000_000,
        fetch: inMemoryFetch(async (req) => {
          const u = new URL(req.url);
          return Response.json({ ok: true, id: u.searchParams.get("id") });
        }),
      });
      const timeline = new VirtualTimeline();
      rt.attachTrial({ history: timeline, trialSeed: 12345n });
      const seen: unknown[] = [];
      const eff = Effect.gen(function* () {
        const t0 = yield* Clock.currentTimeMillis;
        expect(t0).toBe(Date.now());
        const id = crypto.randomUUID();
        const bytes = new Uint8Array(4);
        crypto.getRandomValues(bytes);
        const resp = yield* Effect.promise(() => fetch("https://relay.internal/turn?id=" + id));
        const body = yield* Effect.promise(() => resp.json() as Promise<{ ok: boolean; id: string }>);
        expect(body).toEqual({ ok: true, id });
        const sleeper = yield* Effect.forkChild(
          Effect.gen(function* () {
            yield* Effect.sleep(25);
            const t1 = yield* Clock.currentTimeMillis;
            seen.push({ elapsed: t1 - t0, id, b0: bytes[0] });
          }),
        );
        yield* Effect.yieldNow;
        yield* TestClock.adjust(25);
        yield* Fiber.join(sleeper);
      });
      const done = rt.runEffect(eff);
      const picker = rt.schedController().createExplorationStepPicker(new SplitMix64(7n));
      await rt.settleStep(picker);
      const drained = await rt.drain(1_000_000_000n);
      await done;
      expect(drained.quiescent).toBe(true);
      expect(seen).toHaveLength(1);
      expect((seen[0] as { elapsed: number }).elapsed).toBe(25);
      rt.teardown();
      traces.push(
        JSON.stringify({ seen, entries: timeline.entries }, (_k, v) =>
          typeof v === "bigint" ? v.toString() : v,
        ),
      );
    }

    expect(traces[0]).toBe(traces[1]);
    expect(Date.now).toBe(origDateNow);
    expect(crypto.randomUUID).toBe(origRandomUUID);
  });

  test("task holds record sched held/released and the virtual clock records ticks", async () => {
    const rt = effectRuntime({ quantaPerStep: 8 });
    const timeline = rt.attachTrial({ trialSeed: 9n }) as VirtualTimeline;
    const events: string[] = [];
    const eff = Effect.gen(function* () {
      const gate = yield* Deferred.make<void>();
      const worker = yield* Effect.forkChild(
        Effect.gen(function* () {
          events.push("started@" + String(rt.nowNs()));
          yield* Deferred.await(gate);
          events.push("finished@" + String(rt.nowNs()));
        }),
      );
      yield* Effect.yieldNow;
      rt.holdTask(1);
      rt.advanceClockByMs(500);
      rt.releaseTask(1);
      yield* Deferred.succeed(gate, undefined);
      yield* Fiber.join(worker);
    });
    const done = rt.runEffect(eff, { rootCallId: 1 });
    await rt.settleStep(rt.schedController().createReplayStepPicker([]));
    await rt.drain(0n);
    await done;
    rt.teardown();

    expect(events).toEqual(["started@0", "finished@500000000"]);
    const ops = timeline.entries.map((e) =>
      e.entry.type === "sched" ? e.entry.op + ":" + e.entry.task : "tick@" + String(e.tNs),
    );
    expect(ops).toContain("held:1");
    expect(ops).toContain("released:1");
    expect(ops).toContain("tick@500000000");
    expect(ops.indexOf("held:1")).toBeLessThan(ops.indexOf("tick@500000000"));
    expect(ops.indexOf("tick@500000000")).toBeLessThan(ops.indexOf("released:1"));
  });

  test("uniform/random exploration rawPicks replay the identical order, including leader demotions", () => {
    const rt = effectRuntime({});
    rt.attachTrial({ trialSeed: 1n });
    const ctrl = rt.schedController();
    const seq: readonly (readonly number[])[] = [[1, 2], [1, 2], [1, 2, 3], [2, 3], [1, 2, 3]];
    let sawNonZero = false;
    for (let seed = 0n; seed < 64n; seed++) {
      const explore = ctrl.createExplorationStepPicker(new SplitMix64(seed));
      const explored = seq.map((ready) => explore.pickTask(ready));
      const replay = ctrl.createReplayStepPicker(explore.rawPicks);
      const replayed = seq.map((ready) => replay.pickTask(ready));
      expect(replayed.map((d) => d.chosenTaskId)).toEqual(explored.map((d) => d.chosenTaskId));
      expect(replayed.map((d) => d.orderedReady)).toEqual(explored.map((d) => d.orderedReady));
      expect(replayed.map((d) => d.demotedTask)).toEqual(explored.map((d) => d.demotedTask));
      expect(replay.rawPicks).toEqual(explore.rawPicks);
      if (explored.some((d) => d.chosenIndex > 0)) sawNonZero = true;
    }
    expect(sawNonZero).toBe(true);
    rt.teardown();
  });
});

describe("@tear/host/effect: dispatcher ids and seeded Date / Math.random", () => {
  test("a fiber's done entry names its own dispatcher, not a child's it forked before its first yield", async () => {
    const rt = effectRuntime({});
    const timeline = new VirtualTimeline();
    rt.attachTrial({ history: timeline, trialSeed: 1n });
    const gate = Effect.runSync(Deferred.make<void>());
    // The parent's dispatcher (1) comes first; then, still before it yields, a fiber forked on the
    // runtime (as a patched setTimeout does) takes 2 and waits on the gate.
    const parent = Effect.gen(function* () {
      yield* Effect.forkDetach(Effect.void, { startImmediately: false });
      yield* Effect.sync(() => rt.fork(Effect.andThen(Effect.yieldNow, Deferred.await(gate)), { yieldBeforeStart: false }));
      yield* Effect.yieldNow;
      return "parent";
    });
    rt.fork(parent, { yieldBeforeStart: false });
    for (let i = 0; i < 20; i++) {
      rt.pump(64);
      await Promise.resolve();
    }
    const ops = timeline.entries.flatMap((e) => (e.entry.type === "sched" ? [`${e.entry.task}:${e.entry.op}`] : []));
    expect(ops).toEqual(["1:spawned", "2:spawned", "1:done"]);
    rt.teardown();
  });

  test("seedWallClockAndCrypto: new Date(), Date() and Math.random() follow the virtual clock and the seed", async () => {
    const OrigDate = Date;
    const origRandom = Math.random;
    const sample = () => {
      const rt = effectRuntime({ seedWallClockAndCrypto: true, epochMillis: 1_750_000_000_000 });
      rt.attachTrial({ history: new VirtualTimeline(42_000_000n), trialSeed: 99n });
      try {
        const d = new Date();
        return {
          newDate: d.getTime(),
          isDate: d instanceof OrigDate && d instanceof Date,
          dateString: Date(),
          withArgs: new Date("2020-01-01T00:00:00Z").getTime(),
          utc: Date.UTC(2020, 0, 1),
          randoms: [Math.random(), Math.random(), Math.random()],
        };
      } finally {
        rt.teardown();
      }
    };
    const a = sample();
    expect(a.newDate).toBe(1_750_000_000_042);
    expect(a.isDate).toBe(true);
    expect(a.dateString).toBe(new OrigDate(1_750_000_000_042).toString());
    expect(a.withArgs).toBe(1_577_836_800_000);
    expect(a.utc).toBe(1_577_836_800_000);
    for (const r of a.randoms) expect(r >= 0 && r < 1).toBe(true);
    expect(sample()).toEqual(a);
    // Teardown gives the real ones back.
    expect(Date).toBe(OrigDate);
    expect(Math.random).toBe(origRandom);
  });
});
