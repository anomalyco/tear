import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { gen } from "@tear/pbt";

const SKILL = path.join(
  path.dirname(fileURLToPath(import.meta.url)),
  "..",
  "..",
  "..",
  "skills",
  "tear",
  "SKILL.md",
);

describe("the shipped agent skill matches the shipped API", () => {
  // The skill is what an agent reads before its first run: a generator it names that the package
  // does not export fails that first run (issue #5: `gen.boolean is not a function`).
  test("every gen.* generator the skill names exists", () => {
    const text = readFileSync(SKILL, "utf8");
    const names = new Set(
      [...text.matchAll(/\bgen\.([A-Za-z][A-Za-z0-9]*)\s*\(/g)].map((match) => match[1]!),
    );
    expect(names.size).toBeGreaterThan(5);
    const missing = [...names].filter((name) => !(name in gen));
    expect(missing).toEqual([]);
  });
});
