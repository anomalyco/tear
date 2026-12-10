import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { describe, expect, test } from "vitest";
import { TEAR_DEFAULT_EPOCH_NS, dst } from "../src/index.ts";
import { recordFingerprint } from "./_fingerprint.ts";

const EPOCH_MS = Number(TEAR_DEFAULT_EPOCH_NS / 1_000_000n);

describe("per-test DST isolation", () => {
  test("isolation A: mutates clock (+1 day), primes 128-UUID cache, writes files, leaves unref timer", async () => {
    // Advance +1 full day (also verifies Vitest sendTasksUpdateThrottled does not stall after _endTest)
    await dst.advanceMs(86_400_000);
    expect(Date.now()).toBe(EPOCH_MS + 86_400_000);

    // Prime Node's 128-UUID JS cache, randomInt, and 1,000 Math.random draws
    const aUuid = crypto.randomUUID();
    const aInt = crypto.randomInt(1_000_000);
    for (let i = 0; i < 1000; i++) Math.random();

    // Create files in dst.dataDir
    fs.writeFileSync(path.join(dst.dataDir, "dirty-a.txt"), aUuid);
    fs.mkdirSync(path.join(dst.dataDir, "dirty-subdir"));
    fs.writeFileSync(path.join(dst.dataDir, "dirty-subdir", "nested.txt"), String(aInt));

    // Leave an unref'd timer behind
    const unrefd = setTimeout(() => {}, 50_000);
    unrefd.unref();
  });

  test("isolation B: starts completely fresh and matches standalone -t run", () => {
    expect(Date.now()).toBe(EPOCH_MS);
    expect(performance.now()).toBe(0);
    expect(process.uptime()).toBe(0);
    expect(fs.readdirSync(dst.dataDir)).toEqual([]);

    const uuid = crypto.randomUUID();
    const randInt = crypto.randomInt(1_000_000);
    const mathRand = Math.random();
    const kp = crypto.generateKeyPairSync("ed25519");
    const pubDer = kp.publicKey.export({ type: "spki", format: "der" }).toString("hex");
    const privDer = kp.privateKey.export({ type: "pkcs8", format: "der" }).toString("hex");

    recordFingerprint("isolation-B", {
      dateNow: Date.now(),
      perfNow: performance.now(),
      uptime: process.uptime(),
      pid: process.pid,
      uuid,
      randInt,
      mathRand,
      pubDer,
      privDer,
    });
  });
});
