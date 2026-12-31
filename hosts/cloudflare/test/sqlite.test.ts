/**
 * SQLite on Ring 1 (`libtear_det` + `sqlite3_tearsqlite_init`) + per-DO `TEAR_SHM` slot swapping:
 * - Zero SQL string rewriting: `CURRENT_TIMESTAMP`, `datetime('now')`, `datetime("now")`,
 *   `unixepoch()`, and DDL `DEFAULT CURRENT_TIMESTAMP` read Ring 1's virtual clock natively.
 * - `random()` and `randomblob(n)` read `TEAR_SHM`'s active per-DO slot per row (no 1024-byte cap).
 * - Evicting or reordering DO-A never shifts DO-B's C SQLite RNG stream (`do_order_AB === do_order_B_only`).
 */
import { describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { TEAR_VTID_BASE } from "@tear/host/system";
import { splitStatements } from "../src/sql.ts";
import { DoStore } from "../src/storage.ts";
import { MS, T0 } from "./helpers.ts";

/** Discovers built `libtear_det` shared library for Ring-1 E2E tests. */
function findDetLib(): string | null {
  const envLib = process.env["TEAR_DET_LIB"];
  if (envLib && existsSync(envLib)) return envLib;
  const ext = process.platform === "darwin" ? "libtear_det.dylib" : "libtear_det.so";
  const repoRoot = resolve(import.meta.dir, "../../..");
  const candidates = [
    process.env["CARGO_TARGET_DIR"],
    join(repoRoot, "target"),
    "/tmp/opencode/target-build-cloudflare",
  ].filter((x): x is string => typeof x === "string" && x.length > 0);
  for (const base of candidates) {
    for (const profile of ["debug", "release"]) {
      const buildDir = join(base, profile, "build");
      if (!existsSync(buildDir)) continue;
      for (const entry of readdirSync(buildDir)) {
        if (!entry.startsWith("tear-det-")) continue;
        const p = join(buildDir, entry, "out", ext);
        if (existsSync(p)) return p;
      }
    }
  }
  return null;
}

/** Creates an initialized 4 KiB `TEAR_SHM` file for Ring-1 E2E subprocesses. */
function makeShmFile(dir: string, seed: bigint, realtimeNs: bigint): string {
  const path = join(dir, "tear.shm");
  const buf = Buffer.alloc(4096);
  buf.writeBigUInt64LE(0x5445415253484d33n, 0); // magic "TEARSHM3"
  buf.writeBigUInt64LE(realtimeNs, 8); // realtime_ns
  buf.writeBigUInt64LE(realtimeNs, 16); // epoch_ns
  buf.writeBigUInt64LE(1_000_000_000n, 24); // mono_base_ns
  buf.writeBigUInt64LE(0n, 32); // rng_counter
  buf.writeBigUInt64LE(seed, 40); // seed
  buf.writeUInt32LE(1, 60); // mode = TEAR_MODE_PATCH
  buf.writeUInt32LE(0, 64); // timer_mode = OFF
  buf.writeUInt32LE(0, 68); // active_slot = 0
  buf.writeBigUInt64LE(4242n, 80); // vpid
  buf.writeBigUInt64LE(4241n, 88); // vppid
  buf.writeBigUInt64LE(4243n, 96); // vpid_alloc
  buf.writeBigUInt64LE(TEAR_VTID_BASE, 104); // vtid_alloc
  writeFileSync(path, buf);
  return path;
}

describe("SQL splitting and T64 SQLStorage surface", () => {
  test("scripts split at top-level semicolons, not inside strings, comments or trigger bodies", () => {
    expect(splitStatements("create table a (x); insert into a values (';'); -- x;\n create trigger t after insert on a begin delete from a; end; ")).toEqual([
      "create table a (x)",
      "insert into a values (';')",
      "-- x;\n create trigger t after insert on a begin delete from a; end",
    ]);
  });

  test("T64: DoStore exposes databaseSize, randomblob(2048) is uncapped, and duplicate columns survive raw()", () => {
    const dir = mkdtempSync(join(tmpdir(), "tear-sql-t64-"));
    try {
      const store = new DoStore(join(dir, "do.sqlite"));
      expect(store.databaseSize()).toBeGreaterThan(0);
      const blob = store.exec<{ len: number }>("select length(randomblob(2048)) as len", []);
      expect(blob.rows[0]!.len).toBe(2048);
      const dup = store.exec("select 10 as x, 20 as x", []);
      expect(dup.columnNames).toEqual(["x", "x"]);
      expect(dup.rawRows).toEqual([[10, 20]]);
      store.close();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("Ring 1 libtear_det + sqlite3_tearsqlite_init + per-DO TEAR_SHM slot swap", () => {
  const detLib = findDetLib();

  function runRing1Child(script: string, seed = 42n): Record<string, unknown> {
    if (detLib === null) throw new Error("libtear_det not built");
    const dir = mkdtempSync(join(tmpdir(), "tear-ring1-cf-"));
    try {
      const shmPath = makeShmFile(dir, seed, T0);
      const scriptPath = join(dir, "child.ts");
      writeFileSync(scriptPath, script, "utf8");
      const preloadKey = process.platform === "darwin" ? "DYLD_INSERT_LIBRARIES" : "LD_PRELOAD";
      const res = spawnSync(process.execPath, [scriptPath], {
        cwd: resolve(import.meta.dir, ".."),
        env: {
          ...process.env,
          [preloadKey]: detLib,
          TEAR_DET_LIB: detLib,
          TEAR_SHM_PATH: shmPath,
          TZ: "UTC",
          LC_ALL: "C",
        },
        encoding: "utf8",
      });
      if (res.status !== 0) {
        throw new Error(`Ring-1 child failed (status=${res.status}):\nSTDOUT: ${res.stdout}\nSTDERR: ${res.stderr}`);
      }
      const lines = res.stdout.trim().split("\n");
      return JSON.parse(lines.at(-1)!) as Record<string, unknown>;
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }

  test('T64: zero SQL rewriting - datetime(\'now\'), datetime("now"), DDL DEFAULT CURRENT_TIMESTAMP (+1h), per-row random(), and D1', () => {
    if (detLib === null) return;
    const out = runRing1Child(`
      import { Rig, T0, MS, fixtureHost } from "${resolve(import.meta.dir, "helpers.ts")}";
      import { DoStore } from "${resolve(import.meta.dir, "../src/storage.ts")}";
      import { ShmSlots } from "${resolve(import.meta.dir, "../src/shm.ts")}";
      import { mkdtempSync, rmSync } from "node:fs";
      import { tmpdir } from "node:os";
      import { join } from "node:path";

      const rig = new Rig(fixtureHost());
      await rig.open(5n);
      rig.T = T0 + 90_000n * MS;
      const c1 = rig.send("/probe/s/sql-now");
      await rig.run();
      const doRow1 = JSON.parse(rig.response(c1)!.text);

      // Advance +1h and query D1
      rig.T = T0 + 3_600_000n * MS;
      const c2 = rig.send("/d1/now", "GET");
      await rig.run();
      const d1Row = JSON.parse(rig.response(c2)!.text);
      await rig.close();

      // Direct DoStore checks: double-quoted "now", DDL DEFAULT at insert time across +1h, per-row random()
      const dir = mkdtempSync(join(tmpdir(), "tear-t64-child-"));
      const shm = ShmSlots.open()!;
      const store = new DoStore(join(dir, "t64.sqlite"), {
        withSlot: (fn) => shm.withNode("do:Test/t64", 12345n, undefined, fn),
      });
      shm.syncClock(T0);
      store.exec('create table ev (id integer primary key, ts text default CURRENT_TIMESTAMP, rnd text default (hex(randomblob(8))))', []);
      store.exec("insert into ev (id) values (1)", []);
      const dq0 = store.exec<{ d: string }>('select datetime("now") as d', []).rows[0]!.d;

      shm.syncClock(T0 + 3_600_000n * MS);
      store.exec("insert into ev (id) values (2)", []);
      const dq1h = store.exec<{ d: string }>('select datetime("now") as d', []).rows[0]!.d;
      const evRows = store.exec<{ id: number; ts: string; rnd: string }>("select id, ts, rnd from ev order by id", []).rows;
      const perRow = store.exec<{ r: number }>("with recursive c(x) as (values(1) union all select x+1 from c where x<5) select random() as r from c", []).rows.map(x => x.r);

      store.close();
      shm.close();
      rmSync(dir, { recursive: true, force: true });
      console.log(JSON.stringify({ doRow1, d1Row, dq0, dq1h, evRows, perRow }));
    `);

    expect(out["doRow1"]).toMatchObject({ ts: "2026-01-01 00:01:30", dt: "2026-01-01 00:01:30" });
    expect(out["d1Row"]).toMatchObject({ ts: "2026-01-01 01:00:00", s: Number(T0 / 1_000_000_000n) + 3600 });
    expect(out["dq0"]).toBe("2026-01-01 00:00:00");
    expect(out["dq1h"]).toBe("2026-01-01 01:00:00");
    const evRows = out["evRows"] as { id: number; ts: string; rnd: string }[];
    expect(evRows[0]!.ts).toBe("2026-01-01 00:00:00");
    expect(evRows[1]!.ts).toBe("2026-01-01 01:00:00");
    expect(evRows[0]!.rnd).not.toBe(evRows[1]!.rnd);
    // Per-row random(): all 5 rows distinct!
    const perRow = out["perRow"] as number[];
    expect(new Set(perRow).size).toBe(5);
  });

  test("planted-bug proof: per-DO TEAR_SHM slot swap guarantees do_order_AB === do_order_B_only", () => {
    if (detLib === null) return;
    const makeScript = (runAFirst: boolean) => `
      import { Rig, T0, fixtureHost } from "${resolve(import.meta.dir, "helpers.ts")}";
      const rig = new Rig(fixtureHost());
      await rig.open(77n);
      rig.T = T0;
      if (${runAFirst}) {
        // Burn SQLite RNG in DO-A (select random() + randomblob(4)) before touching DO-B.
        rig.send("/probe/doA/sql-now");
        await rig.run();
        rig.send("/probe/doA/sql-now");
        await rig.run();
      }
      const cB = rig.send("/probe/doB/sql-now");
      await rig.run();
      const doB = JSON.parse(rig.response(cB)!.text);
      await rig.close();
      console.log(JSON.stringify({ doB }));
    `;
    const ab = runRing1Child(makeScript(true), 77n);
    const bOnly = runRing1Child(makeScript(false), 77n);
    expect(ab["doB"]).toEqual(bOnly["doB"]);
  });

  test("regression #3: post-restart SQLite random()/randomblob() does not replay pre-restart values, and EffectRuntimeAdapter syncs SHM slots", () => {
    if (detLib === null) return;
    const out = runRing1Child(`
      import { Rig, T0, MS, fixtureHost } from "${resolve(import.meta.dir, "helpers.ts")}";
      // fixtureHost() uses effect({ patchBuiltins: true }) (EffectRuntimeAdapter!)
      const rig = new Rig(fixtureHost());
      await rig.open(99n);
      rig.T = T0;
      const c1 = rig.send("/probe/s/sql-now");
      await rig.run();
      const before = JSON.parse(rig.response(c1)!.text);

      // Restart with same seed & dataDir: _restart_epoch increments, so SQLite RNG MUST NOT replay!
      const savedDir = rig.dataDir;
      await rig.close();
      rig.T = T0 + 30_000n * MS;
      await rig.open(99n, savedDir, true);
      const c2 = rig.send("/probe/s/sql-now");
      await rig.run();
      const after = JSON.parse(rig.response(c2)!.text);
      await rig.close();
      console.log(JSON.stringify({ before, after }));
    `, 99n);
    const before = out["before"] as { ts: string; r: number; b: string };
    const after = out["after"] as { ts: string; r: number; b: string };
    expect(before.ts).toBe("2026-01-01 00:00:00");
    expect(after.ts).toBe("2026-01-01 00:00:30");
    expect(after.r).not.toBe(before.r);
    expect(after.b).not.toBe(before.b);
  });
});
