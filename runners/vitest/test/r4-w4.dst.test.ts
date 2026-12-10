import crypto from "node:crypto";
import { execFileSync, execSync, spawn, spawnSync } from "node:child_process";
import path from "node:path";
import { describe, expect, test, vi } from "vitest";
import { TEAR_DEFAULT_EPOCH_NS, dst } from "@tear/host/dst";

const EPOCH_MS = Number(TEAR_DEFAULT_EPOCH_NS / 1_000_000n);

describe("Round-4 W4 Vitest regressions", () => {
  test("R4-50 setup: leaked vi.useFakeTimers() does not poison the next test", () => {
    vi.useFakeTimers();
    vi.setSystemTime(Date.UTC(2040, 0, 1));
    expect(Date.now()).toBe(Date.UTC(2040, 0, 1));
    // Intentionally omit vi.useRealTimers() to verify setup.ts resets it cleanly.
  });

  test("R4-50 check: Date.now() is cleanly reset to DST epoch after prior test leaked fake timers", () => {
    expect(Date.now()).toBe(EPOCH_MS);
    expect(dst.nowMs()).toBe(EPOCH_MS);
  });

  test("R4-04 & R4-48: fetch() after configure/advance leaves 0 stray FastTimer and deterministic RNG", async () => {
    await dst.advanceMs(86_400_000);
    dst.configure({ epochMs: Date.UTC(2031, 11, 31, 23, 59, 59), seed: 0xdeadbeefn });
    const api = await dst.standin("r4-fetch", [{ status: 200, json: { ok: 1 } }]);
    const res = await fetch(api.url + "/one");
    expect(await res.json()).toEqual({ ok: 1 });
    expect(dst.pendingTimers()).toEqual([]);
    // Deterministic UUID and Math.random() independent of test order, -t solo, or --sequence.shuffle.
    expect(crypto.randomUUID()).toBe("328deccd-1c62-4716-a06d-d5f5e6f9be90");
    const m = Math.random();
    expect(m).toBeGreaterThanOrEqual(0);
    expect(m).toBeLessThan(1);
    expect(crypto.randomUUID()).toBe("1ca4fcca-425e-4577-bb14-e148a6f41370");
    await api.close();
  });

  test("R4-49: ChildProcess.pid is virtualized, process.kill translates it, and exited child throws ESRCH", async () => {
    const child = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], { stdio: "ignore" });
    const vpid = child.pid!;
    expect(vpid).toBe(process.pid + 1);
    expect(process.kill(vpid, 0)).toBe(true);
    expect(process.kill(vpid, "SIGTERM")).toBe(true);
    await new Promise<void>((resolve) => child.once("close", () => resolve()));
    let err: NodeJS.ErrnoException | undefined;
    try {
      process.kill(vpid, 0);
    } catch (e) {
      err = e as NodeJS.ErrnoException;
    }
    expect(err?.code).toBe("ESRCH");
  });

  test("R4-49: child-side process.pid matches ChildProcess.pid across multi-test files", async () => {
    const child = spawn(process.execPath, ["-e", "process.stdout.write(String(process.pid))"], {
      stdio: ["ignore", "pipe", "ignore"],
    });
    const vpid = child.pid!;
    expect(vpid).toBe(process.pid + 1);
    let out = "";
    child.stdout.on("data", (chunk: Buffer) => {
      out += chunk.toString("utf8");
    });
    await new Promise<void>((resolve) => child.once("close", () => resolve()));
    expect(Number(out.trim())).toBe(vpid);
  });

  test("R5-02: worker sandbox root is always canonical (never random mkdtemp fallback)", () => {
    expect(path.basename(path.dirname(dst.dataDir))).toMatch(/^tear-dst-[0-9a-f]{16}$/);
  });

  test("R5-09: spawnSync/execFileSync/execSync child PIDs match and stay deterministic after early-SIGTERM async children", async () => {
    const parent = process.pid;
    const kids = [0, 1, 2].map(() =>
      spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], { stdio: "ignore" }),
    );
    expect(kids.map((k) => k.pid)).toEqual([parent + 1, parent + 2, parent + 3]);
    for (const k of kids) k.kill("SIGTERM");
    await Promise.all(kids.map((k) => new Promise<void>((resolve) => k.once("close", () => resolve()))));

    const s = spawnSync(process.execPath, ["-e", "process.stdout.write(String(process.pid))"], {
      encoding: "utf8",
    });
    expect(s.pid).toBe(parent + 4);
    expect(Number(s.stdout.trim())).toBe(parent + 4);

    const ef = execFileSync(process.execPath, ["-e", "process.stdout.write(String(process.pid))"], {
      encoding: "utf8",
    });
    expect(Number(ef.trim())).toBe(parent + 5);

    const ex = execSync("echo $$", { encoding: "utf8" }).trim();
    expect(Number(ex)).toBe(parent + 6);
  });
});
