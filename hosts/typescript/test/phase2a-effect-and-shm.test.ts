import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";

import {
  EffectHostScheduler,
  effect,
  effectHost,
  effectRuntime,
} from "../src/effect/index.ts";
import { StepScheduler } from "../src/schedule.ts";
import {
  SystemHostDispatcher,
  TEAR_EPOCH_NS,
  TEAR_MODE,
  TEAR_SHM_MAGIC,
  TEAR_SHM_OFFSETS,
  openTearShm,
  resetTearShmCache,
  tearShm,
} from "../src/system/index.ts";
import { host, serveTestsOn } from "../src/index.ts";
import { T0, act, close, fromLines, open, replies } from "./wire.ts";

const T = TEAR_EPOCH_NS;
const SEC = 1_000_000_000n;
const dirs: string[] = [];

function makeShmFile(): string {
  const dir = mkdtempSync(join(tmpdir(), "tear-shm-test-"));
  dirs.push(dir);
  const shmPath = join(dir, "tear.shm");
  const buf = Buffer.alloc(4096);
  buf.writeBigUInt64LE(TEAR_SHM_MAGIC, TEAR_SHM_OFFSETS.magic);
  buf.writeBigUInt64LE(T, TEAR_SHM_OFFSETS.realtime_ns);
  buf.writeBigUInt64LE(T, TEAR_SHM_OFFSETS.epoch_ns);
  buf.writeUInt32LE(TEAR_MODE.PATCH, TEAR_SHM_OFFSETS.mode);
  writeFileSync(shmPath, buf);
  return shmPath;
}

afterEach(() => {
  delete process.env["TEAR_SHM_PATH"];
  resetTearShmCache();
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

describe("Phase 2A Effect Fixes (T06, T55, T81) & TEAR_SHM Watch", () => {
  test("T06: EffectHostScheduler.catchUp steps self-rescheduling Effect.sleep at exact due times", async () => {
    const sched = new EffectHostScheduler({ autoAdvance: false, startNs: T, runtime: { absoluteNs: true } });
    sched.begin(undefined);
    const marks: number[] = [];
    const loop = Effect.gen(function* () {
      marks.push(yield* Clock.currentTimeMillis);
      for (let i = 0; i < 3; i++) {
        yield* Effect.sleep("1 second");
        marks.push(yield* Clock.currentTimeMillis);
      }
    });
    await sched.start(loop);
    // One big jump of +5s must fire at 0s, +1s, +2s, +3s (not 0s, +1s, +6s!).
    await sched.catchUp(T + 5n * SEC);
    const t0 = Number(T / 1_000_000n);
    expect(marks).toEqual([t0, t0 + 1000, t0 + 2000, t0 + 3000]);
    sched.teardown();
  });

  test("T55: StepScheduler caps logged decisions and EffectRuntime.schedController delegates cleanly", async () => {
    const s = new StepScheduler();
    s.begin({ strategy: "random", seed: 1n });
    for (let i = 0; i < 6_000; i++) {
      s.pick([{ id: "1" }, { id: "2" }]);
    }
    expect(s.log().decisions.length).toBeLessThanOrEqual(4_096);

    // Finding #6: PCT exploration rawPicks replay 100% identically via createReplayStepPicker (including leader demotion).
    const rt = effectRuntime({ strategy: { kind: "pct", depth: 3, estContendedYields: 6 } });
    rt.attachTrial({ trialSeed: 7n });
    const { SplitMix64 } = await import("../src/effect/prng.ts");
    const explore = rt.schedController().createExplorationStepPicker(new SplitMix64(99n));
    const readySeq: number[][] = [[1], [1, 2, 3], [1, 2, 3], [1, 2, 3], [2], [1, 2, 3], [1, 2, 3]];
    const exploredTasks = readySeq.map((r) => explore.pickTask(r).chosenTaskId);
    const replay = rt.schedController().createReplayStepPicker(explore.rawPicks);
    const replayedTasks = readySeq.map((r) => replay.pickTask(r).chosenTaskId);
    expect(replayedTasks).toEqual(exploredTasks);
    rt.teardown();
  });

  test("T81: effectHost closes Layer Scope on normal close() (running finalizers) and skips them on evict()", async () => {
    const finalized: string[] = [];
    const host = effectHost({
      name: "app",
      layer: (tear) =>
        Layer.effectDiscard(
          Effect.addFinalizer(() => Effect.sync(() => finalized.push("layer-finalized"))),
        ).pipe(Layer.provideMerge(tear.runtime)),
      observe: () => Effect.succeed("ok"),
    });
    const d = new SystemHostDispatcher(host.adapter, host.runtime);

    // 1. Normal open -> close runs the Layer Scope finalizer.
    const o1 = await d.handle(1, { op: "open", seed: 1n, nowNs: T, nodes: ["app"], urls: {}, dataDir: "/tmp", bug: null, restart: false });
    expect(o1.ok).toBe(true);
    expect(finalized).toEqual([]);
    const c1 = await d.handle(2, { op: "close" });
    expect(c1.ok).toBe(true);
    expect(finalized).toEqual(["layer-finalized"]);

    // 2. Evict drops the scope WITHOUT running finalizers, and subsequent close doesn't resurrect it.
    finalized.length = 0;
    const o2 = await d.handle(3, { op: "open", seed: 2n, nowNs: T, nodes: ["app"], urls: {}, dataDir: "/tmp", bug: null, restart: false });
    expect(o2.ok).toBe(true);
    const ev = await d.handle(4, { op: "evict", node: "app", nowNs: T });
    expect(ev.ok).toBe(true);
    expect(finalized).toEqual([]);
    const c2 = await d.handle(5, { op: "close" });
    expect(c2.ok).toBe(true);
    expect(finalized).toEqual([]);
  });

  test("a virtual clock move across two hosts only moves Ring 1's clock forward, to its target", async () => {
    const shmPath = makeShmFile();
    process.env["TEAR_SHM_PATH"] = shmPath;
    resetTearShmCache();
    const writes: bigint[] = [];
    const shm = tearShm()!;
    const write = shm.writeRealtimeNs.bind(shm);
    shm.writeRealtimeNs = (ns) => {
      writes.push(ns);
      write(ns);
    };
    const moved: bigint[][] = [];
    const app = (delays: number[]) =>
      host<null, string, null>({
        clock: "virtual",
        open: () => {
          for (const d of delays) setTimeout(() => {}, d);
          return null;
        },
        async act(_app, _action, ctx) {
          const from = writes.length;
          await ctx.clock!.advanceMs(20);
          moved.push(writes.slice(from).map((ns) => (ns - T0) / 1_000_000n));
          return null;
        },
      });
    const t = { kind: "tear-test", id: "shm-move", hosts: { a: app([5, 15]), b: app([10]) }, choices: () => [], act: (w: any, a: string) => w.hosts.a.send(a) };
    const frames: string[] = [];
    await serveTestsOn([t as never], fromLines([open(1), act(2, "go"), close(3)]), (f) => frames.push(f));
    expect(replies(frames).map((r) => r.ok)).toEqual([true, true, true]);
    expect(moved.map((m) => [...new Set(m)])).toEqual([[5n, 10n, 15n, 20n]]);
    expect(moved[0]).toEqual([...moved[0]!].sort((x, y) => Number(x - y)));
  });

  test("TEAR_SHM helper reads/writes exact tear_shm.h offsets and pure effect() catches cnt_main_realtime_clock / cnt_main_rand deltas", async () => {
    const shmPath = makeShmFile();
    process.env["TEAR_SHM_PATH"] = shmPath;
    resetTearShmCache();

    const shm = openTearShm(shmPath)!;
    expect(shm).not.toBeNull();
    expect(shm.readRealtimeNs()).toBe(T);
    shm.writeActiveSlot(3);
    expect(shm.readActiveSlot()).toBe(3);
    shm.writeMode(TEAR_MODE.WATCH);
    expect(shm.readMode()).toBe(TEAR_MODE.WATCH);

    // Pure effect() run: simulating native SQLite datetime('now') bumping cnt_main_realtime_clock.
    const host = effectHost({
      name: "app",
      runtime: effect(),
      layer: (tear) => tear.runtime,
      act: (action: string) =>
        Effect.sync(() => {
          if (action === "bump-clock") {
            const cur = shm.readWatchCounters().realtimeClock;
            shm.writeU64(TEAR_SHM_OFFSETS.cnt_main_realtime_clock, cur + 1n);
          } else if (action === "bump-rand") {
            const cur = shm.readWatchCounters().rand;
            shm.writeU64(TEAR_SHM_OFFSETS.cnt_main_rand, cur + 1n);
          }
          return "ok";
        }),
      observe: () => Effect.succeed("ok"),
    });
    const d = new SystemHostDispatcher(host.adapter, host.runtime);
    const o = await d.handle(1, { op: "open", seed: 1n, nowNs: T, nodes: ["app"], urls: {}, dataDir: "/tmp", bug: null, restart: false });
    expect(o.ok).toBe(true);

    // Pure deterministic act passes cleanly.
    const clean = await d.handle(2, { op: "act", node: "app", nowNs: T, action: "pure", schedules: {} });
    expect(clean.ok).toBe(true);

    // Native CLOCK_REALTIME bump is caught as unhooked-time!
    const clkEscape = await d.handle(3, { op: "act", node: "app", nowNs: T, action: "bump-clock", schedules: {} });
    expect(clkEscape.ok).toBe(false);
    if (!clkEscape.ok) {
      expect(clkEscape.error.kind).toBe("unhooked-time");
      expect(clkEscape.error.message).toContain("CLOCK_REALTIME");
    }

    // Native rand bump is caught as unhooked-time!
    const randEscape = await d.handle(4, { op: "act", node: "app", nowNs: T, action: "bump-rand", schedules: {} });
    expect(randEscape.ok).toBe(false);
    if (!randEscape.ok) {
      expect(randEscape.error.kind).toBe("unhooked-time");
      expect(randEscape.error.message).toContain("randomness");
    }

    await d.handle(5, { op: "close" });
    shm.close();
  });

  test.skipIf(typeof (globalThis as { Temporal?: unknown }).Temporal === "undefined")(
    "Temporal.Plain* fields that need no ICU work read no watch counters in a pure effect() turn",
    async () => {
    process.env["TEAR_SHM_PATH"] = makeShmFile();
    resetTearShmCache();
    const shm = tearShm()!;
    const readWatchCounters = shm.readWatchCounters.bind(shm);
    let reads = 0;
    shm.readWatchCounters = () => {
      reads++;
      return readWatchCounters();
    };
    const Temporal = (globalThis as unknown as { Temporal: any }).Temporal;
    const plain = (calendar: string): any[] => [
      new Temporal.PlainDate(2020, 2, 3, calendar),
      new Temporal.PlainDateTime(2020, 2, 3, 4, 5, 6, 7, 8, 9, calendar),
      new Temporal.PlainYearMonth(2020, 2, calendar),
      new Temporal.PlainMonthDay(2, 3, calendar),
    ];
    /** The fields that read the counters, so that what they do to the clock is authorized. */
    const authorized = (values: any[]): string[] => {
      const out: string[] = [];
      for (const value of values) {
        const proto = Object.getPrototypeOf(value);
        for (const name of Object.getOwnPropertyNames(proto)) {
          if (Object.getOwnPropertyDescriptor(proto, name)!.get === undefined) continue;
          const before = reads;
          void value[name];
          if (reads > before) out.push(`${proto[Symbol.toStringTag]}.${name}`);
        }
      }
      return out;
    };
    const wrongReceiver = (): string => {
      try {
        return String(Reflect.get(Temporal.PlainDate.prototype, "day", {}));
      } catch (err) {
        return String(err);
      }
    };
    const native = wrongReceiver();
    let iso: string[] = [];
    let hebrew: string[] = [];
    let zoned: string[] = [];
    let hooked = "";
    const app = effectHost({
      name: "app",
      runtime: effect(),
      layer: (tear) => tear.runtime,
      act: () =>
        Effect.sync(() => {
          iso = authorized(plain("iso8601"));
          hebrew = authorized(plain("hebrew"));
          zoned = authorized([new Temporal.ZonedDateTime(0n, "UTC")]);
          hooked = wrongReceiver();
        }),
      observe: () => Effect.succeed("ok"),
    });
    const d = new SystemHostDispatcher(app.adapter, app.runtime);
    await d.handle(1, { op: "open", seed: 1n, nowNs: T, nodes: ["app"], urls: {}, dataDir: "/tmp", bug: null, restart: false });
    expect(await d.handle(2, { op: "act", node: "app", nowNs: T, action: "go", schedules: {} })).toMatchObject({ ok: true });
    await d.handle(3, { op: "close" });
    expect(iso).toEqual([]);
    // Another calendar's date fields do go through ICU, which can read the clock.
    expect(hebrew).toContain("Temporal.PlainDate.day");
    expect(hebrew).toContain("Temporal.PlainDateTime.day");
    expect(hebrew).toContain("Temporal.PlainYearMonth.monthCode");
    expect(hebrew).toContain("Temporal.PlainMonthDay.monthCode");
    expect(hebrew.filter((field) => /\.(calendarId|hour|minute|second|(milli|micro|nano)second)$/.test(field))).toEqual([]);
    // So do an ISO ZonedDateTime's, for its zone: cold, even a UTC one reads the clock.
    expect(zoned).toContain("Temporal.ZonedDateTime.day");
    expect(zoned).toContain("Temporal.ZonedDateTime.hour");
    expect(hooked).toBe(native);
  });

  test("End-to-end under Ring-1 libtear_det.so (TEAR_DET=1): lockstep clock, SQLite watch trap, and zero rawMacrotask deadlock", async () => {
    // Locate compiled libtear_det.so from cargo target if present.
    const targetCandidates = [
      ...(process.env["CARGO_TARGET_DIR"] ? [join(process.env["CARGO_TARGET_DIR"], "debug/build")] : []),
      join(import.meta.dir, "../../../target/debug/build"),
    ];
    const libName = process.platform === "darwin" ? "libtear_det.dylib" : "libtear_det.so";
    let libDet: string | null = null;
    for (const root of targetCandidates) {
      if (!existsSync(root)) continue;
      for (const entry of new Bun.Glob(`tear-det-*/out/${libName}`).scanSync({ cwd: root })) {
        libDet = join(root, entry);
        break;
      }
      if (libDet !== null) break;
    }
    if (libDet === null) {
      // Built during cargo test -p tear-run --test det_integration; skip if running standalone without cargo build.
      return;
    }
    const shmPath = makeShmFile();
    const probe = join(dirs[dirs.length - 1]!, "ring1-probe.ts");
    writeFileSync(
      probe,
      `
import { Database } from "bun:sqlite";
import * as Effect from ${JSON.stringify(Bun.resolveSync("effect/Effect", import.meta.dir))};
import { effect, effectHost } from ${JSON.stringify(join(import.meta.dir, "../src/effect/index.ts"))};
import { SystemHostDispatcher, TEAR_EPOCH_NS, isRing1Active, rawMacrotask } from ${JSON.stringify(join(import.meta.dir, "../src/system/index.ts"))};

const T = TEAR_EPOCH_NS;
const H = 3_600_000_000_000n;
const ring1 = isRing1Active();
// rawMacrotask must never deadlock under frozen CLOCK_MONOTONIC.
await rawMacrotask();

const host = effectHost({
  name: "app",
  runtime: effect(),
  layer: (tear) => tear.runtime,
  act: (kind: string) =>
    Effect.sync(() => {
      if (kind === "pure") {
        // Pure allocations triggering GC must NOT trip CLOCK_REALTIME watch counter (Spike 5).
        const m = new Map<number, number>();
        for (let i = 0; i < 2000; i++) m.set(i, i * 2);
        return m.size;
      }
      if (kind === "sqlite-now") {
        const db = new Database(":memory:");
        const row = db.query("SELECT datetime('now') AS dt").get() as { dt: string };
        db.close();
        return row.dt;
      }
      if (kind === "sqlite-rand") {
        const db = new Database(":memory:");
        const row = db.query("SELECT hex(randomblob(8)) AS r").get() as { r: string };
        db.close();
        return row.r;
      }
      return null;
    }),
  observe: () => Effect.succeed("ok"),
});
const d = new SystemHostDispatcher(host.adapter, host.runtime);
await d.handle(1, { op: "open", seed: 1n, nowNs: T, nodes: ["app"], urls: {}, dataDir: "/tmp", bug: null, restart: false });
const pureRes = await d.handle(2, { op: "act", node: "app", nowNs: T, action: "pure", schedules: {} });
const sqlRes = await d.handle(3, { op: "act", node: "app", nowNs: T + H, action: "sqlite-now", schedules: {} });
const sqlRandRes = await d.handle(4, { op: "act", node: "app", nowNs: T + H, action: "sqlite-rand", schedules: {} });
const nowAfter = Date.now();
await d.handle(5, { op: "close" });

// Finding #4: effect({ patchBuiltins: true }) stepping 3x 1s sleeps across +5s keeps Date.now() & performance.now() in lockstep!
const SEC = 1_000_000_000n;
const marks: { date: number; origin: number }[] = [];
const mixedHost = effectHost({
  name: "mixed",
  runtime: effect({ patchBuiltins: true }),
  layer: (tear) => tear.runtime,
  act: () =>
    Effect.gen(function* () {
      yield* Effect.forkDetach(
        Effect.gen(function* () {
          for (let i = 0; i < 3; i++) {
            yield* Effect.sleep("1 second");
            marks.push({ date: Date.now(), origin: performance.timeOrigin });
          }
        }),
      );
      return "started";
    }),
  observe: () => Effect.succeed("ok"),
});
const dm = new SystemHostDispatcher(mixedHost.adapter, mixedHost.runtime);
await dm.handle(1, { op: "open", seed: 1n, nowNs: T, nodes: ["mixed"], urls: {}, dataDir: "/tmp", bug: null, restart: false });
await dm.handle(2, { op: "act", node: "mixed", nowNs: T, action: "go", schedules: {} });
await dm.handle(3, { op: "turn", node: "mixed", nowNs: T + 5n * SEC, timers: true, schedules: {} });
await dm.handle(4, { op: "close" });

console.log(JSON.stringify({
  ring1,
  pureOk: pureRes.ok,
  sqlOk: sqlRes.ok,
  sqlKind: sqlRes.ok ? null : sqlRes.error.kind,
  sqlRandOk: sqlRandRes.ok,
  sqlRandKind: sqlRandRes.ok ? null : sqlRandRes.error.kind,
  nowAfter,
  marks,
}));
`,
    );
    const preloadBuiltins = join(import.meta.dir, "../src/system/preload-builtins.ts");
    const proc = Bun.spawnSync(["bun", "--preload", preloadBuiltins, probe], {
      env: {
        ...process.env,
        [process.platform === "darwin" ? "DYLD_INSERT_LIBRARIES" : "LD_PRELOAD"]: libDet,
        TEAR_SHM_PATH: shmPath,
        TEAR_TIMER_MODE: "off",
        TZ: "UTC",
        LC_ALL: "C",
        // As tear starts Bun. With JIT threads, the main thread can wait for a JavaScriptCore lock they
        // hold, and that wait reads CLOCK_REALTIME: the watch then blames the app.
        BUN_JSC_enableConcurrentJIT: "0",
      },
      stdout: "pipe",
      stderr: "pipe",
    });
    expect(proc.exitCode).toBe(0);
    const out = JSON.parse(proc.stdout.toString().trim()) as {
      ring1: boolean;
      pureOk: boolean;
      sqlOk: boolean;
      sqlKind: string | null;
      sqlRandOk: boolean;
      sqlRandKind: string | null;
      nowAfter: number;
      marks: { date: number; origin: number }[];
    };
    const t0Ms = Number(T / 1_000_000n);
    expect(out.ring1).toBe(true);
    expect(out.pureOk).toBe(true);
    expect(out.sqlOk).toBe(false);
    expect(out.sqlKind).toBe("unhooked-time");
    expect(out.sqlRandOk).toBe(false);
    expect(out.sqlRandKind).toBe("unhooked-time");
    expect(out.nowAfter).toBe(t0Ms + 3_600_000);
    expect(out.marks).toEqual([
      { date: t0Ms + 1000, origin: t0Ms },
      { date: t0Ms + 2000, origin: t0Ms },
      { date: t0Ms + 3000, origin: t0Ms },
    ]);
  });

  test("raw.warmDate() does not call app-patched Date.prototype.valueOf or Symbol.toPrimitive", () => {
    const dir = mkdtempSync(join(tmpdir(), "tear-warm-date-"));
    dirs.push(dir);
    const probe = join(dir, "probe.ts");
    writeFileSync(
      probe,
      `
import { raw } from ${JSON.stringify(join(import.meta.dir, "../src/system/raw.ts"))};
let calls = 0;
Object.defineProperty(Date.prototype, "valueOf", { value: () => { calls += 1; return 0; }, configurable: true, writable: true });
Object.defineProperty(Date.prototype, Symbol.toPrimitive, { value: () => { calls += 1; return 0; }, configurable: true, writable: true });
raw.warmDate();
console.log(JSON.stringify({ calls }));
`,
    );
    const proc = Bun.spawnSync([process.execPath, probe], { stdout: "pipe", stderr: "pipe" });
    expect(proc.exitCode, proc.stderr.toString()).toBe(0);
    expect(JSON.parse(proc.stdout.toString().trim())).toEqual({ calls: 0 });
  });
});
