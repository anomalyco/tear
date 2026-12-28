// Exercise the actual filesystem, injecting sharing violations not reproducible on Linux.
// Each child has its own copy of the built-in module; no mocks leak into other suites.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import fs from "node:fs";
import { hostname } from "node:os";
import { join, relative, sep } from "node:path";
import { mock } from "bun:test";

const [dir, scenario] = process.argv.slice(2);
const testId = "a".repeat(100);
const lock = join(dir, testId + ".jsonl.lock");
const reaping = ["readdir", "reap-marker", "reap-empty"].includes(scenario);
let deadMarker;
if (reaping) {
  // Also cover an owner directory left by the previous, full-host-hash format.
  const exited = spawnSync(process.execPath, ["-e", "process.exit(0)"]);
  assert.equal(exited.status, 0);
  const host = createHash("sha256").update(hostname()).digest("hex");
  deadMarker = join(lock, host + "-" + exited.pid + "-0123456789abcdef");
  fs.mkdirSync(lock);
  fs.writeFileSync(deadMarker, "");
}
let injected = 0;
const wrapped = { ...fs };
for (const op of ["mkdirSync", "writeFileSync", "renameSync", "readdirSync", "unlinkSync", "rmdirSync"]) {
  wrapped[op] = (path, ...args) => {
    if (scenario === "path-budget" && typeof path === "string") {
      const rel = relative(dir, path);
      // A 100-character ID fits with an 80-character workspace prefix.
      assert.ok(80 + rel.length < 260 && rel.split(sep).every(n => n.length <= 143), rel);
    }
    const target = (op === "renameSync" && args[0] === lock) ? "acquire"
      : op === "readdirSync" && path === lock ? "readdir"
      : op === "unlinkSync" && path === deadMarker ? "reap-marker"
      : op === "unlinkSync" && typeof path === "string" && path.startsWith(lock + sep) ? "release-marker"
      : op === "rmdirSync" && path === lock ? (reaping ? "reap-empty" : "release-empty") : null;
    if (target === scenario && injected === 0) {
      injected++;
      const code = op === "unlinkSync" ? "EACCES" : op === "readdirSync" ? "EPERM" : "EBUSY";
      throw Object.assign(new Error("injected " + code + " on " + target), { code });
    }
    return fs[op](path, ...args);
  };
}
mock.module("node:fs", () => wrapped);
const { FailureFile } = await import("../../src/engine/failure-db.ts");
const file = new FailureFile(testId, dir);
const entry = { v: 1, testId, origin: { property: "p", operator: "o", verdict: "assertionFailed" }, token: "tpbt1_fixture", flaky: false, recordedAt: "" };
assert.equal(file.update(() => [entry]), file.path);
assert.deepEqual(file.load(), [entry]);
assert.equal(injected, scenario === "path-budget" ? 0 : 1);
