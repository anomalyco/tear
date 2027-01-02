/** A warm `js()` host starts every trial from the same globals, `process.env` and `process` listeners. */
import { describe, expect, test } from "bun:test";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { js } from "../../src/js/index.ts";
import { MS, T, URLS, drive, failed, ok, spawnHost, spawnNodeHost } from "./helpers.ts";

const HOST = join(import.meta.dir, "fixtures", "trial-state", "host.ts");

for (const [engine, spawn] of [["Bun", spawnHost], ["Node", spawnNodeHost]] as const) {
  describe(`trial state on ${engine}`, () => {
    const start = (mode: string) => {
      const h = spawn(HOST, [mode]);
      const dataDir = mkdtempSync(join(tmpdir(), "tear-trial-state-"));
      const node = "solo";
      const trial = async () => {
        ok(await h.send({ op: "open", seed: 1n, nowNs: T, nodes: [node], urls: URLS, dataDir, bug: null, restart: false }));
        // Past the slow hook's timer.
        ok(await h.send({ op: "turn", node, nowNs: T + 2000n * MS, timers: true, schedules: {} }));
        let seen: unknown;
        do seen = ok(await h.send({ op: "settle", node, nowNs: T + 2000n * MS })).result;
        while (seen === null);
        ok(await h.send({ op: "close" }));
        return seen;
      };
      return { ...h, trial };
    };
    const first = { rows: 1, term: 1, mode: "host", hostGlobal: "host", hostListeners: 1, onceListeners: 1, tearListeners: 1, reusedListeners: 1, fetch: "function", dbNow: "object" };

    test("what the app adds, changes or removes doesn't reach the next trial", async () => {
      const h = start("restore");
      expect([await h.trial(), await h.trial(), await h.trial()]).toEqual([first, first, first]);
      expect(await h.exit()).toBe(0);
    });

    test("what a slow preload hook sets stays, and it still sees the env option", async () => {
      const h = start("hook");
      const seen = { ...first, hook: "yes" };
      expect([await h.trial(), await h.trial()]).toEqual([seen, seen]);
      expect(await h.exit()).toBe(0);
    });

    test("keepModules keeps the app's state", async () => {
      const h = start("keep");
      await h.trial();
      // `dbNow` is read in each trial; the rest was captured by the module's only evaluation.
      expect(await h.trial()).toEqual(first);
      expect(await h.exit()).toBe(0);
    });
  });
}

/** A host in this process whose `start` sets `globalThis[key]`, and then throws if `error` is given. */
function inProcess(key: string, error?: string) {
  const start = () => {
    Object.assign(globalThis, { [key]: true });
    if (error !== undefined) throw new Error(error);
  };
  return drive(js({ start, observe: () => null }), key);
}

test("a trial that fails to open leaves nothing behind", async () => {
  const h = inProcess("failedOpen", "boom");
  expect(failed(await h.open()).error.message).toContain("boom");
  expect("failedOpen" in globalThis).toBe(false);
});

test("hosts with trials open at once are restored when the last one closes", async () => {
  const listeners = process.listeners("unhandledRejection");
  const [a, b] = [inProcess("hostA"), inProcess("hostB")];
  ok(await a.open());
  ok(await b.open());
  ok(await a.close());
  expect("hostB" in globalThis).toBe(true);
  ok(await b.close());
  expect(["hostA" in globalThis, "hostB" in globalThis]).toEqual([false, false]);
  // tear removed its own listener for host A before host B's close.
  expect(process.listeners("unhandledRejection")).toEqual(listeners);
});

test("a once listener the app removed, or that fired, comes back as once", async () => {
  let calls = 0;
  const count = () => void calls++;
  process.once("fired-event", count);
  process.once("removed-event", count);
  const start = () => {
    process.emit("fired-event" as never);
    process.removeAllListeners("removed-event");
  };
  const h = drive(js({ start, observe: () => null }), "solo");
  ok(await h.open());
  ok(await h.close());
  calls = 0;
  for (const event of ["fired-event", "removed-event"]) for (let i = 0; i < 2; i++) process.emit(event as never);
  expect(calls).toBe(2);
});

test("a global of tear's own that changed during a trial is left as it is", async () => {
  const key = Symbol.for("@tear/trial-state-test");
  const g = globalThis as unknown as Record<symbol, string>;
  g[key] = "before";
  const h = drive(js({ start: () => void (g[key] = "changed"), observe: () => null }), "solo");
  ok(await h.open());
  ok(await h.close());
  expect(g[key]).toBe("changed");
  delete g[key];
});
