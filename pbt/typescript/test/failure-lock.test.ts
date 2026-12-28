import { spawnSync } from "node:child_process";
import { mkdtempSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, test } from "bun:test";

for (const scenario of ["path-budget", "acquire", "readdir", "reap-marker", "reap-empty", "release-marker", "release-empty"]) {
  test("saved-failure lock: " + scenario, () => {
    const dir = mkdtempSync(join(tmpdir(), "tear-failure-lock-"));
    try {
      const child = spawnSync(process.execPath, [
        join(import.meta.dir, "fixtures/failure-lock-worker.mjs"), dir, scenario,
      ], { encoding: "utf8", timeout: 10_000 });
      if (child.error) throw child.error;
      expect(child.status, child.stdout + child.stderr).toBe(0);
      expect(readdirSync(dir)).toEqual(["a".repeat(100) + ".jsonl"]);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
}
