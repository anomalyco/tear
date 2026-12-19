import { execFileSync } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import fsp from "node:fs/promises";
import http from "node:http";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import timersPromises from "node:timers/promises";
import { DatabaseSync } from "node:sqlite";
import { describe, expect, test } from "vitest";
import { TEAR_DEFAULT_EPOCH_NS, dst } from "../src/index.ts";
import { recordFingerprint } from "./_fingerprint.ts";

// Top-level capture proves preload.ts installed hooks BEFORE Vitest loaded this module.
const capturedSetTimeout = setTimeout;

const EPOCH_MS = Number(TEAR_DEFAULT_EPOCH_NS / 1_000_000n);

interface SqliteLike {
  prepare(sql: string): { get(): Record<string, unknown> };
}

describe("DST compliance suite", () => {
  test("virtual clock lockstep across timers, clocks, Intl, fs.stat, and node:sqlite (+5 min)", async () => {
    expect(Date.now()).toBe(EPOCH_MS);
    expect(new Date().toISOString()).toBe("2026-01-01T00:00:00.000Z");
    expect(performance.now()).toBe(0);
    expect(process.uptime()).toBe(0);

    const events: string[] = [];

    // Top-level captured setTimeout + .refresh()
    const t1 = capturedSetTimeout(() => events.push(`top-timeout@${dst.elapsedMs()}`), 100);
    t1.refresh();

    // setInterval cleared after 2 ticks
    let ticks = 0;
    const iv = setInterval(() => {
      ticks++;
      events.push(`interval-${ticks}@${dst.elapsedMs()}`);
      if (ticks >= 2) clearInterval(iv);
    }, 250);

    // setImmediate
    setImmediate(() => events.push(`immediate@${dst.elapsedMs()}`));

    // unref'd timer does not block pending checks
    const unrefd = setTimeout(() => events.push(`unref@${dst.elapsedMs()}`), 600_000);
    unrefd.unref();

    // timers/promises: setImmediate, setTimeout, setInterval
    const tpImm = timersPromises.setImmediate("imm-val").then((v) => events.push(`tp-imm:${v}@${dst.elapsedMs()}`));
    const tpTo = timersPromises.setTimeout(300, "to-val").then((v) => events.push(`tp-to:${v}@${dst.elapsedMs()}`));
    const tpIv = (async () => {
      let count = 0;
      for await (const val of timersPromises.setInterval(200, "iv-val")) {
        count++;
        events.push(`tp-iv-${count}:${val}@${dst.elapsedMs()}`);
        if (count >= 2) break;
      }
    })();

    // scheduler.wait if present on globalThis
    const sched = (globalThis as { scheduler?: { wait?: (ms: number) => Promise<void> } }).scheduler;
    const schedWait =
      typeof sched?.wait === "function"
        ? sched.wait(400).then(() => events.push(`scheduler-wait@${dst.elapsedMs()}`))
        : Promise.resolve();

    // AbortSignal.timeout(500)
    const abortSignal = AbortSignal.timeout(500);
    abortSignal.addEventListener("abort", () => {
      events.push(`abort-timeout@${dst.elapsedMs()}`);
    });

    // Advance +5 minutes (300,000 ms) in virtual time
    const hrStart = process.hrtime();
    const hrBigStart = process.hrtime.bigint();
    const osUpStart = os.uptime();

    await dst.advanceMs(300_000);
    await Promise.all([tpImm, tpTo, tpIv, schedWait]);

    expect(abortSignal.aborted).toBe(true);
    const expectedEvents = [
      "immediate@0",
      "tp-imm:imm-val@0",
      "top-timeout@100",
      "tp-iv-1:iv-val@200",
      "interval-1@250",
      "tp-to:to-val@300",
      ...(typeof sched?.wait === "function" ? ["scheduler-wait@400"] : []),
      "tp-iv-2:iv-val@400",
      "abort-timeout@500",
      "interval-2@500",
    ];
    expect(events).toEqual(expectedEvents);
    expect(Date.now()).toBe(EPOCH_MS + 300_000);
    expect(new Date().toISOString()).toBe("2026-01-01T00:05:00.000Z");
    expect(performance.now()).toBe(300_000);
    expect(process.uptime()).toBe(300);

    const hrDelta = process.hrtime(hrStart);
    expect(hrDelta[0]).toBe(300);
    expect(process.hrtime.bigint() - hrBigStart).toBe(300_000_000_000n);
    expect(os.uptime() - osUpStart).toBe(300);

    // No-arg Intl.DateTimeFormat must use UTC and virtual clock
    const intlOpts = new Intl.DateTimeFormat().resolvedOptions();
    expect(intlOpts.timeZone).toBe("UTC");
    const intlFormatted = new Intl.DateTimeFormat("en-US", {
      year: "numeric",
      month: "2-digit",
      day: "2-digit",
      hour: "2-digit",
      minute: "2-digit",
      second: "2-digit",
      hour12: false,
    }).format(new Date());
    expect(intlFormatted).toBe("01/01/2026, 00:05:00");

    // fs.writeFileSync + fs.statSync().mtimeMs lockstep with virtual clock
    const fpath = path.join(dst.dataDir, "clock-check.txt");
    fs.writeFileSync(fpath, "hello");
    const st = fs.statSync(fpath);
    expect(Math.trunc(st.mtimeMs)).toBe(EPOCH_MS + 300_000);

    // node:sqlite direct DatabaseSync (auto-loaded via hooks.ts wrapSqlite)
    const directDb = new DatabaseSync(":memory:");
    let directRow: Record<string, unknown>;
    try {
      directRow = directDb
        .prepare("SELECT datetime('now') AS dt, unixepoch('now') AS ux, hex(randomblob(16)) AS rb")
        .get() as Record<string, unknown>;
    } finally {
      directDb.close();
    }
    expect(directRow["dt"]).toBe("2026-01-01 00:05:00");
    expect(directRow["ux"]).toBe(Math.trunc((EPOCH_MS + 300_000) / 1000));

    // node:sqlite via dst.openSqlite()
    const helperDb = dst.openSqlite(":memory:") as SqliteLike;
    const helperRow = helperDb
      .prepare("SELECT datetime('now') AS dt, unixepoch('now') AS ux, hex(randomblob(16)) AS rb")
      .get();
    expect(helperRow["dt"]).toBe("2026-01-01 00:05:00");
    expect(helperRow["ux"]).toBe(Math.trunc((EPOCH_MS + 300_000) / 1000));

    clearTimeout(unrefd);

    recordFingerprint("compliance-clock", {
      events,
      dateIso: new Date().toISOString(),
      perfNow: performance.now(),
      uptime: process.uptime(),
      mtimeMs: Math.trunc(st.mtimeMs),
      directRow,
      helperRow,
    });
  });

  test("entropy, 128-UUID JS pool boundary, OpenSSL ed25519, and mkdtempSync", () => {
    const mathRandoms = Array.from({ length: 5 }, () => Math.random());
    const randBytes = crypto.randomBytes(16).toString("hex");

    // 135 UUIDs crosses Node's 128-UUID (2 KB) internal JS batch boundary
    const uuids = Array.from({ length: 135 }, () => crypto.randomUUID());
    expect(new Set(uuids).size).toBe(135);

    const randInt = crypto.randomInt(1_000_000);

    const fillBuf = new Uint8Array(16);
    crypto.randomFillSync(fillBuf);

    const grvBuf = new Uint8Array(16);
    crypto.getRandomValues(grvBuf);

    // WebCrypto getRandomValues must reject Float32Array and DataView with DOMException TypeMismatchError
    type RandomValuesInput = Parameters<typeof crypto.getRandomValues>[0];
    expect(() => crypto.getRandomValues(new Float32Array(4) as unknown as RandomValuesInput)).toThrow(DOMException);
    expect(() => crypto.getRandomValues(new DataView(new ArrayBuffer(16)) as unknown as RandomValuesInput)).toThrow(DOMException);

    // OpenSSL C hook (Phase 1 Linux)
    const kp = crypto.generateKeyPairSync("ed25519");
    const pubDer = kp.publicKey.export({ type: "spki", format: "der" }).toString("hex");
    const privDer = kp.privateKey.export({ type: "pkcs8", format: "der" }).toString("hex");

    const tmpDir = fs.mkdtempSync(path.join(dst.dataDir, "tmp-"));
    const tmpBase = path.basename(tmpDir);

    recordFingerprint("compliance-entropy", {
      mathRandoms,
      randBytes,
      uuids,
      randInt,
      fillHex: Buffer.from(fillBuf).toString("hex"),
      grvHex: Buffer.from(grvBuf).toString("hex"),
      pubDer,
      privDer,
      tmpBase,
    });
  });

  test("FS canonical ordering/ino and OS identity (TZ, virtual PID)", () => {
    expect(process.env["TZ"]).toBe("UTC");
    expect(process.pid).toBeGreaterThanOrEqual(10000);
    expect(process.pid).toBeLessThan(60000);

    const dir = path.join(dst.dataDir, "order-test");
    fs.mkdirSync(dir);
    for (const name of ["z.txt", "a.txt", "m.txt", "b.txt"]) {
      fs.writeFileSync(path.join(dir, name), name);
    }
    const entries = fs.readdirSync(dir);
    expect(entries).toEqual(["a.txt", "b.txt", "m.txt", "z.txt"]);

    const inos = entries.map((e) => fs.statSync(path.join(dir, e)).ino);
    expect(inos.every((n) => typeof n === "number" && n > 0)).toBe(true);

    recordFingerprint("compliance-fs-identity", {
      tz: process.env["TZ"],
      pid: process.pid,
      entries,
      inos,
    });
  });

  test("network jail blocks external + unallowed loopback and honors dynamic allowLoopbackPort", async () => {
    // 1. External TCP -> ENETUNREACH
    const extErr = await new Promise<NodeJS.ErrnoException | null>((resolve) => {
      const sock = net.createConnection({ host: "1.1.1.1", port: 80 });
      sock.once("error", (err) => resolve(err as NodeJS.ErrnoException));
      sock.once("connect", () => {
        sock.destroy();
        resolve(null);
      });
    });
    expect(extErr).not.toBeNull();
    expect(extErr?.code).toBe("ENETUNREACH");

    // 2. External fetch -> blocked
    let fetchBlocked = false;
    try {
      await fetch("http://1.1.1.1/");
    } catch {
      fetchBlocked = true;
    }
    expect(fetchBlocked).toBe(true);

    // 3. Local loopback server: blocked before allowLoopbackPort, 200 OK during, blocked after release()
    const server = http.createServer((_req, res) => {
      res.writeHead(200, { "content-type": "text/plain" });
      res.end("dst-loopback-ok");
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
    const addr = server.address();
    const port = typeof addr === "object" && addr !== null ? addr.port : 0;
    expect(port).toBeGreaterThan(0);

    try {
      // Unallowed loopback -> ENETUNREACH
      const blockedBefore = await new Promise<NodeJS.ErrnoException | null>((resolve) => {
        const sock = net.createConnection({ host: "127.0.0.1", port });
        sock.once("error", (err) => resolve(err as NodeJS.ErrnoException));
        sock.once("connect", () => {
          sock.destroy();
          resolve(null);
        });
      });
      expect(blockedBefore).not.toBeNull();
      expect(blockedBefore?.code).toBe("ENETUNREACH");

      // Allow port -> fetch 200 OK
      const release = dst.allowLoopbackPort(port);
      const res = await fetch(`http://127.0.0.1:${port}/`);
      expect(res.status).toBe(200);
      expect(await res.text()).toBe("dst-loopback-ok");

      // Release -> blocked again
      release();
      const blockedAfter = await new Promise<NodeJS.ErrnoException | null>((resolve) => {
        const sock = net.createConnection({ host: "127.0.0.1", port });
        sock.once("error", (err) => resolve(err as NodeJS.ErrnoException));
        sock.once("connect", () => {
          sock.destroy();
          resolve(null);
        });
      });
      expect(blockedAfter).not.toBeNull();
      expect(blockedAfter?.code).toBe("ENETUNREACH");
    } finally {
      server.closeAllConnections?.();
      await new Promise<void>((resolve) => server.close(() => resolve()));
      await dst.advanceMs(0);
    }
  });

  test("child_process survives without SIGSYS and inherits parent virtual Date.now()", async () => {
    await dst.advanceMs(123_456);
    const parentNow = Date.now();
    const out = execFileSync(process.execPath, ["-e", "console.log(Date.now())"], {
      encoding: "utf8",
    }).trim();
    expect(Number(out)).toBe(parentNow);

    recordFingerprint("compliance-child-process", {
      parentNow,
      childNow: Number(out),
    });
  });

  test("dst.configure({ seed, epochMs }) and dst.withSchedule(...) are deterministic", async () => {
    const customEpoch = Date.UTC(2030, 5, 15, 12, 0, 0);
    dst.configure({ seed: 777n, epochMs: customEpoch });
    expect(dst.seed).toBe(777n);
    expect(Date.now()).toBe(customEpoch);
    const afterConfigUuid = crypto.randomUUID();
    const afterConfigRand = Math.random();

    // Deterministic async fs.promises reordering via withSchedule
    const aPath = path.join(dst.dataDir, "sched-a.txt");
    const bPath = path.join(dst.dataDir, "sched-b.txt");
    fs.writeFileSync(aPath, "A");
    fs.writeFileSync(bPath, "B");

    const runOrder = async (replay: { at: number; pick: number }[]): Promise<string[]> => {
      const order: string[] = [];
      await dst.withSchedule({ replay }, async () => {
        await Promise.all([
          fsp.readFile(aPath, "utf8").then((v) => order.push(v)),
          fsp.readFile(bPath, "utf8").then((v) => order.push(v)),
        ]);
      });
      return order;
    };

    const orderFirst = await runOrder([]);
    const orderSecond = await runOrder([{ at: 0, pick: 1 }]);
    expect(orderFirst).toEqual(["A", "B"]);
    expect(orderSecond).toEqual(["B", "A"]);

    recordFingerprint("compliance-configure-schedule", {
      seed: String(dst.seed),
      epochMs: Date.now(),
      afterConfigUuid,
      afterConfigRand,
      orderFirst,
      orderSecond,
    });
  });
});
