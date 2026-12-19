/**
 * The test under the real `tear test` (multi-process: the test's driver, the client host and the
 * worker host): the fixed app passes with every stream random, and each planted bug is found,
 * shrunk and replays from its token. Needs a `tear` binary: `TEAR_BIN`, else
 * `target/release/tear` or `target/debug/tear` at the repository root; skipped without one.
 */
import { existsSync } from "node:fs";
import { describe, expect, test } from "bun:test";

import { fileURLToPath } from "node:url";
const root = fileURLToPath(new URL("../../..", import.meta.url));
const ext = process.platform === "win32" ? ".exe" : "";
const tear = [process.env["TEAR_BIN"], `${root}target/release/tear${ext}`, `${root}target/debug/tear${ext}`].find((p) => p !== undefined && existsSync(p));
const booking = fileURLToPath(new URL("../booking.system.ts", import.meta.url));

function run(...args: string[]): { code: number | null; out: string } {
  const p = Bun.spawnSync([tear!, "test", booking, ...args], { stdout: "pipe", stderr: "pipe" });
  return { code: p.exitCode, out: p.stdout.toString() + p.stderr.toString() };
}

describe.skipIf(tear === undefined)("tear test booking.system.ts", () => {
  test("the fixed app passes 100 runs with every stream random, identically twice", () => {
    const r = run("--runs", "100", "--schedule", "random", "--twice");
    expect(r.out).toContain("PASS");
    expect(r.out).toMatch(/--twice: both runs made the same \d+ exchanges/);
    expect(r.code).toBe(0);
  }, 600_000);

  for (const [bug, failure] of [
    ["check-then-act-across-fetch", /assert:(held-while-charging|charge-on-live-hold|no-double-sell)/],
    ["alarm-races-pay", /assert:charge-on-live-hold/],
    ["duplicate-email-on-redelivery", /assert:one-email-per-sale/],
  ] as const) {
    test(`${bug}: found, and its token replays it`, () => {
      const found = run("--runs", "500", "--schedule", "random", "--bug-name", bug);
      expect(found.code).toBe(1);
      expect(found.out).toMatch(failure);
      const token = /--replay (tpbt1_\S+)/.exec(found.out)![1]!;
      for (let i = 0; i < 3; i++) {
        const again = run("--bug-name", bug, "--replay", token);
        expect(again.code).toBe(1);
        expect(again.out).toMatch(failure);
      }
    }, 600_000);
  }
});
