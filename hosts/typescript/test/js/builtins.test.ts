import { afterEach, describe, expect, test } from "bun:test";
import { AsyncLocalStorage } from "node:async_hooks";
import { js } from "../../src/js/index.ts";
import { builtins } from "../../src/builtins/index.ts";
import { DbGates } from "../../src/db/gates.ts";
import { raw } from "../../src/system/index.ts";
import { MS, T, drive, failed, ok } from "./helpers.ts";

type Probe = { kind: string; [k: string]: unknown };

/** A host whose actions run snippets of app code under the patched globals. */
function probe() {
  const log: unknown[] = [];
  const host = js<{ log: unknown[] }, Probe>({
    runtime: builtins(),
    start: () => ({ log }),
    act: async (app, a) => {
      switch (a.kind) {
        case "clock":
          return {
            dateNow: Date.now(),
            newDate: new Date().getTime(),
            dateString: typeof Date(),
            perf: performance.now(),
            timeOrigin: performance.timeOrigin,
            hr: process.hrtime(),
            hrBig: String(process.hrtime.bigint()),
            nanos: Bun.nanoseconds(),
            parsed: new Date("2020-01-01T00:00:00Z").getTime(),
            isDate: new Date() instanceof Date,
          };
        case "timers": {
          setTimeout(() => app.log.push(["timeout-10", Date.now()]), 10);
          setTimeout(() => app.log.push(["timeout-0", Date.now()]), 0);
          setImmediate(() => app.log.push(["immediate", Date.now()]));
          const t = setTimeout(() => app.log.push(["cleared"]), 5);
          clearTimeout(t);
          let n = 0;
          const iv = setInterval(() => {
            app.log.push(["interval", Date.now()]);
            if (++n === 2) clearInterval(iv);
          }, 20);
          const ch = new MessageChannel();
          ch.port2.addEventListener("message", (ev) => app.log.push(["message", (ev as MessageEvent).data]));
          ch.port1.postMessage("hi");
          await Promise.resolve();
          return "armed";
        }
        case "sleep": {
          await Bun.sleep(30);
          return Date.now();
        }
        case "zero": {
          // Zero-delay work chains finish within the turn.
          let hops = 0;
          await new Promise<void>((resolve) => {
            const hop = () => (++hops === 5 ? resolve() : setTimeout(hop, 0));
            setTimeout(hop, 0);
          });
          await new Promise<void>((resolve) => setImmediate(resolve));
          return hops;
        }
        case "abort-timeout": {
          const signal = AbortSignal.timeout(50);
          signal.addEventListener("abort", () => app.log.push(["aborted", (signal.reason as DOMException).name, Date.now()]));
          return signal.aborted;
        }
        case "random": {
          const { randomBytes, randomUUID, randomInt, randomFillSync } = await import("node:crypto");
          const filled = await new Promise<number[]>((resolve) => {
            import("node:crypto").then(({ randomFill }) => randomFill(new Uint8Array(4), (_e, b) => resolve([...b])));
          });
          return {
            math: [Math.random(), Math.random()],
            getRandomValues: [...crypto.getRandomValues(new Uint8Array(6))],
            uuid: crypto.randomUUID(),
            nodeUuid: randomUUID(),
            bytes: randomBytes(5).toString("hex"),
            int: randomInt(10, 20),
            fillSync: [...randomFillSync(new Uint8Array(3))],
            filled,
            v7: Bun.randomUUIDv7(),
          };
        }
        case "log":
          return app.log.splice(0);
        case "throw-later":
          setTimeout(() => {
            throw new Error("boom in a timer");
          }, 0);
          return "ok";
      }
      return null;
    },
    observe: (app) => ({ logged: app.log.length }),
  });
  return drive(host, "solo");
}

let current: ReturnType<typeof probe> | null = null;
afterEach(async () => {
  await current?.close();
  current = null;
});
const start = () => (current = probe());

describe("builtins(): the virtual clock", () => {
  test("Date, performance, hrtime and Bun.nanoseconds read tear's T", async () => {
    const h = start();
    ok(await h.open());
    const r = ok(await h.act({ kind: "clock" })).result as Record<string, unknown>;
    const ms = Number(T / MS);
    expect(r).toEqual({
      dateNow: ms,
      newDate: ms,
      dateString: "string",
      perf: 0,
      timeOrigin: ms,
      hr: [0, 0],
      hrBig: "0",
      nanos: 0,
      parsed: Date.UTC(2020, 0, 1),
      isDate: true,
    });
    ok(await h.timers(T + 1500n * MS));
    const later = ok(await h.act({ kind: "clock" })).result as Record<string, unknown>;
    expect(later).toMatchObject({ dateNow: ms + 1500, perf: 1500, hr: [1, 500_000_000], hrBig: "1500000000", nanos: 1_500_000_000, timeOrigin: ms });
  });

  test("timers queue on the virtual clock: zero-delay ones fire in-turn, the rest are nextTimerNs", async () => {
    const h = start();
    ok(await h.open());
    const armed = ok(await h.act({ kind: "timers" }));
    expect(armed.result).toBe("armed");
    expect(armed.nextTimerNs).toBe(T + 10n * MS);
    const ms = Number(T / MS);
    expect(ok(await h.act({ kind: "log" })).result).toEqual([
      ["timeout-0", ms],
      ["immediate", ms],
      ["message", "hi"],
    ]);
    const at10 = ok(await h.timers(T + 10n * MS));
    expect(at10.nextTimerNs).toBe(T + 20n * MS);
    // A clock move past several timers fires them all, each reading its own due time.
    const at45 = ok(await h.timers(T + 45n * MS));
    expect(at45.nextTimerNs).toBeNull();
    expect(ok(await h.act({ kind: "log" })).result).toEqual([
      ["timeout-10", ms + 10],
      ["interval", ms + 20],
      ["interval", ms + 40],
    ]);
  });

  test("Bun.sleep resolves on the virtual clock; the act goes pending until then", async () => {
    const h = start();
    ok(await h.open());
    const wallBefore = raw.performanceNow();
    const slept = ok(await h.act({ kind: "sleep" }));
    expect("pending" in slept && slept.pending).toBe(true);
    expect(slept.nextTimerNs).toBe(T + 30n * MS);
    const woke = ok(await h.timers(T + 30n * MS));
    expect(woke.done).toEqual([{ id: 2, result: Number(T / MS) + 30 }]);
    // No real 30 ms wait happened.
    expect(raw.performanceNow() - wallBefore).toBeLessThan(25);
  });

  test("chains of zero-delay timers and setImmediate drain within one turn", async () => {
    const h = start();
    ok(await h.open());
    const r = ok(await h.act({ kind: "zero" }));
    expect(r.result).toBe(5);
    expect(r.nextTimerNs).toBeNull();
  });

  test("AbortSignal.timeout aborts at its virtual due time", async () => {
    const h = start();
    ok(await h.open());
    const r = ok(await h.act({ kind: "abort-timeout" }));
    expect(r.result).toBe(false);
    expect(r.nextTimerNs).toBe(T + 50n * MS);
    ok(await h.timers(T + 50n * MS));
    expect(ok(await h.act({ kind: "log" })).result).toEqual([["aborted", "TimeoutError", Number(T / MS) + 50]]);
  });

  for (const from of ["global", "node:timers"]) {
    test(`${from} setTimeout, setInterval and setImmediate callbacks run in the async context they were set in`, async () => {
      const store = new AsyncLocalStorage<string>();
      const seen: Record<string, unknown[]> = { timeout: [], refreshed: [], interval: [], immediate: [], nextTick: [] };
      const h = (current = drive(
        js<null, string>({
          runtime: builtins(),
          start: () => null,
          act: () => {
            // Looked up now: Bun froze an import of `node:timers` before tear wrapped it.
            const timers = from === "global" ? globalThis : process.getBuiltinModule("node:timers");
            store.run("set", () => {
              const t = timers.setTimeout(function (this: unknown, arg: string) {
                seen["timeout"]!.push(store.getStore(), arg, this === t);
                process.nextTick(() => seen["nextTick"]!.push(store.getStore()));
              }, 5, "arg");
              const i = timers.setInterval(() => {
                seen["interval"]!.push(store.getStore());
                // Changes this tick's context only.
                store.enterWith("left behind");
                if (seen["interval"]!.length === 2) timers.clearInterval(i);
              }, 5);
              timers.setImmediate(() => seen["immediate"]!.push(store.getStore()));
            });
            const r = store.run("set", () => timers.setTimeout(() => seen["refreshed"]!.push(store.getStore()), 5));
            store.run("refresh", () => r.refresh());
            timers.setTimeout(() => (seen["none"] = [store.getStore()]), 5);
          },
        }),
        "app",
      ));
      ok(await h.open());
      ok(await h.act("arm"));
      ok(await h.timers(T + 5n * MS));
      ok(await h.timers(T + 10n * MS));
      expect(seen).toEqual({
        timeout: ["set", "arg", true],
        refreshed: ["set"],
        interval: ["set", "set"],
        immediate: ["set"],
        nextTick: ["set"],
        none: [undefined],
      });
    });
  }

  test("a timer set inside gates.task() keeps the app's stores but not the task, so saved decisions still replay", async () => {
    const store = new AsyncLocalStorage<string>();
    const gates = new DbGates({ pollMs: 1, ioDeadlineMs: 1_000, deadlockGraceMs: 30 });
    // Labels as recorded from a timer: naming the task in them would miss this deviation.
    gates.begin({ replay: [{ at: 0, pick: 1, among: ["c1: BEGIN", "c2: BEGIN", "gate:ready"], nth: 1 }] });
    const probe = { snapshot: async () => ({ waiting: new Set<string>(), edges: [] }), interrupt: async () => {}, close: () => {} };
    const conns = ["1", "2"].map((id) => gates.connection({ serverId: () => id, probe }));
    const seen: unknown[] = [];
    const h = (current = drive(
      js<null, string>({
        runtime: builtins(),
        start: () => null,
        act: () =>
          store.run("app", () =>
            gates.task("txn", () => {
              setTimeout(() => {
                seen.push(store.getStore());
                for (const conn of conns) {
                  const handle = conn.submit({ sql: "BEGIN", gated: true, send: () => queueMicrotask(() => handle.done()), fail: () => {} });
                }
                void gates.reached("ready");
              }, 5);
            }),
          ),
      }),
      "app",
    ));
    ok(await h.open());
    ok(await h.act("arm"));
    ok(await h.timers(T + 5n * MS));
    await gates.settle();
    const events = gates.takeEvents();
    gates.teardown();
    expect(seen).toEqual(["app"]);
    expect(events.filter((e) => e.name === "db.release").map((e) => e.data.label)).toEqual(["c2: BEGIN", "gate:ready", "c1: BEGIN"]);
    expect(events.find((e) => e.name === "db.gate")?.data.conn).toBe("gate:ready");
  });

  test("a timer callback that throws fails the request as a defect", async () => {
    const h = start();
    ok(await h.open());
    const r = await h.act({ kind: "throw-later" });
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.error).toEqual({ kind: "defect", message: "boom in a timer", stack: expect.stringContaining("at ") });
  });

  test("close restores every global", async () => {
    const before = { Date, setTimeout, random: Math.random, now: performance.now, uuid: crypto.randomUUID, sleep: Bun.sleep };
    const h = start();
    ok(await h.open());
    expect(Date).not.toBe(before.Date);
    ok(await h.close());
    current = null;
    expect({ Date, setTimeout, random: Math.random, now: performance.now, uuid: crypto.randomUUID, sleep: Bun.sleep }).toEqual(before);
    expect(Math.abs(Date.now() - raw.dateNow())).toBeLessThan(1000);
  });
});

describe("builtins(): MessageChannel", () => {
  let current: ReturnType<typeof drive> | null = null;
  afterEach(async () => {
    await current?.close();
    current = null;
  });

  /** Runs `body` as one action of a node, with a fresh channel and a log of what `port2` heard. */
  const inNode = async (body: (c: MessageChannel, got: unknown[], turn: () => Promise<void>) => unknown) => {
    const h = (current = drive(
      js<null, null>({
        runtime: builtins(),
        start: () => null,
        act: async () => {
          const got: unknown[] = [];
          await body(new MessageChannel(), got, () => new Promise((r) => setTimeout(r, 0)));
          return got;
        },
      }),
      "app",
    ));
    ok(await h.open());
    return h.act(null);
  };

  test("messages posted before the port has a listener wait for one, in order", async () => {
    const starts: Record<string, (port: MessagePort, hear: (e: Event) => void) => void> = {
      onmessage: (port, hear) => (port.onmessage = hear),
      addEventListener: (port, hear) => port.addEventListener("message", hear),
      "addEventListener and start()": (port, hear) => {
        port.addEventListener("message", hear);
        port.start();
      },
    };
    for (const [name, listen] of Object.entries(starts)) {
      const r = await inNode(async ({ port1, port2 }, got, turn) => {
        port1.postMessage(1);
        port1.postMessage(2);
        port1.close();
        await turn();
        listen(port2, (e) => got.push((e as MessageEvent).data));
        got.push("listening");
        await turn();
      });
      expect(ok(r).result, name).toEqual(["listening", 1, 2]);
      await current!.close();
    }
  });

  test("a message keeps the place it was posted at when its listener comes later in the turn", async () => {
    const r = await inNode(async ({ port1, port2 }, got, turn) => {
      port1.postMessage(1);
      setImmediate(() => got.push("immediate"));
      port2.onmessage = (e) => got.push(e.data);
      await turn();
    });
    expect(ok(r).result).toEqual([1, "immediate"]);
  });

  test("a port whose listener went away queues again, a message on its way included", async () => {
    const r = await inNode(async ({ port1, port2 }, got, turn) => {
      port2.addEventListener("message", (e) => got.push(["once", e.data]), { once: true });
      port1.postMessage(1);
      port1.postMessage(2);
      await turn();
      port2.onmessage = (e) => got.push(["a", e.data]);
      await turn();
      port1.postMessage(3);
      port2.onmessage = null;
      port1.postMessage(4);
      await turn();
      port2.onmessage = (e) => got.push(["b", e.data]);
      await turn();
    });
    expect(ok(r).result).toEqual([["once", 1], ["a", 2], ["b", 3], ["b", 4]]);
  });

  test("a closed port drops its queue, and a message nobody listens for leaves the node quiet", async () => {
    const r = await inNode(async ({ port1, port2 }, got, turn) => {
      new MessageChannel().port1.postMessage("unheard");
      port1.postMessage(1);
      port2.close();
      port2.onmessage = (e) => got.push(e.data);
      await turn();
    });
    expect(ok(r).result).toEqual([]);
    expect(ok(r).nextTimerNs).toBeNull();
  });

  test("a transfer list, as an array or in options, detaches the sender's buffer, even on a closed port", async () => {
    const r = await inNode(async ({ port1, port2 }, got, turn) => {
      port2.onmessage = (e) => got.push(["heard", e.data.byteLength]);
      const [copied, array, options, late] = [1, 2, 3, 4].map((n) => new ArrayBuffer(n)) as [ArrayBuffer, ArrayBuffer, ArrayBuffer, ArrayBuffer];
      port1.postMessage(copied);
      port1.postMessage(array, [array]);
      port1.postMessage(options, { transfer: [options] });
      // Ignored, as in both engines.
      port1.postMessage(copied, (() => {}) as unknown as ArrayBuffer[]);
      await turn();
      port1.close();
      port1.postMessage(late, [late]);
      got.push([copied, array, options, late].map((b) => b.byteLength));
    });
    expect(ok(r).result).toEqual([["heard", 1], ["heard", 2], ["heard", 3], ["heard", 1], [1, 0, 0, 0]]);
  });

  test("transferring a port fails the node, even when the app catches the error", async () => {
    for (const options of [(p: MessagePort) => [p], (p: MessagePort) => ({ transfer: new Set([p]) as unknown as MessagePort[] })]) {
      const r = failed(
        await inNode(({ port1 }) => {
          try {
            port1.postMessage(null, options(new MessageChannel().port1) as MessagePort[]);
          } catch {}
        }),
      );
      expect(r.error.kind).toBe("unhooked-traffic");
      expect(r.error.message).toContain("MessagePort.postMessage() to a transferred MessagePort");
      await current!.close();
    }
  });
});

describe("builtins(): seeded randomness", () => {
  test("every source draws from the node's stream: same seed, same values; another seed differs", async () => {
    const h = start();
    ok(await h.open({ seed: 42n }));
    const a = ok(await h.act({ kind: "random" })).result as Record<string, unknown>;
    ok(await h.open({ seed: 42n }));
    const b = ok(await h.act({ kind: "random" })).result as Record<string, unknown>;
    ok(await h.open({ seed: 43n }));
    const c = ok(await h.act({ kind: "random" })).result as Record<string, unknown>;
    expect(b).toEqual(a);
    expect(c.uuid).not.toBe(a.uuid);
    expect(c.math).not.toEqual(a.math);
    expect(a.uuid).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
    expect(a.nodeUuid).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-4/);
    expect(a.int as number).toBeGreaterThanOrEqual(10);
    expect(a.int as number).toBeLessThan(20);
    // UUIDv7 carries tear's T as its timestamp.
    expect((a.v7 as string).replace(/-/g, "").slice(0, 12)).toBe(Number(T / MS).toString(16).padStart(12, "0"));
    expect((a.v7 as string)[14]).toBe("7");
  });
});
