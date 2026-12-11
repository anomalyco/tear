import { describe, expect, test } from "bun:test";
import * as Effect from "effect/Effect";
import { type Host, type HostScheduler, type Schedule, type Test, host, serveTestsOn } from "../src/index.ts";
import { decodeSystemRequest } from "../src/system/protocol.ts";
import { T0, act, close, fromLines, open, replies, reply, settle, turn } from "./wire.ts";
import { StepScheduler, addressed } from "../src/schedule.ts";
import { EffectHostScheduler, labelTask } from "../src/effect/index.ts";

const tasks = (...ids: string[]) => ids.map((id) => ({ id }));

function drive(s: StepScheduler, schedule: Schedule | undefined, points: number): string[] {
  return driveIds(s, schedule, tasks("1", "2", "3"), points);
}

function driveIds(
  s: StepScheduler,
  schedule: Schedule | undefined,
  ts: ReturnType<typeof tasks>,
  points: number,
): string[] {
  s.begin(schedule);
  const ran: string[] = [];
  for (let i = 0; i < points; i++) ran.push(s.pick(ts).id);
  return ran;
}

describe("StepScheduler", () => {
  test("defaults to ascending ids and counts forced points", () => {
    const s = new StepScheduler();
    s.begin(undefined);
    expect(s.pick(tasks("7")).id).toBe("7");
    expect(s.pick(tasks("10", "9")).id).toBe("9");
    expect(s.log()).toEqual({ decisions: [{ pick: 0, runnable: ["9", "10"] }], forced: 1 });
  });

  test("a deviation demotes the default task for the rest of the step", () => {
    const s = new StepScheduler();
    expect(drive(s, { replay: [{ at: 0, pick: 1 }] }, 3)).toEqual(["2", "2", "2"]);
    expect(drive(s, { replay: [{ at: 0, pick: 1 }, { at: 1, pick: 1 }] }, 3)).toEqual(["2", "3", "3"]);
  });

  test("draws the same decisions as the Rust StepScheduler for the same seeds", () => {
    // Pinned in crates/tear-protocol/src/step.rs (matches_the_typescript_scheduler_draws).
    const s = new StepScheduler();
    expect(drive(s, { strategy: "random", seed: 42n }, 10).join("")).toBe("3311311212");
    expect(drive(s, { strategy: "pct", seed: (1n << 64n) - 1n, depth: 3, points: 6 }, 10).join("")).toBe(
      "1133333333",
    );
    // Mixed and leading-zero ids: the old comparator ordered ["1a", "2", "10"] as
    // ["10", "1a", "2"] and tied "0"/"00". The same vector is pinned in tear-protocol and
    // TearHost (StepSchedulerTests.swift), so one implementation drifting changes its picks.
    const mixed = tasks("1a", "2", "10", "00", "0");
    expect(driveIds(s, { strategy: "random", seed: 42n }, mixed, 10).join(",")).toBe(
      "1a,2,0,10,0,10,10,2,1a,2",
    );
    expect(
      driveIds(s, { strategy: "pct", seed: (1n << 64n) - 1n, depth: 3, points: 6 }, mixed, 10).join(","),
    ).toBe("0,0,2,1a,2,2,2,2,2,2");
  });

  test("a later request of the same step continues its strategy; a new step starts it over", () => {
    // Catches: stepping the strategy at every begin(), so an act and its turn draw the change
    // point and the PRNG twice within one step; and a beginStep() that does not start over.
    const schedule: Schedule = { strategy: "pct", seed: 6n, depth: 2, points: 2 };
    const s = new StepScheduler();
    s.begin(schedule);
    expect(s.pick(tasks("1", "2", "3")).id).toBe("3");
    // The step's next request: point 1 is not the change point (0), so the default order runs.
    // The engine's `points` estimate may have grown after the act; that is the same step.
    s.begin({ strategy: "pct", seed: 6n, depth: 2, points: 8 }, true);
    expect(s.pick(tasks("2", "3")).id).toBe("2");
    // A new step draws change point 0 again and runs the third task.
    s.begin(schedule);
    expect(s.pick(tasks("1", "2", "3")).id).toBe("3");
  });

  test("a replay's turn keeps the act's demotions; a new request outside the step does not", () => {
    // Catches: a continuation that starts a replay over, so the task the act demoted leads the
    // turn's default-order picks again and the turn orders its statements differently.
    const s = new StepScheduler();
    s.begin({ replay: [{ at: 0, pick: 1 }] });
    expect(s.pick(tasks("1", "2")).id).toBe("2");
    s.begin({ replay: [] }, true);
    expect(s.pick(tasks("1", "3")).id).toBe("3");
    s.begin({ replay: [] });
    expect(s.pick(tasks("1", "3")).id).toBe("1");
  });

  test("strategies replay from their own log, by label and by index", () => {
    for (const schedule of [
      { strategy: "random", seed: 42n },
      { strategy: "pct", seed: 7n, depth: 3, points: 4 },
    ] as const) {
      const s = new StepScheduler();
      const ran = drive(s, schedule, 12);
      const log = s.log();
      expect(drive(new StepScheduler(), schedule, 12)).toEqual(ran);
      expect(drive(new StepScheduler(), { replay: addressed(log) }, 12)).toEqual(ran);
      const byIndex = addressed(log).map(({ at, pick }) => ({ at, pick }));
      expect(drive(new StepScheduler(), { replay: byIndex }, 12)).toEqual(ran);
    }
  });

  test("a label-addressed decision survives a task inserted earlier; the index form doesn't", () => {
    const s = new StepScheduler();
    s.begin(undefined);
    const race = [
      { id: "1", label: "charge" },
      { id: "2", label: "cashback" },
    ];
    s.pick(race);
    s.pick(race);
    const log = s.log();
    log.decisions[1]!.pick = 1;
    const saved = addressed(log);
    expect(saved).toEqual([{ at: 1, pick: 1, among: ["charge", "cashback"], nth: 2 }]);

    const audit = [
      { id: "1", label: "audit-a" },
      { id: "2", label: "audit-b" },
    ];
    const moved = [
      { id: "3", label: "charge" },
      { id: "4", label: "cashback" },
    ];
    const run = (schedule: Schedule) => {
      const t = new StepScheduler();
      t.begin(schedule);
      t.pick(audit);
      t.pick(audit);
      t.pick(moved);
      return t.pick(moved).label;
    };
    expect(run({ replay: saved })).toBe("cashback");
    expect(run({ replay: saved.map(({ at, pick }) => ({ at, pick })) })).toBe("charge");
  });

  test("order is a strict total order across mixed numeric, leading-zero, and alphanumeric ids", () => {
    const s = new StepScheduler();
    s.begin(undefined);
    for (const perm of [
      ["1a", "2", "10"],
      ["1a", "10", "2"],
      ["10", "1a", "2"],
      ["2", "10", "1a"],
    ]) {
      expect(s.order(tasks(...perm)).map((t) => t.id)).toEqual(["2", "10", "1a"]);
    }
    expect(s.order(tasks("00", "0", "+1", "18446744073709551616", "9")).map((t) => t.id)).toEqual([
      "0",
      "00",
      "9",
      "18446744073709551616",
      "+1",
    ]);
    expect(s.order(tasks("+1", "9", "0", "18446744073709551616", "00")).map((t) => t.id)).toEqual([
      "0",
      "00",
      "9",
      "18446744073709551616",
      "+1",
    ]);
  });
});

describe("schedule on the wire", () => {
  test("act and turn carry the runtime schedule, and each reply carries the decisions made in its request", async () => {
    const got: (Schedule | undefined)[] = [];
    let decisions = 0;
    const sched: HostScheduler = {
      begin: (s) => {
        got.push(s!);
        decisions = 0;
      },
      log: () => ({ decisions: Array.from({ length: decisions }, () => ({ pick: 1, runnable: ["1", "2"] })), forced: decisions }),
      settle: async () => {
        decisions += 1;
        return { settled: true, reason: "idle", pendingIo: [], nextTimerNs: T0 + 250_000_000n };
      },
      teardown: () => {},
    };
    const app = host<Record<string, never>, string, string>({
      open: () => ({}),
      act: (_app, a) => {
        decisions += 1;
        if (a === "boom") throw new Error("boom");
        return a;
      },
      scheduler: () => sched,
      observe: () => null,
    });
    const t1: Test<string, undefined, { app: typeof app }> = {
      kind: "tear-test",
      id: "t1",
      hosts: { app },
      choices: () => [],
      act(w, a) {
        w.hosts.app.send(a);
      },
    };
    const out: string[] = [];
    await serveTestsOn(
      [t1],
      fromLines([
        open(1),
        act(2, "a", { strategy: "pct", seed: 18446744073709551615n, depth: 2, points: 5 }),
        reply(3),
        turn(4),
        settle(5),
        act(6, "boom", { replay: [{ at: 0, pick: 1, among: ["x", "y"], nth: 1 }] }),
        reply(7),
        turn(8, { replay: [] }),
        close(9),
      ]),
      (f) => void out.push(f),
    );
    expect(got).toEqual([
      { strategy: "pct", seed: 18446744073709551615n, depth: 2, points: 5 },
      undefined,
      { replay: [{ at: 0, pick: 1, among: ["x", "y"], nth: 1 }] },
      { replay: [] },
    ]);
    const r = replies(out);
    expect(r[1]!.decisions.runtime.decisions.length).toBe(1);
    expect(r[2]!.decisions.runtime.decisions.length).toBe(0);
    expect(r[3]!.decisions.runtime.decisions.length).toBe(1);
    expect(r[3]!.nextTimerNs).toBe(T0 + 250_000_000n);
    expect(r[3]!.timers).toEqual({ app: T0 + 250_000_000n });
    expect(r[5]!.ok).toBe(false);
  });

  test("malformed schedules are rejected", () => {
    const bad = (schedule: string) => () =>
      decodeSystemRequest(`{"v":4,"id":2,"op":"act","node":"app","nowNs":"1","action":0,"schedules":{"runtime":${schedule}}}`);
    expect(bad('{"strategy":"x","seed":"1"}')).toThrow("strategy");
    expect(bad('{"strategy":"random","seed":1}')).toThrow("seed");
    expect(bad('{"strategy":"random","seed":"18446744073709551616"}')).toThrow("seed");
    expect(bad('{"replay":[{"at":-1,"pick":0}]}')).toThrow("at");
    expect(bad('{"replay":[{"at":0,"pick":1,"nth":0}]}')).toThrow("nth");
  });
});

describe("EffectHostScheduler", () => {
  const race = (state: { n: number }) =>
    Effect.all(
      [
        labelTask(
          "a",
          Effect.gen(function* () {
            const v = state.n;
            yield* Effect.yieldNow;
            state.n = v + 1;
          }),
        ),
        labelTask(
          "b",
          Effect.gen(function* () {
            const v = state.n;
            yield* Effect.yieldNow;
            state.n = v + 10;
          }),
        ),
      ],
      { concurrency: "unbounded" },
    );

  async function runOnce(schedule: Schedule) {
    const sched = new EffectHostScheduler();
    const state = { n: 0 };
    sched.begin(schedule);
    await sched.run(race(state));
    await sched.settle();
    const log = sched.log();
    sched.teardown();
    return { n: state.n, log };
  }

  test("labels fibers by labelTask and replays a log exactly", async () => {
    const first = await runOnce({ strategy: "random", seed: 5n });
    expect(Object.values(first.log.labels ?? {}).sort()).toEqual(["a", "b"]);
    for (let i = 0; i < 3; i++) {
      expect(await runOnce({ replay: addressed(first.log) })).toEqual(first);
    }
  });

  test("finds both lost updates of the race, never the right total", async () => {
    const outcomes = new Set<number>();
    for (let seed = 0n; seed < 32n; seed++) outcomes.add((await runOnce({ strategy: "random", seed })).n);
    expect([...outcomes].sort((x, y) => x - y)).toEqual([1, 10]);
  });

  test("waits for open I/O up to a deadline, then reports it", async () => {
    const sched = new EffectHostScheduler({ ioDeadlineMs: 150 });
    sched.begin(undefined);
    const slow = (ms: number) =>
      sched.ioPromise(() => new Promise<number>((resolve) => setTimeout(() => resolve(ms), ms)), `wait-${ms}`);
    expect(await sched.run(Effect.map(slow(20), (n) => n + 1))).toBe(21);
    const started = performance.now();
    await expect(sched.run(slow(1_000))).rejects.toThrow("I/O still open after 150ms: wait-1000");
    expect(performance.now() - started).toBeGreaterThanOrEqual(140);
    // That I/O is still open, so settle reports it.
    const stuck = await sched.settle();
    expect(stuck).toMatchObject({ settled: false, reason: "io", pendingIo: ["wait-1000"] });
    sched.teardown();

    // settle doesn't wait for an open call the model expects.
    const fresh = new EffectHostScheduler({ ioDeadlineMs: 150 });
    fresh.begin(undefined);
    fresh.runtime.fork(
      fresh.ioPromise(() => new Promise((resolve) => setTimeout(resolve, 400)), "llm-1"),
    );
    const t = performance.now();
    const report = await fresh.settle(["llm-1"]);
    expect(report).toMatchObject({ settled: true, pendingIo: [] });
    expect(performance.now() - t).toBeLessThan(100);
    fresh.teardown();
  });

  test("moves the virtual clock to the next timer when nothing can run", async () => {
    const sched = new EffectHostScheduler();
    sched.begin(undefined);
    const t = performance.now();
    const out = await sched.run(
      Effect.gen(function* () {
        yield* Effect.sleep("10 minutes");
        return "woke";
      }),
    );
    expect(out).toBe("woke");
    expect(performance.now() - t).toBeLessThan(500);
    expect(sched.runtime.nowNs()).toBe(600_000_000_000n);
    // settle fires background timers within its horizon, and leaves the rest pending.
    sched.runtime.fork(Effect.sleep("30 seconds"));
    sched.runtime.fork(Effect.sleep("2 hours"));
    const report = await sched.settle();
    expect(report.settled).toBe(true);
    expect(sched.runtime.nowNs()).toBe(630_000_000_000n);
    expect(report.nextTimerNs).toBe(600_000_000_000n + 7_200_000_000_000n);
    sched.teardown();
  });

  test("a round's calls start together once all of them have arrived", async () => {
    const order: string[] = [];
    const call = (name: string) =>
      Effect.gen(function* () {
        order.push(`${name}:start`);
        yield* Effect.yieldNow;
        order.push(`${name}:end`);
        return name;
      });
    const sched = new EffectHostScheduler();
    sched.begin({ replay: [], calls: 2 });
    const first = sched.run(call("x"), { label: "x" });
    await new Promise((r) => setTimeout(r, 5));
    expect(order).toEqual([]);
    const second = sched.run(call("y"), { label: "y" });
    expect(await Promise.all([first, second])).toEqual(["x", "y"]);
    expect(order).toEqual(["x:start", "x:end", "y:start", "y:end"]);
    expect(Object.values(sched.log().labels ?? {}).sort()).toEqual(["x", "y"]);
    sched.teardown();
  });

  test("a host without concurrency refuses a concurrent round instead of waiting for its other calls", async () => {
    const ran: number[] = [];
    const app = host<EffectHostScheduler, number, number>({
      open: () => new EffectHostScheduler(),
      act: (sched, n) => sched.run(Effect.sync(() => (ran.push(n), n))),
      scheduler: (sched) => sched,
      close: (sched) => sched.teardown(),
    });
    const t1: Test<number, undefined, { app: typeof app }> = {
      kind: "tear-test",
      id: "t1",
      hosts: { app },
      choices: () => [],
      act(w, n) {
        w.hosts.app.send(n);
      },
    };
    const out: string[] = [];
    await serveTestsOn(
      [t1],
      fromLines([open(1), act(2, 10, { replay: [], calls: 2 }), act(3, 20), turn(4), settle(5), close(6)]),
      (f) => void out.push(f),
    );
    const r = replies(out);
    expect(r[1]).toMatchObject({ ok: false, error: { kind: "protocol", message: "host doesn't support concurrent rounds" } });
    expect(r.slice(2).map((x) => x.ok)).toEqual([true, true, true, true]);
    expect(ran).toEqual([20]);
  }, 2_000);
});

describe("EffectHostScheduler.settle with owed calls", () => {
  test("reports only I/O beyond the owed calls as stuck", async () => {
    const sched = new EffectHostScheduler({ ioDeadlineMs: 100 });
    sched.begin(undefined);
    sched.runtime.fork(sched.ioPromise(() => new Promise((resolve) => setTimeout(resolve, 2_000)), "llm-1"));
    sched.runtime.fork(sched.ioPromise(() => new Promise((resolve) => setTimeout(resolve, 2_000)), "db"));
    const report = await sched.settle(["llm-1"]);
    expect(report).toMatchObject({ settled: false, reason: "io", pendingIo: ["db"] });
    sched.teardown();
  });
});
