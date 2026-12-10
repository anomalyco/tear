import { execFileSync } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import fsp from "node:fs/promises";
import http from "node:http";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import timersPromises from "node:timers/promises";
import util from "node:util";
import vm from "node:vm";
import { afterEach, describe, expect, test } from "@jest/globals";
import {
  TEAR_DEFAULT_EPOCH_NS,
  dst,
  virtualPidForFile,
} from "@tear/jest-runner";

const EPOCH_MS = Number(TEAR_DEFAULT_EPOCH_NS / 1_000_000n);

function emitFingerprint(name, data) {
  process.stdout.write("__TEAR_FP__ " + JSON.stringify({ file: "test/compliance.dst.test.mjs", test: name, data }) + "\n");
}

describe("Phase 4 DST Compliance", () => {
  test("virtual clock lockstep (+5 min), timers, AbortSignal, Intl, fs mtime, and node:sqlite", async () => {
    expect(dst.nowMs()).toBe(globalThis.dst.nowMs());
    expect(dst.nowMs()).toBe(EPOCH_MS);
    expect(Date.now()).toBe(EPOCH_MS);
    expect(new Date().toISOString()).toBe("2026-01-01T00:00:00.000Z");
    expect(performance.now()).toBe(0);
    expect(process.hrtime()).toEqual([0, 0]);
    expect(process.hrtime.bigint()).toBe(0n);
    expect(process.uptime()).toBe(0);
    expect(os.uptime()).toBe(0);

    const events = [];

    // setTimeout + .refresh()
    let refreshedAt = -1;
    const tRefresh = setTimeout(() => {
      refreshedAt = dst.elapsedMs();
      events.push("refreshed@" + refreshedAt);
    }, 100);

    // setTimeout + .unref()
    const tUnref = setTimeout(() => {
      events.push("unref@" + dst.elapsedMs());
    }, 200);
    tUnref.unref();

    // setInterval
    let ticks = 0;
    const iv = setInterval(() => {
      ticks++;
      events.push("interval#" + ticks + "@" + dst.elapsedMs());
      if (ticks >= 2) clearInterval(iv);
    }, 1000);

    // setImmediate
    setImmediate(() => {
      events.push("immediate@" + dst.elapsedMs());
    });

    // timers/promises: setImmediate, setTimeout, setInterval
    const tpImmPromise = timersPromises.setImmediate("imm-val").then((v) => {
      events.push("tp-imm:" + v + "@" + dst.elapsedMs());
    });
    const tpTimeoutPromise = timersPromises.setTimeout(250, "to-val").then((v) => {
      events.push("tp-to:" + v + "@" + dst.elapsedMs());
    });
    const tpIntervalDone = (async () => {
      let n = 0;
      for await (const val of timersPromises.setInterval(1500, "iv-val")) {
        n++;
        events.push("tp-iv:" + val + "#" + n + "@" + dst.elapsedMs());
        if (n >= 2) break;
      }
    })();

    // timers/promises scheduler.wait
    let schedulerWaitWorked = false;
    const schedulerPromise = timersPromises.scheduler.wait(300).then(() => {
      schedulerWaitWorked = true;
      events.push("scheduler.wait@" + dst.elapsedMs());
    });

    // AbortSignal.timeout(500)
    const sig = AbortSignal.timeout(500);
    let abortedAt = -1;
    sig.addEventListener("abort", () => {
      abortedAt = dst.elapsedMs();
      events.push("abort@" + abortedAt);
    });

    // Advance 50ms and refresh tRefresh so it fires at 150ms instead of 100ms.
    await dst.advanceMs(50);
    tRefresh.refresh();

    // Advance the rest of +5 minutes (300_000 ms total).
    await dst.advanceMs(300_000 - 50);
    await Promise.all([tpImmPromise, tpTimeoutPromise, tpIntervalDone, schedulerPromise]);

    expect(schedulerWaitWorked).toBe(true);
    expect(refreshedAt).toBe(150);
    expect(abortedAt).toBe(500);
    expect(sig.aborted).toBe(true);
    expect(dst.elapsedMs()).toBe(300_000);
    expect(dst.nowMs()).toBe(EPOCH_MS + 300_000);
    expect(Date.now()).toBe(EPOCH_MS + 300_000);
    expect(new Date().toISOString()).toBe("2026-01-01T00:05:00.000Z");
    expect(performance.now()).toBe(300_000);
    expect(process.hrtime()).toEqual([300, 0]);
    expect(process.hrtime.bigint()).toBe(300_000_000_000n);
    expect(process.uptime()).toBe(300);
    expect(os.uptime()).toBe(300);

    // No-arg Intl.DateTimeFormat() must use UTC
    const intlStr = new Intl.DateTimeFormat().format(new Date());
    const intlTz = new Intl.DateTimeFormat().resolvedOptions().timeZone;
    expect(intlTz).toBe("UTC");

    // fs.writeFileSync + statSync().mtimeMs locked to virtual clock
    const mtimeFile = path.join(dst.dataDir, "mtime-check.txt");
    fs.writeFileSync(mtimeFile, "hello-clock");
    const mtimeMs = Math.floor(fs.statSync(mtimeFile).mtimeMs);
    expect(mtimeMs).toBe(EPOCH_MS + 300_000);

    // node:sqlite direct DatabaseSync (auto-loaded via hooks.ts wrapSqlite)
    const directDb = new DatabaseSync(":memory:");
    const directRow = directDb
      .prepare("SELECT datetime('now') AS dt, unixepoch('now') AS ux, hex(randomblob(16)) AS rb")
      .get();
    directDb.close();
    expect(directRow.dt).toBe("2026-01-01 00:05:00");
    expect(directRow.ux).toBe(Math.floor((EPOCH_MS + 300_000) / 1000));
    expect(directRow.rb).toMatch(/^[0-9A-F]{32}$/);

    // node:sqlite via dst.openSqlite()
    const helperDb = dst.openSqlite(":memory:");
    const helperRow = helperDb
      .prepare("SELECT datetime('now') AS dt, unixepoch('now') AS ux, hex(randomblob(16)) AS rb")
      .get();
    expect(helperRow.dt).toBe("2026-01-01 00:05:00");
    expect(helperRow.ux).toBe(Math.floor((EPOCH_MS + 300_000) / 1000));
    expect(helperRow.rb).toMatch(/^[0-9A-F]{32}$/);

    emitFingerprint("clock-lockstep", {
      events,
      schedulerWaitWorked,
      iso: new Date().toISOString(),
      intlStr,
      intlTz,
      mtimeMs,
      directRow,
      helperRow,
    });
  });

  test("entropy, 128-UUID JS pool boundary (135 UUIDs), cross-realm getRandomValues, OpenSSL ed25519, mkdtempSync", () => {
    const mathVals = [Math.random(), Math.random(), Math.random()];
    const randBytes = crypto.randomBytes(16).toString("hex");

    // 135 UUIDs crosses Node's 128-UUID (2048-byte) JS batch buffer boundary
    const uuids = [];
    for (let i = 0; i < 135; i++) {
      uuids.push(crypto.randomUUID());
    }
    expect(new Set(uuids).size).toBe(135);

    const randInts = [
      crypto.randomInt(1_000_000),
      crypto.randomInt(1_000_000),
      crypto.randomInt(1_000_000),
    ];

    const fillBuf = Buffer.alloc(16);
    crypto.randomFillSync(fillBuf);
    const fillHex = fillBuf.toString("hex");

    // crypto.getRandomValues: same-realm Uint8Array + cross-realm Uint8Array accept + Float32Array/DataView reject
    const u8 = new Uint8Array(16);
    crypto.getRandomValues(u8);
    const crossRealmU8 = vm.runInNewContext("new Uint8Array(16)");
    crypto.getRandomValues(crossRealmU8);
    expect(Array.from(crossRealmU8).some((b) => b !== 0)).toBe(true);

    expect(() => crypto.getRandomValues(new Float32Array(4))).toThrow();
    expect(() => crypto.getRandomValues(new DataView(new ArrayBuffer(16)))).toThrow();

    // Phase 1 Linux OpenSSL C hooks: ed25519 keypair generation
    const { publicKey, privateKey } = crypto.generateKeyPairSync("ed25519");
    const pubPem = publicKey.export({ type: "spki", format: "pem" }).toString();
    const privPem = privateKey.export({ type: "pkcs8", format: "pem" }).toString();

    // fs.mkdtempSync deterministic suffix
    const tmpCreated = fs.mkdtempSync(path.join(dst.dataDir, "tmp-"));
    const tmpBase = path.basename(tmpCreated);

    emitFingerprint("entropy", {
      mathVals,
      randBytes,
      uuid0: uuids[0],
      uuid127: uuids[127],
      uuid128: uuids[128],
      uuid134: uuids[134],
      randInts,
      fillHex,
      u8: Buffer.from(u8).toString("hex"),
      crossRealmU8: Buffer.from(crossRealmU8).toString("hex"),
      pubPem,
      privPem,
      tmpBase,
    });
  });

  test("FS & OS identity: sorted readdirSync, canonical inode, native virtual process.pid, TZ=UTC", () => {
    const dir = path.join(dst.dataDir, "sort-test");
    fs.mkdirSync(dir, { recursive: true });
    for (const name of ["z.txt", "a.txt", "m.txt", "b.txt"]) {
      fs.writeFileSync(path.join(dir, name), name);
    }
    const entries = fs.readdirSync(dir);
    expect(entries).toEqual(["a.txt", "b.txt", "m.txt", "z.txt"]);

    const inos = entries.map((e) => fs.statSync(path.join(dir, e)).ino);
    const expectedPid = Number(virtualPidForFile("test/compliance.dst.test.mjs"));
    expect(process.pid).toBe(expectedPid);
    expect(process.env.TZ).toBe("UTC");

    emitFingerprint("fs-os-identity", {
      entries,
      inos,
      pid: process.pid,
      tz: process.env.TZ,
    });
  });

  test("network jail blocks external + unallowed loopback and dynamic allowLoopbackPort permits & revokes", async () => {
    // 1. Raw TCP to external 1.1.1.1:80 -> ENETUNREACH
    const extTcpErr = await new Promise((resolve) => {
      const sock = net.createConnection({ host: "1.1.1.1", port: 80 });
      sock.once("error", (err) => resolve(err.code || err.message));
      sock.once("connect", () => {
        sock.destroy();
        resolve("CONNECTED");
      });
    });
    expect(extTcpErr).toBe("ENETUNREACH");

    // 2. fetch("http://1.1.1.1/") -> blocked
    let extFetchBlocked = false;
    try {
      await fetch("http://1.1.1.1/");
    } catch {
      extFetchBlocked = true;
    }
    expect(extFetchBlocked).toBe(true);

    // 3. Local http.createServer on 127.0.0.1:0
    const server = http.createServer((_req, res) => {
      res.writeHead(200, { "content-type": "text/plain" });
      res.end("dst-loopback-ok");
    });
    await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
    const addr = server.address();
    const port = addr.port;

    try {
      // Unallowed loopback port -> ENETUNREACH
      const blockedLoopErr = await new Promise((resolve) => {
        const sock = net.createConnection({ host: "127.0.0.1", port });
        sock.once("error", (err) => resolve(err.code || err.message));
        sock.once("connect", () => {
          sock.destroy();
          resolve("CONNECTED");
        });
      });
      expect(blockedLoopErr).toBe("ENETUNREACH");

      // Allow port dynamically -> fetch succeeds with 200 OK
      const release = dst.allowLoopbackPort(port);
      const res = await fetch(`http://127.0.0.1:${port}/`);
      expect(res.status).toBe(200);
      const body = await res.text();
      expect(body).toBe("dst-loopback-ok");

      // Revoke -> blocked again!
      release();
      const afterRevokeErr = await new Promise((resolve) => {
        const sock = net.createConnection({ host: "127.0.0.1", port });
        sock.once("error", (err) => resolve(err.code || err.message));
        sock.once("connect", () => {
          sock.destroy();
          resolve("CONNECTED");
        });
      });
      expect(afterRevokeErr).toBe("ENETUNREACH");

      emitFingerprint("network-jail", {
        extTcpErr,
        extFetchBlocked,
        blockedLoopErr,
        status: res.status,
        body,
        afterRevokeErr,
      });
    } finally {
      await new Promise((resolve) => server.close(resolve));
      await dst.advanceMs(0);
    }
  });

  test("child_process survival: execFileSync inherits virtual Date.now() without SIGSYS", async () => {
    await dst.advanceMs(42_000);
    const parentNow = Date.now();
    expect(parentNow).toBe(EPOCH_MS + 42_000);

    const out = execFileSync(process.execPath, ["-e", "console.log(Date.now())"], {
      encoding: "utf8",
    }).trim();
    const childNow = Number(out);
    expect(childNow).toBe(parentNow);

    emitFingerprint("child-process", { parentNow, childNow });
  });

  test("dst.configure({ seed, epochMs }) and dst.withSchedule(...) deterministic async reordering", async () => {
    const customEpochMs = Date.UTC(2030, 5, 15, 12, 0, 0);
    dst.configure({ seed: 99999n, epochMs: customEpochMs });
    expect(dst.seed).toBe(99999n);
    expect(Date.now()).toBe(customEpochMs);
    const r1 = Math.random();
    const u1 = crypto.randomUUID();

    // Re-configure with exact same seed & epoch -> must replay identically
    dst.configure({ seed: 99999n, epochMs: customEpochMs });
    expect(Math.random()).toBe(r1);
    expect(crypto.randomUUID()).toBe(u1);

    // Deterministic fs.promises reordering via dst.withSchedule
    const fA = path.join(dst.dataDir, "sched-a.txt");
    const fB = path.join(dst.dataDir, "sched-b.txt");
    fs.writeFileSync(fA, "A");
    fs.writeFileSync(fB, "B");

    const runReads = async () => {
      const order = [];
      await Promise.all([
        fsp.readFile(fA, "utf8").then((v) => order.push(v)),
        fsp.readFile(fB, "utf8").then((v) => order.push(v)),
      ]);
      return order;
    };

    const fwd = await dst.withSchedule({ replay: [] }, runReads);
    const rev = await dst.withSchedule({ replay: [{ at: 0, pick: 1 }] }, runReads);
    expect(fwd).toEqual(["A", "B"]);
    expect(rev).toEqual(["B", "A"]);

    emitFingerprint("configure-and-schedule", {
      r1,
      u1,
      fwd,
      rev,
    });
  });

  test("explicit test timeout (30_000ms) and util.promisify(setTimeout) stay virtualized", async () => {
    // Explicit 30_000ms jest-circus timeout must NOT appear in dst.pendingTimers().
    expect(dst.pendingTimerCount()).toBe(0);

    const sleep = util.promisify(setTimeout);
    const p = sleep(250, "promisified-ok");
    await dst.advanceMs(250);
    const val = await p;
    expect(val).toBe("promisified-ok");
    expect(dst.elapsedMs()).toBe(250);
    expect(dst.pendingTimerCount()).toBe(0);
  }, 30_000);

  describe("top-level afterEach timer cleanup ordering", () => {
    let activeInterval = null;

    afterEach(() => {
      if (activeInterval !== null) {
        clearInterval(activeInterval);
        activeInterval = null;
      }
    });

    test("user afterEach clears interval before _endTest leak check", async () => {
      let count = 0;
      activeInterval = setInterval(() => {
        count++;
      }, 100);
      await dst.advanceMs(350);
      expect(count).toBe(3);
      // Intentionally leave activeInterval for afterEach to clear.
    });
  });
});
