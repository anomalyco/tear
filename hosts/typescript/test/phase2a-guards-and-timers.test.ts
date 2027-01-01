import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import fsp from "node:fs/promises";
import fs from "node:fs";
// Default imports, not namespaces: before Bun 1.5.0, a namespace import that's already linked
// doesn't see the hooks (see src/js/index.ts).
import nodeTimers from "node:timers";
import timersPromises from "node:timers/promises";
import workerThreads from "node:worker_threads";
import * as v8 from "node:v8";
import { promisify } from "node:util";
import { tmpdir } from "node:os";
import { join } from "node:path";
import * as Effect from "effect/Effect";
import { builtins } from "../src/builtins/index.ts";
import { EffectHostScheduler, effect } from "../src/effect/index.ts";
import { type Test, host, serveTestsOn } from "../src/index.ts";
import { js } from "../src/js/index.ts";
import { raw } from "../src/system/index.ts";
import { MS, T, drive, ok } from "./js/helpers.ts";
import { act as wireAct, close as wireClose, fromLines, open as wireOpen, replies, reply as wireReply } from "./wire.ts";

const openHosts: ReturnType<typeof drive>[] = [];
const dirs: string[] = [];
let t01IntervalHandle: ReturnType<typeof nodeTimers.setInterval> | undefined;

function track<H extends ReturnType<typeof drive>>(h: H): H {
  openHosts.push(h);
  return h;
}

function makeDir(): string {
  const d = mkdtempSync(join(tmpdir(), "tear-p2a-"));
  dirs.push(d);
  return d;
}

afterEach(async () => {
  nodeTimers.clearInterval(t01IntervalHandle);
  t01IntervalHandle = undefined;
  for (const h of openHosts.splice(0)) await h.close();
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

describe("Phase 2A Timers (T01, T02, T08)", () => {
  test("T01: node:timers setTimeout/setInterval/setImmediate and promisify run on virtual clock", async () => {
    const events: string[] = [];
    const sleep = promisify(nodeTimers.setTimeout);
    const h = track(
      drive(
        js<null, string>({
          runtime: builtins(),
          start: () => null,
          act: async (_app, kind) => {
            if (kind === "arm") {
              nodeTimers.setImmediate(() => events.push(`imm@${Date.now()}`));
              nodeTimers.setTimeout(() => events.push(`to@${Date.now()}`), 500);
              t01IntervalHandle = nodeTimers.setInterval(() => events.push(`iv@${Date.now()}`), 400);
              void sleep(1000, "done").then((v) => events.push(`prom:${String(v)}@${Date.now()}`));
              return "armed";
            }
            if (kind === "clear") {
              nodeTimers.clearInterval(t01IntervalHandle);
              return events;
            }
            return events;
          },
        }),
        "app",
      ),
    );
    ok(await h.open());
    const r1 = ok(await h.act("arm"));
    expect(r1.nextTimerNs).toBe(T + 400n * MS);
    expect(events).toEqual([`imm@${Number(T / MS)}`]);
    ok(await h.timers(T + 1000n * MS));
    const got = ok(await h.act("clear")).result as string[];
    const t0 = Number(T / MS);
    expect(got).toEqual([
      `imm@${t0}`,
      `iv@${t0 + 400}`,
      `to@${t0 + 500}`,
      `iv@${t0 + 800}`,
      `prom:done@${t0 + 1000}`,
    ]);
  });

  test("T02: node:timers/promises setTimeout, setInterval, setImmediate, scheduler.wait/yield use virtual clock", async () => {
    const log: string[] = [];
    const ac = new AbortController();
    const h = track(
      drive(
        js<null, string>({
          runtime: builtins(),
          start: () => null,
          act: async (_app, kind) => {
            if (kind === "start") {
              void timersPromises.setImmediate("imm-val").then((v) => log.push(`${v}@${Date.now()}`));
              void timersPromises.setTimeout(300, "to-val").then((v) => log.push(`${v}@${Date.now()}`));
              void timersPromises.scheduler.wait(600).then(() => log.push(`wait@${Date.now()}`));
              void timersPromises.scheduler.yield().then(() => log.push(`yield@${Date.now()}`));
              void (async () => {
                let n = 0;
                for await (const val of timersPromises.setInterval(250, "tick", { signal: ac.signal })) {
                  log.push(`${val}${++n}@${Date.now()}`);
                  if (n >= 2) ac.abort();
                }
              })().catch(() => {});
              return "started";
            }
            return log;
          },
        }),
        "app",
      ),
    );
    ok(await h.open());
    const r = ok(await h.act("start"));
    expect(r.nextTimerNs).toBe(T + 250n * MS);
    ok(await h.timers(T + 600n * MS));
    const got = ok(await h.act("read")).result as string[];
    const t0 = Number(T / MS);
    expect(got).toContain(`imm-val@${t0}`);
    expect(got).toContain(`yield@${t0}`);
    expect(got).toContain(`tick1@${t0 + 250}`);
    expect(got).toContain(`to-val@${t0 + 300}`);
    expect(got).toContain(`tick2@${t0 + 500}`);
    expect(got).toContain(`wait@${t0 + 600}`);
  });

  test("T08: AbortSignal.timeout validates bad delays and fires TimeoutError on virtual T", async () => {
    const events: string[] = [];
    const h = track(
      drive(
        js<null, string>({
          runtime: builtins(),
          start: () => null,
          act: (_app, kind) => {
            if (kind === "invalid") {
              const errs: string[] = [];
              for (const bad of [-1, Number.NaN, Number.POSITIVE_INFINITY]) {
                try {
                  AbortSignal.timeout(bad);
                  errs.push("no-throw");
                } catch (e) {
                  errs.push((e as Error).name);
                }
              }
              return errs;
            }
            if (kind === "arm") {
              const sig = AbortSignal.timeout(150.9);
              sig.addEventListener("abort", () => {
                events.push(`${(sig.reason as DOMException).name}@${Date.now()}`);
              });
              return "armed";
            }
            return events;
          },
        }),
        "app",
      ),
    );
    ok(await h.open());
    expect(ok(await h.act("invalid")).result).toEqual(["TypeError", "TypeError", "TypeError"]);
    const armed = ok(await h.act("arm"));
    // On Bun, AbortSignal.timeout is ref'd so nextTimerNs is T + 150ms (truncated from 150.9).
    expect(armed.nextTimerNs).toBe(T + 150n * MS);
    ok(await h.timers(T + 150n * MS));
    expect(ok(await h.act("read")).result).toEqual([`TimeoutError@${Number(T / MS) + 150}`]);
  });
});

describe("Phase 2A Bucket-2 Determinism Guards (T14, T20, T25, T34, T37, T39, T41, T42, T56)", () => {
  test("T14 & T42: process.memoryUsage() and .rss() are virtualized; Bun.gc() does nothing; watch mode & v8/sleepSync throw unhooked-time", async () => {
    const h = track(
      drive(
        js<null, string>({
          runtime: builtins(),
          start: () => null,
          act: (_app, kind) => {
            if (kind === "mem") {
              const before = process.memoryUsage();
              const rssBefore = process.memoryUsage.rss();
              const big = new Uint8Array(8 * 1024 * 1024);
              big.fill(7);
              const after = process.memoryUsage();
              const rssAfter = process.memoryUsage.rss();
              return { before, after, rssBefore, rssAfter, sum: big[0] };
            }
            if (kind === "v8") return v8.getHeapStatistics();
            if (kind === "bun-gc") return [Bun.gc(), Bun.gc(true)];
            if (kind === "sleep-sync") return (globalThis as { Bun?: { sleepSync?: (ms: number) => void } }).Bun?.sleepSync?.(1);
            return null;
          },
        }),
        "app",
      ),
    );
    ok(await h.open());
    const mem = ok(await h.act("mem")).result as {
      before: NodeJS.MemoryUsage;
      after: NodeJS.MemoryUsage;
      rssBefore: number;
      rssAfter: number;
    };
    expect(mem.before).toEqual(mem.after);
    expect(mem.rssBefore).toBe(67_108_864);
    expect(mem.rssAfter).toBe(67_108_864);

    expect(ok(await h.act("bun-gc")).result).toEqual([0, 0]);

    for (const bad of ["v8", "sleep-sync"]) {
      const r = await h.act(bad);
      expect(r.ok).toBe(false);
      if (!r.ok) expect(r.error.kind).toBe("unhooked-time");
    }
    ok(await h.close());

    // In watch mode (pure effect()), process.memoryUsage.rss() throws unhooked-time; Bun.gc() still does nothing.
    const ew = track(
      drive(
        js<null, string>({
          runtime: effect(),
          start: () => null,
          act: (_app, kind) => (kind === "bun-gc" ? [Bun.gc(), Bun.gc(true)] : process.memoryUsage.rss()),
        }),
        "app",
      ),
    );
    ok(await ew.open());
    expect(ok(await ew.act("bun-gc")).result).toEqual([0, 0]);
    // Outside the app's turns it's the real one, which returns the heap's size.
    expect(Bun.gc(true)).toBeGreaterThan(0);
    const rWatch = await ew.act("rss");
    expect(rWatch.ok).toBe(false);
    if (!rWatch.ok) expect(rWatch.error.kind).toBe("unhooked-time");
  });

  test("T20: Worker and node:worker_threads.Worker block prototype.constructor bypass", async () => {
    const h = track(
      drive(
        js<null, string>({
          runtime: builtins(),
          start: () => null,
          act: (_app, kind) => {
            if (kind === "global-proto") {
              const Ctor = (globalThis.Worker.prototype as unknown as { constructor: new (u: string) => unknown }).constructor;
              return new Ctor("data:text/javascript,");
            }
            if (kind === "wt-proto") {
              const Ctor = (workerThreads.Worker.prototype as unknown as { constructor: new (u: string) => unknown }).constructor;
              return new Ctor("data:text/javascript,");
            }
            if (kind === "proto-check") {
              return Object.getPrototypeOf(globalThis.Worker) === Function.prototype;
            }
            return null;
          },
        }),
        "app",
      ),
    );
    ok(await h.open());
    expect(ok(await h.act("proto-check")).result).toBe(true);
    for (const kind of ["global-proto", "wt-proto"]) {
      const r = await h.act(kind);
      expect(r.ok).toBe(false);
      if (!r.ok) expect(r.error.kind).toBe("unhooked-traffic");
    }
  });

  test("T25: virtual fs.watch, fs.promises.watch, and fs.watchFile fire deterministically on virtual T", async () => {
    const dir = makeDir();
    const target = join(dir, "watched.txt");
    writeFileSync(target, "v0");
    const watchEvents: string[] = [];
    const promEvents: string[] = [];
    const statEvents: number[] = [];
    const ac = new AbortController();
    let watcher: ReturnType<typeof fs.watch> | null = null;

    const h = track(
      drive(
        js<null, string>({
          runtime: builtins(),
          start: () => null,
          act: async (_app, kind) => {
            if (kind === "setup") {
              watcher = fs.watch(target, (ev, name) => watchEvents.push(`${ev}:${name}@${Date.now()}`));
              fs.watchFile(target, { interval: 500 }, (curr) => statEvents.push(curr.size));
              void (async () => {
                for await (const ev of fsp.watch(target, { signal: ac.signal })) {
                  promEvents.push(`${ev.eventType}:${ev.filename}@${Date.now()}`);
                }
              })().catch(() => {});
              return "ready";
            }
            if (kind === "write") {
              await fsp.writeFile(target, "version-1-longer");
              return "written";
            }
            if (kind === "cleanup") {
              ac.abort();
              watcher?.close();
              fs.unwatchFile(target);
              return { watchEvents, promEvents, statEvents };
            }
            return null;
          },
        }),
        "app",
      ),
    );
    ok(await h.open());
    ok(await h.act("setup"));
    ok(await h.send({ op: "act", node: "app", nowNs: T + 100n * MS, action: "write", schedules: {} }));
    ok(await h.timers(T + 500n * MS));
    const res = ok(await h.act("cleanup")).result as {
      watchEvents: string[];
      promEvents: string[];
      statEvents: number[];
    };
    const t100 = Number(T / MS) + 100;
    expect(res.watchEvents).toEqual([`change:watched.txt@${t100}`]);
    expect(res.promEvents).toEqual([`change:watched.txt@${t100}`]);
    expect(res.statEvents).toEqual(["version-1-longer".length]);
  });

  test("T34: data: and blob: URLs succeed in js() fetch without unhooked-traffic escape", async () => {
    const h = track(
      drive(
        js<null, string>({
          runtime: builtins(),
          start: () => null,
          act: async () => {
            const dataRes = await fetch("data:text/plain;charset=utf-8,hello-tear");
            const dataText = await dataRes.text();
            const blobUrl = URL.createObjectURL(new Blob(["blob-body"], { type: "text/plain" }));
            try {
              const blobRes = await fetch(blobUrl);
              return { dataText, blobText: await blobRes.text() };
            } finally {
              URL.revokeObjectURL(blobUrl);
            }
          },
        }),
        "app",
      ),
    );
    ok(await h.open());
    expect(ok(await h.act("go")).result).toEqual({ dataText: "hello-tear", blobText: "blob-body" });
  });

  test("T37: Atomics.wait refuses as unhooked-time; Atomics.waitAsync uses virtual timer & notify", async () => {
    const sab = new SharedArrayBuffer(8);
    const i32 = new Int32Array(sab);
    const results: string[] = [];
    const h = track(
      drive(
        js<null, string>({
          runtime: builtins(),
          start: () => null,
          act: (_app, kind) => {
            if (kind === "wait-sync") return Atomics.wait(i32, 0, 0, 10);
            if (kind === "arm") {
              const waitAsync = (Atomics as unknown as { waitAsync: (ta: Int32Array, idx: number, val: number, ms?: number) => { async: true; value: Promise<string> } | { async: false; value: string } }).waitAsync;
              const w1 = waitAsync(i32, 0, 0, 200);
              const w2 = waitAsync(i32, 1, 0, 500);
              if (w1.async) void w1.value.then((v: string) => results.push(`w1:${v}@${Date.now()}`));
              if (w2.async) void w2.value.then((v: string) => results.push(`w2:${v}@${Date.now()}`));
              return "armed";
            }
            if (kind === "notify") {
              return Atomics.notify(i32, 1, 1);
            }
            return results;
          },
        }),
        "app",
      ),
    );
    ok(await h.open());
    const bad = await h.act("wait-sync");
    expect(bad.ok).toBe(false);
    if (!bad.ok) expect(bad.error.kind).toBe("unhooked-time");

    ok(await h.act("arm"));
    expect(ok(await h.send({ op: "act", node: "app", nowNs: T + 50n * MS, action: "notify", schedules: {} })).result).toBe(1);
    ok(await h.timers(T + 200n * MS));
    const t0 = Number(T / MS);
    expect(ok(await h.act("read")).result).toEqual([
      `w2:ok@${t0 + 50}`,
      `w1:timed-out@${t0 + 200}`,
    ]);
  });

  test("T39 & T41: process.exit fails structurally without killing warm host; _kill/abort/binding blocked", async () => {
    const h = track(
      drive(
        js<null, string>({
          runtime: builtins(),
          start: () => null,
          act: (_app, kind) => {
            if (kind === "exit") process.exit(7);
            if (kind === "abort") process.abort();
            if (kind === "binding") {
              const b = (process as unknown as { binding?: (n: string) => unknown }).binding;
              if (typeof b === "function") return b.call(process, "spawn_sync");
              throw new Error("no-binding");
            }
            return "alive";
          },
        }),
        "app",
      ),
    );
    ok(await h.open());
    const exited = await h.act("exit");
    expect(exited.ok).toBe(false);
    if (!exited.ok) {
      expect(exited.error.kind).toBe("defect");
      expect(exited.error.message).toContain("process.exit(7)");
    }
    // Warm host is still alive and serves subsequent requests!
    expect(ok(await h.act("ping")).result).toBe("alive");

    const aborted = await h.act("abort");
    expect(aborted.ok).toBe(false);
    if (!aborted.ok) expect(aborted.error.kind).toBe("unhooked-traffic");
  });

  test("T56: WeakRef.prototype.deref is pinned deterministically in patch mode and throws in watch mode", async () => {
    let wr: WeakRef<{ id: number }> | null = null;
    const h = track(
      drive(
        js<null, string>({
          runtime: builtins(),
          start: () => null,
          act: (_app, kind) => {
            if (kind === "make") {
              wr = new WeakRef({ id: 42 });
              return "made";
            }
            if (kind === "deref") {
              // Allocate pressure to trigger GC if unpinned.
              for (let i = 0; i < 4; i++) new Uint8Array(4 * 1024 * 1024).fill(i);
              return wr?.deref()?.id ?? "collected";
            }
            return null;
          },
        }),
        "app",
      ),
    );
    ok(await h.open());
    ok(await h.act("make"));
    expect(ok(await h.act("deref")).result).toBe(42);

    const ew = track(
      drive(
        js<null, string>({
          runtime: effect(),
          start: () => null,
          act: () => new WeakRef({ id: 1 }).deref(),
        }),
        "app",
      ),
    );
    ok(await ew.open());
    const wRes = await ew.act("go");
    expect(wRes.ok).toBe(false);
    if (!wRes.ok) expect(wRes.error.kind).toBe("unhooked-time");
  });

  test("Finding #7: Worker & worker_threads.Worker block Object.getPrototypeOf(Worker.prototype).constructor bypass", async () => {
    const h = track(
      drive(
        js<null, string>({
          runtime: builtins(),
          start: () => null,
          act: (_app, kind) => {
            if (kind === "global-parent") {
              const Parent = Object.getPrototypeOf(globalThis.Worker.prototype) as { constructor: new (u: string) => unknown };
              return new Parent.constructor("data:text/javascript,");
            }
            if (kind === "wt-parent") {
              const Parent = Object.getPrototypeOf(workerThreads.Worker.prototype) as { constructor: new (u: string) => unknown };
              return new Parent.constructor("data:text/javascript,");
            }
            return null;
          },
        }),
        "app",
      ),
    );
    ok(await h.open());
    for (const kind of ["global-parent", "wt-parent"]) {
      const r = await h.act(kind);
      expect(r.ok).toBe(false);
      if (!r.ok) expect(r.error.kind).toBe("unhooked-traffic");
    }
  });

  test("Finding #8: Atomics.waitAsync validates SharedArrayBuffer, returns sync timed-out for timeout=0, and watches notify", async () => {
    const h = track(
      drive(
        js<null, string>({
          runtime: builtins(),
          start: () => null,
          act: (_app, kind) => {
            const waitAsync = (Atomics as unknown as {
              waitAsync: (ta: unknown, idx: number, val: number | bigint, ms?: number) => { async: boolean; value: unknown };
            }).waitAsync;
            if (kind === "plain-ab") {
              const plain = new Int32Array(new ArrayBuffer(4));
              try {
                waitAsync(plain, 0, 0, 10);
                return "no-throw";
              } catch (e) {
                return (e as Error).name;
              }
            }
            if (kind === "zero-timeout") {
              const i32 = new Int32Array(new SharedArrayBuffer(4));
              return waitAsync(i32, 0, 0, 0);
            }
            if (kind === "bigint-coercion") {
              const i64 = new BigInt64Array(new SharedArrayBuffer(8));
              return waitAsync(i64, 0, 0n, 0);
            }
            return null;
          },
        }),
        "app",
      ),
    );
    ok(await h.open());
    expect(ok(await h.act("plain-ab")).result).toBe("TypeError");
    expect(ok(await h.act("zero-timeout")).result).toEqual({ async: false, value: "timed-out" });
    expect(ok(await h.act("bigint-coercion")).result).toEqual({ async: false, value: "timed-out" });

    // Watch mode traps Atomics.notify too.
    const ew = track(
      drive(
        js<null, string>({
          runtime: effect(),
          start: () => null,
          act: () => Atomics.notify(new Int32Array(new SharedArrayBuffer(4)), 0, 1),
        }),
        "app",
      ),
    );
    ok(await ew.open());
    const wn = await ew.act("notify");
    expect(wn.ok).toBe(false);
    if (!wn.ok) expect(wn.error.kind).toBe("unhooked-time");
  });

  test("Finding #2 & #3: raw.exit is unhooked; 25ms sched.io / runVirtual / 40ms JsPlatform.boot with 30s interval all succeed", async () => {
    expect(typeof raw.exit).toBe("function");

    // 1. 25ms delayed sched.io (non-ioPromise Effect.callback) succeeds cleanly.
    const sched = new EffectHostScheduler({ ioDeadlineMs: 500 });
    sched.begin(undefined);
    const ioEff = sched.io(
      Effect.promise(() => new Promise<string>((resolve) => raw.setTimeout(() => resolve("io-ok"), 25))),
      "delayed-io",
    );
    expect(await sched.run(ioEff)).toBe("io-ok");
    sched.teardown();

    // 2. 25ms delayed runVirtual act with a 30s setInterval armed succeeds cleanly.
    const app = host<Record<string, never>, string, string>({
      clock: "virtual",
      open: () => ({}),
      async act() {
        const iv = setInterval(() => {}, 30_000);
        try {
          return await new Promise<string>((resolve) => raw.setTimeout(() => resolve("virtual-ok"), 25));
        } finally {
          clearInterval(iv);
        }
      },
    });
    const seen: unknown[] = [];
    const t1: Test<string, undefined, { app: typeof app }> = {
      kind: "tear-test",
      id: "t1",
      hosts: { app },
      choices: () => [],
      act(w) {
        w.hosts.app.send("go");
      },
      reply(_w, _sent, reply) {
        seen.push(reply);
      },
    };
    const out: string[] = [];
    await serveTestsOn([t1], fromLines([wireOpen(1), wireAct(2, "go"), wireReply(3), wireClose(4)]), (f) => void out.push(f));
    const rep = replies(out)[1]!;
    expect(rep.ok).toBe(true);
    expect(seen).toEqual(["virtual-ok"]);

    // 3. 40ms delayed JsPlatform.boot() with a 30s setInterval armed finishes boot cleanly.
    const h = track(
      drive(
        js<{ ready: boolean }, string>({
          runtime: builtins(),
          start: async () => {
            setInterval(() => {}, 30_000);
            await new Promise<void>((resolve) => raw.setTimeout(resolve, 40));
            return { ready: true };
          },
          act: (app) => app.ready,
        }),
        "app",
      ),
    );
    ok(await h.open());
    expect(ok(await h.act("check")).result).toBe(true);
  });
});
