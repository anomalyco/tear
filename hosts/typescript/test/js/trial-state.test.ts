/**
 * A warm `js()` host restores what a trial changed in the process (`globalThis`, `process.env`,
 * `process`'s listeners) when it closes, on both Bun and Node.
 */
import { afterAll, describe, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { MS, T, URLS, failed, ok, spawnHost, spawnNodeHost } from "./helpers.ts";

const FIX = join(import.meta.dir, "fixtures", "trial-state");
const scratch = mkdtempSync(join(tmpdir(), "tear-trial-state-"));
let reports = 0;
afterAll(() => rmSync(scratch, { recursive: true, force: true }));

const reportPath = () => join(scratch, `report-${++reports}.json`);
type Engine = "bun" | "node";

function spawn(engine: Engine, file: string, args: string[]) {
  return engine === "bun" ? spawnHost(file, args) : spawnNodeHost(file, args);
}

function client(engine: Engine, mode: string, reportFile: string) {
  const h = spawn(engine, join(FIX, "host.ts"), [mode, reportFile]);
  const dataDir = mkdtempSync(join(scratch, "data-"));
  let now = T;
  let seq = 0n;
  return {
    ...h,
    open: () => h.send({ op: "open", seed: 1n, nowNs: now, nodes: ["solo"], urls: URLS, dataDir, bug: null, restart: false }),
    act: (action: unknown) => h.send({ op: "act", node: "solo", nowNs: now, action, schedules: {} }),
    deliver: (m: object) => h.send({ op: "turn", node: "solo", nowNs: now, deliver: { ...m, seq: ++seq } as never, schedules: {} }),
    observe: () => h.send({ op: "settle", node: "solo", nowNs: now }),
    timers: (nowNs: bigint) => {
      now = nowNs;
      return h.send({ op: "turn", node: "solo", nowNs, timers: true, schedules: {} });
    },
    close: () => h.send({ op: "close" }),
    report: () => JSON.parse(readFileSync(reportFile, "utf8")) as Record<string, unknown>,
  };
}

for (const engine of ["bun", "node"] as const) {
  describe(`trial process state (${engine})`, () => {
    test("globalThis.db ??=, env changes and an added listener don't reach the next trial", async () => {
      const h = client(engine, "core", reportPath());
      const seen: unknown[] = [];
      for (let i = 0; i < 3; i++) {
        ok(await h.open());
        seen.push(ok(await h.observe()).result);
        ok(await h.close());
      }
      const expected = {
        rows: 1, envBefore: "host", envNow: "app", term: 1, hostGlobal: "host", hostDelete: "keepme",
        hostVar: "host", hostDeleteEnv: "keepme", hostListenerCount: 1, dupCount: 2, addedCount: 0,
      };
      expect(seen).toEqual([expected, expected, expected]);
      expect(h.report()).toMatchObject({ sameAsBaseline: true, diffs: [], getterCalls: 0 });
      ok(await h.open());
      expect(ok(await h.act({ kind: "markExit" })).result).toBe("armed");
      ok(await h.close());
      expect(h.report()["exitCount"]).toBe(1);
      expect(await h.exit()).toBe(0);
      expect(await h.stderr).toBe("");
    });

    test("clobbered state comes back; env, process, emit, listeners and order are restored", async () => {
      const h = client(engine, "core", reportPath());
      const trial = async (kind: string) => {
        ok(await h.open());
        expect(ok(await h.act({ kind })).result).toBeTruthy();
        ok(await h.close());
      };
      ok(await h.open());
      expect(ok(await h.act({ kind: "mutate" })).result).toMatchObject({
        hostGlobal: "clobbered", hostDelete: null, hostVar: "changed", hostDeleteEnv: null,
        hostListenerCount: 0, dupCount: 4, addedCount: 1,
      });
      ok(await h.close());
      expect(h.report()).toMatchObject({
        sameAsBaseline: true, hostGlobal: "host", hostDelete: "keepme", hostVar: "host",
        hostDeleteEnv: "keepme", hostListenerCount: 1, dupCount: 2, addedCount: 0, envSameRef: true, getterCalls: 0,
      });
      ok(await h.open());
      expect(ok(await h.act({ kind: "replaceEnv" })).result).toEqual({ only: "replaced", hostVar: null });
      ok(await h.close());
      expect(h.report()).toMatchObject({ sameAsBaseline: true, hostVar: "host", only: null, envSameRef: true });
      await trial("readOnlyEnv");
      expect(h.report()).toMatchObject({ sameAsBaseline: true, envSameRef: true, only: null });
      await trial("replaceProcess");
      expect(h.report()).toMatchObject({ sameAsBaseline: true, hostGlobal: "host", addedCount: 0 });
      await trial("replaceEmit");
      expect(h.report()).toMatchObject({ sameAsBaseline: true, emitSame: true });
      ok(await h.open());
      expect(ok(await h.act({ kind: "tear" })).result).toEqual({ date: "function", setTimeout: "undefined" });
      ok(await h.close());
      expect(h.report()).toMatchObject({ sameAsBaseline: true, getterCalls: 0 });
      await trial("newListener");
      expect(h.report()).toMatchObject({ sameAsBaseline: true });
      await trial("once");
      expect(h.report()).toMatchObject({ sameAsBaseline: true, termCount: 0 });
      ok(await h.open());
      expect(ok(await h.act({ kind: "removeFirst" })).result).toBe(1);
      ok(await h.close());
      expect(h.report()).toMatchObject({ sameAsBaseline: true, orderOk: true });
      expect(await h.exit()).toBe(0);
      expect(await h.stderr).toBe("");
    });

    // Bun's rawListeners returns the original function for a once listener (no `.listener`
    // wrapper), so a once listener that fired is indistinguishable from one the app removed.
    test.skipIf(engine === "bun")("a host once listener that fired isn't resurrected", async () => {
      const h = client(engine, "once", reportPath());
      ok(await h.open());
      expect(ok(await h.act({ kind: "emitOnce" })).result).toEqual({ before: 1, after: 0 });
      ok(await h.close());
      expect(h.report()).toMatchObject({ hostOnceCount: 0, hostListenerCount: 1, sameAsBaseline: false });
      expect(await h.exit()).toBe(0);
    });

    test("failed opens restore everything and keep their own error", async () => {
      for (const [mode, message] of [
        ["fail", "failed open"],
        ["failhook", 'preload hook "boom" failed: hook boom'],
        ["badenv", "env boom"],
        ["failrestore", "startup boom"],
      ] as const) {
        const h = client(engine, mode, reportPath());
        const r = failed(await h.open());
        expect(r.error.message).toContain(message);
        expect(h.report()).toMatchObject(
          mode === "failrestore"
            ? { hooksInstalled: false, failedGlobal: null }
            : { sameAsBaseline: true, hooksInstalled: false },
        );
        expect(await h.exit()).toBe(0);
      }
    });

    test("a throwing restore finishes teardown and still restores globals and env", async () => {
      const h = client(engine, "core", reportPath());
      ok(await h.open());
      expect(ok(await h.act({ kind: "breakListeners" })).result).toBe("armed");
      expect(failed(await h.close()).error.message).toContain("removeListener boom");
      expect(h.report()).toMatchObject({ hostGlobal: "host", hostVar: "host", hooksInstalled: false });
      expect(await h.exit()).toBe(0);
    });

    test("preload hooks: env, clock, timer, peer fetch, start importApp and start-registered", async () => {
      const pre = { hookGlobal: "hook", hookNow: Number(T / MS), hookSaw: "yes", hookEnv: "hook", hookListener: 1 };
      const h = client(engine, "prehook", reportPath());
      for (let i = 0; i < 3; i++) {
        ok(await h.open());
        expect(ok(await h.observe()).result).toEqual(pre);
        ok(await h.close());
      }
      expect(await h.exit()).toBe(0);
      const t = client(engine, "timerhook", reportPath());
      ok(await t.open());
      ok(await t.timers(T + 2n * 1000n * MS));
      expect(ok(await t.observe()).result).toMatchObject({ hookGlobal: "hook", hookEnv: "hook", hookListener: 1 });
      ok(await t.close());
      ok(await t.open());
      expect(ok(await t.observe()).result).toMatchObject({ hookGlobal: "hook", hookEnv: "hook", hookListener: 1 });
      ok(await t.close());
      expect(await t.exit()).toBe(0);
      const f = client(engine, "fetchhook", reportPath());
      const opened = ok(await f.open());
      const req = opened.out.find((m) => m.kind === "request") as { conn: string } | undefined;
      expect(req).toBeDefined();
      ok(await f.deliver({ conn: req!.conn, from: "server", to: "solo", kind: "response", status: 200, headers: {}, body: { text: "x" } }));
      expect(ok(await f.observe()).result).toMatchObject({ hookGlobal: "hook", hookEnv: "hook", hookListener: 1 });
      ok(await f.close());
      expect(await f.exit()).toBe(0);
      const s = client(engine, "starthook", reportPath());
      const startPre = { ...pre, hookSaw: "unset" };
      for (let i = 0; i < 2; i++) {
        ok(await s.open());
        expect(ok(await s.observe()).result).toEqual(startPre);
        ok(await s.close());
      }
      expect(await s.exit()).toBe(0);
      const r = client(engine, "startreg", reportPath());
      ok(await r.open());
      expect(ok(await r.observe()).result).toMatchObject({ hookGlobal: "hook", hookEnv: "hook", hookListener: 1 });
      ok(await r.close());
      expect(await r.exit()).toBe(0);
    });

    test("a pending host once listener stays once when an app listener is appended", async () => {
      const h = client(engine, "tail", reportPath());
      ok(await h.open());
      expect(ok(await h.act({ kind: "addTail" })).result).toBe("armed");
      ok(await h.close());
      expect(h.report()["tailAfterEmit"]).toEqual([0, 0]);
      expect(await h.exit()).toBe(0);
    });

    test.skipIf(engine === "bun" || process.platform === "win32")("a trial's SIGTERM listener leaves Node's default signal handling", async () => {
      const h = spawnNodeHost(join(FIX, "signal.ts"));
      expect(await h.exit()).toBe(143);
      expect(await h.stderr).toBe("");
    });

    test("keepModules keeps the app's process state", async () => {
      const h = client(engine, "keep", reportPath());
      const seen: unknown[] = [];
      for (let i = 0; i < 3; i++) {
        ok(await h.open());
        seen.push(ok(await h.observe()).result);
        ok(await h.close());
      }
      const expected = { keepGlobal: 1, keepVar: "kept", keepListener: 1 };
      expect(seen).toEqual([expected, expected, expected]);
      expect(h.report()).toMatchObject(expected);
      expect(await h.exit()).toBe(0);
    });

    test("overlapping platforms: one snapshot, restored at the last close, runtime listeners survive", async () => {
      const result = join(scratch, `overlap-${engine}.json`);
      const h = spawn(engine, join(FIX, "overlap.ts"), [result]);
      expect(await h.exit()).toBe(0);
      expect(await h.stderr).toBe("");
      const results = JSON.parse(readFileSync(result, "utf8")) as {
        orders: Array<{ order: string; openedFirst: boolean; openedSecond: boolean; afterFirstClose: Record<string, unknown>; finalDiffs: string[] }>;
        env: Array<{ order: string; during: string | null; afterFirst: string | null; final: string | null; diffs: string[] }>;
      };
      expect(results.orders.map((r) => r.order)).toEqual(["ab", "ba"]);
      for (const r of results.orders) {
        expect(r.openedFirst && r.openedSecond).toBe(true);
        const tag = r.order === "ab" ? "B" : "A";
        expect(r.afterFirstClose).toMatchObject({
          tag, global: tag, env: tag, listener: 1, hostGlobal: "host", hostListener: 1, unhandled: 1, handled: 1,
        });
        expect(r.finalDiffs).toEqual([]);
      }
      expect(results.env.map((e) => e.order)).toEqual(["ab", "ba"]);
      for (const e of results.env) expect(e).toMatchObject({ during: "b", afterFirst: "b", final: "base", diffs: [] });
    });
  });
}
