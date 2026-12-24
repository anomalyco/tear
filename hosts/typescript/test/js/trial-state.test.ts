/** A warm `js()` host starts every trial from the same globals, `process.env` and `process` listeners. */
import { describe, expect, test } from "bun:test";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { MS, T, URLS, ok, spawnHost, spawnNodeHost } from "./helpers.ts";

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
        const seen = ok(await h.send({ op: "settle", node, nowNs: T + 2000n * MS })).result;
        ok(await h.send({ op: "close" }));
        return seen;
      };
      return { ...h, trial };
    };
    const first = { rows: 1, term: 1, mode: "host", hostGlobal: "host", hostListeners: 1, fetch: "function", dbNow: "object" };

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
