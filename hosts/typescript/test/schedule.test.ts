import { describe, expect, test } from "bun:test";
import * as Effect from "effect/Effect";
import { type Host, type HostScheduler, type Schedule, type Test, host, serveTestsOn } from "../src/index.ts";
import { decodeSystemRequest } from "../src/system/protocol.ts";
import { T0, act, close, fromLines, open, replies, reply, settle, turn } from "./wire.ts";
import {
    MAX_PCT_DEPTH,
    StepScheduler,
    addressed,
    type StepSchedulerOptions,
    type TaskRef,
} from "../src/schedule.ts";
import { type ReplayDecision, type ScheduleDecision, type ScheduleLog } from "../src/protocol.ts";
import { SplitMix64 } from "../src/effect/prng.ts";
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

  test("caps PCT depth at MAX_PCT_DEPTH", () => {
    const seed = (1n << 64n) - 1n;
    const ts = tasks("1a", "2", "10", "00", "0");
    const capped: Schedule = { strategy: "pct", seed, depth: MAX_PCT_DEPTH, points: 6 };
    const huge: Schedule = { strategy: "pct", seed, depth: 1_000_000, points: 6 };
    const cappedRun = driveIds(new StepScheduler(), capped, ts, 12);
    const start = Date.now();
    const hugeRun = driveIds(new StepScheduler(), huge, ts, 12);
    const elapsed = Date.now() - start;
    expect(MAX_PCT_DEPTH).toBe(1024);
    expect(hugeRun).toEqual(cappedRun);
    expect(elapsed).toBeLessThan(500);
    // Options defaulting to a huge depth clamp the same way.
    const fromOpts = driveIds(
      new StepScheduler({ pctDepth: 1_000_000 }),
      { strategy: "pct", seed, points: 6 },
      ts,
      12,
    );
    expect(fromOpts).toEqual(cappedRun);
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

  test("a call made before any step began starts at once", async () => {
    const sched = new EffectHostScheduler();
    expect(await sched.run(Effect.succeed("ran"))).toBe("ran");
    sched.teardown();
  }, 2_000);

  test("an effect may run another one on its scheduler", async () => {
    for (const sleep of [0, 5]) {
      for (let yields = 0; yields < 5; yields++) {
        const sched = new EffectHostScheduler();
        const inner = Effect.gen(function* () {
          if (sleep > 0) yield* Effect.sleep(sleep);
          for (let i = 0; i < yields; i++) yield* Effect.yieldNow;
          return "inner";
        });
        expect(await sched.run(Effect.promise(() => sched.run(inner)))).toBe("inner");
        sched.teardown();
      }
    }
  }, 2_000);

  test("calls that overlap choose one fiber at a time", async () => {
    const sched = new EffectHostScheduler();
    sched.begin({ replay: [], calls: 2 });
    const settleStep = sched.runtime.settleStep.bind(sched.runtime);
    let choosing = 0;
    let most = 0;
    sched.runtime.settleStep = async (picker) => {
      most = Math.max(most, ++choosing);
      await settleStep(picker);
      choosing--;
    };
    const yields = Effect.forEach([1, 2, 3], () => Effect.yieldNow);
    const first = sched.run(yields);
    sched.expectCalls(1);
    await Promise.all([first, sched.run(yields)]);
    expect(most).toBe(1);
    sched.teardown();
  }, 2_000);

  test("calls fail with the error that stopped the scheduler, also when expectCalls started them", async () => {
    const sched = new EffectHostScheduler();
    sched.begin({ replay: [], calls: 2 });
    sched.runtime.settleStep = () => Promise.reject(new Error("scheduler stopped"));
    const call = sched.run(Effect.succeed("x"));
    sched.expectCalls(1);
    await expect(call).rejects.toThrow("scheduler stopped");
    sched.teardown();
  }, 2_000);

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

describe("EffectHostScheduler in a concurrent round", () => {
  interface Job {
    readonly id: string;
    /** The host the action goes to (default "a"); null sends nothing. */
    readonly to?: "a" | "b" | "c" | null;
    /** How many effects `act` runs, one after the other (default 1). */
    readonly runs?: number;
    /** Real milliseconds `act` waits before each effect; `steps` then gets `<id>:ready`. */
    readonly after?: number;
    readonly fails?: boolean;
    /** A second action the test sends together with this one. */
    readonly also?: Job;
  }
  type App = { readonly sched: EffectHostScheduler; readonly steps: string[] };

  const work = ({ sched, steps }: App, id: string) =>
    sched.run(
      Effect.gen(function* () {
        steps.push(`${id}:start`);
        yield* Effect.yieldNow;
        steps.push(`${id}:end`);
        return id;
      }),
      { label: id },
    );

  /** Runs `jobs` as one round and closes: what each host's effects did, the replies, and the acts' errors. */
  async function round(jobs: readonly Job[], hooks: Partial<Host<App, Job, unknown>> = {}) {
    const steps: Record<string, string[]> = {};
    const counter = (name: string) =>
      host<App, Job, unknown>({
        open: () => ({ sched: new EffectHostScheduler(), steps: (steps[name] = []) }),
        async act(app, { id, runs = 1, after, fails }) {
          const ready = async () => {
            if (after === undefined) return;
            await new Promise((r) => setTimeout(r, after));
            app.steps.push(`${id}:ready`);
          };
          if (fails) throw new Error(`${id} failed`);
          if (runs === 0) await ready();
          for (let n = 1; n <= runs; n++) {
            await ready();
            await work(app, runs === 1 ? id : id + n);
          }
          return id;
        },
        scheduler: (app) => app.sched,
        ...hooks,
      });
    const hosts = { a: counter("a"), b: counter("b"), c: counter("c") };
    const replied: unknown[] = [];
    const t1: Test<Job, undefined, typeof hosts> = {
      kind: "tear-test",
      id: "t1",
      hosts,
      concurrency: 4,
      choices: () => [],
      act(w, job) {
        if (job.to !== null) w.hosts[job.to ?? "a"].send(job);
        if (job.also !== undefined) w.hosts.a.send(job.also);
      },
      reply: (_w, _sent, value) => void replied.push(value),
    };
    const schedule: Schedule = { replay: [], calls: jobs.length };
    const acts = jobs.map((job, i) => act(2 + i, job, i === 0 ? schedule : undefined));
    const failed = jobs.some((job) => job.fails);
    const out: string[] = [];
    await serveTestsOn(
      [t1],
      fromLines([open(1), ...acts, ...(failed ? [] : [turn(20), settle(21), reply(22)]), close(23)]),
      (f) => void out.push(f),
    );
    const errors = replies(out).flatMap((r) => (r.ok ? [] : [r.error.message]));
    return { steps, replied: replied.sort(), errors: [...new Set(errors)] };
  }

  test("each host waits for its own calls, not for the whole round's", async () => {
    const got = await round([{ id: "x" }, { id: "y", after: 5 }, { id: "z", to: "b" }, { id: "w", to: "c" }]);
    expect(got).toEqual({
      steps: { a: ["y:ready", "x:start", "x:end", "y:start", "y:end"], b: ["z:start", "z:end"], c: ["w:start", "w:end"] },
      replied: ["w", "x", "y", "z"],
      errors: [],
    });
  }, 2_000);

  test("an act that ends without running an effect isn't waited for", async () => {
    const got = await round([{ id: "x" }, { id: "read", runs: 0 }]);
    expect(got).toMatchObject({ steps: { a: ["x:start", "x:end"] }, replied: ["read", "x"], errors: [] });
  }, 2_000);

  test("an act that ends later without running an effect lets the waiting calls start", async () => {
    const got = await round([{ id: "x" }, { id: "y" }, { id: "read", runs: 0, after: 5 }]);
    expect(got).toMatchObject({
      steps: { a: ["read:ready", "x:start", "x:end", "y:start", "y:end"] },
      replied: ["read", "x", "y"],
      errors: [],
    });
  }, 2_000);

  test("an act may run more effects than the others", async () => {
    const got = await round([{ id: "x", runs: 3 }, { id: "y" }]);
    expect(got.steps.a!.slice(-4)).toEqual(["x2:start", "x2:end", "x3:start", "x3:end"]);
    expect(got).toMatchObject({ replied: ["x", "y"], errors: [] });
  }, 2_000);

  test("an act's later effects wait for the other acts' too", async () => {
    const got = await round([{ id: "x", runs: 2 }, { id: "y", runs: 2, after: 5 }]);
    const together = (n: number) => ["y:ready", `x${n}:start`, `x${n}:end`, `y${n}:start`, `y${n}:end`];
    expect(got).toMatchObject({ steps: { a: [...together(1), ...together(2)] }, errors: [] });
  }, 2_000);

  test("an action the test never sends isn't waited for", async () => {
    const got = await round([{ id: "x" }, { id: "unsent", to: null }]);
    expect(got).toMatchObject({ steps: { a: ["x:start", "x:end"] }, replied: ["x"], errors: [] });
  }, 2_000);

  test("the calls that can still arrive start together", async () => {
    const got = await round([{ id: "y", after: 5 }, { id: "x" }, { id: "read", runs: 0 }]);
    expect(got).toMatchObject({ steps: { a: ["y:ready", "x:start", "x:end", "y:start", "y:end"] }, errors: [] });
  }, 2_000);

  test("hosts that share a scheduler wait for each other's calls", async () => {
    const app: App = { sched: new EffectHostScheduler(), steps: [] };
    const got = await round([{ id: "x" }, { id: "y", to: "b", after: 5 }], { open: () => app });
    expect(app.steps).toEqual(["y:ready", "x:start", "x:end", "y:start", "y:end"]);
    expect(got).toMatchObject({ replied: ["x", "y"], errors: [] });
  }, 2_000);

  test("a host's own round that ends isn't waited for by the hosts that share its scheduler", async () => {
    const app: App = { sched: new EffectHostScheduler(), steps: [] };
    const got = await round([{ id: "x" }, { id: "y" }, { id: "z", to: "b" }], {
      open: () => app,
      round: async (_app, jobs) => jobs.map((job) => job.id),
    });
    expect(app.steps).toEqual(["z:start", "z:end"]);
    expect(got).toMatchObject({ replied: ["x", "y", "z"], errors: [] });
  }, 2_000);

  test("a round that sends more actions than it drew starts as many calls at once as it drew", async () => {
    const got = await round([{ id: "x", also: { id: "x2", after: 5 } }, { id: "y", also: { id: "y2", after: 5 } }]);
    expect(got.steps.a!.slice(0, 4)).toEqual(["x:start", "x:end", "y:start", "y:end"]);
    expect(got).toMatchObject({ replied: ["x", "x2", "y", "y2"], errors: [] });
  }, 2_000);

  test("a call that its act doesn't await shares the clock with a later one", async () => {
    const wokeAt: Record<string, number> = {};
    const got = await round([{ id: "x" }, { id: "y" }], {
      async act({ sched }, { id }) {
        const start = sched.runtime.nowNs();
        const sleep = (...ms: number[]) =>
          sched.run(
            Effect.andThen(
              Effect.forEach(ms, (n) => Effect.sleep(n)),
              Effect.sync(() => void (wokeAt[id] = Number(sched.runtime.nowNs() - start) / 1e6)),
            ),
          );
        if (id === "x") {
          void sleep(10);
        } else {
          // The scheduler has read x's timer by now and waits for a macrotask before it moves the clock.
          for (let i = 0; i < 40; i++) await Promise.resolve();
          await sleep(5, 20);
        }
        return id;
      },
    });
    expect(wokeAt).toEqual({ x: 10, y: 25 });
    expect(got).toMatchObject({ replied: ["x", "y"], errors: [] });
  }, 2_000);

  test("hosts that share a scheduler tell it the calls of all of them at once", async () => {
    const counts: number[] = [];
    const sched = new EffectHostScheduler();
    sched.expectCalls = (calls) => void counts.push(calls);
    await round([{ id: "x", runs: 0 }, { id: "y", to: "b", runs: 0 }], { open: () => ({ sched, steps: [] }) });
    expect(counts).toEqual([2, 1, 0]);
  }, 2_000);

  test("a failed act fails the round without starting the calls that waited for it", async () => {
    const got = await round([{ id: "x" }, { id: "bad", fails: true }]);
    expect(got).toMatchObject({ steps: { a: [] }, replied: [], errors: ["bad failed"] });
  }, 2_000);

  test("a host's own round says how many calls to wait for when it makes fewer at once", async () => {
    const got = await round([{ id: "x" }, { id: "y" }], {
      async round(app, jobs) {
        app.sched.expectCalls(1);
        const out: unknown[] = [];
        for (const job of jobs) out.push(await work(app, job.id));
        return out;
      },
    });
    expect(got).toMatchObject({ steps: { a: ["x:start", "x:end", "y:start", "y:end"] }, replied: ["x", "y"], errors: [] });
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

/** The scheduler as it was before optimization, kept in the test as the reference. */
class NaiveStepScheduler {
  private readonly opts: StepSchedulerOptions;
  private schedule: Schedule | undefined;
  private rng: SplitMix64 | null = null;
  private changePoints = new Set<number>();
  private used: boolean[] = [];
  private occurrences = new Map<string, number>();
  private demoted: string[] = [];
  private decisions: ScheduleDecision[] = [];
  private labels: Record<string, string> = {};
  private forced = 0;
  private totalChoices = 0;

  constructor(opts: StepSchedulerOptions = {}) {
    this.opts = opts;
  }

  begin(schedule: Schedule | undefined, continuation = false): void {
    if (continuation) {
      const current = this.schedule;
      if (
        schedule !== undefined &&
        "strategy" in schedule &&
        current !== undefined &&
        "strategy" in current &&
        current.strategy === schedule.strategy
      ) {
        this.beginRequest(schedule);
        return;
      }
      const demoted = this.demoted;
      this.reset(schedule);
      this.demoted = demoted;
      return;
    }
    this.reset(schedule);
  }

  private reset(schedule: Schedule | undefined): void {
    this.schedule = schedule;
    this.rng = null;
    this.changePoints = new Set();
    this.used = [];
    this.occurrences = new Map();
    this.demoted = [];
    this.decisions = [];
    this.labels = {};
    this.forced = 0;
    this.totalChoices = 0;
    if (schedule && "strategy" in schedule) {
      this.rng = new SplitMix64(schedule.seed);
      if (schedule.strategy === "pct") {
        const depth = Math.max(1, schedule.depth ?? this.opts.pctDepth ?? 2);
        const k = Math.max(1, schedule.points ?? this.opts.pctExpectedPoints ?? 8);
        for (let i = 1; i < depth; i++) {
          this.changePoints.add(Number(this.rng.below(BigInt(k))));
        }
      }
    } else if (schedule) {
      this.used = schedule.replay.map(() => false);
    }
  }

  private beginRequest(schedule: Schedule): void {
    this.schedule = schedule;
    this.decisions = [];
    this.labels = {};
    this.forced = 0;
  }

  order<T extends TaskRef>(runnable: readonly T[]): T[] {
    const rank = (t: TaskRef): number => this.demoted.indexOf(t.id);
    return [...runnable].sort((a, b) => {
      const ra = rank(a);
      const rb = rank(b);
      if (ra === -1 && rb === -1) return compareIds(a.id, b.id);
      if (ra === -1) return -1;
      if (rb === -1) return 1;
      return ra - rb;
    });
  }

  pick<T extends TaskRef>(runnable: readonly T[]): T {
    if (runnable.length === 0) throw new RangeError("pick needs at least one runnable task");
    if (runnable.length === 1) {
      this.forced += 1;
      return runnable[0]!;
    }
    const ordered = this.order(runnable);
    const n = ordered.length;
    const names = ordered.map(nameOf);
    const key = [...names].sort().join("\u0000");
    const nth = (this.occurrences.get(key) ?? 0) + 1;
    this.occurrences.set(key, nth);
    const point = this.totalChoices++;
    let idx = 0;
    const s = this.schedule;
    if (s && "replay" in s) {
      const byLabel = s.replay.findIndex(
        (d, i) =>
          !this.used[i] &&
          d.among !== undefined &&
          (d.nth ?? 1) === nth &&
          [...d.among].sort().join("\u0000") === key,
      );
      if (byLabel !== -1) {
        this.used[byLabel] = true;
        idx = resolveLabel(s.replay[byLabel]!, names);
      } else {
        const byIndex = s.replay.findIndex((d, i) => !this.used[i] && d.among === undefined && d.at === point);
        if (byIndex !== -1) {
          this.used[byIndex] = true;
          idx = Math.min(s.replay[byIndex]!.pick, n - 1);
        }
      }
    } else if (s && this.rng) {
      if (s.strategy === "random") {
        if (!this.rng.chance(0.5)) idx = 1 + Number(this.rng.below(BigInt(n - 1)));
      } else if (this.changePoints.has(point)) {
        idx = 1 + Number(this.rng.below(BigInt(n - 1)));
      }
    }
    if (idx > 0) {
      const leader = ordered[0]!.id;
      this.demoted = this.demoted.filter((id) => id !== leader);
      this.demoted.push(leader);
    }
    for (const t of ordered) {
      if (t.label !== undefined) this.labels[t.id] = t.label;
    }
    if (this.decisions.length < 4096) {
      this.decisions.push({ pick: idx, runnable: ordered.map((t) => t.id) });
    }
    return ordered[idx]!;
  }

  log(): ScheduleLog {
    const log: ScheduleLog = { decisions: [...this.decisions], forced: this.forced };
    if (Object.keys(this.labels).length > 0) log.labels = { ...this.labels };
    return log;
  }

  progress(): { decisions: number; forced: number } {
    return { decisions: this.decisions.length, forced: this.forced };
  }
}

const nameOf = (t: TaskRef): string => t.label ?? t.id;
const NUMERIC_ID = /^[0-9]+$/;

function compareIds(a: string, b: string): number {
  const aNum = NUMERIC_ID.test(a);
  const bNum = NUMERIC_ID.test(b);
  if (aNum && bNum) {
    const x = BigInt(a);
    const y = BigInt(b);
    if (x !== y) return x < y ? -1 : 1;
    return a.length - b.length;
  }
  if (aNum !== bNum) return aNum ? -1 : 1;
  return a < b ? -1 : a > b ? 1 : 0;
}

function resolveLabel(d: ReplayDecision, names: readonly string[]): number {
  const among = d.among ?? [];
  const pick = Math.min(d.pick, Math.max(0, among.length - 1));
  const target = among[pick];
  if (target === undefined) return 0;
  const dup = among.slice(0, pick).filter((n) => n === target).length;
  const positions = names.flatMap((n, i) => (n === target ? [i] : []));
  return positions[dup] ?? positions[0] ?? 0;
}

class EquivalenceRng {
  private state: number;
  constructor(seed: number) {
    this.state = seed >>> 0;
  }
  next(): number {
    this.state = (Math.imul(this.state, 1664525) + 1013904223) >>> 0;
    return this.state;
  }
  below(n: number): number {
    return this.next() % n;
  }
  bool(): boolean {
    return (this.next() & 1) === 1;
  }
}

function shuffled<T>(rng: EquivalenceRng, items: readonly T[]): T[] {
  const out = [...items];
  for (let i = out.length - 1; i > 0; i--) {
    const j = rng.below(i + 1);
    const tmp = out[i]!;
    out[i] = out[j]!;
    out[j] = tmp;
  }
  return out;
}

const EQUIV_IDS = [
  "1",
  "2",
  "10",
  "0",
  "00",
  "1a",
  "999999999999999999999999999999999999999",
  "18446744073709551616",
  "3",
  "é",
];

function randomPool(rng: EquivalenceRng, withLabels: boolean): TaskRef[] {
  const ids = shuffled(rng, EQUIV_IDS).slice(0, 2 + rng.below(EQUIV_IDS.length - 1));
  const labels = ["a", "b", "a", "c", "x y", ""];
  return ids.map((id) => {
    if (withLabels && rng.below(3) !== 0) return { id, label: labels[rng.below(labels.length)]! };
    return { id };
  });
}

function randomRunnable(rng: EquivalenceRng, tasks: readonly TaskRef[]): TaskRef[] {
  const subset = shuffled(rng, tasks);
  const max = subset.length;
  const len = rng.below(6) === 0 ? 1 : Math.min(max, 2 + rng.below(Math.max(max, 2) - 1));
  return subset.slice(0, len);
}

function exactReplayFromLog(log: ScheduleLog, rng: EquivalenceRng): ReplayDecision[] {
  const replay: ReplayDecision[] = [];
  log.decisions.forEach((d, i) => {
    if (d.pick !== 0 || rng.below(4) === 0) {
      replay.push({ at: i, pick: d.pick + (rng.below(3) === 0 ? 1 : 0) });
    }
  });
  if (replay.length > 0) replay.push({ at: replay[0]!.at, pick: 1 });
  if (rng.bool()) replay.push({ at: 0, pick: 1, among: ["renamed-a", "renamed-b"], nth: 1 });
  return shuffled(rng, replay);
}

function labelReplayFromLog(log: ScheduleLog, rng: EquivalenceRng): ReplayDecision[] {
  const replay = addressed(log);
  for (const d of replay) {
    const roll = rng.below(4);
    if (roll === 0 && d.among !== undefined) d.among = d.among.map((n) => "renamed:" + n);
    else if (roll === 1) d.pick = 0;
    else if (roll === 2) d.pick += 1;
  }
  if (replay.length > 0) replay.push({ ...replay[0]!, pick: replay[0]!.pick + 1, among: [...(replay[0]!.among ?? [])] });
  log.decisions.forEach((d, i) => {
    if (rng.below(3) === 0) replay.push({ at: i, pick: d.pick + 1 });
    if (rng.below(5) === 0) replay.push({ at: i, pick: 1, among: ["ghost-1", "ghost-2"], nth: i + 1 });
  });
  return shuffled(rng, replay);
}

describe("StepScheduler optimized equivalence", () => {
  test("is bit-exact with the naive scheduler across randomized multi-step workloads", () => {
    for (let seed = 0; seed < 12; seed++) {
      const rng = new EquivalenceRng(0x1820 + seed);
      const tasks = randomPool(rng, seed % 2 === 0);
      const actual = new StepScheduler();
      const naive = new NaiveStepScheduler();
      let lastLog: ScheduleLog | undefined;
      const checkPick = (runnable: readonly TaskRef[], where: string) => {
        const a = actual.pick(runnable);
        const b = naive.pick(runnable);
        expect({ id: a.id, label: a.label, where }).toEqual({ id: b.id, label: b.label, where });
        expect(actual.order(runnable).map((t) => t.id)).toEqual(naive.order(runnable).map((t) => t.id));
        const actualLog = actual.log();
        const naiveLog = naive.log();
        expect(actualLog).toEqual(naiveLog);
        const p = actual.progress();
        expect(p.decisions).toBe(actualLog.decisions.length);
        expect(p.forced).toBe(actualLog.forced ?? 0);
        expect(p).toEqual(naive.progress());
      };
      for (let step = 0; step < 6; step++) {
        const schedule: Schedule | undefined =
          step === 0
            ? undefined
            : step === 1
              ? { replay: [] }
              : step === 2
                ? { strategy: "random", seed: BigInt(rng.next()) }
                : step === 3
                  ? { strategy: "pct", seed: BigInt(rng.next()), depth: 1 + rng.below(4), points: 1 + rng.below(8) }
                  : step === 4
                    ? lastLog && { replay: exactReplayFromLog(lastLog, rng) }
                    : lastLog && { replay: labelReplayFromLog(lastLog, rng) };
        actual.begin(schedule);
        naive.begin(schedule);
        for (let pick = 0; pick < 24; pick++) {
          checkPick(randomRunnable(rng, tasks), "seed=" + seed + " step=" + step + " pick=" + pick);
        }
        lastLog = actual.log();
        expect(lastLog).toEqual(naive.log());
      }
      // Continuation requests keep demotions and rebuild the replay index.
      const pctA: Schedule = { strategy: "pct", seed: BigInt(rng.next()), depth: 2, points: 4 };
      actual.begin(pctA);
      naive.begin(pctA);
      for (let pick = 0; pick < 6; pick++) checkPick(randomRunnable(rng, tasks), "pct act " + seed);
      actual.begin({ ...pctA, points: 8 }, true);
      naive.begin({ ...pctA, points: 8 }, true);
      for (let pick = 0; pick < 6; pick++) checkPick(randomRunnable(rng, tasks), "pct turn " + seed);
      const turnLog = actual.log();
      const replay = lastLog ? exactReplayFromLog(lastLog, rng) : [];
      actual.begin({ replay });
      naive.begin({ replay });
      for (let pick = 0; pick < 6; pick++) checkPick(randomRunnable(rng, tasks), "replay act " + seed);
      actual.begin({ replay: turnLog.decisions.map((d, i) => ({ at: i, pick: d.pick })) }, true);
      naive.begin({ replay: turnLog.decisions.map((d, i) => ({ at: i, pick: d.pick })) }, true);
      for (let pick = 0; pick < 6; pick++) checkPick(randomRunnable(rng, tasks), "replay turn " + seed);
    }
  });

  test("progress is cheap and tracks decisions and forced counts", () => {
    const s = new StepScheduler();
    s.begin(undefined);
    expect(s.progress()).toEqual({ decisions: 0, forced: 0 });
    s.pick(tasks("1"));
    expect(s.progress()).toEqual({ decisions: 0, forced: 1 });
    s.pick(tasks("2", "1"));
    expect(s.progress()).toEqual({ decisions: 1, forced: 1 });
  });
});