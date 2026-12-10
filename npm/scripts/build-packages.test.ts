import { expect, test } from "bun:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { REPO_ROOT, coreCompileUnits, stageSkill, unitSources } from "./build-packages.ts";

// The conformance runner and its DSL are test-only. They must not be compiled into
// @anomaly/tear/pbt: the published package should carry the library, not tear's own fixtures harness.
const distRoot = path.join(REPO_ROOT, "npm", "tear", "dist");
const pbt = coreCompileUnits(REPO_ROOT, distRoot).find((unit) => unit.label === "@anomaly/tear/pbt");
if (!pbt) throw new Error("build-packages: no @anomaly/tear/pbt compile unit");

const relative = (file: string) => path.relative(pbt.srcDir, file).split(path.sep).join("/");
const sources = unitSources(pbt).tsFiles.map(relative);

test("@anomaly/tear/pbt ships its library sources", () => {
  expect(sources).toContain("index.ts");
  expect(sources).toContain("sample.ts");
  expect(sources).toContain("adapters/bun/index.ts");
});

test("@anomaly/tear/pbt ships no conformance runner or DSL", () => {
  expect(sources).not.toContain("conformance-runner.ts");
  expect(sources.filter((rel) => rel === "conformance" || rel.startsWith("conformance/"))).toEqual([]);
});

test("stageSkill copies the repository's agent skill into @anomaly/tear, byte for byte", () => {
  const repo = fs.mkdtempSync(path.join(os.tmpdir(), "tear-skill-"));
  try {
    const body = Buffer.from("# the tear skill\n\nGenerated copy, never committed.\n");
    fs.mkdirSync(path.join(repo, "skills", "tear"), { recursive: true });
    fs.writeFileSync(path.join(repo, "skills", "tear", "SKILL.md"), body);

    stageSkill(repo);
    const copied = path.join(repo, "npm", "tear", "skills", "tear", "SKILL.md");
    expect(fs.readFileSync(copied).equals(body)).toBe(true);

    // A missing source must fail the build, not ship a package without the skill.
    fs.rmSync(path.join(repo, "skills"), { recursive: true, force: true });
    expect(() => stageSkill(repo)).toThrow(/missing agent skill/);
  } finally {
    fs.rmSync(repo, { recursive: true, force: true });
  }
});
