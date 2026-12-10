import { afterEach, describe, expect, test } from "bun:test";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  TEAR_DEFAULT_EPOCH_NS,
  cleanupWorkerSandbox,
  createWorkerSandbox,
  initDstWorker,
  type DstController,
} from "../src/dst/index.ts";
import { isBunRuntime } from "../src/system/hooks.ts";

let activeCtrl: DstController | null = null;
const tempDirs: string[] = [];

afterEach(async () => {
  if (activeCtrl !== null) {
    try {
      await activeCtrl._endTest();
    } catch {
      // Best-effort cleanup.
    }
    activeCtrl.dispose();
    activeCtrl = null;
  }
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    try {
      fs.rmSync(dir, { recursive: true, force: true });
    } catch {
      // Ignore cleanup errors.
    }
  }
});

function makeCtrl(): DstController {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "tear-r5-f3-"));
  tempDirs.push(dir);
  const ctrl = initDstWorker({ suiteSeed: 42n, epochNs: TEAR_DEFAULT_EPOCH_NS, dataDir: dir });
  activeCtrl = ctrl;
  return ctrl;
}

describe("Round-5 F3 regressions", () => {
  test("R5-02: concurrent createWorkerSandbox claims for same key use deterministic numbered slots instead of random mkdtemp", () => {
    const key = "tests/r5-02-concurrent-slot.test.ts";
    const s0 = createWorkerSandbox({ suiteSeed: 1n, relFile: key });
    const s1 = createWorkerSandbox({ suiteSeed: 1n, relFile: key });
    const s2 = createWorkerSandbox({ suiteSeed: 1n, relFile: key });
    try {
      const b0 = path.basename(s0.root);
      const b1 = path.basename(s1.root);
      const b2 = path.basename(s2.root);
      expect(b0).toMatch(/^tear-dst-[0-9a-f]{16}$/);
      expect(b1).toBe(`${b0}-1`);
      expect(b2).toBe(`${b0}-2`);
    } finally {
      cleanupWorkerSandbox(s0);
      cleanupWorkerSandbox(s1);
      cleanupWorkerSandbox(s2);
    }

    // After cleanup, slot 0 is cleanly reclaimed.
    const reclaimed = createWorkerSandbox({ suiteSeed: 1n, relFile: key });
    try {
      expect(path.basename(reclaimed.root)).toMatch(/^tear-dst-[0-9a-f]{16}$/);
    } finally {
      cleanupWorkerSandbox(reclaimed);
    }
  });

  test("R5-03: Bun guardBunDrbg refuses un-synthesized BoringSSL DRBG ops uniformly on trial 1 for replay parity", async () => {
    if (!isBunRuntime) return;
    const ctrl = makeCtrl();
    ctrl._beginTest({ file: "r5-03.test.ts", fullName: "trial-1-guard", seed: 1n });
    try {
      // Synthesized ops still succeed deterministically on trial 1.
      const ed = crypto.generateKeyPairSync("ed25519");
      expect(ed.publicKey).toBeDefined();

      // Un-synthesized ECDSA keygen/sign and EC keypair fail on trial 1 (matching warm trial 2+).
      expect(() => crypto.generateKeyPairSync("ec", { namedCurve: "P-256" })).toThrow(
        "Bun BoringSSL CTR-DRBG cannot be reseeded across warm trials",
      );
      expect(() => crypto.generatePrimeSync(32, { bigint: true })).toThrow(
        "Bun BoringSSL CTR-DRBG cannot be reseeded across warm trials",
      );

      const jwk = {
        kty: "EC",
        crv: "P-256",
        x: "f83OJ3D2xF1Bg8vub9tLe1gHMzV76e8Tus9uPHvRVEU",
        y: "x_FEzRu9m36HLN_tue659LNpXW6pCyStikYjKIWI5a0",
        d: "jpsQnnGQmL-YBIffH1136cspYG6-0iY7X1fCE9-E9LI",
      };
      const key = await globalThis.crypto.subtle.importKey(
        "jwk",
        jwk,
        { name: "ECDSA", namedCurve: "P-256" },
        false,
        ["sign"],
      );
      await expect(
        globalThis.crypto.subtle.sign(
          { name: "ECDSA", hash: "SHA-256" },
          key,
          new TextEncoder().encode("hello"),
        ),
      ).rejects.toThrow("Bun BoringSSL CTR-DRBG cannot be reseeded across warm trials");
    } finally {
      await ctrl._endTest();
    }
  });
});
