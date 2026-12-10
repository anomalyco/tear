import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { describe, expect, test } from "@jest/globals";
import { TEAR_DEFAULT_EPOCH_NS, dst } from "@tear/jest-runner";

const EPOCH_MS = Number(TEAR_DEFAULT_EPOCH_NS / 1_000_000n);

describe("per-test isolation", () => {
  test("isolation A: advances +1 day, primes 128-UUID cache, writes files, leaves unref timer", async () => {
    await dst.advanceMs(86_400_000); // +1 day
    expect(Date.now()).toBe(EPOCH_MS + 86_400_000);

    // Prime Node's 128-UUID JS cache, randomInt, and Math.random
    const u = crypto.randomUUID();
    const ri = crypto.randomInt(1_000_000);
    let sum = 0;
    for (let i = 0; i < 1000; i++) sum += Math.random();

    // Create files in dst.dataDir
    fs.writeFileSync(path.join(dst.dataDir, "dirty.txt"), "from-A");
    fs.mkdirSync(path.join(dst.dataDir, "sub"), { recursive: true });
    fs.writeFileSync(path.join(dst.dataDir, "sub", "nested.txt"), "nested");

    // Leave an unref'd timer pending
    const t = setTimeout(() => {}, 10_000);
    t.unref();

    expect(u.length).toBe(36);
    expect(ri).toBeGreaterThanOrEqual(0);
    expect(sum).toBeGreaterThan(0);
  });

  test("isolation B: starts completely clean and matches standalone -t run", () => {
    expect(Date.now()).toBe(EPOCH_MS);
    expect(performance.now()).toBe(0);
    expect(process.uptime()).toBe(0);
    expect(fs.readdirSync(dst.dataDir).length).toBe(0);

    const uuid = crypto.randomUUID();
    const randInt = crypto.randomInt(1_000_000);
    const { publicKey } = crypto.generateKeyPairSync("ed25519");
    const pubPem = publicKey.export({ type: "spki", format: "pem" }).toString();
    const mathRand = Math.random();

    process.stdout.write(
      "__TEAR_FP__ " +
        JSON.stringify({
          file: "test/isolation.dst.test.mjs",
          test: "isolation B",
          data: {
            now: Date.now(),
            perfNow: performance.now(),
            uptime: process.uptime(),
            uuid,
            randInt,
            pubPem,
            mathRand,
          },
        }) +
        "\n",
    );
  });
});
