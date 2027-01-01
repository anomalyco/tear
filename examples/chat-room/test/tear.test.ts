/**
 * The test under the real `tear test`: the fixed app passes with every stream random, and the
 * planted bug is found and replays from its token. Needs a `tear` binary: `TEAR_BIN`, else
 * `target/release/tear` or `target/debug/tear` at the repository root; skipped without one.
 */
import { existsSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { describe, expect, test } from "bun:test";

const root = fileURLToPath(new URL("../../..", import.meta.url));
const ext = process.platform === "win32" ? ".exe" : "";
const tear = [process.env["TEAR_BIN"], `${root}target/release/tear${ext}`, `${root}target/debug/tear${ext}`].find((p) => p !== undefined && existsSync(p));
const room = fileURLToPath(new URL("../room.system.ts", import.meta.url));

function run(...args: string[]): { code: number | null; out: string } {
  const p = Bun.spawnSync([tear!, "test", room, ...args], { stdout: "pipe", stderr: "pipe" });
  return { code: p.exitCode, out: p.stdout.toString() + p.stderr.toString() };
}

describe.skipIf(tear === undefined)("tear test room.system.ts", () => {
  test("the fixed app passes 100 runs with every stream random, identically twice", () => {
    const r = run("--runs", "100", "--schedule", "random", "--twice");
    expect(r.out).toContain("PASS");
    expect(r.out).toMatch(/--twice: both runs made the same \d+ exchanges/);
    expect(r.code).toBe(0);
  }, 600_000);

  test("check-before-fetch: found, and its token replays it", () => {
    const found = run("--runs", "100", "--schedule", "random", "--plant-bug");
    expect(found.code).toBe(1);
    expect(found.out).toMatch(/assert:over-limit/);
    const token = /--replay (tpbt1_\S+)/.exec(found.out)![1]!;
    const again = run("--plant-bug", "--replay", token);
    expect(again.code).toBe(1);
    expect(again.out).toMatch(/assert:over-limit/);
  }, 600_000);
});
