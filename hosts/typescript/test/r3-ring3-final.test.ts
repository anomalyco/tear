import { describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import * as fs from "node:fs";
// node:fs/promises is required after rt.install() in Bun tests so wrapBuiltins() patches it first.
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import * as vm from "node:vm";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import { Database } from "bun:sqlite";

import { builtins } from "../src/builtins/index.ts";
import { effect } from "../src/effect/system/index.ts";
import { createVirtualClock } from "../src/system/contract.ts";
import { encodeSystemReply } from "../src/system/protocol.ts";

const HOST_ROOT = resolve(import.meta.dir, "..");
const PRELOAD = resolve(HOST_ROOT, "src/system/preload.ts");
const T0 = 1_767_225_600_000_000_000n;
const MS = 1_000_000n;

function runNodeScript(code: string): { status: number | null; stdout: string; stderr: string } {
  const res = spawnSync("node", ["--experimental-strip-types", "--import", pathToFileURL(PRELOAD).href, "--input-type=module", "-e", code], {
    cwd: HOST_ROOT,
    encoding: "utf8",
    timeout: 15_000,
  });
  return { status: res.status, stdout: res.stdout, stderr: res.stderr };
}

describe("Round-3 Ring-3 final fixes", () => {
  test("1. Symbol.for('@tear/host/system/hooks') is not exposed on globalThis", async () => {
    const rt = builtins();
    const clock = createVirtualClock(T0);
    rt.install(7n, clock);
    try {
      const ran = await rt.run("app", () => {
        const sym = Symbol.for("@tear/host/system/hooks");
        const direct = (globalThis as Record<symbol, unknown>)[sym];
        const listed = Object.getOwnPropertySymbols(globalThis).includes(sym);
        return { direct, listed };
      }, T0);
      expect(ran.done).toBe(true);
      if (ran.done) {
        expect(ran.value.direct).toBeUndefined();
        expect(ran.value.listed).toBe(false);
      }
    } finally {
      rt.uninstall();
    }
  });

  test("2. bun:sqlite Database.open() and Database.deserialize() are wrapped", async () => {
    const foreignBuffer = vm.runInNewContext("(size) => new ArrayBuffer(size)") as (size: number) => ArrayBuffer;
    const rt = effect();
    const clock = createVirtualClock(T0);
    rt.install(7n, clock);
    try {
      const ran = await rt.run("app", () => {
        const db1 = Database.open(":memory:");
        db1.run("CREATE TABLE t(x INT)");
        db1.run("INSERT INTO t VALUES (42)");
        const bytes = db1.serialize();
        db1.close();

        // Another realm's buffer: opened as a path, it would make a file named "[object ArrayBuffer]".
        const foreign = foreignBuffer(bytes.length);
        new Uint8Array(foreign).set(bytes);
        expect(() => new Database(foreign as never)).toThrow("Expected 'filename' to be a string");
        const db2 = Database.deserialize(foreign as never);
        const row = db2.query("SELECT x FROM t").get() as { x: number };
        db2.close();
        return row.x;
      }, T0);
      expect(ran.done).toBe(true);
      if (ran.done) expect(ran.value).toBe(42);
    } finally {
      rt.uninstall();
    }
  });

  test("3a. Bun.allocUnsafe() is zero-filled in patch mode and refused in watch mode", async () => {
    const rtPatch = builtins();
    rtPatch.install(7n, createVirtualClock(T0));
    try {
      const ran = await rtPatch.run("app", () => {
        const u = Bun.allocUnsafe(256);
        return { isU8: u instanceof Uint8Array, len: u.length, nonZero: u.filter((b) => b !== 0).length };
      }, T0);
      expect(ran.done).toBe(true);
      if (ran.done) expect(ran.value).toEqual({ isU8: true, len: 256, nonZero: 0 });
    } finally {
      rtPatch.uninstall();
    }

    const rtWatch = effect();
    rtWatch.install(7n, createVirtualClock(T0));
    try {
      await expect(
        rtWatch.run("app", () => Bun.allocUnsafe(16), T0),
      ).rejects.toThrow("Bun.allocUnsafe()");
    } finally {
      rtWatch.uninstall();
    }
  });

  test("an escape the app swallows still fails the run when Error.prepareStackTrace returns call sites or throws", async () => {
    const { prepareStackTrace } = Error;
    const cases: Array<[string, (...args: unknown[]) => unknown]> = [
      ["returns call sites", (_err, sites) => sites],
      ["returns a throwing toString", () => ({ toString() { throw new Error("stack tostring boom"); } })],
      ["throws directly", () => { throw new Error("prepare boom"); }],
    ];
    const rt = effect();
    rt.install(7n, createVirtualClock(T0));
    try {
      for (const [_label, fn] of cases) {
        const swallow = (read: () => unknown) => () => {
          (Error as unknown as { prepareStackTrace?: unknown }).prepareStackTrace = fn;
          try {
            read();
          } catch {
            // The escape is recorded anyway.
          } finally {
            Error.prepareStackTrace = prepareStackTrace;
          }
        };
        await expect(rt.run("app", swallow(() => Date.now()), T0)).rejects.toThrow("Date.now() called directly");
        await expect(rt.run("app", swallow(() => Bun.allocUnsafe(16)), T0)).rejects.toThrow("Bun.allocUnsafe() called directly");
      }
    } finally {
      Error.prepareStackTrace = prepareStackTrace;
      rt.uninstall();
    }
  });

  test("runtime-internal Buffer.allocUnsafe still passes when Error.prepareStackTrace returns call sites or stackTraceLimit is 0", async () => {
    const { prepareStackTrace, stackTraceLimit } = Error;
    const internalAlloc = new vm.Script("Buffer.allocUnsafe(8).byteLength", { filename: "node:internal/test" });
    const rt = effect();
    rt.install(7n, createVirtualClock(T0));
    try {
      Error.prepareStackTrace = (_err, sites) => sites;
      const r1 = await rt.run("app", () => internalAlloc.runInThisContext(), T0);
      expect(r1.done).toBe(true);
      if (r1.done) expect(r1.value).toBe(8);

      Error.prepareStackTrace = prepareStackTrace;
      Error.stackTraceLimit = 0;
      const r2 = await rt.run("app", () => internalAlloc.runInThisContext(), T0);
      expect(r2.done).toBe(true);
      if (r2.done) expect(r2.value).toBe(8);
    } finally {
      Error.prepareStackTrace = prepareStackTrace;
      Error.stackTraceLimit = stackTraceLimit;
      rt.uninstall();
    }
  });

  test("Bun watch mode refuses WeakRef even when evaluated code names itself after undici", async () => {
    const rt = effect();
    rt.install(7n, createVirtualClock(T0));
    try {
      const fn = new Function("return new WeakRef({})\n//# sourceURL=node:internal/deps/undici/app.js");
      await expect(rt.run("app", () => fn(), T0)).rejects.toThrow("new WeakRef() called directly");
      await expect(
        rt.run("app", () => eval("new WeakRef({})\n//# sourceURL=node:internal/deps/undici/app.js"), T0),
      ).rejects.toThrow("new WeakRef() called directly");
    } finally {
      rt.uninstall();
    }
  });

  test("frozen Error and throwing prepareStackTrace setters stay safe on Node and Bun", () => {
    const frozenCode = `
import * as vm from "node:vm";
import { builtins } from "./src/builtins/index.ts";
import { createVirtualClock } from "./src/system/contract.ts";

const T0 = 1_767_225_600_000_000_000n;
const rt = builtins();
rt.install(7n, createVirtualClock(T0));
Object.freeze(Error);
const undiciTimer = new vm.Script("setTimeout(() => {}, 1)", { filename: "node:internal/deps/undici/undici" });
await rt.run("app", () => undiciTimer.runInThisContext(), T0);
console.log(JSON.stringify({ pending: rt.pendingTimers("app").length }));
`;
    const nodeFrozen = runNodeScript(frozenCode);
    expect(nodeFrozen.status, nodeFrozen.stderr).toBe(0);
    expect(JSON.parse(nodeFrozen.stdout.trim())).toEqual({ pending: 0 });

    const bunFrozen = spawnSync(process.execPath, ["-e", frozenCode], { cwd: HOST_ROOT, encoding: "utf8", timeout: 15_000 });
    expect(bunFrozen.status, bunFrozen.stderr).toBe(0);
    expect(JSON.parse(bunFrozen.stdout.trim())).toEqual({ pending: 0 });

    const lockedLimitCode = `
import * as vm from "node:vm";
import { builtins } from "./src/builtins/index.ts";
import { createVirtualClock } from "./src/system/contract.ts";

const T0 = 1_767_225_600_000_000_000n;
const rt = builtins();
rt.install(7n, createVirtualClock(T0));
Object.defineProperty(Error, "stackTraceLimit", { value: 3, writable: false, configurable: false });
const undiciTimer = new vm.Script("setTimeout(() => {}, 1)", { filename: "node:internal/deps/undici/undici" });
await rt.run("app", () => undiciTimer.runInThisContext(), T0);
console.log(JSON.stringify({ pending: rt.pendingTimers("app").length }));
`;
    const nodeLocked = runNodeScript(lockedLimitCode);
    expect(nodeLocked.status, nodeLocked.stderr).toBe(0);
    expect(JSON.parse(nodeLocked.stdout.trim())).toEqual({ pending: 0 });

    const bunLocked = spawnSync(process.execPath, ["-e", lockedLimitCode], { cwd: HOST_ROOT, encoding: "utf8", timeout: 15_000 });
    expect(bunLocked.status, bunLocked.stderr).toBe(0);
    expect(JSON.parse(bunLocked.stdout.trim())).toEqual({ pending: 0 });

    const setterCode = (configurable: boolean) => `
import * as vm from "node:vm";
import { builtins } from "./src/builtins/index.ts";
import { effect } from "./src/effect/system/index.ts";
import { createVirtualClock } from "./src/system/contract.ts";

const T0 = 1_767_225_600_000_000_000n;
const setter = () => { throw new Error("prepare setter boom"); };
const rt = builtins();
rt.install(7n, createVirtualClock(T0));
Error.stackTraceLimit = 3;
Object.defineProperty(Error, "prepareStackTrace", {
  configurable: ${configurable},
  get: () => () => { throw new Error("prepare getter boom"); },
  set: setter,
});
const undiciTimer = new vm.Script("setTimeout(() => {}, 1)", { filename: "node:internal/deps/undici/undici" });
await rt.run("app", () => undiciTimer.runInThisContext(), T0);
const pending = rt.pendingTimers("app").length;
const limitAfterTimer = Error.stackTraceLimit;
const setterKept = Object.getOwnPropertyDescriptor(Error, "prepareStackTrace")?.set === setter;
rt.uninstall();

const eff = effect();
eff.install(7n, createVirtualClock(T0));
Error.stackTraceLimit = 3;
if (${configurable}) {
  Object.defineProperty(Error, "prepareStackTrace", {
    configurable: true,
    get: () => () => { throw new Error("prepare getter boom"); },
    set: setter,
  });
}
let escaped = false;
try {
  await eff.run("app", () => {
    try { Date.now(); } catch {}
    return "swallowed";
  }, T0);
} catch (err) {
  escaped = String(err).includes("Date.now() called directly");
}
console.log(JSON.stringify({ pending, limitAfterTimer, setterKept, escaped, limitAfterEscape: Error.stackTraceLimit }));
`;
    const nodeCfg = runNodeScript(setterCode(true));
    expect(nodeCfg.status, nodeCfg.stderr).toBe(0);
    expect(JSON.parse(nodeCfg.stdout.trim())).toEqual({ pending: 0, limitAfterTimer: 3, setterKept: true, escaped: true, limitAfterEscape: 3 });

    const bunCfg = spawnSync(process.execPath, ["-e", setterCode(true)], { cwd: HOST_ROOT, encoding: "utf8", timeout: 15_000 });
    expect(bunCfg.status, bunCfg.stderr).toBe(0);
    expect(JSON.parse(bunCfg.stdout.trim())).toEqual({ pending: 0, limitAfterTimer: 3, setterKept: true, escaped: true, limitAfterEscape: 3 });

    const nodeNonCfg = runNodeScript(`
import { effect } from "./src/effect/system/index.ts";
import { createVirtualClock } from "./src/system/contract.ts";
const T0 = 1_767_225_600_000_000_000n;
const eff = effect();
eff.install(7n, createVirtualClock(T0));
Error.stackTraceLimit = 3;
Object.defineProperty(Error, "prepareStackTrace", {
  configurable: false,
  get: () => () => { throw new Error("frozen prepare boom"); },
  set: () => { throw new Error("prepare setter boom"); },
});
let escaped = false;
try {
  await eff.run("app", () => {
    try { Date.now(); } catch {}
    return "swallowed";
  }, T0);
} catch (err) {
  escaped = String(err).includes("Date.now() called directly");
}
console.log(JSON.stringify({ escaped, limit: Error.stackTraceLimit }));
`);
    expect(nodeNonCfg.status, nodeNonCfg.stderr).toBe(0);
    expect(JSON.parse(nodeNonCfg.stdout.trim())).toEqual({ escaped: true, limit: 3 });
  }, 60_000);

  test("3b & 4c. Node process.binding('buffer').createUnsafeArrayBuffer() & net.Server.prototype._listen2", () => {
    const res = runNodeScript(`
import * as net from "node:net";
import { builtins } from "./src/builtins/index.ts";
import { effect } from "./src/effect/system/index.ts";
import { createVirtualClock } from "./src/system/contract.ts";

const T0 = 1_767_225_600_000_000_000n;
const rt = builtins();
rt.install(7n, createVirtualClock(T0));
const patchRan = await rt.run("app", () => {
  const buf = process.binding("buffer").createUnsafeArrayBuffer(128);
  const bytes = new Uint8Array(buf);
  let listen2Err = "";
  try {
    new net.Server()._listen2("127.0.0.1", 0, 4);
  } catch (e) {
    listen2Err = String(e?.message ?? e);
  }
  return { isAB: buf instanceof ArrayBuffer, len: buf.byteLength, nonZero: bytes.filter((b) => b !== 0).length, listen2Err };
}, T0);
rt.uninstall();

const rtWatch = effect();
rtWatch.install(7n, createVirtualClock(T0));
let watchErr = "";
try {
  await rtWatch.run("app", () => process.binding("buffer").createUnsafeArrayBuffer(16), T0);
} catch (e) {
  watchErr = String(e?.message ?? e);
}
rtWatch.uninstall();
console.log(JSON.stringify({ patchRan, watchErr }));
`);
    if (res.status !== 0) throw new Error(`node exited ${res.status}: ${res.stderr}`);
    const out = JSON.parse(res.stdout.trim()) as {
      patchRan: { done: true; value: { isAB: boolean; len: number; nonZero: number; listen2Err: string } };
      watchErr: string;
    };
    expect(out.patchRan.done).toBe(true);
    expect(out.patchRan.value.isAB).toBe(true);
    expect(out.patchRan.value.len).toBe(128);
    expect(out.patchRan.value.nonZero).toBe(0);
    expect(out.patchRan.value.listen2Err).toContain("_listen2");
    expect(out.watchErr).toContain("createUnsafeArrayBuffer");
  });

  test("4a & 4b. Bun node:vm Script.prototype.runInNewContext/runInContext & ShadowRealm are refused", async () => {
    const req = createRequire(import.meta.url);
    const vm = req("node:vm") as typeof import("node:vm");
    const rt = builtins();
    rt.install(7n, createVirtualClock(T0));
    try {
      await expect(
        rt.run("app", () => new vm.Script("Math.random()").runInNewContext({}), T0),
      ).rejects.toThrow("Script.prototype.runInNewContext()");

      await expect(
        rt.run("app", () => new vm.Script("1+1").runInContext({}), T0),
      ).rejects.toThrow("Script.prototype.runInContext()");

      if (typeof (globalThis as { ShadowRealm?: unknown }).ShadowRealm === "function") {
        await expect(
          rt.run("app", () => {
            const SR = (globalThis as unknown as { ShadowRealm: new () => unknown }).ShadowRealm;
            return new SR();
          }, T0),
        ).rejects.toThrow("ShadowRealm");
      }
    } finally {
      rt.uninstall();
    }
  });

  test("5. Bun: FileHandle.readableWebStream(), fsp.opendir() for-await, FileHandle.write/close, and multi-act Brotli", async () => {
    const dir = fs.mkdtempSync(join(tmpdir(), "tear-r3-bun-io-"));
    const file = join(dir, "sample.txt");
    fs.writeFileSync(file, "hello readable web stream");
    fs.writeFileSync(join(dir, "a.txt"), "a");
    fs.writeFileSync(join(dir, "b.txt"), "b");

    const rt = builtins();
    rt.install(7n, createVirtualClock(T0));
    const req = createRequire(import.meta.url);
    const fsp = req("node:fs/promises") as typeof import("node:fs/promises");
    const zlib = req("node:zlib") as typeof import("node:zlib");
    try {
      const r1 = await rt.run("app", async () => {
        const fh = await fsp.open(file, "r");
        const reader = fh.readableWebStream().getReader();
        const chunks: Uint8Array[] = [];
        for (;;) {
          const { done, value } = await reader.read();
          if (done) break;
          chunks.push(value as Uint8Array);
        }
        await fh.close();
        return Buffer.concat(chunks).toString("utf8");
      }, T0);
      expect(r1.done).toBe(true);
      if (r1.done) expect(r1.value).toBe("hello readable web stream");

      const r2 = await rt.run("app", async () => {
        const names: string[] = [];
        for await (const e of await fsp.opendir(dir)) names.push(e.name);
        return names.sort();
      }, T0);
      expect(r2.done).toBe(true);
      if (r2.done) expect(r2.value).toEqual(["a.txt", "b.txt", "sample.txt"]);

      const r3 = await rt.run("app", async () => {
        const fh = await fsp.open(file, "r+");
        await fh.write("HELLO");
        const st = await fh.stat();
        await fh.close();
        return st.size;
      }, T0);
      expect(r3.done).toBe(true);
      if (r3.done) expect(r3.value).toBe(25);

      for (let step = 0; step < 3; step++) {
        const r4 = await rt.run("app", async () => {
          const input = Buffer.from(`brotli-payload-${step}-`.repeat(20));
          const comp = await new Promise<Buffer>((res, rej) => {
            const z = zlib.createBrotliCompress();
            const chunks: Buffer[] = [];
            z.on("data", (c: Buffer) => chunks.push(c));
            z.on("end", () => res(Buffer.concat(chunks)));
            z.on("error", rej);
            z.end(input);
          });
          const decomp = await new Promise<Buffer>((res, rej) => {
            const z = zlib.createBrotliDecompress();
            const chunks: Buffer[] = [];
            z.on("data", (c: Buffer) => chunks.push(c));
            z.on("end", () => res(Buffer.concat(chunks)));
            z.on("error", rej);
            z.end(comp);
          });
          return decomp.equals(input);
        }, T0);
        expect(r4.done).toBe(true);
        if (r4.done) expect(r4.value).toBe(true);
      }
    } finally {
      rt.uninstall();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  test("5. Node: FileHandle.readableWebStream(), fsp.opendir() for-await, FileHandle.write/close, and multi-act Brotli", () => {
    const dir = fs.mkdtempSync(join(tmpdir(), "tear-r3-node-io-"));
    const file = join(dir, "sample.txt");
    fs.writeFileSync(file, "hello node web stream");
    fs.writeFileSync(join(dir, "a.txt"), "a");
    fs.writeFileSync(join(dir, "b.txt"), "b");

    try {
      const res = runNodeScript(`
import * as fsp from "node:fs/promises";
import * as zlib from "node:zlib";
import { builtins } from "./src/builtins/index.ts";
import { createVirtualClock } from "./src/system/contract.ts";

const T0 = 1_767_225_600_000_000_000n;
const dir = ${JSON.stringify(dir)};
const file = ${JSON.stringify(file)};
const rt = builtins();
rt.install(7n, createVirtualClock(T0));

const r1 = await rt.run("app", async () => {
  const fh = await fsp.open(file, "r");
  const reader = fh.readableWebStream().getReader();
  const chunks = [];
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    chunks.push(value);
  }
  await fh.close();
  return Buffer.concat(chunks).toString("utf8");
}, T0);

const r2 = await rt.run("app", async () => {
  const names = [];
  for await (const e of await fsp.opendir(dir)) names.push(e.name);
  return names.sort();
}, T0);

const fhResults = [];
for (let i = 0; i < 5; i++) {
  const r = await rt.run("app", async () => {
    const fh = await fsp.open(file, "r+");
    await fh.write("HELLO");
    const st = await fh.stat();
    await fh.close();
    return st.size;
  }, T0);
  fhResults.push(r.done);
}

const brotliResults = [];
for (let step = 0; step < 3; step++) {
  const r = await rt.run("app", async () => {
    const input = Buffer.from("brotli-node-" + step + "-".repeat(20));
    const comp = await new Promise((res, rej) => {
      const z = zlib.createBrotliCompress();
      const chunks = [];
      z.on("data", (c) => chunks.push(c));
      z.on("end", () => res(Buffer.concat(chunks)));
      z.on("error", rej);
      z.end(input);
    });
    const decomp = await new Promise((res, rej) => {
      const z = zlib.createBrotliDecompress();
      const chunks = [];
      z.on("data", (c) => chunks.push(c));
      z.on("end", () => res(Buffer.concat(chunks)));
      z.on("error", rej);
      z.end(comp);
    });
    return decomp.equals(input);
  }, T0);
  brotliResults.push(r.done && r.value === true);
}

rt.uninstall();
console.log(JSON.stringify({ r1, r2, fhResults, brotliResults }));
`);
      if (res.status !== 0) throw new Error(`node exited ${res.status}: ${res.stderr}`);
      const out = JSON.parse(res.stdout.trim()) as {
        r1: { done: boolean; value?: string };
        r2: { done: boolean; value?: string[] };
        fhResults: boolean[];
        brotliResults: boolean[];
      };
      expect(out.r1).toEqual({ done: true, value: "hello node web stream" });
      expect(out.r2).toEqual({ done: true, value: ["a.txt", "b.txt", "sample.txt"] });
      expect(out.fhResults).toEqual([true, true, true, true, true]);
      expect(out.brotliResults).toEqual([true, true, true]);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  test("7a. Effect.sleep(Duration.millis(1e21)) clamps nextTimerNs to valid u64", async () => {
    const rt = effect();
    rt.install(7n, createVirtualClock(T0));
    try {
      const ran = await rt.runEffect(
        "app",
        Effect.gen(function* () {
          yield* Effect.forkDetach(Effect.sleep(Duration.millis(1e21)));
          return "forked";
        }),
        T0,
      );
      expect(ran.done).toBe(true);
      const q = rt.quiet("app");
      expect(q.idle).toBe(true);
      expect(q.nextTimerNs).not.toBeNull();
      expect(q.nextTimerNs! <= (1n << 63n) - 1n).toBe(true);
      const frame = encodeSystemReply({
        id: 1,
        ok: true,
        result: "forked",
        out: [],
        events: [],
        idle: true,
        nextTimerNs: q.nextTimerNs,
        timers: { app: q.nextTimerNs },
        done: [],
        decisions: { platform: { decisions: [] }, runtime: { decisions: [] } },
        nodes: [{ name: "app" }],
      });
      expect(frame).toContain("nextTimerNs");
    } finally {
      rt.uninstall();
    }
  });

  test("7b. Effect catchUp fires dormant unref'd timers before waking later sleeps", async () => {
    const rt = effect({ patchBuiltins: true });
    const clock = createVirtualClock(T0);
    rt.install(7n, clock);
    try {
      let firedDelta = -1;
      const startMs = Number(T0 / MS);
      const ran = await rt.runEffect(
        "app",
        Effect.gen(function* () {
          const handle = setTimeout(() => {
            firedDelta = Date.now() - startMs;
          }, 50) as unknown as { unref?: () => void };
          handle.unref?.();
          yield* Effect.sleep(Duration.millis(100));
          return { firedDelta, nowDelta: Date.now() - startMs };
        }),
        T0,
      );
      expect(ran.done).toBe(false);
      clock.setNowNs(T0 + 100n * MS);
      await rt.poll("app", T0 + 100n * MS);
      const res = await (ran as { done: false; result: Promise<{ firedDelta: number; nowDelta: number }> }).result;
      expect(res).toEqual({ firedDelta: 50, nowDelta: 100 });
    } finally {
      rt.uninstall();
    }
  });

  test("7c. Effect catchUp steps chronologically across dormant unref'd timers, child timers, and sleeps", async () => {
    const rt = effect({ patchBuiltins: true });
    const clock = createVirtualClock(T0);
    rt.install(7n, clock);
    try {
      const startMs = Number(T0 / MS);
      const log: string[] = [];
      const delta = () => Date.now() - startMs;
      const ran = await rt.runEffect(
        "app",
        Effect.gen(function* () {
          const u30 = setTimeout(() => {
            log.push(`unref30@${delta()}`);
            setTimeout(() => log.push(`child20@${delta()}`), 20);
            setTimeout(() => log.push(`child80@${delta()}`), 80);
          }, 30) as unknown as { unref?: () => void };
          u30.unref?.();
          const u60 = setTimeout(() => {
            log.push(`unref60@${delta()}`);
          }, 60) as unknown as { unref?: () => void };
          u60.unref?.();
          yield* Effect.sleep(Duration.millis(100));
          log.push(`sleep100@${delta()}`);
          return log;
        }),
        T0,
      );
      expect(ran.done).toBe(false);
      clock.setNowNs(T0 + 100n * MS);
      await rt.poll("app", T0 + 100n * MS);
      const res = await (ran as { done: false; result: Promise<string[]> }).result;
      expect(res).toEqual(["unref30@30", "child20@50", "unref60@60", "sleep100@100"]);
      expect(rt.quiet("app").nextTimerNs).toBe(T0 + 110n * MS);
    } finally {
      rt.uninstall();
    }
  });
});
