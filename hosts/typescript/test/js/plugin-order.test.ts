/** An app's own Bun loader for .tsx still wins, registered before or after tear's. */
import { describe, expect, test } from "bun:test";
import { join } from "node:path";

const fixture = join(import.meta.dir, "fixtures", "plugin-order.ts");

function run(mode: string) {
  const proc = Bun.spawnSync({ cmd: [process.execPath, fixture, mode], stdout: "pipe", stderr: "pipe" });
  expect(proc.stderr.toString()).toBe("");
  expect(proc.exitCode).toBe(0);
  return JSON.parse(proc.stdout.toString().trim()) as { plain: string; lazy: string; load: string };
}

describe("import tracking plugin order", () => {
  test("a user plugin registered after tear's transforms .tsx files, with and without a dynamic import", () => {
    expect(run("after")).toEqual({ plain: "USER", lazy: "USER", load: "function" });
  });

  test("a user plugin registered before tear's already wins", () => {
    expect(run("before")).toEqual({ plain: "USER", lazy: "USER", load: "function" });
  });

  test.skipIf(process.versions.bun !== undefined && Bun.semver.satisfies(Bun.version, "<1.5.0"))(
    "a user handler returning undefined falls through to Bun's loader",
    () => {
      expect(run("undef")).toEqual({ plain: "orig", lazy: "orig", load: "function" });
    },
  );
});
