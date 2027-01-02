import { afterEach, describe, expect, test } from "bun:test";
import { AsyncLocalStorage } from "node:async_hooks";
import { spawn } from "node:child_process";
import nodeCrypto from "node:crypto";
import fs from "node:fs";
import fsp from "node:fs/promises";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import timersPromises from "node:timers/promises";
import vm from "node:vm";
import {
  TEAR_DEFAULT_EPOCH_NS,
  TEAR_MODE,
  TEAR_NET_STRICT,
  TEAR_SHM_MAGIC,
  TEAR_SHM_OFFSETS,
  TEAR_SHM_PAGE_SIZE,
  initTearShmFile,
  openTearShm,
  resetTearShmCache,
} from "../src/system/tear-shm.ts";
import {
  type DstController,
  attachRealm,
  buildDetExecArgs,
  cleanupWorkerSandbox,
  createWorkerSandbox,
  currentDstController,
  dst,
  findTearBinary,
  fnv1a64,
  initDstWorker,
  resolveTearDetEnv,
  virtualPidForFile,
} from "../src/dst/index.ts";

const tempDirs: string[] = [];

function makeTempDir(prefix = "tear-dst-test-"): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  currentDstController()?.dispose();
  delete process.env["TEAR_SHM_PATH"];
  resetTearShmCache();
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    try {
      fs.rmSync(dir, { recursive: true, force: true });
    } catch {
      // ignore
    }
  }
});

describe("TearShm dynamic network fields & initTearShmFile", () => {
  test("initializes 4096-byte page and round-trips every offset", () => {
    const dir = makeTempDir();
    const shmPath = path.join(dir, "tear.shm");
    const epochNs = TEAR_DEFAULT_EPOCH_NS + 5_000_000_000n;
    initTearShmFile(shmPath, {
      epochNs,
      seed: 0x123456789abcdef0n,
      mode: TEAR_MODE.PATCH,
      netStrict: TEAR_NET_STRICT.EXTERNAL,
      vpid: 23456n,
      monoBaseNs: 1_000_000_000n,
    });

    const stat = fs.statSync(shmPath);
    expect(stat.size).toBe(TEAR_SHM_PAGE_SIZE);

    const shm = openTearShm(shmPath);
    expect(shm).not.toBeNull();
    try {
      expect(shm!.readU64(TEAR_SHM_OFFSETS.magic)).toBe(TEAR_SHM_MAGIC);
      expect(shm!.readEpochNs()).toBe(epochNs);
      expect(shm!.readRealtimeNs()).toBe(epochNs);
      expect(shm!.readMonoBaseNs()).toBe(1_000_000_000n);
      expect(shm!.readSeed()).toBe(0x123456789abcdef0n);
      expect(shm!.readMode()).toBe(TEAR_MODE.PATCH);
      expect(shm!.readNetStrict()).toBe(TEAR_NET_STRICT.EXTERNAL);
      expect(shm!.readVpid()).toBe(23456n);
      expect(shm!.readAllowLoopbackPorts()).toEqual([]);
      expect(shm!.readTrialGen()).toBe(0);

      shm!.writeMonoBaseNs(9_000_000_000n);
      shm!.writeRealtimeNs(epochNs + 42_000_000n);
      shm!.writeEpochNs(epochNs + 1_000_000n);
      shm!.writeSeed(0xfeedfacecafebeefn);
      shm!.writeRngCounter(77n);
      shm!.writePrivRngCounter(88n);
      shm!.writeNextTimerNs(epochNs + 99_000_000n);
      shm!.writeMode(TEAR_MODE.WATCH);
      shm!.writeNetStrict(TEAR_NET_STRICT.ALL);
      shm!.writeVpid(54321n);
      shm!.writeAllowLoopbackPorts([8080, 9000, 65535]);
      shm!.writeU32(TEAR_SHM_OFFSETS.trial_gen, 7);

      expect(shm!.readMonoBaseNs()).toBe(9_000_000_000n);
      expect(shm!.readRealtimeNs()).toBe(epochNs + 42_000_000n);
      expect(shm!.readEpochNs()).toBe(epochNs + 1_000_000n);
      expect(shm!.readSeed()).toBe(0xfeedfacecafebeefn);
      expect(shm!.readRngCounter()).toBe(77n);
      expect(shm!.readPrivRngCounter()).toBe(88n);
      expect(shm!.readNextTimerNs()).toBe(epochNs + 99_000_000n);
      expect(shm!.readMode()).toBe(TEAR_MODE.WATCH);
      expect(shm!.readNetStrict()).toBe(TEAR_NET_STRICT.ALL);
      expect(shm!.readVpid()).toBe(54321n);
      expect(shm!.readTrialGen()).toBe(7);
      expect(shm!.readAllowLoopbackPorts()).toEqual([8080, 9000, 65535]);

      const raw = fs.readFileSync(shmPath);
      expect(raw.readUInt32LE(1692)).toBe(7);
      expect(raw.readUInt32LE(1696)).toBe(TEAR_NET_STRICT.ALL);
      expect(raw.readUInt32LE(1700)).toBe(3);
      expect(raw.readUInt16LE(1704)).toBe(8080);
      expect(raw.readUInt16LE(1706)).toBe(9000);
      expect(raw.readUInt16LE(1708)).toBe(65535);

      shm!.writeAllowLoopbackPorts([]);
      expect(shm!.readAllowLoopbackPorts()).toEqual([]);

      expect(() => shm!.writeAllowLoopbackPorts(Array.from({ length: 17 }, (_, i) => 1000 + i))).toThrow(RangeError);
      expect(() => shm!.writeAllowLoopbackPorts([0])).toThrow(RangeError);
      expect(() => shm!.writeAllowLoopbackPorts([-1])).toThrow(RangeError);
      expect(() => shm!.writeAllowLoopbackPorts([70000])).toThrow(RangeError);
    } finally {
      shm!.close();
    }
  });
});

describe("DstController lifecycle & DstHandle", () => {
  function setupWithShm(): { controller: DstController; shmPath: string; dataDir: string } {
    const dir = makeTempDir();
    const shmPath = path.join(dir, "tear.shm");
    const dataDir = path.join(dir, "data");
    fs.mkdirSync(dataDir, { recursive: true });
    initTearShmFile(shmPath, {
      epochNs: TEAR_DEFAULT_EPOCH_NS,
      seed: 100n,
      mode: TEAR_MODE.PATCH,
      netStrict: TEAR_NET_STRICT.EXTERNAL,
      vpid: 12345n,
      monoBaseNs: 0n,
    });
    process.env["TEAR_SHM_PATH"] = shmPath;
    resetTearShmCache();
    const controller = initDstWorker({ suiteSeed: 100n, epochNs: TEAR_DEFAULT_EPOCH_NS, dataDir });
    return { controller, shmPath, dataDir };
  }

  test("full lifecycle: timers, AbortSignal.timeout, configure, allowLoopbackPort, dataDir wipe, SHM sync", async () => {
    const { controller, shmPath, dataDir } = setupWithShm();
    expect(initDstWorker()).toBe(controller);

    const reader = openTearShm(shmPath)!;
    try {
      expect(reader.readNetStrict()).toBe(TEAR_NET_STRICT.EXTERNAL);

      fs.writeFileSync(path.join(dataDir, "stale.txt"), "old");

      const cachedSetTimeout = globalThis.setTimeout;
      controller._beginTest({ file: "a.test.ts", fullName: "suite > first" });

      expect(fs.existsSync(dataDir)).toBe(true);
      expect(fs.readdirSync(dataDir)).toEqual([]);
      expect(dst.dataDir).toBe(dataDir);
      expect(dst.seed).toBe(fnv1a64("100\0a.test.ts\0suite > first"));

      expect(reader.readNetStrict()).toBe(TEAR_NET_STRICT.ALL);
      expect(reader.readSeed()).toBe(dst.seed);
      expect(reader.readMonoBaseNs()).toBe(0n);

      const log: string[] = [];
      setTimeout(() => log.push("t100"), 100);
      setTimeout(() => log.push("t350"), 350);
      expect(dst.pendingTimerCount()).toBe(2);
      expect(dst.pendingTimers().map((t) => t.dueMs - dst.nowMs())).toEqual([100, 350]);

      const delta = await dst.advanceToNextTimer();
      expect(delta).toBe(100);
      expect(log).toEqual(["t100"]);
      expect(dst.elapsedMs()).toBe(100);
      expect(reader.readRealtimeNs()).toBe(TEAR_DEFAULT_EPOCH_NS + 100_000_000n);

      const fired = await dst.runAllTimers();
      expect(fired).toBe(1);
      expect(log).toEqual(["t100", "t350"]);
      expect(dst.elapsedMs()).toBe(350);
      expect(await dst.advanceToNextTimer()).toBeNull();

      const sig = AbortSignal.timeout(500);
      expect(sig.aborted).toBe(false);
      await dst.advanceMs(499);
      expect(sig.aborted).toBe(false);
      await dst.advanceMs(1);
      expect(sig.aborted).toBe(true);
      expect((sig.reason as Error).name).toBe("TimeoutError");

      const rel1 = dst.allowLoopbackPort(4100);
      const rel2 = dst.allowLoopbackPort(4200);
      expect(reader.readAllowLoopbackPorts()).toEqual([4100, 4200]);
      rel1();
      expect(reader.readAllowLoopbackPorts()).toEqual([4200]);

      // Mid-test configure() after elapsed time (850 ms) must fold elapsed into monoHighWaterNs & shm.mono_base_ns.
      const customEpochMs = 1_800_000_000_000;
      dst.configure({ seed: 999n, epochMs: customEpochMs });
      expect(controller.highWaterMonoNs).toBe(850_000_000n);
      expect(reader.readMonoBaseNs()).toBe(850_000_000n);
      expect(dst.seed).toBe(999n);
      expect(dst.nowMs()).toBe(customEpochMs);
      expect(dst.elapsedMs()).toBe(0);
      const r1 = Math.random();
      dst.configure({ seed: 999n, epochMs: customEpochMs });
      expect(Math.random()).toBe(r1);

      // Negative seeds normalize to unsigned 64-bit.
      dst.configure({ seed: -1n });
      expect(dst.seed).toBe(18446744073709551615n);

      // Un-aborted AbortSignal.timeout must NOT trigger failOnLeakedTimers (even on Bun where it is ref'd).
      const pendingSig = AbortSignal.timeout(999_999);
      expect(pendingSig.aborted).toBe(false);

      await dst.advanceMs(86_400_000);
      expect(dst.elapsedMs()).toBe(86_400_000);

      await controller._endTest({ failOnLeakedTimers: true });
      const expectedMono = 850_000_000n + 86_400_000_000_000n;
      expect(controller.highWaterMonoNs).toBe(expectedMono);
      expect(reader.readMonoBaseNs()).toBe(expectedMono);
      expect(reader.readRealtimeNs()).toBe(TEAR_DEFAULT_EPOCH_NS);
      expect(reader.readEpochNs()).toBe(TEAR_DEFAULT_EPOCH_NS);
      expect(reader.readNetStrict()).toBe(TEAR_NET_STRICT.EXTERNAL);
      expect(reader.readAllowLoopbackPorts()).toEqual([]);

      rel2();

      expect(globalThis.setTimeout).toBe(cachedSetTimeout);

      controller._beginTest({ file: "a.test.ts", fullName: "suite > second" });
      expect(reader.readMonoBaseNs()).toBe(expectedMono);
      expect(dst.elapsedMs()).toBe(0);
      expect(performance.now()).toBe(0);
      expect(process.hrtime.bigint()).toBe(0n);
      expect(process.hrtime()).toEqual([0, 0]);
      expect(process.uptime()).toBe(0);
      expect(os.uptime()).toBe(0);

      await dst.advanceMs(2500);
      expect(performance.now()).toBe(2500);
      expect(process.hrtime.bigint()).toBe(2_500_000_000n);
      expect(process.hrtime()).toEqual([2, 500_000_000]);
      expect(process.uptime()).toBe(2.5);
      expect(os.uptime()).toBe(2.5);

      await controller._endTest({ failOnLeakedTimers: true });
    } finally {
      reader.close();
    }
  });

  test("withSchedule interleaves concurrent fs.promises ops and equal-deadline timers without deadlocking, and restores nested schedules", async () => {
    const { controller, dataDir } = setupWithShm();
    controller._beginTest({ file: "sched.test.ts", fullName: "withSchedule interleaving" });

    const fileA = path.join(dataDir, "a.txt");
    const fileB = path.join(dataDir, "b.txt");
    fs.writeFileSync(fileA, "A");
    fs.writeFileSync(fileB, "B");

    const runConcurrentReads = async (): Promise<string[]> => {
      const order: string[] = [];
      await Promise.all([
        fsp.readFile(fileA, "utf8").then((v) => order.push(v)),
        fsp.readFile(fileB, "utf8").then((v) => order.push(v)),
      ]);
      return order;
    };

    // Forward schedule vs reversed replay schedule on concurrent fs.promises reads.
    const fwd = await dst.withSchedule({ replay: [] }, runConcurrentReads);
    const rev = await dst.withSchedule({ replay: [{ at: 0, pick: 1 }] }, runConcurrentReads);
    expect(fwd).toEqual(["A", "B"]);
    expect(rev).toEqual(["B", "A"]);

    // Equal-deadline timers reordered by schedule, plus nested withSchedule restoring outer schedule.
    const timerOrder: string[] = [];
    await dst.withSchedule({ replay: [{ at: 0, pick: 1 }] }, async () => {
      await dst.withSchedule({ replay: [] }, async () => {
        setTimeout(() => timerOrder.push("inner1"), 50);
        setTimeout(() => timerOrder.push("inner2"), 50);
        await dst.advanceMs(50);
      });
      // Outer schedule [1, 0] must be restored here!
      setTimeout(() => timerOrder.push("outer1"), 50);
      setTimeout(() => timerOrder.push("outer2"), 50);
      await dst.advanceMs(50);
    });
    expect(timerOrder).toEqual(["inner1", "inner2", "outer2", "outer1"]);

    // A timer set before withSchedule() and fired inside it belongs to that scope, so it can nest another.
    let nested: Promise<string> | undefined;
    setTimeout(() => {
      nested = dst.withSchedule({ replay: [] }, () => "nested");
      nested.catch(() => {});
    }, 50);
    await dst.withSchedule({ replay: [] }, async () => {
      await dst.advanceMs(50);
      expect(await nested).toBe("nested");
    });

    // Timerless advanceMs() racing with gated fsp.readFile() must not deadlock (endMove re-kicks ambient pump),
    // and chained ops arriving mid-step serialize cleanly without overlapping stepNext().
    const raceResult = await dst.withSchedule({ replay: [] }, async () => {
      const [, contentA] = await Promise.all([
        dst.advanceMs(50),
        fsp.readFile(fileA, "utf8").then(async (a) => {
          const b = await fsp.readFile(fileB, "utf8");
          return a + b;
        }),
      ]);
      return contentA;
    });
    expect(raceResult).toBe("AB");

    // Ambient pump fires setImmediate without advancing virtual time, while setTimeout waits for advanceMs.
    const t0 = dst.nowMs();
    let timeoutFired = false;
    setTimeout(() => { timeoutFired = true; }, 100);
    const immDone = await new Promise<boolean>((resolve) => setImmediate(() => resolve(true)));
    expect(immDone).toBe(true);
    expect(dst.nowMs()).toBe(t0);
    expect(timeoutFired).toBe(false);
    await dst.advanceMs(100);
    expect(timeoutFired).toBe(true);

    await controller._endTest({ failOnLeakedTimers: true });
  });

  test("openSqlite queries database and auto-closes handle in _endTest()", async () => {
    const { controller } = setupWithShm();
    controller._beginTest({ file: "sql.test.ts", fullName: "sqlite lifecycle" });
    const db = dst.openSqlite(":memory:") as {
      exec(sql: string): void;
      prepare(sql: string): { get(): { v: number } };
    };
    db.exec("CREATE TABLE items (v INT); INSERT INTO items VALUES (123);");
    expect(db.prepare("SELECT v FROM items").get().v).toBe(123);
    await controller._endTest({ failOnLeakedTimers: true });
    // After _endTest(), db was automatically closed so querying it throws.
    expect(() => db.prepare("SELECT v FROM items").get()).toThrow();
  });

  test("uncaught queueMicrotask throw and unhandled rejection propagate from _endTest()", async () => {
    const { controller, shmPath } = setupWithShm();
    const reader = openTearShm(shmPath)!;
    try {
      // 1. Uncaught queueMicrotask throw.
      controller._beginTest({ file: "err.test.ts", fullName: "microtask throw" });
      queueMicrotask(() => {
        throw new Error("boom-microtask");
      });
      await Promise.resolve();
      await Promise.resolve();
      await expect(controller._endTest()).rejects.toThrow("boom-microtask");
      expect(reader.readNetStrict()).toBe(TEAR_NET_STRICT.EXTERNAL);

      // 2. Unhandled rejection (emitted via process event because bun:test intercepts raw Promise.reject).
      controller._beginTest({ file: "err.test.ts", fullName: "unhandled rejection" });
      process.emit("unhandledRejection", new Error("boom-rejection"), Promise.resolve());
      await expect(controller._endTest()).rejects.toThrow("boom-rejection");
      expect(reader.readNetStrict()).toBe(TEAR_NET_STRICT.EXTERNAL);

      // 3. throw undefined / Promise.reject(undefined) is NOT silently dropped (t05-11).
      controller._beginTest({ file: "err.test.ts", fullName: "throw undefined" });
      queueMicrotask(() => {
        throw undefined;
      });
      let caughtUndefined = false;
      let caughtVal: unknown = "sentinel";
      try {
        await controller._endTest();
      } catch (err) {
        caughtUndefined = true;
        caughtVal = err;
      }
      expect(caughtUndefined).toBe(true);
      expect(caughtVal).toBeUndefined();
      expect(reader.readNetStrict()).toBe(TEAR_NET_STRICT.EXTERNAL);
    } finally {
      reader.close();
    }
  });

  test("failOnLeakedTimers throws descriptive error while still resetting SHM", async () => {
    const { controller, shmPath } = setupWithShm();
    const reader = openTearShm(shmPath)!;
    try {
      controller._beginTest({ file: "leak.test.ts", fullName: "leaks a timer" });
      setTimeout(() => {}, 5000);
      dst.allowLoopbackPort(5050);
      await expect(controller._endTest({ failOnLeakedTimers: true })).rejects.toThrow(/Leaked 1 ref'd timer\(s\) after test "leaks a timer"/);
      expect(reader.readNetStrict()).toBe(TEAR_NET_STRICT.EXTERNAL);
      expect(reader.readAllowLoopbackPorts()).toEqual([]);
    } finally {
      reader.close();
    }
  });

  test("trafficPolicy: ring1 allows http.createServer without throwing unhooked-traffic", async () => {
    const { controller } = setupWithShm();
    controller._beginTest({ file: "net.test.ts", fullName: "ring1 passthrough" });
    const srv = http.createServer((_req, res) => res.end("ok"));
    expect(srv).toBeDefined();
    srv.close();
    await controller._endTest();
  });
});

test("a MessagePort's listeners run in no async context on Bun, whoever posted the message", async () => {
  const controller = initDstWorker({ suiteSeed: 1n });
  controller._beginTest({ file: "port.test.ts", fullName: "port context" });
  const store = new AsyncLocalStorage<string>();
  const heard: unknown[] = [];
  const { port1, port2 } = store.run("made", () => new MessageChannel());
  store.run("listening", () => {
    port2.onmessage = () => {
      heard.push(store.getStore());
      store.enterWith("entered");
    };
  });
  store.run("posting", () => {
    port1.postMessage(1);
    port1.postMessage(2);
  });
  await new Promise((r) => setImmediate(r));
  await controller._endTest();
  expect(heard).toEqual([undefined, undefined]);
});

describe("attachRealm across vm.Context realms", () => {
  test("patches Math.random, Date, timers, AbortSignal.timeout, WeakRef, Atomics, MessageChannel, queueMicrotask, and cross-realm crypto.getRandomValues", async () => {
    const controller = initDstWorker({ suiteSeed: 777n });
    controller._beginTest({ file: "realm.test.ts", fullName: "vm realm" });

    const ctx = vm.createContext({});
    const detach = attachRealm(ctx as Record<string, unknown>);

    try {
      const r1 = vm.runInContext("Math.random()", ctx) as number;
      expect(typeof r1).toBe("number");
      expect(r1).toBeGreaterThanOrEqual(0);
      expect(r1).toBeLessThan(1);

      const d0 = vm.runInContext("Date.now()", ctx) as number;
      expect(d0).toBe(dst.nowMs());
      expect(vm.runInContext("new Date() instanceof Date", ctx)).toBe(true);

      const fired = vm.runInContext(
        "(() => { const state = { timer: false, sig: AbortSignal.timeout(500) }; setTimeout(() => { state.timer = true; }, 300); return state; })()",
        ctx,
      ) as { timer: boolean; sig: AbortSignal };

      await dst.advanceMs(300);
      expect(fired.timer).toBe(true);
      expect(fired.sig.aborted).toBe(false);
      expect(vm.runInContext("Date.now()", ctx)).toBe(d0 + 300);

      await dst.advanceMs(200);
      expect(fired.sig.aborted).toBe(true);

      const bytes = vm.runInContext("Array.from(crypto.getRandomValues(new Uint8Array(8)))", ctx) as number[];
      expect(bytes).toHaveLength(8);
      const bigs = vm.runInContext("Array.from(crypto.getRandomValues(new BigInt64Array(2)))", ctx) as bigint[];
      expect(bigs).toHaveLength(2);
      for (const expr of [
        "crypto.getRandomValues(new Float32Array(4))",
        "crypto.getRandomValues(new Float64Array(4))",
        "crypto.getRandomValues(new DataView(new ArrayBuffer(8)))",
        ...(vm.runInContext("typeof Float16Array === 'function'", ctx) === true
          ? ["crypto.getRandomValues(new Float16Array(4))"]
          : []),
      ]) {
        let err: unknown;
        try {
          vm.runInContext(expr, ctx);
        } catch (e) {
          err = e;
        }
        expect(err).toBeInstanceOf(DOMException);
        expect((err as DOMException).name).toBe("TypeMismatchError");
      }

      const waitRes = vm.runInContext(
        "(() => { const sab = new SharedArrayBuffer(4); const i32 = new Int32Array(sab); return Atomics.waitAsync(i32, 0, 0, 400); })()",
        ctx,
      ) as { async: boolean; value: Promise<string> };
      expect(waitRes.async).toBe(true);
      await dst.advanceMs(400);
      expect(await waitRes.value).toBe("timed-out");

      const waitRes64 = vm.runInContext(
        "(() => { const sab = new SharedArrayBuffer(8); const i64 = new BigInt64Array(sab); return Atomics.waitAsync(i64, 0, 0n, 250); })()",
        ctx,
      ) as { async: boolean; value: Promise<string> };
      expect(waitRes64.async).toBe(true);
      await dst.advanceMs(250);
      expect(await waitRes64.value).toBe("timed-out");

      // MessageChannel and queueMicrotask inside vm.Context.
      const mcVal = await (vm.runInContext(
        "new Promise((resolve) => { const mc = new MessageChannel(); mc.port1.onmessage = (e) => resolve(e.data); mc.port2.postMessage('hello-mc'); })",
        ctx,
      ) as Promise<string>);
      expect(mcVal).toBe("hello-mc");

      const qmVal = await (vm.runInContext(
        "new Promise((resolve) => queueMicrotask(() => resolve('hello-qm')))",
        ctx,
      ) as Promise<string>);
      expect(qmVal).toBe("hello-qm");

      expect(vm.runInContext("(() => { const o = { ok: 1 }; const w = new WeakRef(o); return (w instanceof WeakRef) && w.deref().ok; })()", ctx)).toBe(1);

      if (typeof (globalThis as { Bun?: unknown }).Bun === "undefined") {
        const stack = vm.runInContext("new Error('x').stack", ctx, { filename: "file:///app/x.ts?tear-isolate=123" }) as string;
        expect(stack).not.toContain("?tear-isolate=123");
        expect(stack).toContain("file:///app/x.ts");
      }
    } finally {
      detach();
      detach();
    }

    expect(vm.runInContext("typeof setTimeout", ctx)).toBe("undefined");

    await controller._endTest({ failOnLeakedTimers: true });
  });
});

describe("DST swarm host-core regressions", () => {
  function setupWithShm(): { controller: DstController; shmPath: string; dataDir: string } {
    const dir = makeTempDir();
    const shmPath = path.join(dir, "tear.shm");
    const dataDir = path.join(dir, "data");
    fs.mkdirSync(dataDir, { recursive: true });
    initTearShmFile(shmPath, {
      epochNs: TEAR_DEFAULT_EPOCH_NS,
      seed: 200n,
      mode: TEAR_MODE.PATCH,
      netStrict: TEAR_NET_STRICT.EXTERNAL,
      vpid: 22222n,
      monoBaseNs: 0n,
    });
    process.env["TEAR_SHM_PATH"] = shmPath;
    resetTearShmCache();
    const controller = initDstWorker({ suiteSeed: 200n, epochNs: TEAR_DEFAULT_EPOCH_NS, dataDir });
    return { controller, shmPath, dataDir };
  }

  test("t11-fetch-advance-deadlock: held loopback fetch + AbortSignal.timeout(500) + advanceMs(500) completes cleanly", async () => {
    const { controller } = setupWithShm();
    controller._beginTest({ file: "fetch.test.ts", fullName: "held fetch abort" });

    const heldSockets: http.ServerResponse[] = [];
    const srv = http.createServer((_req, res) => {
      heldSockets.push(res);
    });
    await new Promise<void>((resolve) => srv.listen(0, "127.0.0.1", () => resolve()));
    const addr = srv.address() as { port: number };
    try {
      const sig = AbortSignal.timeout(500);
      const fetchErrPromise = fetch(`http://127.0.0.1:${addr.port}/never`, { signal: sig }).then(
        () => null,
        (e: unknown) => e,
      );
      const started = performance.now();
      await dst.advanceMs(500);
      expect(sig.aborted).toBe(true);
      expect((sig.reason as DOMException).name).toBe("TimeoutError");
      const fetchErr = await fetchErrPromise;
      expect(fetchErr).toBeDefined();
      expect((fetchErr as Error).name).toBe("TimeoutError");
      expect(dst.elapsedMs()).toBe(500);
      expect(performance.now() - started).toBe(500);
    } finally {
      for (const res of heldSockets) res.destroy();
      await new Promise<void>((resolve) => srv.close(() => resolve()));
      await controller._endTest({ failOnLeakedTimers: true });
    }
  });

  test("t03-01: fire-and-forget async crypto.generateKeyPair is drained inside _endTest()", async () => {
    const { controller } = setupWithShm();
    controller._beginTest({ file: "crypto-drain.test.ts", fullName: "drains async keygen" });
    let completed = false;
    nodeCrypto.generateKeyPair("ed25519", {}, () => {
      completed = true;
    });
    expect(completed).toBe(false);
    await controller._endTest({ failOnLeakedTimers: true });
    expect(completed).toBe(true);
  });

  test("t05-03: AbortSignal.timeout(3e9) is NOT clamped to 1ms", async () => {
    const { controller } = setupWithShm();
    controller._beginTest({ file: "abort.test.ts", fullName: "large abort timeout" });
    const sig = AbortSignal.timeout(3_000_000_000);
    await dst.advanceMs(1000);
    expect(sig.aborted).toBe(false);
    await dst.advanceMs(2_999_998_999);
    expect(sig.aborted).toBe(false);
    await dst.advanceMs(1);
    expect(sig.aborted).toBe(true);
    expect((sig.reason as DOMException).name).toBe("TimeoutError");
    await controller._endTest({ failOnLeakedTimers: true });
  });

  test("t05-04: process.kill(childPid, 0 / SIGTERM) works under trafficPolicy ring1 while process._kill stays blocked", async () => {
    const { controller } = setupWithShm();
    controller._beginTest({ file: "kill.test.ts", fullName: "ring1 kill child" });
    const child = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], { stdio: "ignore" });
    const exited = new Promise<string | null>((resolve) => child.once("exit", (_code, sig) => resolve(sig)));
    try {
      expect(child.pid).toBeDefined();
      expect(process.kill(child.pid!, 0)).toBe(true);
      expect(process.kill(child.pid!, "SIGTERM")).toBe(true);
      const sig = await exited;
      if (process.platform === "win32") {
        expect(sig === null || sig === "SIGTERM").toBe(true);
      } else {
        expect(sig).toBe("SIGTERM");
      }

      // Direct process._kill must remain blocked.
      const internalKill = (process as unknown as { _kill?: (pid: number, sig: number) => void })._kill;
      if (typeof internalKill === "function") {
        expect(() => internalKill(child.pid!, 0)).toThrow(/process\._kill/);
      }
    } finally {
      try { child.kill("SIGKILL"); } catch { /* already dead */ }
      await controller._endTest({ failOnLeakedTimers: true });
    }
  });

  test("t10-01 / t04-b8 / t10-07 / t02-02: configure, advanceMs, and writeNetStrict input validation", async () => {
    const { controller, shmPath } = setupWithShm();
    const reader = openTearShm(shmPath)!;
    try {
      // writeNetStrict validation
      for (const bad of [-1, 3, 0xffffffff, Number.NaN, 0.5, Infinity]) {
        expect(() => reader.writeNetStrict(bad)).toThrow(RangeError);
      }
      const badShm = path.join(makeTempDir(), "bad.shm");
      expect(() => initTearShmFile(badShm, { netStrict: -1 })).toThrow(RangeError);
      expect(() => initTearShmFile(badShm, { netStrict: 3 })).toThrow(RangeError);

      controller._beginTest({ file: "val.test.ts", fullName: "validation" });
      expect(() => dst.configure({ epochMs: -1 })).toThrow(/dst.configure: epochMs/);
      expect(() => dst.configure({ epochMs: 2e13 })).toThrow(/dst.configure: epochMs/);
      expect(() => dst.configure({ epochMs: Number.POSITIVE_INFINITY })).toThrow(/dst.configure: epochMs/);
      expect(() => dst.configure({ epochMs: 1.5 })).toThrow(/dst.configure: epochMs/);
      expect(() => dst.configure({ seed: Number.NaN })).toThrow(/dst.configure: seed/);
      expect(() => dst.configure({ seed: Number.POSITIVE_INFINITY })).toThrow(/dst.configure: seed/);
      expect(() => dst.configure({ seed: 1.5 })).toThrow(/dst.configure: seed/);

      await expect(dst.advanceMs(2e13)).rejects.toThrow(RangeError);
      await controller._endTest({ failOnLeakedTimers: true });
    } finally {
      reader.close();
    }
  });

  test("t10-02 / t10-06 / t10-08 / t04-b6: mid-move configure, relative openSqlite, runAllTimers error, deterministic trial_gen", async () => {
    const { controller, shmPath, dataDir } = setupWithShm();
    const reader = openTearShm(shmPath)!;
    try {
      // t10-02: configure during an in-flight advanceMs throws cleanly
      controller._beginTest({ file: "mid.test.ts", fullName: "mid-move configure" });
      let midErr: unknown;
      setTimeout(() => {
        try {
          dst.configure({ seed: 999n });
        } catch (e) {
          midErr = e;
        }
      }, 10);
      await dst.advanceMs(20);
      expect(midErr).toBeInstanceOf(Error);
      expect((midErr as Error).message).toContain("clock move is in progress");

      // t10-06: relative openSqlite resolves under dst.dataDir
      const db = dst.openSqlite("rel.db") as { exec(sql: string): void };
      db.exec("CREATE TABLE t (x INT); INSERT INTO t VALUES (1);");
      expect(fs.existsSync(path.join(dataDir, "rel.db"))).toBe(true);
      expect(fs.existsSync(path.resolve("rel.db"))).toBe(false);

      // t10-08: runAllTimers on self-rescheduling 0ms timer chain throws clock.runAllTimers error
      let stop = false;
      const again = () => {
        if (!stop) setTimeout(again, 0);
      };
      setTimeout(again, 1);
      let runErr: unknown;
      try {
        await dst.runAllTimers({ maxTimers: 5 });
      } catch (e) {
        stop = true;
        runErr = e;
      }
      expect(runErr).toBeInstanceOf(Error);
      expect((runErr as Error).message).toContain("clock.runAllTimers:");
      expect((runErr as Error).message).not.toContain("builtins():");

      await controller._endTest();

      // t04-b6: trial_gen is deterministic from testSeed (independent of prior test count)
      controller._beginTest({ file: "ino.test.ts", fullName: "Test B" });
      const genAfterA = reader.readTrialGen();
      await controller._endTest({ failOnLeakedTimers: true });

      controller._beginTest({ file: "ino.test.ts", fullName: "Test B" });
      const genStandalone = reader.readTrialGen();
      await controller._endTest({ failOnLeakedTimers: true });
      expect(genAfterA).toBe(genStandalone);
      expect(genAfterA).toBeGreaterThan(0);
    } finally {
      reader.close();
    }
  });

  test("t05-05 / t05-06 / t05-07 / t05-08 / t05-09 / t05-12 / t05-14: timer this, AbortError, withSchedule, monotonic IDs, unref", async () => {
    const { controller } = setupWithShm();
    controller._beginTest({ file: "t05.test.ts", fullName: "timer and schedule semantics" });

    // t05-05: timer callback this === handle (this.refresh() works)
    let ticks = 0;
    const h = setTimeout(function (this: { refresh(): void }) {
      ticks++;
      if (ticks < 2) this.refresh();
    }, 50);
    await dst.advanceMs(50);
    expect(ticks).toBe(1);
    await dst.advanceMs(50);
    expect(ticks).toBe(2);
    expect(h).toBeDefined();

    // t05-06: timers/promises aborted rejects with AbortError (code ABORT_ERR, cause === signal.reason)
    const ac = new AbortController();
    const p = timersPromises.setTimeout(100, "ok", { signal: ac.signal });
    ac.abort("custom-abort-reason");
    let abortErr: unknown;
    try {
      await p;
    } catch (e) {
      abortErr = e;
    }
    expect(abortErr).toBeInstanceOf(Error);
    expect((abortErr as Error).name).toBe("AbortError");
    expect((abortErr as Error & { code?: string }).code).toBe("ABORT_ERR");
    expect((abortErr as Error & { cause?: unknown }).cause).toBe("custom-abort-reason");

    // t05-07: concurrent overlapping withSchedule calls reject cleanly
    let releaseFirst!: () => void;
    const firstGate = new Promise<void>((r) => (releaseFirst = r));
    const p1 = dst.withSchedule({ replay: [] }, async () => {
      await firstGate;
      return "first";
    });
    await expect(dst.withSchedule({ replay: [] }, async () => "second")).rejects.toThrow(/concurrent overlapping withSchedule/);
    releaseFirst();
    expect(await p1).toBe("first");

    // t05-09: nested withSchedule preserves outer StepScheduler cursor
    const order: string[] = [];
    await dst.withSchedule({ replay: [{ at: 0, pick: 1 }] }, async () => {
      setTimeout(() => order.push("a1"), 10);
      setTimeout(() => order.push("b1"), 10);
      await dst.advanceMs(10);
      // Decision 0 already consumed (picked index 1 => b1 then a1).
      await dst.withSchedule({ replay: [] }, async () => {
        setTimeout(() => order.push("i1"), 10);
        setTimeout(() => order.push("i2"), 10);
        await dst.advanceMs(10);
      });
      // Outer cursor must NOT rewind to decision 0; remaining equal timers run in default order (a2, b2).
      setTimeout(() => order.push("a2"), 10);
      setTimeout(() => order.push("b2"), 10);
      await dst.advanceMs(10);
    });
    expect(order).toEqual(["b1", "a1", "i1", "i2", "a2", "b2"]);

    // t05-08: timer IDs are monotonic across configure() so a stale numeric ID cannot clear a new timer
    const oldTimer = setTimeout(() => {}, 1000) as unknown as { [Symbol.toPrimitive](): number };
    const oldId = Number(oldTimer);
    dst.configure({ seed: 333n });
    let newFired = false;
    const newTimer = setTimeout(() => {
      newFired = true;
    }, 10) as unknown as { [Symbol.toPrimitive](): number };
    const newId = Number(newTimer);
    expect(newId).toBeGreaterThan(oldId);
    clearTimeout(oldId as unknown as ReturnType<typeof setTimeout>);
    await dst.advanceMs(10);
    expect(newFired).toBe(true);

    // t05-12 & t05-14: unref'd MessagePort and unawaited Atomics.waitAsync do not fail failOnLeakedTimers
    const mc = new MessageChannel();
    mc.port1.unref();
    mc.port2.postMessage("bg");
    const sab = new SharedArrayBuffer(4);
    const i32 = new Int32Array(sab);
    (Atomics as unknown as { waitAsync: (a: Int32Array, i: number, v: number, t: number) => unknown }).waitAsync(i32, 0, 0, 5000);

    await controller._endTest({ failOnLeakedTimers: true });
  });

  test("t06-04 / t03-02: WebCrypto DOMException types and node:crypto validation", async () => {
    const { controller } = setupWithShm();
    controller._beginTest({ file: "crypto-val.test.ts", fullName: "crypto validation" });
    try {
      let err: unknown;
      try {
        crypto.getRandomValues(new Float32Array(4));
      } catch (e) {
        err = e;
      }
      expect(err).toBeInstanceOf(DOMException);
      expect((err as DOMException).name).toBe("TypeMismatchError");

      let quotaErr: unknown;
      try {
        crypto.getRandomValues(new Uint8Array(65537));
      } catch (e) {
        quotaErr = e;
      }
      expect(quotaErr).toBeInstanceOf(DOMException);
      expect((quotaErr as DOMException).name).toBe("QuotaExceededError");

      expect(() => nodeCrypto.randomFillSync(new Uint8Array(4), -1)).toThrow(RangeError);
      expect(() => nodeCrypto.randomFillSync(new Uint8Array(4), 10)).toThrow(RangeError);
      expect(() => nodeCrypto.randomFillSync(new Uint8Array(4), 2, 10)).toThrow(RangeError);
      expect(() => nodeCrypto.randomInt(0, 2 ** 48 + 1)).toThrow(RangeError);
      expect(() => (nodeCrypto.randomUUID as unknown as (arg: unknown) => string)("bad")).toThrow(TypeError);
    } finally {
      await controller._endTest({ failOnLeakedTimers: true });
    }
  });

  test("node:crypto randomFill takes offset and size in elements, and any ArrayBuffer", async () => {
    const { controller } = setupWithShm();
    controller._beginTest({ file: "crypto-fill.test.ts", fullName: "crypto fill units" });
    try {
      const filled = (a: Uint32Array) => Array.from(a, (x) => x !== 0);
      expect(filled(nodeCrypto.randomFillSync(new Uint32Array(4), 1, 2))).toEqual([false, true, true, false]);
      expect(filled(nodeCrypto.randomFillSync(new Uint32Array(4), 2))).toEqual([false, false, true, true]);
      expect(() => nodeCrypto.randomFillSync(new Uint32Array(4), 2, 3)).toThrow(RangeError);
      for (const buf of [new ArrayBuffer(8), new SharedArrayBuffer(8)]) {
        expect(nodeCrypto.randomFillSync(buf)).toBe(buf);
        expect(new Uint8Array(buf).some((b) => b !== 0)).toBe(true);
      }
      // A fraction is truncated after scaling to bytes, and refused only when out of range.
      expect(Array.from(nodeCrypto.randomFillSync(new Uint8Array(4), 1.5, 1), (b) => b !== 0).slice(2)).toEqual([false, false]);
      expect(Array.from(new Uint8Array(nodeCrypto.randomFillSync(new Uint32Array(4), 1.5, 1).buffer), (b) => b !== 0).slice(0, 6)).toEqual(Array(6).fill(false));
      expect(() => nodeCrypto.randomFillSync(new Uint8Array(4), -0.5)).toThrow(RangeError);
      expect(() => nodeCrypto.randomFillSync(new Uint8Array(4), NaN)).toThrow(RangeError);
      // Node and Bun report bytes in the message, and declare one parameter.
      expect(() => nodeCrypto.randomFillSync(new Uint32Array(4), 5)).toThrow("<= 16. Received 20");
      expect(() => nodeCrypto.randomFillSync(new Uint32Array(4), -1)).toThrow("<= 16. Received -4");
      expect(nodeCrypto.randomFillSync.length).toBe(1);
      const later = new Uint32Array(4);
      nodeCrypto.randomFill(later, 1, 2, () => {});
      expect(filled(later)).toEqual([false, true, true, false]);
    } finally {
      await controller._endTest({ failOnLeakedTimers: false });
    }
  });

  test("t07-01 / t08-B4: overlapping _beginTest throws loud concurrent-tests error", async () => {
    const { controller } = setupWithShm();
    controller._beginTest({ file: "conc.test.ts", fullName: "first" });
    try {
      expect(() => controller._beginTest({ file: "conc.test.ts", fullName: "second" })).toThrow(
        /concurrent tests cannot share one DST worker/,
      );
    } finally {
      await controller._endTest({ failOnLeakedTimers: true });
    }
  });

  test("review blockers: exact >2^39 ms precision, MAX_U64_NS clamp, drainLocalIo with schedule & CompressionStream, exception-safe schedule, clearStateForOwner, and nits", async () => {
    const { controller, dataDir } = setupWithShm();

    // 1. Exact >2^39 ms precision (no float64 ns loss) & MAX_U64_NS clamp
    controller._beginTest({ file: "prec.test.ts", fullName: "u64 precision and clamp", epochMs: 1_000 });
    const sigExact = AbortSignal.timeout(1_000_000_000_001);
    const sigMax = AbortSignal.timeout(Number.MAX_SAFE_INTEGER);
    expect(sigExact.aborted).toBe(false);
    expect(sigMax.aborted).toBe(false);
    await dst.advanceMs(1_000_000_000_000);
    expect(sigExact.aborted).toBe(false);
    await dst.advanceMs(1);
    expect(sigExact.aborted).toBe(true);
    expect(dst.nowNs()).toBe(1_000_000_001_001n * 1_000_000n);
    expect(sigMax.aborted).toBe(false);
    await controller._endTest({ failOnLeakedTimers: true });

    // 2. drainLocalIo drains asyncGate-queued fsp.readFile AND does not wedge on unclosed CompressionStream reader
    controller._beginTest({ file: "drain.test.ts", fullName: "drainLocalIo edge cases", schedule: { replay: [] } });
    const f = path.join(dataDir, "queued.txt");
    fs.writeFileSync(f, "hello");
    let readDone = false;
    void fsp.readFile(f, "utf8").then(() => {
      readDone = true;
    });
    const cs = new CompressionStream("gzip");
    const reader = cs.readable.getReader();
    void reader.read(); // stuck non-OS promise (writable never closed)
    await controller._endTest({ failOnLeakedTimers: true });
    expect(readDone).toBe(true);
    void reader.cancel().catch(() => {});

    // 3. Exception-safe schedule validation in withSchedule(), configure(), and _beginTest()
    const badSchedule = {} as unknown as { replay: { at: number; pick: number }[] };
    expect(() =>
      controller._beginTest({ file: "bad-sched.test.ts", fullName: "bad begin", schedule: badSchedule }),
    ).toThrow();
    // Controller must still be clean (not active) after failed _beginTest.
    controller._beginTest({ file: "bad-sched.test.ts", fullName: "good after bad" });
    expect(() => dst.configure({ schedule: badSchedule })).toThrow();
    // Active test must remain intact and usable after failed configure().
    const order: string[] = [];
    await dst.withSchedule({ replay: [{ at: 0, pick: 1 }] }, async () => {
      await expect(dst.withSchedule(badSchedule, async () => "nope")).rejects.toThrow();
      // Outer schedule must remain completely intact!
      setTimeout(() => order.push("first"), 10);
      setTimeout(() => order.push("second"), 10);
      await dst.advanceMs(10);
    });
    expect(order).toEqual(["second", "first"]);

    // 4. Nits: process.kill(0/-1) blocked, wrapCrypto validation, MessagePort.hasRef()
    expect(() => process.kill(0, 0)).toThrow(/process.kill/);
    expect(() => process.kill(-1, 0)).toThrow(/process.kill/);
    expect(() => (nodeCrypto.randomUUID as unknown as (a: unknown) => string)([])).toThrow(TypeError);
    expect(() => (nodeCrypto.randomUUID as unknown as (a: unknown) => string)({ disableEntropyCache: "yes" })).toThrow(TypeError);
    expect(() => (nodeCrypto.randomFill as unknown as (b: Uint8Array) => void)(new Uint8Array(4))).toThrow(TypeError);
    expect(() => (nodeCrypto.randomFill as unknown as (b: Uint8Array, o: unknown, cb: () => void) => void)(new Uint8Array(4), null, () => {})).toThrow(RangeError);
    const mc = new MessageChannel();
    const p1 = mc.port1 as unknown as { ref(): void; unref(): void; hasRef(): boolean };
    expect(p1.hasRef()).toBe(true);
    p1.unref();
    expect(p1.hasRef()).toBe(false);
    p1.ref();
    expect(p1.hasRef()).toBe(true);

    // 5. clearStateForOwner in BuiltinsRuntime.uninstall() clears Atomics.waitAsync waiters across tests
    const sab = new SharedArrayBuffer(4);
    const i32 = new Int32Array(sab);
    let staleWoken = false;
    const waitRes = (Atomics as unknown as { waitAsync: (a: Int32Array, i: number, v: number, t: number) => { value: Promise<string> } }).waitAsync(i32, 0, 0, 5000);
    void waitRes.value.then(() => {
      staleWoken = true;
    });
    await controller._endTest({ failOnLeakedTimers: true });

    controller._beginTest({ file: "clean-atomics.test.ts", fullName: "next test notify" });
    expect(Atomics.notify(i32, 0, 1)).toBe(0);
    await dst.advanceMs(10);
    expect(staleWoken).toBe(false);
    await controller._endTest({ failOnLeakedTimers: true });
  });
});

describe("launcher helpers", () => {
  test("resolveTearDetEnv parses prependArgs & unsigned u64 seed; buildDetExecArgs matches Phase 1 tear det exec", () => {
    let detEnv: ReturnType<typeof resolveTearDetEnv>;
    if (process.platform === "win32") {
      const candidates = [
        process.env["TEAR_BIN"],
        path.resolve(import.meta.dir, "../../../target/release/tear.exe"),
        path.resolve(import.meta.dir, "../../../target/debug/tear.exe"),
        Bun.which("tear.exe") ?? undefined,
      ];
      const realBin = candidates.find((p): p is string => Boolean(p && fs.existsSync(p)));
      if (realBin && fs.existsSync(realBin)) {
        const realEnv = resolveTearDetEnv({ tearBin: realBin, engine: "node", seed: -1n, net: "loopback" });
        expect(realEnv.seed).toBe(18446744073709551615n);
        expect(realEnv.env["TEAR_SEED"]).toBe("18446744073709551615");
        expect(realEnv.prependArgs).toEqual(realEnv.execArgv);
      }
      detEnv = {
        tearBin: "tear.exe",
        engine: "node",
        net: "loopback",
        seed: 18446744073709551615n,
        env: { TZ: "UTC" },
        prependArgs: ["--predictable", "--random-seed=1"],
        execArgv: ["--predictable", "--random-seed=1"],
        detLib: "/lib/libtear_det.so",
        auditLib: "/lib/libtear_audit.so",
        tearSpawn: "/bin/tear-spawn",
        raw: {},
      };
    } else {
      const dir = makeTempDir();
      const fakeBin = path.join(dir, "fake-tear.sh");
      fs.writeFileSync(
        fakeBin,
        [
          "#!/bin/sh",
          "printf '{\"env\":{\"TZ\":\"UTC\"},\"prependArgs\":[\"--predictable\",\"--random-seed=1\"],\"detLib\":\"/lib/libtear_det.so\",\"auditLib\":\"/lib/libtear_audit.so\",\"tearSpawn\":\"/bin/tear-spawn\",\"args\":\"%s\"}' \"$*\"",
        ].join("\n"),
        { mode: 0o755 },
      );

      detEnv = resolveTearDetEnv({ tearBin: fakeBin, engine: "node", seed: -1n, net: "loopback" });
      expect(detEnv.seed).toBe(18446744073709551615n);
      expect(detEnv.prependArgs).toEqual(["--predictable", "--random-seed=1"]);
      expect(detEnv.execArgv).toEqual(["--predictable", "--random-seed=1"]);
      expect(detEnv.env["TZ"]).toBe("UTC");
      expect(detEnv.detLib).toBe("/lib/libtear_det.so");
      expect(detEnv.auditLib).toBe("/lib/libtear_audit.so");
      expect(detEnv.tearSpawn).toBe("/bin/tear-spawn");
      expect(String(detEnv.raw["args"])).toContain("--seed 18446744073709551615");
    }

    const pid1 = virtualPidForFile("src/a.test.ts");
    const pid2 = virtualPidForFile("src/b.test.ts");
    expect(pid1).toBeGreaterThanOrEqual(10000n);
    expect(pid1).toBeLessThan(60000n);
    expect(pid1).toBe(virtualPidForFile("src/a.test.ts"));
    expect(pid1).not.toBe(pid2);

    const sandbox = createWorkerSandbox({ suiteSeed: 42n, relFile: "src/a.test.ts" });
    try {
      expect(fs.existsSync(sandbox.dataDir)).toBe(true);
      expect(fs.existsSync(sandbox.homeDir)).toBe(true);
      expect(fs.existsSync(sandbox.sharedDir)).toBe(true);
      expect(fs.statSync(sandbox.shmPath).size).toBe(TEAR_SHM_PAGE_SIZE);

      const shm = openTearShm(sandbox.shmPath)!;
      try {
        expect(shm.readMode()).toBe(TEAR_MODE.PATCH);
        expect(shm.readNetStrict()).toBe(TEAR_NET_STRICT.EXTERNAL);
        expect(shm.readMonoBaseNs()).toBe(0n);
        expect(shm.readSeed()).toBe(42n);
        expect(shm.readVpid()).toBe(pid1);
      } finally {
        shm.close();
      }

      const argv = buildDetExecArgs(
        detEnv,
        sandbox,
        { nodePath: "/usr/bin/node", preload: "/app/preload.mjs", extraExecArgv: ["--expose-gc"] },
      );
      expect(argv).toEqual([
        "det",
        "exec",
        "--engine",
        "node",
        "--seed",
        "18446744073709551615",
        "--net",
        "loopback",
        "--shm",
        sandbox.shmPath,
        "--data-dir",
        sandbox.dataDir,
        "--home",
        sandbox.homeDir,
        "--shared-dir",
        sandbox.sharedDir,
        "--vpid",
        String(pid1),
        "--",
        "/usr/bin/node",
        "--import",
        "/app/preload.mjs",
        "--expose-gc",
      ]);
      // Must not pass nonexistent --tmp or duplicate prependArgs.
      expect(argv).not.toContain("--tmp");
      expect(argv).not.toContain("--predictable");
    } finally {
      cleanupWorkerSandbox(sandbox);
    }
    expect(fs.existsSync(sandbox.root)).toBe(false);

    const prevBin = process.env["TEAR_BIN"];
    process.env["TEAR_BIN"] = "/custom/tear-bin";
    try {
      expect(findTearBinary()).toBe("/custom/tear-bin");
    } finally {
      if (prevBin === undefined) delete process.env["TEAR_BIN"];
      else process.env["TEAR_BIN"] = prevBin;
    }
  });

  test("findTearBinary resolves @anomaly/tear-cli-<platform>-<arch> directly (including win32 tear.exe without .cmd and pnpm strict layout)", () => {
    const prevBin = process.env["TEAR_BIN"];
    delete process.env["TEAR_BIN"];
    try {
      // 1. Standard hoisted node_modules/@anomaly/tear-cli-linux-x64/bin/tear takes precedence over .bin/tear.
      const linuxProj = makeTempDir("tear-find-linux-");
      const linuxPkgBin = path.join(linuxProj, "node_modules", "@anomaly", "tear-cli-linux-x64", "bin", "tear");
      const linuxDotBin = path.join(linuxProj, "node_modules", ".bin", "tear");
      fs.mkdirSync(path.dirname(linuxPkgBin), { recursive: true });
      fs.mkdirSync(path.dirname(linuxDotBin), { recursive: true });
      fs.writeFileSync(linuxPkgBin, "#!/bin/sh\nexit 0\n", { mode: 0o755 });
      fs.writeFileSync(linuxDotBin, "#!/bin/sh\nexit 0\n", { mode: 0o755 });
      const nestedDir = path.join(linuxProj, "packages", "api", "src");
      fs.mkdirSync(nestedDir, { recursive: true });
      expect(findTearBinary(nestedDir, { platform: "linux", arch: "x64" })).toBe(linuxPkgBin);

      // 2. Windows: resolves @anomaly/tear-cli-win32-x64/bin/tear.exe directly, ignoring .bin/tear.cmd shim.
      const winProj = makeTempDir("tear-find-win-");
      const winPkgBin = path.join(winProj, "node_modules", "@anomaly", "tear-cli-win32-x64", "bin", "tear.exe");
      const winCmdShim = path.join(winProj, "node_modules", ".bin", "tear.cmd");
      fs.mkdirSync(path.dirname(winPkgBin), { recursive: true });
      fs.mkdirSync(path.dirname(winCmdShim), { recursive: true });
      fs.writeFileSync(winPkgBin, "MZ-fake-pe");
      fs.writeFileSync(winCmdShim, "@echo off\r\n");
      expect(findTearBinary(winProj, { platform: "win32", arch: "x64" })).toBe(winPkgBin);

      // 3. pnpm strict layout with the real npm/tear/package.json (including exports):
      const pnpmProj = makeTempDir("tear-find-pnpm-");
      const tearMetaDir = path.join(pnpmProj, "node_modules", "@anomaly", "tear");
      const pnpmPlatformBin = path.join(tearMetaDir, "node_modules", "@anomaly", "tear-cli-win32-arm64", "bin", "tear.exe");
      fs.mkdirSync(path.dirname(pnpmPlatformBin), { recursive: true });
      const realMetaPkgPath = path.resolve(import.meta.dir, "../../../npm/tear/package.json");
      fs.copyFileSync(realMetaPkgPath, path.join(tearMetaDir, "package.json"));
      fs.writeFileSync(pnpmPlatformBin, "MZ-fake-arm64-pe");
      expect(findTearBinary(pnpmProj, { platform: "win32", arch: "arm64" })).toBe(pnpmPlatformBin);

      // 4. Fallback to node_modules/.bin/tear when platform package is absent (or skipped on musl Linux).
      const fallbackProj = makeTempDir("tear-find-fallback-");
      const fallbackBin = path.join(fallbackProj, "node_modules", ".bin", "tear");
      fs.mkdirSync(path.dirname(fallbackBin), { recursive: true });
      fs.writeFileSync(fallbackBin, "#!/bin/sh\nexit 0\n", { mode: 0o755 });
      expect(findTearBinary(fallbackProj, { platform: "linux", arch: "x64" })).toBe(fallbackBin);
      expect(findTearBinary(linuxProj, { platform: "linux", arch: "x64", libc: "musl" })).toBe(linuxDotBin);

      // 5. Windows fallback tiers (.bin and PATH) must reject .cmd/.bat/.ps1/extensionless shims and only accept tear.exe.
      const winFallbackProj = makeTempDir("tear-find-win-fallback-");
      const winDotBinDir = path.join(winFallbackProj, "node_modules", ".bin");
      const winPathDir = makeTempDir("tear-find-win-path-");
      fs.mkdirSync(winDotBinDir, { recursive: true });
      for (const shim of ["tear", "tear.cmd", "tear.bat", "tear.ps1"]) {
        fs.writeFileSync(path.join(winDotBinDir, shim), "@echo off\r\n", { mode: 0o755 });
      }
      for (const shim of ["tear", "tear.cmd"]) {
        fs.writeFileSync(path.join(winPathDir, shim), "@echo off\r\n", { mode: 0o755 });
      }
      const prevPath = process.env["PATH"];
      process.env["PATH"] = winPathDir;
      try {
        expect(findTearBinary(winFallbackProj, { platform: "win32", arch: "x64" })).toBe("tear.exe");
        const pathTearExe = path.join(winPathDir, "tear.exe");
        fs.writeFileSync(pathTearExe, "MZ-path-exe");
        expect(findTearBinary(winFallbackProj, { platform: "win32", arch: "x64" })).toBe(pathTearExe);
      } finally {
        if (prevPath === undefined) delete process.env["PATH"];
        else process.env["PATH"] = prevPath;
      }
    } finally {
      if (prevBin === undefined) delete process.env["TEAR_BIN"];
      else process.env["TEAR_BIN"] = prevBin;
    }
  });
});
