import { afterEach, describe, expect, test } from "bun:test";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import childProcess from "node:child_process";
import vm from "node:vm";
import { Effect } from "effect";
import {
  TEAR_DEFAULT_EPOCH_NS,
  cleanupWorkerSandbox,
  createWorkerSandbox,
  dst,
  findTearBinary,
  initDstWorker,
  openTest,
  type DstController,
} from "../src/dst/index.ts";
import { type Host, type Test, host } from "../src/index.ts";
import { EffectHostScheduler } from "../src/effect/host-scheduler.ts";
import { BuiltinsRuntime } from "../src/builtins/runtime.ts";
import { createVirtualClock } from "../src/system/contract.ts";
import { nodeRandom } from "../src/builtins/random.ts";
import {
  currentTimeHandler,
  fallbackTimeHandler,
  setFallbackTimeHandler,
  setTimeHandler,
  suspendTimeHandler,
} from "../src/system/hooks.ts";
import { guardedSubtle } from "../src/effect/system/seeded.ts";

let activeCtrl: DstController | null = null;
const tempDirs: string[] = [];

afterEach(async () => {
  if (activeCtrl !== null) {
    try {
      await activeCtrl._endTest();
    } catch {
      // Best-effort cleanup.
    }
    activeCtrl.dispose();
    activeCtrl = null;
  }
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    try {
      fs.rmSync(dir, { recursive: true, force: true });
    } catch {
      // Ignore cleanup errors.
    }
  }
});

function makeCtrl(): DstController {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "tear-r4-w4-"));
  tempDirs.push(dir);
  const ctrl = initDstWorker({ suiteSeed: 42n, epochNs: TEAR_DEFAULT_EPOCH_NS, dataDir: dir });
  activeCtrl = ctrl;
  return ctrl;
}

describe("Round-4 W4 regressions", () => {
  test("R4-01: warm-trial Bun crypto.subtle.generateKey and node:crypto generateKeyPairSync(ed25519) are identical across trials", async () => {
    const ctrl = makeCtrl();

    const runTrial = async () => {
      ctrl._beginTest({ file: "r4-01.test.ts", fullName: "same trial", seed: 12345n });
      const kp = crypto.generateKeyPairSync("ed25519");
      const pubHex = kp.publicKey.export({ type: "spki", format: "der" }).toString("hex");
      const sec = crypto.generateKeySync("hmac", { length: 256 }).export().toString("hex");
      const aes = await globalThis.crypto.subtle.generateKey({ name: "AES-GCM", length: 128 }, true, ["encrypt"]);
      const aesRaw = Buffer.from(await globalThis.crypto.subtle.exportKey("raw", aes as CryptoKey)).toString("hex");
      await ctrl._endTest();
      return { pubHex, sec, aesRaw };
    };

    const t1 = await runTrial();
    const t2 = await runTrial();
    expect(t2).toEqual(t1);
  });

  test("R4-05 & R4-25: Temporal.Now.* and process.uptime/os.uptime/cpuUsage/resourceUsage are virtualized in Ring-3 patch mode", async () => {
    const rt = new BuiltinsRuntime();
    const clock = createVirtualClock(TEAR_DEFAULT_EPOCH_NS);
    rt.install(1n, clock);
    try {
      const ran1 = await rt.run(
        "app",
        () => {
          const uptime1 = process.uptime();
          const osUp1 = os.uptime();
          const cpu1 = process.cpuUsage();
          const ru1 = process.resourceUsage();
          const temporal = (globalThis as { Temporal?: { Now?: { instant?: () => { epochNanoseconds: bigint }; timeZoneId?: () => string } } }).Temporal;
          const tNs = temporal?.Now?.instant?.().epochNanoseconds ?? null;
          const tz = temporal?.Now?.timeZoneId?.() ?? null;
          return { uptime1, osUp1, cpu1, ru1, tNs, tz };
        },
        TEAR_DEFAULT_EPOCH_NS,
      );
      expect(ran1.done).toBe(true);
      const snap = (ran1 as { done: true; value: { uptime1: number; osUp1: number; cpu1: NodeJS.CpuUsage; ru1: NodeJS.ResourceUsage; tNs: bigint | null; tz: string | null } }).value;
      expect(snap.uptime1).toBe(0);
      expect(snap.osUp1).toBe(0);
      expect(snap.cpu1).toEqual({ user: 0, system: 0 });
      expect(snap.ru1.userCPUTime).toBe(0);
      if (snap.tNs !== null) {
        expect(snap.tNs).toBe(TEAR_DEFAULT_EPOCH_NS);
        expect(snap.tz).toBe("UTC");
      }

      const t2 = TEAR_DEFAULT_EPOCH_NS + 2_500_000_000n;
      clock.setNowNs(t2);
      const ran2 = await rt.run(
        "app",
        () => ({
          uptime2: process.uptime(),
          osUp2: os.uptime(),
          cpu2: process.cpuUsage(),
        }),
        t2,
      );
      expect(ran2.done).toBe(true);
      const snap2 = (ran2 as { done: true; value: { uptime2: number; osUp2: number; cpu2: NodeJS.CpuUsage } }).value;
      expect(snap2.uptime2).toBe(2.5);
      expect(snap2.osUp2).toBe(2.5);
      expect(snap2.cpu2).toEqual({ user: 2_500_000, system: 0 });
    } finally {
      rt.uninstall();
    }
  });

  test("R4-19 & R4-75: createWorkerSandbox uses canonical deterministic path and findTearBinary trims TEAR_BIN", () => {
    const s1 = createWorkerSandbox({ suiteSeed: 1n, relFile: "tests/r4-19-canon.test.ts" });
    const root1 = s1.root;
    cleanupWorkerSandbox(s1);

    const s2 = createWorkerSandbox({ suiteSeed: 1n, relFile: "tests/r4-19-canon.test.ts" });
    const root2 = s2.root;
    cleanupWorkerSandbox(s2);

    expect(root2).toBe(root1);
    expect(path.basename(root1)).toMatch(/^tear-dst-[0-9a-f]{16}$/);

    const prev = process.env["TEAR_BIN"];
    try {
      process.env["TEAR_BIN"] = "   /custom/path/to/tear   ";
      expect(findTearBinary()).toBe("/custom/path/to/tear");
    } finally {
      if (prev === undefined) delete process.env["TEAR_BIN"];
      else process.env["TEAR_BIN"] = prev;
    }
  });

  test("R4-20, R4-52, R4-59, R4-61: dst.standin() virtual Date header, deterministic port, handler body buffering, and abort() reset", async () => {
    const ctrl = makeCtrl();
    ctrl._beginTest({ file: "r4-standin.test.ts", fullName: "standin parity" });

    // R4-20: virtual Date header follows virtual clock (even across advances and resets)
    const api = await dst.standin("date-check", [
      { status: 200, body: "one" },
      { status: 200, body: "two" },
    ]);
    const r1 = await fetch(api.url);
    expect(r1.headers.get("date")).toBe(new Date(Number(TEAR_DEFAULT_EPOCH_NS / 1_000_000n)).toUTCString());
    await r1.text();

    await dst.advanceMs(5_000);
    const r2 = await fetch(api.url);
    expect(r2.headers.get("date")).toBe(new Date(Number(TEAR_DEFAULT_EPOCH_NS / 1_000_000n) + 5_000).toUTCString());
    await r2.text();
    const port1 = api.port;
    await api.close();

    // R4-52: reopening same standin name binds the same deterministic port
    const apiAgain = await dst.standin("date-check", [{ status: 200, body: "again" }]);
    expect(apiAgain.port).toBe(port1);
    await apiAgain.close();

    // R4-61: handler mode buffers request body into standin.requests AND replays stream to handler
    let handlerSeenBody = "";
    const handlerApi = await dst.standin("handler-body", async (req, res) => {
      const chunks: Buffer[] = [];
      for await (const c of req) chunks.push(Buffer.isBuffer(c) ? c : Buffer.from(c));
      handlerSeenBody = Buffer.concat(chunks).toString("utf8");
      res.writeHead(200, { "content-type": "text/plain", connection: "close" });
      res.end("echo:" + handlerSeenBody);
    });
    const hr = await fetch(handlerApi.url + "/submit", { method: "POST", body: "payload-123" });
    expect(hr.headers.get("date")).toBe(new Date(Date.now()).toUTCString());
    expect(await hr.text()).toBe("echo:payload-123");
    expect(handlerSeenBody).toBe("payload-123");
    expect(handlerApi.requests[0]?.body).toBe("payload-123");
    expect(handlerApi.requests[0]?.rawBody.byteLength).toBe(11);
    await handlerApi.close();

    // R4-59: abort() rejects fetch cleanly on both Bun and Node
    const heldApi = await dst.standin("abort-check");
    const abortedPromise = fetch(heldApi.url + "/drop").then(
      () => "resolved",
      () => "rejected",
    );
    const heldReq = await heldApi.nextRequest();
    heldReq.abort();
    expect(await abortedPromise).toBe("rejected");
    await heldApi.close();

    await ctrl._endTest({ failOnLeakedTimers: true });
  });

  test("R4-57: openTest() draws each host's random values from its own name, like tear test", async () => {
    const ctrl = makeCtrl();
    ctrl._beginTest({ file: "r4-opentest.test.ts", fullName: "parity", seed: 777n });

    const draws = host<Record<string, never>, string, number>({
      clock: "virtual",
      open: () => ({}),
      act: (_app, _action) => Math.random(),
    });
    type Name = "app" | "client";
    const t: Test<Name, undefined, Record<Name, Host<Record<string, never>, string, number>>> = {
      kind: "tear-test",
      id: "t1",
      hosts: { app: draws, client: draws },
      choices: () => [],
      act(w, name) {
        w.hosts[name].send("random");
      },
    };
    const app = nodeRandom(777n, "app");
    const client = nodeRandom(777n, "client");
    const h = await openTest(t);
    // Each stream goes on from its own last draw, whatever the other host drew in between.
    expect(await h.act("client")).toBe(client.float());
    expect(await h.act("app")).toBe(app.float());
    expect(await h.act("client")).toBe(client.float());
    await h.close();
    await ctrl._endTest();
  });

  test("R4-60: DstController._endTest times out hung cleanup callbacks instead of wedging", async () => {
    const ctrl = makeCtrl();
    ctrl._beginTest({ file: "r4-timeout.test.ts", fullName: "hung cleanup" });
    ctrl._registerCleanup(() => new Promise<void>(() => {}));
    await expect(ctrl._endTest({ cleanupTimeoutMs: 50 })).rejects.toThrow(/timed out after 50ms/);
  });

  test("R4-49: ChildProcess.pid is deterministic virtual PID, process.kill translates it, and exited children throw ESRCH", async () => {
    const ctrl = makeCtrl();
    ctrl._beginTest({ file: "r4-pid.test.ts", fullName: "virtual child pid" });
    const child = childProcess.spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], { stdio: "ignore" });
    const vpid = child.pid!;
    expect(vpid).toBe(process.pid + 1);
    expect(process.kill(vpid, 0)).toBe(true);
    expect(process.kill(vpid, "SIGTERM")).toBe(true);
    await new Promise<void>((resolve) => child.once("close", () => resolve()));
    // After close, probing/signaling the virtual PID must throw ESRCH rather than hitting any real host PID.
    let err: NodeJS.ErrnoException | undefined;
    try {
      process.kill(vpid, 0);
    } catch (e) {
      err = e as NodeJS.ErrnoException;
    }
    expect(err?.code).toBe("ESRCH");

    // Bun.spawnSync also attaches a virtual child PID marked exited.
    if (typeof (globalThis as { Bun?: { spawnSync?: (...a: unknown[]) => { pid?: number } } }).Bun?.spawnSync === "function") {
      const bun = (globalThis as unknown as { Bun: { spawnSync: (cmd: string[]) => { pid?: number } } }).Bun;
      const syncOut = bun.spawnSync([process.execPath, "-e", "process.exit(0)"]);
      expect(syncOut.pid).toBe(process.pid + 2);
      let syncErr: NodeJS.ErrnoException | undefined;
      try {
        process.kill(syncOut.pid!, 0);
      } catch (e) {
        syncErr = e as NodeJS.ErrnoException;
      }
      expect(syncErr?.code).toBe("ESRCH");
    }
    await ctrl._endTest();
  });

  test("R4-48: user setTimeout inside an undici-dispatched callback fires; direct undici internal timer is inert", async () => {
    const ctrl = makeCtrl();
    ctrl._beginTest({ file: "r4-48.test.ts", fullName: "undici stack frame check" });

    // Direct call from a frame named node:internal/deps/undici/undici -> suppressed as inert.
    let directFired = false;
    const directDispatch = vm.runInThisContext(
      "(function undiciInternal(cb) { return setTimeout(cb, 50); })",
      { filename: "node:internal/deps/undici/undici" },
    ) as (cb: () => void) => unknown;
    directDispatch(() => {
      directFired = true;
    });
    expect(dst.pendingTimers()).toEqual([]);

    // User callback invoked by an undici frame deeper on the stack -> must schedule a real virtual timer!
    let userFired = false;
    const fireEvent = vm.runInThisContext(
      "(function fireEvent(listener) { listener(); })",
      { filename: "node:internal/deps/undici/undici" },
    ) as (listener: () => void) => void;
    fireEvent(() => {
      setTimeout(() => {
        userFired = true;
      }, 50);
    });
    expect(dst.pendingTimers().length).toBe(1);
    await dst.advanceMs(50);
    expect(userFired).toBe(true);
    expect(directFired).toBe(false);
    await ctrl._endTest();
  });

  test("undici's internal timer is inert whatever the app does to Error's stacks, and its settings are put back", async () => {
    const ctrl = makeCtrl();
    ctrl._beginTest({ file: "undici-stack-settings.test.ts", fullName: "undici stack settings" });
    const undiciTimer = vm.runInThisContext("(function undiciInternal() { setTimeout(() => {}, 50); })", {
      filename: "node:internal/deps/undici/undici",
    }) as () => void;
    const { prepareStackTrace, stackTraceLimit } = Error;
    const appPrepare = (_err: Error, sites: NodeJS.CallSite[]) => sites;
    try {
      Error.stackTraceLimit = 0;
      undiciTimer();
      expect(Error.stackTraceLimit).toBe(0);
      expect(Error.prepareStackTrace).toBe(prepareStackTrace);

      Error.stackTraceLimit = stackTraceLimit;
      Error.prepareStackTrace = appPrepare;
      undiciTimer();
      expect(Error.prepareStackTrace).toBe(appPrepare);
      expect(Error.stackTraceLimit).toBe(stackTraceLimit);
    } finally {
      Error.prepareStackTrace = prepareStackTrace;
      Error.stackTraceLimit = stackTraceLimit;
    }
    expect(dst.pendingTimers()).toEqual([]);
    await ctrl._endTest();
  });

  test("R4-04: suspendTimeHandler suspends and restores both active and fallback without promoting fallback", async () => {
    const ctrl = makeCtrl();
    ctrl._beginTest({ file: "r4-04.test.ts", fullName: "suspendTimeHandler" });
    const activeHandler = currentTimeHandler()!;
    expect(activeHandler).not.toBeNull();

    // Case 1: only fallback is set (active is null) — restoring must NOT promote fallback into active.
    setTimeHandler(null);
    setFallbackTimeHandler(activeHandler);
    expect(currentTimeHandler()).toBe(activeHandler);
    const restore1 = suspendTimeHandler();
    expect(currentTimeHandler()).toBeNull();
    expect(fallbackTimeHandler()).toBeNull();
    restore1();
    expect(fallbackTimeHandler()).toBe(activeHandler);
    expect(currentTimeHandler()).toBe(activeHandler);

    // Clear fallback and restore active so teardown is clean.
    setFallbackTimeHandler(null);
    setTimeHandler(activeHandler);
    await ctrl._endTest();
  });

  test("R4-01: guardedSubtle refuses unseeded subtle ops on Bun", async () => {
    const escapes: unknown[] = [];
    const subtle = guardedSubtle(globalThis.crypto.subtle, (e) => escapes.push(e));
    await expect(
      subtle.generateKey({ name: "ECDSA", namedCurve: "P-256" }, true, ["sign"]),
    ).rejects.toThrow("subtle.generateKey(ECDSA)");
    expect(escapes.length).toBe(1);
  });

  test("R4-71: EffectHostScheduler progresses cleanly with maxOpsBeforeYield: 1 and 2", async () => {
    for (const maxOpsBeforeYield of [1, 2]) {
      const sched = new EffectHostScheduler({ maxOpsBeforeYield, maxQuanta: 500 });
      const res = await sched.start(
        Effect.gen(function* () {
          let sum = 0;
          for (let i = 1; i <= 5; i++) {
            yield* Effect.yieldNow;
            sum += i;
          }
          return sum;
        }),
      );
      expect(res).toEqual({ done: true, value: 15 });
    }
  });
});
