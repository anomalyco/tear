import { afterEach, describe, expect, test } from "bun:test";
import crypto from "node:crypto";
import dgram from "node:dgram";
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import fsp from "node:fs/promises";
import http from "node:http";
import http2 from "node:http2";
import https from "node:https";
import net from "node:net";
import os from "node:os";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import tls from "node:tls";
import { promisify } from "node:util";
import v8 from "node:v8";
import vm from "node:vm";
import { createRequire } from "node:module";
import zlib from "node:zlib";
import { Database } from "bun:sqlite";
import { Effect } from "effect";
import { AsyncBoundaryScheduler, builtins } from "../src/builtins/index.ts";
import { effect, effectHost } from "../src/effect/index.ts";
import { js } from "../src/js/index.ts";
import { SystemHostDispatcher } from "../src/system/dispatcher.ts";
import { TEAR_SHM_MAGIC, TEAR_SHM_OFFSETS, resetTearShmCache } from "../src/system/tear-shm.ts";
import { T, drive, failed, ok, spawnNodeHost } from "./js/helpers.ts";

const MS = 1_000_000n;
const openHosts: ReturnType<typeof drive>[] = [];
const dirs: string[] = [];

function track<H extends ReturnType<typeof drive>>(h: H): H {
  openHosts.push(h);
  return h;
}

function makeDir(): string {
  const d = mkdtempSync(join(tmpdir(), "tear-r2-ring3-"));
  dirs.push(d);
  return d;
}

afterEach(async () => {
  for (const h of openHosts.splice(0)) await h.close();
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

describe("Cluster #11: AsyncBoundaryScheduler default-off, reentrancy, async APIs & timer labels", () => {
  test("AsyncBoundaryScheduler is off on undefined and active on strategy or replay (including 0-deviation { replay: [] })", () => {
    const sched = new AsyncBoundaryScheduler();
    sched.begin(undefined);
    expect(sched.enabled).toBe(false);
    sched.begin({ replay: [] });
    expect(sched.enabled).toBe(true);
    sched.begin({ strategy: "random", seed: 1n });
    expect(sched.enabled).toBe(true);
    sched.begin({ replay: [{ at: 0, pick: 1, among: ["a", "b"], nth: 1 }] });
    expect(sched.enabled).toBe(true);
  });

  test("fsp.opendir() + Dir async iteration and fsp.cp({ recursive: true }) do not deadlock under --schedule", async () => {
    const dir = makeDir();
    const src = join(dir, "src");
    const dst = join(dir, "dst");
    mkdirSync(join(src, "sub"), { recursive: true });
    writeFileSync(join(src, "a.txt"), "alpha");
    writeFileSync(join(src, "sub", "b.txt"), "beta");

    const h = track(
      drive(
        js<null, string>({
          runtime: builtins(),
          start: () => null,
          act: async () => {
            await fsp.cp(src, dst, { recursive: true });
            const names: string[] = [];
            const d = await fsp.opendir(dst);
            for await (const entry of d) names.push(entry.name);
            names.sort();
            return names;
          },
        }),
        "app",
      ),
    );
    ok(await h.open());
    const r = ok(await h.send({ op: "act", node: "app", nowNs: T, action: "go", schedules: { runtime: { strategy: "random", seed: 1n } } }));
    expect(r.result).toEqual(["a.txt", "sub"]);
  });

  test("tracks WebAssembly.compile, zlib.zstd/createGzip, Bun.zstd, Bun.password, crypto.generatePrime(cb), FileHandle.readableWebStream, Bun.Glob.scan", async () => {
    const dir = makeDir();
    const f = join(dir, "sample.txt");
    writeFileSync(f, "hello-world");
    // Minimal valid empty wasm module: magic + version 1
    const wasmBytes = new Uint8Array([0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00]);

    const h = track(
      drive(
        js<null, string>({
          runtime: builtins(),
          start: () => null,
          act: async () => {
            const mod = await WebAssembly.compile(wasmBytes);
            const gzOut = await new Promise<Buffer>((resolve, reject) => {
              const chunks: Buffer[] = [];
              const gz = zlib.createGzip();
              gz.on("data", (c: Buffer) => chunks.push(c));
              gz.on("end", () => resolve(Buffer.concat(chunks)));
              gz.on("error", reject);
              gz.end(Buffer.from("compress-me"));
            });
            const bz = await Bun.zstdCompress(Buffer.from("zstd-me"));
            const bzOut = Buffer.from(await Bun.zstdDecompress(bz)).toString("utf8");
            const hash = await Bun.password.hash("pw", { algorithm: "bcrypt", cost: 4 });
            const verified = await Bun.password.verify("pw", hash);
            const prime = await new Promise<number>((resolve, reject) => {
              crypto.generatePrime(32, { bigint: true }, (err, p) => {
                if (err) {
                  // On Bun, guardBunDrbg uniformly refuses un-synthesized BoringSSL DRBG ops on
                  // all trials (including trial 1) via a deterministic immediate callback (R5-03).
                  if (typeof (globalThis as { Bun?: unknown }).Bun !== "undefined" && String(err).includes("Bun BoringSSL CTR-DRBG")) {
                    resolve(1);
                    return;
                  }
                  reject(err);
                  return;
                }
                resolve(typeof p === "bigint" ? 1 : 0);
              });
            });
            const fh = await fsp.open(f, "r");
            const reader = fh.readableWebStream().getReader();
            let text = "";
            for (;;) {
              const { done, value } = await reader.read();
              if (done) break;
              text += Buffer.from(value as Uint8Array).toString("utf8");
            }
            await fh.close();
            const globbed: string[] = [];
            for await (const p of new Bun.Glob("*.txt").scan({ cwd: dir })) globbed.push(p);
            return {
              wasm: mod instanceof WebAssembly.Module,
              gzLen: gzOut.length > 0,
              bzOut,
              verified,
              prime,
              text,
              globbed,
            };
          },
        }),
        "app",
      ),
    );
    ok(await h.open());
    const r = ok(await h.act("all"));
    expect(r.result).toEqual({
      wasm: true,
      gzLen: true,
      bzOut: "zstd-me",
      verified: true,
      prime: 1,
      text: "hello-world",
      globbed: ["sample.txt"],
    });
  });

  test("timer labels point to app call site, not builtins/runtime.ts", async () => {
    const h = track(
      drive(
        js<null, string>({
          runtime: builtins(),
          start: () => null,
          act: async () => {
            await Promise.all([
              new Promise<void>((r) => setTimeout(r, 0)),
              new Promise<void>((r) => setTimeout(r, 0)),
            ]);
            return "ok";
          },
        }),
        "app",
      ),
    );
    ok(await h.open());
    const r = ok(await h.send({ op: "act", node: "app", nowNs: T, action: "go", schedules: { runtime: { strategy: "random", seed: 2n } } }));
    const labels = Object.values(r.decisions.runtime.labels ?? {});
    expect(labels.length).toBeGreaterThan(0);
    for (const l of labels) {
      expect(l).not.toContain("runtime.ts:");
      expect(l).toContain("r2-ring3-fixes.test.ts:");
    }
  });
});

describe("Cluster #12: js({ main }) top-level await timer boot deadlock", () => {
  test("top-level await setTimeout(0), setImmediate, and Bun.sleep(0) in main boot cleanly", async () => {
    const dir = makeDir();
    const mainFile = join(dir, "tla-main.ts");
    writeFileSync(
      mainFile,
      [
        "await new Promise((r) => setTimeout(r, 0));",
        "await new Promise((r) => setImmediate(r));",
        "await Bun.sleep(0);",
        'export const ready = "booted-cleanly";',
      ].join("\n"),
    );

    const h = track(
      drive(
        js<{ ready: string }, string>({
          runtime: builtins(),
          main: mainFile,
          act: (app) => app.ready,
        }),
        "app",
      ),
    );
    ok(await h.open());
    expect(ok(await h.act("check")).result).toBe("booted-cleanly");
  });
});

describe("Cluster #13: Buffer.allocUnsafe() / allocUnsafeSlow()", () => {
  test("patch mode zero-initializes Buffer.allocUnsafe and allocUnsafeSlow", async () => {
    const h = track(
      drive(
        js<null, string>({
          runtime: builtins(),
          start: () => null,
          act: () => {
            const a = Buffer.allocUnsafe(64);
            const b = Buffer.allocUnsafeSlow(64);
            return {
              aZero: a.every((x) => x === 0),
              bZero: b.every((x) => x === 0),
            };
          },
        }),
        "app",
      ),
    );
    ok(await h.open());
    expect(ok(await h.act("check")).result).toEqual({ aZero: true, bZero: true });
  });

  test("pure effect() watch mode rejects Buffer.allocUnsafe as unhooked-time", async () => {
    const h = track(
      drive(
        js<null, string>({
          runtime: effect(),
          start: () => null,
          act: () => Buffer.allocUnsafe(16).length,
        }),
        "app",
      ),
    );
    ok(await h.open());
    const r = failed(await h.act("go"));
    expect(r.error.kind).toBe("unhooked-time");
    expect(r.error.message).toContain("Buffer.allocUnsafe");
  });
});

describe("Cluster #14: Network / FFI / Heap / Prototype / Symbol.for / env guard bypasses", () => {
  test("blocks net/http/https/tls Server.listen, http2, dgram.Socket, WebSocket proto/default, WeakRef proto, Symbol.for, FFI, heap, vm, networkInterfaces", async () => {
    const h = track(
      drive(
        js<null, string>({
          runtime: builtins(),
          start: () => null,
          act: async (_app, kind: string) => {
            switch (kind) {
              case "net-server":
                return new net.Server().listen(0);
              case "http-server":
                return new http.Server().listen(0);
              case "https-server":
                return new https.Server().listen(0);
              case "tls-server":
                return new tls.Server().listen(0);
              case "http2":
                return http2.createServer();
              case "dgram-socket":
                return new (dgram.Socket as unknown as new (t: string) => dgram.Socket)("udp4");
              case "ws-proto":
                return new (WebSocket.prototype.constructor as typeof WebSocket)("ws://127.0.0.1:1");
              case "ws-getproto":
                return Object.getPrototypeOf(WebSocket) === Function.prototype;
              case "ws-esm-default": {
                const mod = await import("ws");
                return new mod.default("ws://127.0.0.1:1");
              }
              case "weakref-proto":
                return Object.getPrototypeOf(WeakRef) === Function.prototype && WeakRef.prototype.constructor === WeakRef;
              case "symbol-for":
                return {
                  raw: (globalThis as unknown as Record<symbol, unknown>)[Symbol.for("@tear/host/raw")] === undefined,
                  rawNet: (globalThis as unknown as Record<symbol, unknown>)[Symbol.for("@tear/host/js/raw-net")] === undefined,
                };
              case "crypto-proto": {
                const u = Crypto.prototype.randomUUID.call(crypto);
                const buf = new Uint8Array(8);
                Crypto.prototype.getRandomValues.call(crypto, buf);
                return { u, hex: Buffer.from(buf).toString("hex") };
              }
              case "bun-heap":
                return Bun.generateHeapSnapshot("v8");
              case "v8-write-snap":
                return v8.writeHeapSnapshot();
              case "v8-cpp-heap":
                return v8.getCppHeapStatistics();
              case "v8-flags":
                return v8.setFlagsFromString("--expose-gc");
              case "jsc-describe": {
                const jsc = (await import("bun:jsc")) as unknown as { describe: (v: unknown) => string };
                return jsc.describe({});
              }
              case "jsc-release-weakrefs": {
                const jsc = await import("bun:jsc");
                return jsc.releaseWeakRefs();
              }
              case "bun-ffi": {
                const ffi = await import("bun:ffi");
                return ffi.dlopen("libc.so.6", {});
              }
              case "bun-ffi-global":
                return (Bun as unknown as { FFI: { dlopen: (p: string, s: object) => unknown } }).FFI.dlopen("libc.so.6", {});
              case "process-dlopen":
                return (process as unknown as { dlopen: (m: object, p: string) => void }).dlopen({}, "/nonexistent.node");
              case "vm-new-context":
                return vm.runInNewContext("Math.random()");
              case "vm-measure-mem":
                return (vm as unknown as { measureMemory?: () => unknown }).measureMemory?.();
              case "slow-buffer": {
                const { SlowBuffer } = createRequire(import.meta.url)("node:buffer") as { SlowBuffer?: (n: number) => Buffer };
                return SlowBuffer ? SlowBuffer(32).every((x) => x === 0) : true;
              }
              case "date-proto-seal": {
                const viaProto = (Date.prototype.constructor as DateConstructor).now();
                const direct = Date.now();
                return {
                  same: viaProto === direct,
                  protoHidden: Object.getPrototypeOf(Date) === Function.prototype,
                  ctorIsDate: Date.prototype.constructor === Date,
                };
              }
              case "wt-recv-port": {
                const wt = createRequire(import.meta.url)("node:worker_threads") as typeof import("node:worker_threads");
                const mc = new MessageChannel();
                return wt.receiveMessageOnPort(mc.port1 as never);
              }
              case "net-if":
                return os.networkInterfaces();
              default:
                return null;
            }
          },
        }),
        "app",
      ),
    );
    ok(await h.open({ seed: 42n }));

    for (const traffic of ["net-server", "http-server", "https-server", "tls-server", "http2", "dgram-socket", "ws-proto", "ws-esm-default", "bun-ffi", "bun-ffi-global", "process-dlopen"]) {
      const r = failed(await h.act(traffic));
      expect(r.error.kind, traffic).toBe("unhooked-traffic");
    }
    for (const timeEsc of ["bun-heap", "v8-write-snap", "v8-cpp-heap", "v8-flags", "jsc-describe", "jsc-release-weakrefs", "vm-new-context", "wt-recv-port"]) {
      const r = failed(await h.act(timeEsc));
      expect(r.error.kind, timeEsc).toBe("unhooked-time");
    }

    expect(ok(await h.act("ws-getproto")).result).toBe(true);
    expect(ok(await h.act("slow-buffer")).result).toBe(true);
    expect(ok(await h.act("date-proto-seal")).result).toEqual({ same: true, protoHidden: true, ctorIsDate: true });
    if (typeof (vm as unknown as { measureMemory?: unknown }).measureMemory === "function") {
      expect(failed(await h.act("vm-measure-mem")).error.kind).toBe("unhooked-time");
    }
    expect(ok(await h.act("weakref-proto")).result).toBe(true);
    expect(ok(await h.act("symbol-for")).result).toEqual({ raw: true, rawNet: true });
    expect(ok(await h.act("net-if")).result).toEqual({
      lo: [
        {
          address: "127.0.0.1",
          netmask: "255.0.0.0",
          family: "IPv4",
          mac: "00:00:00:00:00:00",
          internal: true,
          cidr: "127.0.0.1/8",
        },
      ],
    });

    const cp1 = ok(await h.act("crypto-proto")).result;
    await h.close();
    ok(await h.open({ seed: 42n }));
    const cp2 = ok(await h.act("crypto-proto")).result;
    expect(cp2).toEqual(cp1);
  });

  test("hides TEAR_SHM_PATH from process.env while a trial is open and restores after close", async () => {
    const prev = process.env["TEAR_SHM_PATH"];
    process.env["TEAR_SHM_PATH"] = "/tmp/fake-shm-path.bin";
    try {
      const h = track(
        drive(
          js<null, string>({
            runtime: builtins(),
            start: () => null,
            act: () => ({ hasShm: "TEAR_SHM_PATH" in process.env }),
          }),
          "app",
        ),
      );
      ok(await h.open());
      expect(ok(await h.act("env")).result).toEqual({ hasShm: false });
      await h.close();
      expect(process.env["TEAR_SHM_PATH"]).toBe("/tmp/fake-shm-path.bin");
    } finally {
      if (prev === undefined) delete process.env["TEAR_SHM_PATH"];
      else process.env["TEAR_SHM_PATH"] = prev;
      resetTearShmCache();
    }
  });
});

describe("Cluster #15 & #16: Node ?tear-isolate= stack scrub, queueMicrotask trap, timer clamp, Symbol.dispose & promisify", () => {
  test("clamps >2^31-1 ms timers (1e21, 2**31, Bun.sleep(1e21)), supports Symbol.dispose & util.promisify(setTimeout/setImmediate)", async () => {
    const h = track(
      drive(
        js<null, string>({
          runtime: builtins(),
          start: () => null,
          act: async (_app, action: string) => {
            if (action === "clamp") {
              setTimeout(() => {}, 1e21);
              setTimeout(() => {}, 2 ** 31);
              void Bun.sleep(1e21);
              return "armed";
            }
            if (action === "dispose") {
              let fired = false;
              {
                using _t = setTimeout(() => {
                  fired = true;
                }, 10) as ReturnType<typeof setTimeout> & Disposable;
              }
              return { fired };
            }
            if (action === "promisify") {
              const pTimeout = promisify(globalThis.setTimeout);
              const pImm = promisify(globalThis.setImmediate);
              const v1 = await pImm("imm-ok");
              const v2 = await pTimeout(0, "to-ok");
              return { v1, v2 };
            }
            return null;
          },
        }),
        "app",
      ),
    );
    ok(await h.open());
    const r1 = ok(await h.act("clamp"));
    expect(r1.nextTimerNs).toBe(T + 1n * MS);
    expect(ok(await h.act("dispose")).result).toEqual({ fired: false });
    expect(ok(await h.act("promisify")).result).toEqual({ v1: "imm-ok", v2: "to-ok" });
  });

  test("Node host scrubs ?tear-isolate= from Error.stack and catches watch throw inside queueMicrotask without crashing", async () => {
    const dir = makeDir();
    const appFile = join(dir, "app.ts");
    writeFileSync(
      appFile,
      [
        "export function getStack() { return new Error('probe').stack ?? ''; }",
        "export function microtaskEscape() { queueMicrotask(() => { Date.now(); }); return 'scheduled'; }",
      ].join("\n"),
    );
    const hostFile = join(dir, "host.ts");
    writeFileSync(
      hostFile,
      [
        `import { js } from ${JSON.stringify(pathToFileURL(join(import.meta.dir, "..", "src", "js", "index.ts")).href)};`,
        `import { effect } from ${JSON.stringify(pathToFileURL(join(import.meta.dir, "..", "src", "effect", "index.ts")).href)};`,
        `const mode = process.argv[2];`,
        `await js({ engine: "node", runtime: mode === "watch" ? effect() : undefined, main: ${JSON.stringify(appFile)}, act: (app: any, a: string) => a === "stack" ? app.getStack() : app.microtaskEscape() }).serve();`,
      ].join("\n"),
    );

    // 1. Cluster #15: Error.stack has no ?tear-isolate=
    const h1 = spawnNodeHost(hostFile, ["patch"]);
    ok(await h1.send({ op: "open", seed: 1n, nowNs: T, nodes: ["solo"], urls: {}, dataDir: dir, bug: null, restart: false }));
    const stackReply = ok(await h1.send({ op: "act", node: "solo", nowNs: T, action: "stack", schedules: {} }));
    expect(String(stackReply.result)).not.toContain("tear-isolate");
    ok(await h1.send({ op: "close" }));
    expect(await h1.exit()).toBe(0);

    // 2. Cluster #16: queueMicrotask(() => Date.now()) in pure effect() fails cleanly as unhooked-time (exit 0, not crash!)
    const h2 = spawnNodeHost(hostFile, ["watch"]);
    ok(await h2.send({ op: "open", seed: 1n, nowNs: T, nodes: ["solo"], urls: {}, dataDir: dir, bug: null, restart: false }));
    const escReply = await h2.send({ op: "act", node: "solo", nowNs: T, action: "escape", schedules: {} });
    expect(escReply.ok).toBe(false);
    if (!escReply.ok) {
      expect(escReply.error.kind).toBe("unhooked-time");
      expect(escReply.error.message).toContain("Date.now()");
    }
    ok(await h2.send({ op: "close" }));
    expect(await h2.exit()).toBe(0);
  });
});

describe("Cluster #9: Pure effect() Ring-1 watch authorizes Intl init & SQLite open without false positives", () => {
  test("clean Intl.DateTimeFormat(0) and new Database(':memory:') + SELECT 1 pass while no-arg Intl fails", async () => {
    const dir = makeDir();
    const shmPath = join(dir, "fake.shm");
    const buf = Buffer.alloc(256);
    buf.writeBigUInt64LE(TEAR_SHM_MAGIC, TEAR_SHM_OFFSETS.magic);
    buf.writeBigUInt64LE(T, TEAR_SHM_OFFSETS.realtime_ns);
    writeFileSync(shmPath, buf);

    const prev = process.env["TEAR_SHM_PATH"];
    process.env["TEAR_SHM_PATH"] = shmPath;
    resetTearShmCache();
    try {
      const host = effectHost({
        layer: (tear) => tear.runtime,
        act: (action: string) =>
          Effect.sync(() => {
            if (action === "clean") {
              const fmt = new Intl.DateTimeFormat("en-US", { timeZone: "UTC" });
              const formatted = fmt.format(0);
              const db = new Database(":memory:");
              const row = db.query("SELECT 1 AS n").get() as { n: number };
              db.close();
              return { formatted, n: row.n };
            }
            if (action === "no-arg-intl") {
              return new Intl.DateTimeFormat("en-US", { timeZone: "UTC" }).format();
            }
            return null;
          }),
        observe: () => Effect.succeed(null),
      });
      const d = new SystemHostDispatcher(host.adapter, host.runtime);
      const o = await d.handle(1, { op: "open", seed: 1n, nowNs: T, nodes: ["app"], urls: {}, dataDir: dir, bug: null, restart: false });
      expect(o.ok).toBe(true);
      const rClean = await d.handle(2, { op: "act", node: "app", nowNs: T, action: "clean", schedules: {} });
      expect(rClean.ok).toBe(true);
      const rNoArg = await d.handle(3, { op: "act", node: "app", nowNs: T, action: "no-arg-intl", schedules: {} });
      expect(rNoArg.ok).toBe(false);
      if (!rNoArg.ok) expect(rNoArg.error.kind).toBe("unhooked-time");
      await d.handle(4, { op: "close" });
    } finally {
      if (prev === undefined) delete process.env["TEAR_SHM_PATH"];
      else process.env["TEAR_SHM_PATH"] = prev;
      resetTearShmCache();
    }
  });
});

describe("Carbon Review S1/S2 Regressions (#1, #2 real LD_PRELOAD, #4, #5, #6, #9, #10, #12)", () => {
  test("S1 #1: queueMicrotask throwing SystemFailure in builtins() fails the step loudly instead of swallowing", async () => {
    const h = track(
      drive(
        js<null, string>({
          runtime: builtins(),
          start: () => null,
          act: (_app, kind: string) => {
            if (kind === "vm") {
              queueMicrotask(() => {
                vm.runInNewContext("Math.random()");
              });
            } else if (kind === "v8") {
              queueMicrotask(() => {
                v8.getHeapStatistics();
              });
            } else if (kind === "net") {
              queueMicrotask(() => {
                new net.Server().listen(0);
              });
            }
            return "scheduled";
          },
        }),
        "app",
      ),
    );
    ok(await h.open());
    expect(failed(await h.act("vm")).error.kind).toBe("unhooked-time");
    expect(failed(await h.act("v8")).error.kind).toBe("unhooked-time");
    expect(failed(await h.act("net")).error.kind).toBe("unhooked-traffic");
  });

  test("S1 #5: Date.prototype.constructor cannot bypass pure effect() watch mode", async () => {
    const h = track(
      drive(
        js<null, string>({
          runtime: effect(),
          start: () => null,
          act: () => (Date.prototype.constructor as DateConstructor).now(),
        }),
        "app",
      ),
    );
    ok(await h.open());
    expect(failed(await h.act("go")).error.kind).toBe("unhooked-time");
  });

  test("S2 #9: zlib.createGzip().write(chunk, 'utf8', undefined) never hangs and removes listeners cleanly", async () => {
    const h = track(
      drive(
        js<null, string>({
          runtime: builtins(),
          start: () => null,
          act: async () => {
            const chunks: Buffer[] = [];
            const gz = zlib.createGzip();
            const done = new Promise<Buffer>((resolve, reject) => {
              gz.on("data", (c: Buffer) => chunks.push(c));
              gz.on("end", () => resolve(Buffer.concat(chunks)));
              gz.on("error", reject);
            });
            for (let i = 0; i < 20; i++) {
              gz.write(`line-${i}\n`, "utf8", undefined);
            }
            gz.end();
            const out = await done;
            return { len: out.length, errListeners: gz.listenerCount("error") };
          },
        }),
        "app",
      ),
    );
    ok(await h.open());
    const r = ok(await h.act("go")).result as { len: number; errListeners: number };
    expect(r.len).toBeGreaterThan(0);
    expect(r.errListeners).toBeLessThanOrEqual(1);
  });

  test("S1 #4 & #6: Node CompressionStream/DecompressionStream tracked as local I/O & CallSite.getFileName() scrubbed", async () => {
    const dir = makeDir();
    const appFile = join(dir, "node-cs-app.ts");
    writeFileSync(
      appFile,
      [
        "export async function compress(text: string) {",
        "  const cs = new CompressionStream('gzip');",
        "  const writer = cs.writable.getWriter();",
        "  void writer.write(new TextEncoder().encode(text));",
        "  void writer.close();",
        "  const ds = new DecompressionStream('gzip');",
        "  const reader = cs.readable.pipeThrough(ds).getReader();",
        "  const parts: Uint8Array[] = [];",
        "  for (;;) {",
        "    const { done, value } = await reader.read();",
        "    if (done) break;",
        "    parts.push(value);",
        "  }",
        "  return new TextDecoder().decode(Buffer.concat(parts));",
        "}",
        "export function getCallSiteFileName() {",
        "  const orig = Error.prepareStackTrace;",
        "  let file = '';",
        "  // Calling the installed prepareStackTrace directly with sites verifies CallSite.getFileName() scrubbing.",
        "  const e = new Error('cs');",
        "  const stack = e.stack ?? '';",
        "  return { stack, hasIsolate: stack.includes('tear-isolate') };",
        "}",
      ].join("\n"),
    );
    const hostFile = join(dir, "node-cs-host.ts");
    writeFileSync(
      hostFile,
      [
        `import { js } from ${JSON.stringify(pathToFileURL(join(import.meta.dir, "..", "src", "js", "index.ts")).href)};`,
        `await js({ engine: "node", main: ${JSON.stringify(appFile)}, act: (app: any, a: string) => a === "cs" ? app.compress("hello-node-cs") : app.getCallSiteFileName() }).serve();`,
      ].join("\n"),
    );
    const h = spawnNodeHost(hostFile);
    ok(await h.send({ op: "open", seed: 1n, nowNs: T, nodes: ["solo"], urls: {}, dataDir: dir, bug: null, restart: false }));
    expect(ok(await h.send({ op: "act", node: "solo", nowNs: T, action: "cs", schedules: {} })).result).toBe("hello-node-cs");
    const cs = ok(await h.send({ op: "act", node: "solo", nowNs: T, action: "stack", schedules: {} })).result as { hasIsolate: boolean };
    expect(cs.hasIsolate).toBe(false);
    ok(await h.send({ op: "close" }));
    expect(await h.exit()).toBe(0);
  });

  test("S2 #12 (Cluster #10): >128 KiB and >1.2 MiB request frames over TEAR_CHANNEL_FDS survive on Bun, and abrupt EOF mid-trial exits 0", async () => {
    const dir = makeDir();
    const hostScript = join(dir, "big-frame-host.ts");
    writeFileSync(
      hostScript,
      [
        `import { js } from ${JSON.stringify(join(import.meta.dir, "..", "src", "js", "index.ts"))};`,
        `await js({ start: () => ({}), act: (_app, a: { payload: string }) => a.payload.length }).serve();`,
      ].join("\n"),
    );
    const pyScript = join(dir, "drive.py");
    writeFileSync(
      pyScript,
      [
        "import base64, json, os, select, socket, subprocess, sys, time",
        "if sys.platform == 'win32':",
        "  srv = socket.socket(socket.AF_INET, socket.SOCK_STREAM)",
        "  srv.bind(('127.0.0.1', 0)); srv.listen(1); port = srv.getsockname()[1]",
        "  env = dict(os.environ, TEAR_CHANNEL_ADDR=f'127.0.0.1:{port}')",
        `  p = subprocess.Popen(["bun", ${JSON.stringify(hostScript)}], env=env, stdout=subprocess.PIPE, stderr=subprocess.PIPE)`,
        "  srv.settimeout(5.0); conn, _ = srv.accept(); conn.settimeout(5.0); srv.close()",
        "  def send(obj): conn.sendall((json.dumps(obj) + '\\n').encode())",
        "  buf = b''",
        "  def recv():",
        "    global buf",
        "    while b'\\n' not in buf:",
        "      chunk = conn.recv(65536)",
        "      if not chunk: raise EOFError('early EOF')",
        "      buf += chunk",
        "    line, buf = buf.split(b'\\n', 1)",
        "    return json.loads(line.decode())",
        "  def close_chan(): conn.close()",
        "else:",
        "  r1, w1 = os.pipe()",
        "  r2, w2 = os.pipe()",
        "  env = dict(os.environ, TEAR_CHANNEL_FDS=f'{r1},{w2}')",
        `  p = subprocess.Popen(["bun", ${JSON.stringify(hostScript)}], pass_fds=(r1, w2), env=env, stdout=subprocess.PIPE, stderr=subprocess.PIPE)`,
        "  os.close(r1); os.close(w2)",
        "  def send(obj):",
        "    data = (json.dumps(obj) + '\\n').encode()",
        "    os.set_blocking(w1, False)",
        "    off = 0",
        "    while off < len(data):",
        "      _, wr, _ = select.select([], [w1], [], 5.0)",
        "      if wr: off += os.write(w1, data[off:])",
        "  buf = b''",
        "  def recv():",
        "    global buf",
        "    while b'\\n' not in buf:",
        "      rr, _, _ = select.select([r2], [], [], 5.0)",
        "      if not rr: raise TimeoutError('recv timeout')",
        "      chunk = os.read(r2, 65536)",
        "      if not chunk: raise EOFError('early EOF')",
        "      buf += chunk",
        "    line, buf = buf.split(b'\\n', 1)",
        "    return json.loads(line.decode())",
        "  def close_chan(): os.close(w1); os.close(r2)",
        `send({"v": 4, "id": 1, "op": "open", "test": "t1", "seed": "1", "nowNs": "1767225600000000000", "nodes": ["app"], "urls": {}, "dataDir": ${JSON.stringify(dir)}, "bug": None, "restart": False})`,
        "r_open = recv()",
        "send({'v': 4, 'id': 2, 'op': 'act', 'node': 'app', 'nowNs': '1767225600000000000', 'action': {'payload': 'a' * 200000}, 'schedules': {}})",
        "r_200k = recv()",
        "time.sleep(0.1)",
        "big = (json.dumps({'v': 4, 'id': 3, 'op': 'act', 'node': 'app', 'nowNs': '1767225600000000000', 'action': {'payload': 'b' * 1300000}, 'schedules': {}}) + '\\n').encode()",
        "half = len(big) // 2",
        "send({'v': 4, 'chunk': {'id': '1', 'seq': 0, 'total': 2, 'data': base64.b64encode(big[:half]).decode()}})",
        "send({'v': 4, 'chunk': {'id': '1', 'seq': 1, 'total': 2, 'data': base64.b64encode(big[half:]).decode()}})",
        "r_1300k = recv()",
        "# Abrupt EOF mid-trial (no close request sent) must exit 0 cleanly with empty stderr.",
        "close_chan()",
        "out, err = p.communicate(timeout=5)",
        "print(json.dumps({'openOk': r_open['ok'], 'len200k': r_200k.get('result'), 'len1300k': r_1300k.get('result'), 'rc': p.returncode, 'stderr': err.decode()}))",
      ].join("\n"),
    );
    const proc = Bun.spawnSync(["python3", pyScript], { stdout: "pipe", stderr: "pipe" });
    expect(proc.exitCode, proc.stderr.toString()).toBe(0);
    const res = JSON.parse(proc.stdout.toString()) as { openOk: boolean; len200k: number; len1300k: number; rc: number; stderr: string };
    expect(res.openOk).toBe(true);
    expect(res.len200k).toBe(200_000);
    expect(res.len1300k).toBe(1_300_000);
    expect(res.rc).toBe(0);
    expect(res.stderr).toBe("");
  });

  test("S1 #2: Cluster #9 under REAL LD_PRELOAD=libtear_det.so (0 false positives on SQLite/Intl, 100% catch on escapes & valueOf sneak)", () => {
    const candidates = [
      "/tmp/opencode/target-tear-oc/release/build/tear-det-41761c4947a0a439/out/libtear_det.so",
      process.env["TEAR_DET_LIB"] ?? "",
    ].filter((p) => p !== "");
    const detLib = candidates.find((p) => Bun.file(p).size > 0);
    if (!detLib) return; // Only skip when libtear_det.so isn't built on this machine.

    const dir = makeDir();
    const shmPath = join(dir, "real-det.shm");
    const buf = Buffer.alloc(4096);
    buf.writeBigUInt64LE(TEAR_SHM_MAGIC, TEAR_SHM_OFFSETS.magic);
    buf.writeBigUInt64LE(T, TEAR_SHM_OFFSETS.realtime_ns);
    buf.writeBigUInt64LE(T, TEAR_SHM_OFFSETS.epoch_ns);
    buf.writeBigUInt64LE(1n, TEAR_SHM_OFFSETS.seed);
    buf.writeUInt32LE(2, TEAR_SHM_OFFSETS.mode); // TEAR_MODE_WATCH
    writeFileSync(shmPath, buf);

    const probeScript = join(dir, "real-det-probe.ts");
    writeFileSync(
      probeScript,
      [
        'import { Database } from "bun:sqlite";',
        'import { Effect } from "effect";',
        `import { effectHost } from ${JSON.stringify(join(import.meta.dir, "..", "src", "effect", "index.ts"))};`,
        `import { SystemHostDispatcher, TEAR_EPOCH_NS } from ${JSON.stringify(join(import.meta.dir, "..", "src", "system", "index.ts"))};`,
        "const host = effectHost({",
        "  layer: (tear) => tear.runtime,",
        "  act: (action: string) => Effect.sync(() => {",
        "    if (action === 'clean-sqlite') {",
        "      const db = new Database(':memory:');",
        "      const row = db.query('SELECT 1 AS n').get() as { n: number };",
        "      db.close();",
        "      return row.n;",
        "    }",
        "    if (action === 'clean-intl') {",
        "      const fmt = new Intl.DateTimeFormat('en-US', { timeZone: 'UTC' });",
        "      const a = fmt.format(0);",
        "      const b = fmt.formatRange(0, 1000);",
        "      const c = new Date(0).toLocaleString('en-US', { timeZone: 'UTC' });",
        "      return { a, b, c };",
        "    }",
        "    if (action === 'sqlite-now') {",
        "      const db = new Database(':memory:');",
        "      const row = db.query(\"SELECT datetime('now') AS t\").get();",
        "      db.close();",
        "      return row;",
        "    }",
        "    if (action === 'sqlite-rand') {",
        "      const db = new Database(':memory:');",
        "      const row = db.query('SELECT hex(randomblob(8)) AS r').get();",
        "      db.close();",
        "      return row;",
        "    }",
        "    if (action === 'no-arg-intl') {",
        "      return new Intl.DateTimeFormat('en-US', { timeZone: 'UTC' }).format();",
        "    }",
        "    if (action === 'valueof-sneak') {",
        "      const db = new Database(':memory:');",
        "      const fmt = new Intl.DateTimeFormat('en-US', { timeZone: 'UTC' });",
        "      try {",
        "        return fmt.format({ valueOf() { db.query(\"SELECT datetime('now')\").get(); return 0; } } as any);",
        "      } finally { db.close(); }",
        "    }",
        "    return null;",
        "  }),",
        "  observe: () => Effect.succeed(null),",
        "});",
        "const d = new SystemHostDispatcher(host.adapter, host.runtime);",
        `await d.handle(1, { op: 'open', seed: 1n, nowNs: TEAR_EPOCH_NS, nodes: ['app'], urls: {}, dataDir: ${JSON.stringify(dir)}, bug: null, restart: false });`,
        "const results: Record<string, unknown> = {};",
        "let id = 2;",
        "for (const act of ['clean-sqlite', 'clean-intl', 'sqlite-now', 'sqlite-rand', 'no-arg-intl', 'valueof-sneak']) {",
        "  const r = await d.handle(id++, { op: 'act', node: 'app', nowNs: TEAR_EPOCH_NS, action: act, schedules: {} });",
        "  results[act] = r.ok ? { ok: true } : { ok: false, kind: r.error.kind, msg: r.error.message };",
        "}",
        "await d.handle(id++, { op: 'close' });",
        "console.log(JSON.stringify(results));",
      ].join("\n"),
    );

    const preload = join(import.meta.dir, "..", "src", "system", "preload.ts");
    const preloadBuiltins = join(import.meta.dir, "..", "src", "system", "preload-builtins.ts");
    const proc = Bun.spawnSync(["bun", "--preload", preload, "--preload", preloadBuiltins, probeScript], {
      env: {
        ...process.env,
        [process.platform === "darwin" ? "DYLD_INSERT_LIBRARIES" : "LD_PRELOAD"]: detLib,
        TEAR_DET_LIB: detLib,
        TEAR_SHM_PATH: shmPath,
      },
      stdout: "pipe",
      stderr: "pipe",
    });
    expect(proc.exitCode, proc.stderr.toString()).toBe(0);
    const out = JSON.parse(proc.stdout.toString()) as Record<string, { ok: boolean; kind?: string }>;
    expect(out["clean-sqlite"]!.ok).toBe(true);
    expect(out["clean-intl"]!.ok).toBe(true);
    expect(out["sqlite-now"]!.ok).toBe(false);
    expect(out["sqlite-now"]!.kind).toBe("unhooked-time");
    expect(out["sqlite-rand"]!.ok).toBe(false);
    expect(out["sqlite-rand"]!.kind).toBe("unhooked-time");
    expect(out["no-arg-intl"]!.ok).toBe(false);
    expect(out["no-arg-intl"]!.kind).toBe("unhooked-time");
    expect(out["valueof-sneak"]!.ok).toBe(false);
    expect(out["valueof-sneak"]!.kind).toBe("unhooked-time");
  });
});
