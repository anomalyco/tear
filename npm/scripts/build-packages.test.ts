import { expect, test } from "bun:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { REPO_ROOT, coreCompileUnits, stageSkill, stageTypeScript, unitSources } from "./build-packages.ts";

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

test("the packaged Jest transformer loads the bundled compiler only for the full transform", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "tear-compiler-"));
  try {
    fs.copyFileSync(path.join(REPO_ROOT, "npm/tear/package.json"), path.join(dir, "package.json"));
    fs.copyFileSync(path.join(REPO_ROOT, "runners/jest/src/ts-transform.cjs"), path.join(dir, "transform.cjs"));
    stageTypeScript(path.join(dir, "dist"));
    // Run outside the workspace so a missing compiler cannot resolve through our devDependencies.
    const run = Bun.spawnSync(["node", "-e", `
      const assert = require("node:assert/strict");
      const transform = require("./transform.cjs");
      const compiler = require.resolve("#typescript");
      const file = process.cwd() + "/test.ts";
      const source = "export const value: number = 1;";
      const esm = { supportsStaticESM: true };
      transform.getCacheKey(source, file, esm);
      if (require("node:module").stripTypeScriptTypes) transform.process(source, file, esm);
      assert.equal(require.cache[compiler], undefined);
      const { code } = transform.process("export enum E { A = 42 }", file, {});
      const result = {};
      new Function("exports", code)(result);
      assert.equal(result.E.A, 42);
      assert.equal(require.cache[compiler].exports.version, require("#typescript/package.json").version);
      const ts7 = process.argv[1];
      const jsx = transform.process("export const hello = <p />", ts7 + "/sample.tsx", esm);
      assert.match(jsx.code, /react\\/jsx-runtime/);
    `, REPO_ROOT], { cwd: dir });
    expect(run.stderr.toString()).toBe("");
    expect(run.exitCode).toBe(0);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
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
