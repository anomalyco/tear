import { describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { assume } from "../src/engine/context.ts";

/**
 * What external users install is @anomaly/tear, whose property-testing entry is
 * @anomaly/tear/pbt. Runtime errors must name that package, not the internal workspace
 * name @tear/pbt.
 */
const SOURCES = [
  "engine/context.ts",
  "adapters/vitest/index.ts",
  "adapters/jest/index.ts",
  "core/wasm.ts",
] as const;

describe("runtime messages name the published package", () => {
  test("assume() outside a property names @anomaly/tear/pbt", () => {
    expect(() => assume(true)).toThrow("@anomaly/tear/pbt property execution context");
  });

  test("the jest adapter names the published package when Jest's test() is missing", () => {
    // A child bun process has no host runner's global test(), so the adapter reaches its error.
    const code = [
      'const { createJestPropTest } = await import("@tear/pbt/jest");',
      'const { gen, property } = await import("@tear/pbt");',
      "try {",
      '  createJestPropTest()("no-jest", property(gen.bool(), () => {}));',
      "} catch (err) {",
      "  console.log(err.message);",
      "}",
    ].join("\n");
    const run = spawnSync("bun", ["-e", code], {
      cwd: fileURLToPath(new URL("..", import.meta.url)),
      encoding: "utf8",
    });
    expect(run.status).toBe(0);
    expect(run.stdout).toContain("@anomaly/tear/pbt/jest could not locate Jest's test()");
    expect(run.stdout).not.toContain("@tear/pbt/jest");
  });

  test("no runtime error string still names the unpublished @tear/pbt", () => {
    for (const rel of SOURCES) {
      const source = readFileSync(fileURLToPath(new URL("../src/" + rel, import.meta.url)), "utf8");
      expect({ rel, stale: /["']@tear\/pbt/.test(source) }).toEqual({ rel, stale: false });
      expect({ rel, published: source.includes("@anomaly/tear/pbt") }).toEqual({ rel, published: true });
    }
  });
});
