/**
 * Review r2 of the `js()` hardening: every `node:fs` way to do file I/O counts as local I/O
 * (`fs.Dir`, `FileHandle`, `realpath.native`, the rest of the callbacks), a closed descriptor
 * never stays the app's, `process.pid` while a node boots and between runs, `crypto.subtle`
 * escapes under `effect()`, and static ESM imports in host processes.
 */
import { afterAll, afterEach, beforeAll, describe, expect, test } from "bun:test";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { js, rawNet } from "../../src/js/index.ts";
import { effect } from "../../src/effect/index.ts";
import { type BuiltinsRuntime, builtins } from "../../src/builtins/index.ts";
import { raw } from "../../src/system/index.ts";
import * as hooks from "../../src/system/hooks.ts";
import { PRELOADS, T, URLS, drive, failed, json, ok, spawnHost } from "./helpers.ts";

const require = createRequire(import.meta.url);
const fs = require("node:fs") as typeof import("node:fs");
const fsp = require("node:fs/promises") as typeof import("node:fs/promises");
const { promisify } = require("node:util") as typeof import("node:util");

const DIR = join(tmpdir(), "tear-local-io-r2");
const FILE = join(DIR, "a.txt");
const OUT = join(DIR, "out.txt");
const FIFO = join(DIR, "fifo");
const SRC = join(import.meta.dir, "..", "..", "src");

beforeAll(() => {
  fs.mkdirSync(join(DIR, "sub"), { recursive: true });
  fs.writeFileSync(FILE, "hello tear");
  fs.writeFileSync(join(DIR, "big.bin"), Buffer.alloc(8 * 1024 * 1024, 1));
  if (process.platform !== "win32") {
    rawNet.spawnSync!(["mkfifo", FIFO]);
  }
});
afterAll(() => fs.rmSync(DIR, { recursive: true, force: true }));

let open: { close(): Promise<unknown> }[] = [];
afterEach(async () => {
  for (const h of open.reverse()) await h.close();
  open = [];
});
const track = <H extends { close(): Promise<unknown> }>(h: H) => (open.push(h), h);

const call = <A>(fn: (cb: (err: NodeJS.ErrnoException | null, v: A) => void) => void) =>
  new Promise<A>((resolve, reject) => fn((err, v) => (err === null || err === undefined ? resolve(v) : reject(err))));
const done = (fn: (cb: (err: NodeJS.ErrnoException | null) => void) => void) => call<void>((cb) => fn((err) => cb(err, undefined)));

describe("B1: every way to do file I/O counts while it runs", () => {
  test("fs.Dir, FileHandle, realpath.native, exists and the descriptor callbacks are each in flight as local I/O", async () => {
    const runtime: BuiltinsRuntime = builtins();
    const counts: Record<string, number> = {};
    const h = track(
      drive(
        js<null, { kind: string }>({
          runtime,
          start: () => null,
          act: async () => {
            const pending = () => runtime.pendingLocalIo("client");
            /** Starts `op`, notes how many local operations are in flight right after, then awaits it. */
            const probe = async <A>(name: string, op: () => Promise<A>): Promise<A> => {
              const before = pending();
              const out = op();
              counts[name] = pending() - before;
              return out;
            };
            await probe("realpath.native", () => call<string>((cb) => fs.realpath.native(DIR, cb)));
            const dir = await probe("opendir", () => call<import("node:fs").Dir>((cb) => fs.opendir(DIR, cb)));
            await probe("Dir.read(cb)", () => call((cb) => dir.read(cb)));
            await probe("Dir.read()", () => dir.read());
            await probe("Dir.close()", () => dir.close());
            const dir2 = await call<import("node:fs").Dir>((cb) => fs.opendir(DIR, cb));
            await probe("Dir.close(cb)", () => done((cb) => dir2.close(cb)));
            const fh = await probe("fsp.open", () => fsp.open(FILE, "r"));
            await probe("FileHandle.read", () => fh.read(Buffer.alloc(5), 0, 5, 0));
            await probe("FileHandle.readFile", () => fh.readFile());
            await probe("FileHandle.stat", () => fh.stat());
            const out = await fsp.open(OUT, "w");
            await probe("FileHandle.chmod", () => out.chmod(0o644));
            await probe("FileHandle.truncate", () => out.truncate(0));
            await out.close();
            await probe("FileHandle.close", () => fh.close());
            const fd = await call<number>((cb) => fs.open(OUT, "w+", cb));
            await probe("fchmod", () => done((cb) => fs.fchmod(fd, 0o644, cb)));
            if (process.platform !== "win32") {
              await probe("fchown", () => done((cb) => fs.fchown(fd, process.getuid!(), process.getgid!(), cb)));
            }
            await probe("fdatasync", () => done((cb) => fs.fdatasync(fd, cb)));
            await probe("writev", () => call<number>((cb) => fs.writev(fd, [Buffer.from("abc")], 0, cb)));
            await probe("readv", () => call<number>((cb) => fs.readv(fd, [Buffer.alloc(3)], 0, cb)));
            await probe("lutimes", () => done((cb) => fs.lutimes(OUT, 1, 1, cb)));
            await probe("exists", () => new Promise<boolean>((resolve) => fs.exists(FILE, resolve)));
            await probe("promisify(exists)", () => promisify(fs.exists)(FILE));
            counts["close(fd) without a callback"] = (() => {
              const before = pending();
              fs.close(fd);
              const n = pending() - before;
              counts["fd still the app's after close(fd)"] = hooks.appOpenedFds().includes(fd) ? 1 : 0;
              return n;
            })();
            return "probed";
          },
        }),
        "client",
      ),
    );
    ok(await h.open());
    expect(ok(await h.act({ kind: "probe" })).result).toBe("probed");
    expect(counts).toEqual({
      "realpath.native": 1,
      opendir: 1,
      "Dir.read(cb)": 1,
      "Dir.read()": 1,
      "Dir.close()": 1,
      "Dir.close(cb)": 1,
      "fsp.open": 1,
      "FileHandle.read": 1,
      "FileHandle.readFile": 1,
      "FileHandle.stat": 1,
      "FileHandle.chmod": 1,
      "FileHandle.truncate": 1,
      "FileHandle.close": 1,
      fchmod: 1,
      ...(process.platform !== "win32" ? { fchown: 1 } : {}),
      fdatasync: 1,
      writev: 1,
      readv: 1,
      lutimes: 1,
      exists: 1,
      "promisify(exists)": 1,
      "close(fd) without a callback": 1,
      "fd still the app's after close(fd)": 0,
    });
    expect(runtime.pendingLocalIo("client")).toBe(0);
  });

  test("a directory walk (opendir, read, close, repeated) settles within the turn", async () => {
    const runtime = builtins();
    const h = track(
      drive(
        js<null, { kind: string }>({
          runtime,
          start: () => null,
          act: async () => {
            const seen: string[] = [];
            for (let i = 0; i < 20; i++) {
              const dir = await fsp.opendir(DIR);
              for await (const e of dir) seen.push(e.name);
              const fh = await fsp.open(join(DIR, "big.bin"), "r");
              seen.push(String((await fh.readFile()).length));
              await fh.close();
            }
            void fetch(`http://server.tear.test/walk/${seen.length}`).catch(() => {});
            return "walked";
          },
        }),
        "client",
      ),
    );
    ok(await h.open());
    const r = ok(await h.act({ kind: "walk" }));
    expect(r.result).toBe("walked");
    expect(json(r.out).map((m: { url: string }) => m.url)).toEqual([`http://server.tear.test/walk/${20 * (process.platform === "win32" ? 5 : 6)}`]);
  });
});

describe("B2: a closed descriptor is never the app's", () => {
  test.skipIf(process.platform === "win32")("fs.close(fd, cb) outside a run forgets the descriptor, so a pipe reusing its number isn't counted", async () => {
    const runtime = builtins();
    let fd = -1;
    let reused = null as { pipe: number; counted: number } | null;
    const h = track(
      drive(
        js<null, { kind: string }>({
          runtime,
          start: () => null,
          act: async (_app, a) => {
            if (a.kind === "open") fd = await call<number>((cb) => fs.open(FILE, "r", cb));
            if (a.kind === "pipe") {
              // A pipe the app didn't open with node:fs (as tear's own channel), likely on the number
              // just freed. (A FileHandle's fd is the app's, so the pipe is opened past the hooks.)
              const pipe = hooks.unwrapped(fs.openSync)(FIFO, fs.constants.O_RDWR);
              const before = runtime.pendingLocalIo("client");
              fs.read(pipe, Buffer.alloc(1), 0, 1, null, () => {});
              reused = { pipe, counted: runtime.pendingLocalIo("client") - before };
              fs.writeSync(pipe, "x");
              fs.closeSync(pipe);
            }
            return a.kind;
          },
        }),
        "client",
      ),
    );
    ok(await h.open());
    ok(await h.act({ kind: "open" }));
    expect(hooks.appOpenedFds()).toContain(fd);
    await done((cb) => fs.close(fd, cb));
    expect(hooks.appOpenedFds()).not.toContain(fd);
    ok(await h.act({ kind: "pipe" }));
    expect(reused).toEqual({ pipe: fd, counted: 0 });
  });
});

describe("SF1: process.pid", () => {
  test("between runs, with no node in charge, it's the real PID", async () => {
    const h = track(
      drive(
        js<null, { kind: string }>({ runtime: effect(), start: () => null, act: () => process.pid }),
        "alpha",
      ),
    );
    ok(await h.open());
    expect(ok(await h.act({ kind: "pid" })).result).toBe(hooks.virtualPid("alpha"));
    expect(hooks.hooksInstalled()).toBe(true);
    expect(process.pid).toBe(raw.pid);
  });

  test("an app reading it after a top-level await, while its host boots, reads its own node's", async () => {
    const main = new URL("./fixtures/pid-main.ts", import.meta.url);
    const client = track(
      drive(js<null, { kind: string }>({ runtime: effect({ patchBuiltins: true }), start: () => null, act: () => process.pid }), "client"),
    );
    ok(await client.open());
    for (const runtime of [effect(), effect({ patchBuiltins: true }), builtins()]) {
      const server = track(drive(js<{ pid: number }, unknown, { pid: number }>({ runtime, main, observe: (app) => ({ pid: app.pid }) }), "server"));
      ok(await server.open());
      expect((ok(await server.settle()).result as { pid: number }).pid).toBe(hooks.virtualPid("server"));
      await server.close();
    }
  });
});

describe("SF2: crypto.subtle under effect()", () => {
  const generate = () =>
    crypto.subtle.generateKey({ name: "HMAC", hash: "SHA-256" }, true, ["sign"]).then(
      () => "generated",
      (e: Error) => `refused: ${e.name}`,
    );

  test("generateKey on the global subtle is an escape under pure and mixed effect(), and allowed under builtins()", async () => {
    for (const runtime of [effect(), effect({ patchBuiltins: true })]) {
      const h = track(drive(js<null, { kind: string }>({ runtime, start: () => null, act: generate }), "client"));
      ok(await h.open());
      const r = failed(await h.act({ kind: "generate" }));
      expect(r.error.kind).toBe("unhooked-time");
      expect(r.error.message).toContain("subtle.generateKey(HMAC)");
      await h.close();
    }
    const h = track(drive(js<null, { kind: string }>({ runtime: builtins(), start: () => null, act: generate }), "client"));
    ok(await h.open());
    expect(ok(await h.act({ kind: "generate" })).result).toBe("generated");
  });

  test("pure effect() drains local I/O too", async () => {
    const runtime = effect();
    const h = track(
      drive(
        js<null, { kind: string }>({
          runtime,
          start: () => null,
          act: () => {
            fs.readFile(FILE, () => {});
            void crypto.subtle.digest("SHA-256", new Uint8Array(8));
            return runtime.pendingLocalIo("client");
          },
        }),
        "client",
      ),
    );
    ok(await h.open());
    expect(ok(await h.act({ kind: "read" })).result).toBe(2);
    expect(runtime.pendingLocalIo("client")).toBe(0);
  });
});

describe("SF3: static ESM imports of node:fs in host processes", () => {
  test("a js() host process: callback node:fs from a static import settles within the turn", async () => {
    const h = spawnHost(join(import.meta.dir, "fixtures", "esm-fs-host.ts"));
    ok(await h.send({ op: "open", seed: 1n, nowNs: T, nodes: ["solo"], urls: URLS, dataDir: DIR, bug: null, restart: false }));
    const r = ok(await h.send({ op: "act", node: "solo", nowNs: T, action: { dir: join(DIR, "sub"), file: join(DIR, "big.bin") }, schedules: {} }));
    await h.send({ op: "close" });
    expect(await h.exit()).toBe(0);
    expect(r.result).toBe("started");
    const size = 8 * 1024 * 1024;
    expect(json(r.out).map((m: { url: string }) => m.url)).toEqual([`http://server.tear.test/esm/0/${3 * size}/${1024 * 1024}/${size}/true`]);
  });

  test("a mixed effectHost's preloads wrap node:fs and node:net before anything imports them", async () => {
    expect(PRELOADS).toHaveLength(4);
    const proc = rawNet.spawnSync!(
      ["bun", "--preload", join(SRC, "system", "preload.ts"), "--preload", join(SRC, "system", "preload-builtins.ts"), join(import.meta.dir, "fixtures", "wrapped-check.ts")],
      { stdout: "pipe", stderr: "pipe" },
    ) as unknown as { stdout: Buffer; stderr: Buffer; exitCode: number };
    expect(proc.stderr.toString()).toBe("");
    expect(JSON.parse(proc.stdout.toString())).toEqual({ fsWrapped: true, fsSame: true, netSame: true });
  });
});
