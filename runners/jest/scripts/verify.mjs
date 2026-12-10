import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import {
  parseRunnerOptions,
  resolveEpochNs,
  resolveWatchdogMs,
  serializeRunnerOptions,
} from "../src/options.ts";
import crypto from "node:crypto";
import fs from "node:fs";
import { createRequire } from "node:module";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const here = path.dirname(fileURLToPath(import.meta.url));
const pkgRoot = path.resolve(here, "..");
const repoRoot = path.resolve(pkgRoot, "..", "..");
const jestRequire = createRequire(import.meta.url);
const jestPkgPath = jestRequire.resolve("jest/package.json");
const jestBinField = JSON.parse(fs.readFileSync(jestPkgPath, "utf8")).bin;
const JEST_ENTRY = path.resolve(
  path.dirname(jestPkgPath),
  typeof jestBinField === "string" ? jestBinField : jestBinField.jest,
);
const mainConfig = path.join(pkgRoot, "jest.config.mjs");
const fixturesConfig = path.join(pkgRoot, "test", "fixtures", "jest.fixtures.config.mjs");
const injectGlobalsFalseConfig = path.join(
  pkgRoot,
  "test",
  "fixtures",
  "jest.inject-globals-false.config.mjs",
);

function isExecutable(p) {
  try {
    const st = fs.statSync(p);
    if (!st.isFile()) return false;
    if (process.platform !== "win32") fs.accessSync(p, fs.constants.X_OK);
    return true;
  } catch {
    return false;
  }
}

function resolveTearBinEnv() {
  if (process.env.TEAR_BIN && process.env.TEAR_BIN.trim().length > 0) {
    return process.env.TEAR_BIN;
  }
  const binName = process.platform === "win32" ? "tear.exe" : "tear";
  const candidates = [];
  if (process.env.CARGO_TARGET_DIR) {
    candidates.push(
      path.join(process.env.CARGO_TARGET_DIR, "release", binName),
      path.join(process.env.CARGO_TARGET_DIR, "debug", binName),
    );
  }
  candidates.push(
    path.join(repoRoot, "target", "release", binName),
    path.join(repoRoot, "target", "debug", binName),
  );
  for (const c of candidates) {
    if (isExecutable(c)) return c;
  }
  return undefined;
}

const resolvedTearBin = resolveTearBinEnv();

function buildNodeOptions() {
  const existing = (process.env.NODE_OPTIONS ?? "").trim();
  if (existing.includes("--experimental-vm-modules")) return existing;
  return existing ? `${existing} --experimental-vm-modules` : "--experimental-vm-modules";
}

function runJest(args, extraEnv = {}) {
  const start = Date.now();
  const env = {
    ...process.env,
    NODE_OPTIONS: buildNodeOptions(),
    ...(resolvedTearBin !== undefined ? { TEAR_BIN: resolvedTearBin } : {}),
    ...extraEnv,
  };
  const res = spawnSync(process.execPath, [JEST_ENTRY, ...args], {
    cwd: pkgRoot,
    env,
    encoding: "utf8",
    maxBuffer: 20 * 1024 * 1024,
  });
  const wallMs = Date.now() - start;
  return {
    status: res.status,
    stdout: res.stdout ?? "",
    stderr: res.stderr ?? "",
    wallMs,
  };
}

function extractFingerprints(stdout) {
  const fps = [];
  for (const line of stdout.split(/\r?\n/)) {
    const idx = line.indexOf("__TEAR_FP__ ");
    if (idx === -1) continue;
    const jsonStr = line.slice(idx + "__TEAR_FP__ ".length);
    fps.push(JSON.parse(jsonStr));
  }
  fps.sort((a, b) => {
    const f = a.file.localeCompare(b.file);
    return f !== 0 ? f : a.test.localeCompare(b.test);
  });
  return fps;
}

function sha256(buf) {
  return crypto.createHash("sha256").update(buf).digest("hex");
}

function countProcessesMatching(marker) {
  if (process.platform === "win32") {
    const ps = spawnSync(
      "powershell",
      ["-NoProfile", "-Command", "Get-CimInstance Win32_Process | Select-Object -ExpandProperty CommandLine"],
      { encoding: "utf8", windowsHide: true },
    );
    if (ps.status !== 0) return -1;
    let count = 0;
    for (const line of ps.stdout.split(/\r?\n/)) {
      if (line.includes(marker)) count++;
    }
    return count;
  }
  const ps = spawnSync("ps", ["-eo", "pid,args"], { encoding: "utf8" });
  if (ps.status !== 0) return -1;
  let count = 0;
  for (const line of ps.stdout.split(/\r?\n/)) {
    if (line.includes(marker)) count++;
  }
  return count;
}

const tmpDir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "tear-jest-verify-")));
let tmpCleaned = false;
function cleanupTmpDir() {
  if (tmpCleaned) return;
  tmpCleaned = true;
  fs.rmSync(tmpDir, { recursive: true, force: true });
}
process.once("exit", cleanupTmpDir);
for (const sig of ["SIGINT", "SIGTERM"]) {
  process.once(sig, () => {
    cleanupTmpDir();
    process.exit(sig === "SIGINT" ? 130 : 143);
  });
}

try {
  // 1. Run full suite twice with --maxWorkers=4 and assert 0-byte diff
  const run1JsonPath = path.join(tmpDir, "jest-run1.json");
  const run2JsonPath = path.join(tmpDir, "jest-run2.json");

  const run1 = runJest(["--config", mainConfig, "--maxWorkers=4", "--json", `--outputFile=${run1JsonPath}`]);
  if (run1.status !== 0) {
    console.error("Run 1 failed:\n", run1.stdout, run1.stderr);
    process.exit(1);
  }
  const run2 = runJest(["--config", mainConfig, "--maxWorkers=4", "--json", `--outputFile=${run2JsonPath}`]);
  if (run2.status !== 0) {
    console.error("Run 2 failed:\n", run2.stdout, run2.stderr);
    process.exit(1);
  }

  const jestReport1 = JSON.parse(fs.readFileSync(run1JsonPath, "utf8"));
  const jestReport2 = JSON.parse(fs.readFileSync(run2JsonPath, "utf8"));
  assert.equal(jestReport1.numPassedTestSuites, 7, "Run 1: expected 7 passed suites");
  assert.equal(jestReport1.numPassedTests, 16, "Run 1: expected 16 passed tests");
  assert.equal(jestReport2.numPassedTestSuites, 7, "Run 2: expected 7 passed suites");
  assert.equal(jestReport2.numPassedTests, 16, "Run 2: expected 16 passed tests");

  const fps1 = extractFingerprints(run1.stdout);
  const fps2 = extractFingerprints(run2.stdout);
  assert.equal(fps1.length, 11, `Expected 11 DST fingerprints, got ${fps1.length}`);

  const fp1Buf = Buffer.from(JSON.stringify(fps1, null, 2) + "\n");
  const fp2Buf = Buffer.from(JSON.stringify(fps2, null, 2) + "\n");
  assert.equal(Buffer.compare(fp1Buf, fp2Buf), 0, "Run 1 and Run 2 fingerprints differ!");
  const fpSha = sha256(fp1Buf);

  assert.ok(run1.wallMs < 15_000, `Full suite Run 1 took ${run1.wallMs}ms wall (expected < 15000ms)`);
  console.log(`[PASS] 1. Full suite x2 (--maxWorkers=4): 7/7 suites, 16/16 tests, 11 fingerprints, 0-byte diff (sha256=${fpSha}, run1 wall=${run1.wallMs}ms)`);

  // 2. Standalone -t "isolation B" must match full-run isolation B byte-for-byte
  const isoSolo = runJest(["--config", mainConfig, "test/isolation.dst.test.mjs", "-t", "isolation B"]);
  assert.equal(isoSolo.status, 0, `Standalone -t "isolation B" failed: ${isoSolo.stderr}`);
  const soloFps = extractFingerprints(isoSolo.stdout);
  assert.equal(soloFps.length, 1, "Expected 1 fingerprint from standalone isolation B");
  const fullIsoB = fps1.find((f) => f.file === "test/isolation.dst.test.mjs" && f.test === "isolation B");
  assert.ok(fullIsoB, "Missing isolation B in full run");
  assert.deepEqual(soloFps[0], fullIsoB, "Standalone -t isolation B differed from full run!");
  console.log(`[PASS] 2. Standalone -t "isolation B" matches full-run isolation B byte-for-byte (uuid=${fullIsoB.data.uuid})`);

  // 3. Planted assertion failure -> exit 1 + clean Jest diff
  const planted = runJest(["--config", fixturesConfig, "test/fixtures/planted-failure.dst.test.mjs"]);
  assert.equal(planted.status, 1, `Expected planted failure to exit 1, got ${planted.status}`);
  const plantedOut = planted.stdout + planted.stderr;
  assert.match(plantedOut, /Expected:\s*3/, "Planted failure missing Expected: 3");
  assert.match(plantedOut, /Received:\s*2/, "Planted failure missing Received: 2");
  console.log("[PASS] 3. Planted assertion failure exited 1 with clean Jest diff");

  // 4. failOnLeakedTimers -> exit 1 on leaked ref'd timer, PASS on clean/unref'd/afterEach-cleaned/explicit-30s-timeout tests
  const leaked = runJest(
    ["--config", fixturesConfig, "test/fixtures/leaked-timer.dst.test.mjs"],
    { TEAR_DST_FAIL_ON_LEAKED_TIMERS: "1" },
  );
  assert.equal(leaked.status, 1, `Expected leaked timer to exit 1, got ${leaked.status}`);
  const leakedOut = leaked.stdout + leaked.stderr;
  assert.match(leakedOut, /Leaked 1 ref'd timer\(s\)/, `Leaked timer error missing expected message: ${leakedOut}`);

  const cleanStrict = runJest(
    ["--config", mainConfig, "test/compliance.dst.test.mjs", "test/isolation.dst.test.mjs"],
    { TEAR_DST_FAIL_ON_LEAKED_TIMERS: "1" },
  );
  assert.equal(
    cleanStrict.status,
    0,
    `Clean/afterEach-cleaned/30s-timeout/unref tests failed under failOnLeakedTimers=1:\n${cleanStrict.stdout}\n${cleanStrict.stderr}`,
  );
  console.log("[PASS] 4. failOnLeakedTimers caught leaked ref'd timer (and passed 30s explicit timeout + top-level afterEach cleanup + unref)");

  // 5. isolate: "test" cold-per-test isolation + --json numPassedTestSuites + case-insensitive/duplicate titles + afterAll throw
  const coldFileMode = runJest(
    ["--config", fixturesConfig, "test/fixtures/cold-per-test.dst.test.mjs"],
    { TEAR_DST_ISOLATE: "file" },
  );
  assert.equal(coldFileMode.status, 1, "Expected module singleton test to FAIL under isolate=file");

  const coldJsonPath = path.join(tmpDir, "cold-per-test.json");
  const coldTestMode = runJest(
    ["--config", fixturesConfig, "test/fixtures/cold-per-test.dst.test.mjs", "--json", `--outputFile=${coldJsonPath}`],
    { TEAR_DST_ISOLATE: "test" },
  );
  assert.equal(
    coldTestMode.status,
    0,
    `Expected module singleton test to PASS under isolate=test: ${coldTestMode.stdout}\n${coldTestMode.stderr}`,
  );
  const coldReport = JSON.parse(fs.readFileSync(coldJsonPath, "utf8"));
  assert.equal(coldReport.numPassedTestSuites, 1, "isolate=test: expected numPassedTestSuites === 1");
  assert.equal(coldReport.numPendingTestSuites, 0, "isolate=test: expected numPendingTestSuites === 0");
  assert.equal(coldReport.numPassedTests, 2, "isolate=test: expected 2 passed tests");

  const edgeJsonPath = path.join(tmpDir, "isolate-edge.json");
  const edgeTestMode = runJest(
    ["--config", fixturesConfig, "test/fixtures/isolate-edge-cases.dst.test.mjs", "--json", `--outputFile=${edgeJsonPath}`],
    { TEAR_DST_ISOLATE: "test" },
  );
  assert.equal(
    edgeTestMode.status,
    0,
    `isolate=test edge cases failed:\n${edgeTestMode.stdout}\n${edgeTestMode.stderr}`,
  );
  const edgeReport = JSON.parse(fs.readFileSync(edgeJsonPath, "utf8"));
  assert.equal(edgeReport.numPassedTestSuites, 1, "isolate=test edge: expected numPassedTestSuites === 1");
  assert.equal(edgeReport.numPendingTestSuites, 0, "isolate=test edge: expected numPendingTestSuites === 0");
  assert.equal(edgeReport.numPassedTests, 4, "isolate=test edge: expected 4 passed tests (case-insensitive + duplicates)");
  assert.equal(edgeReport.numPendingTests, 1, "isolate=test edge: expected 1 skipped test");

  const afterAllJsonPath = path.join(tmpDir, "afterall-throw.json");
  const afterAllThrow = runJest(
    ["--config", fixturesConfig, "test/fixtures/isolate-afterall-throw.dst.test.mjs", "--json", `--outputFile=${afterAllJsonPath}`],
    { TEAR_DST_ISOLATE: "test" },
  );
  assert.equal(afterAllThrow.status, 1, "isolate=test: expected afterAll throw to exit 1");
  assert.match(afterAllThrow.stdout + afterAllThrow.stderr, /afterAll boom/, "isolate=test: missing afterAll error");
  // t07-05: identical suite-level afterAll failureMessage must be deduplicated (not repeated N times)
  const afterAllReport = JSON.parse(fs.readFileSync(afterAllJsonPath, "utf8"));
  const afterAllMsg = afterAllReport.testResults?.[0]?.message ?? "";
  const plainAfterAllMsg = afterAllMsg.replace(/\u001b\[[0-9;]*m/g, "");
  const boomHeaderMatches = plainAfterAllMsg.match(/afterAll boom/g) ?? [];
  // One formatted Jest failure block prints the message line + source code line (2 occurrences, not 2*N).
  assert.equal(boomHeaderMatches.length, 2, `t07-05: expected single deduplicated afterAll failure block (2 matches), got ${boomHeaderMatches.length}`);
  console.log("[PASS] 5. isolate=test verified (numPassedTestSuites=1, case-insensitive & duplicate titles, skipped tests, deduplicated afterAll throw)");

  // 6. injectGlobals: false
  const noGlobals = runJest(["--config", injectGlobalsFalseConfig]);
  assert.equal(
    noGlobals.status,
    0,
    `injectGlobals: false failed:\n${noGlobals.stdout}\n${noGlobals.stderr}`,
  );
  console.log("[PASS] 6. injectGlobals: false passed cleanly via TearJestEnvironment.handleTestEvent");

  // 7. Watchdog kill test (watchdogMs=800, kills worker + spawned grandchild, 0 stray workers, 0 orphan grandchildren)
  const watchdog = runJest(
    ["--config", fixturesConfig, "test/fixtures/watchdog-hang.dst.test.mjs"],
    { TEAR_DST_WATCHDOG_MS: "800" },
  );
  assert.notEqual(watchdog.status, 0, "Expected watchdog hang test to exit non-zero");
  assert.ok(watchdog.wallMs < 3000, `Watchdog took too long: ${watchdog.wallMs}ms (expected < 3000ms)`);
  const watchdogOut = watchdog.stdout + watchdog.stderr;
  assert.match(watchdogOut, /watchdog timeout \(800ms\)/, `Watchdog output missing timeout message: ${watchdogOut}`);
  const strayWorkers = countProcessesMatching(path.join(pkgRoot, "src", "worker.ts"));
  const strayGrandchildren = countProcessesMatching("__TEAR_WATCHDOG_GRANDCHILD__");
  assert.equal(strayWorkers, 0, `Found ${strayWorkers} stray worker process(es) after watchdog kill!`);
  assert.equal(strayGrandchildren, 0, `Found ${strayGrandchildren} orphan grandchild process(es) after watchdog kill!`);
  console.log(`[PASS] 7. Watchdog killed infinite loop + grandchild in ${watchdog.wallMs}ms (< 3000ms) with 0 stray workers and 0 orphan grandchildren`);

  // 8. t06-01 / t04-b7 / t06-08: circus timeouts never fire on virtual jumps (even 10yr / 50ms) and cannot be spoofed
  const circusTimeouts = runJest(
    ["--config", fixturesConfig, "test/fixtures/circus-timeouts.dst.test.mjs"],
    { TEAR_DST_FAIL_ON_LEAKED_TIMERS: "1" },
  );
  assert.equal(
    circusTimeouts.status,
    0,
    `t06-01/t04-b7/t06-08 circus timeouts failed:\n${circusTimeouts.stdout}\n${circusTimeouts.stderr}`,
  );
  console.log(`[PASS] 8. t06-01/t04-b7/t06-08: Jest timeouts survive 50ms/60s budgets + 10yr jump, and filter is unspoofable (${circusTimeouts.wallMs}ms)`);

  // 9. t07-04 / t11: user env vars + JEST_WORKER_ID are forwarded to Jest workers
  const workerEnv = runJest(
    ["--config", fixturesConfig, "test/fixtures/worker-env.dst.test.mjs"],
    { TEAR_ENV_CANARY: "canary-value", CI: "true" },
  );
  assert.equal(
    workerEnv.status,
    0,
    `t07-04/t11 worker env forwarding failed:\n${workerEnv.stdout}\n${workerEnv.stderr}`,
  );
  console.log("[PASS] 9. t07-04/t11: user env vars (TEAR_ENV_CANARY, CI, JEST_WORKER_ID) forwarded to Jest workers");

  // 10. t06-05 / t10-05: dst.* and attachRealm() errors are VM-realm Error/RangeError/TypeError/DOMException instances
  const realmErrors = runJest(["--config", fixturesConfig, "test/fixtures/realm-errors.dst.test.mjs"]);
  assert.equal(
    realmErrors.status,
    0,
    `t06-05/t10-05 realm error identity failed:\n${realmErrors.stdout}\n${realmErrors.stderr}`,
  );
  console.log("[PASS] 10. t06-05/t10-05: dst.* and attachRealm errors are VM-realm Error/RangeError/TypeError/DOMException");

  // 11. t07-01: test.concurrent fails loud in isolate:"file" and passes in isolate:"test"
  const concFile = runJest(
    ["--config", fixturesConfig, "test/fixtures/concurrent-file.dst.test.mjs"],
    { TEAR_DST_ISOLATE: "file" },
  );
  assert.equal(concFile.status, 1, "t07-01: expected test.concurrent in isolate=file to exit 1");
  assert.match(
    concFile.stdout + concFile.stderr,
    /test\.concurrent is not supported under isolate: "file"/,
    "t07-01: missing actionable test.concurrent error",
  );
  const concTest = runJest(
    ["--config", fixturesConfig, "test/fixtures/concurrent-file.dst.test.mjs"],
    { TEAR_DST_ISOLATE: "test" },
  );
  assert.equal(
    concTest.status,
    0,
    `t07-01: expected test.concurrent in isolate=test to pass:\n${concTest.stdout}\n${concTest.stderr}`,
  );
  console.log("[PASS] 11. t07-01: test.concurrent fails loud in isolate=file and passes in isolate=test");

  // 12. t07-03: duplicate test titles get distinct deterministic seeds in BOTH isolate=file and isolate=test
  for (const mode of ["file", "test"]) {
    const dupRes = runJest(
      ["--config", fixturesConfig, "test/fixtures/dup-title-seed.dst.test.mjs"],
      { TEAR_DST_ISOLATE: mode },
    );
    assert.equal(dupRes.status, 0, `t07-03 (${mode}) failed:\n${dupRes.stdout}\n${dupRes.stderr}`);
    const lines = dupRes.stdout
      .split(/\r?\n/)
      .filter((l) => l.includes("__DUP_SEED__ "))
      .map((l) => JSON.parse(l.slice(l.indexOf("__DUP_SEED__ ") + "__DUP_SEED__ ".length)));
    assert.equal(lines.length, 2, `t07-03 (${mode}): expected 2 seed records, got ${lines.length}`);
    assert.notEqual(lines[0].seed, lines[1].seed, `t07-03 (${mode}): duplicate titles got identical seeds!`);
    assert.notEqual(lines[0].uuid, lines[1].uuid, `t07-03 (${mode}): duplicate titles got identical UUIDs!`);
  }
  console.log("[PASS] 12. t07-03: duplicate test titles get distinct deterministic seeds in both isolate=file and isolate=test");

  // 13. t07-06: isolate=test snapshot obsolete/unchecked counts are not inflated by N
  const snapJsonPath = path.join(tmpDir, "isolate-snap.json");
  const snapRes = runJest(
    ["--config", fixturesConfig, "test/fixtures/isolate-snapshots.dst.test.mjs", "--json", `--outputFile=${snapJsonPath}`],
    { TEAR_DST_ISOLATE: "test" },
  );
  const snapReport = JSON.parse(fs.readFileSync(snapJsonPath, "utf8"));
  assert.equal(snapReport.numPassedTests, 2, `t07-06: expected 2 passed tests, got ${snapReport.numPassedTests}`);
  assert.equal(snapReport.snapshot?.matched, 2, `t07-06: expected 2 matched snapshots, got ${snapReport.snapshot?.matched}`);
  assert.equal(snapReport.snapshot?.unchecked, 2, `t07-06: expected 2 unchecked/obsolete snapshots, got ${snapReport.snapshot?.unchecked}`);
  const uncheckedKeys = [...(snapReport.snapshot?.uncheckedKeysByFile?.[0]?.keys ?? [])].sort();
  assert.deepEqual(
    uncheckedKeys,
    ["snap old 1", "snap one 2"],
    `t07-06: unexpected uncheckedKeys: ${JSON.stringify(snapReport.snapshot?.uncheckedKeysByFile)}`,
  );
  console.log("[PASS] 13. t07-06: isolate=test snapshot obsolete/unchecked counts match isolate=file (matched=2, unchecked=2: snap old 1 + snap one 2)");

  // 14. t07-07: option validation rejects invalid epochMs and watchdogMs with RangeError
  for (const badEpoch of [NaN, Infinity, -Infinity, -1]) {
    assert.throws(() => serializeRunnerOptions({ epochMs: badEpoch }), RangeError);
    assert.throws(() => parseRunnerOptions({ epochMs: badEpoch }), RangeError);
    assert.throws(() => resolveEpochNs({ epochMs: badEpoch }), RangeError);
  }
  for (const badWatchdog of [0, -10, NaN, Infinity]) {
    assert.throws(() => serializeRunnerOptions({ watchdogMs: badWatchdog }), RangeError);
    assert.throws(() => parseRunnerOptions({ watchdogMs: badWatchdog }), RangeError);
    assert.throws(() => resolveWatchdogMs({ watchdogMs: badWatchdog }), RangeError);
  }
  console.log("[PASS] 14. t07-07: invalid epochMs and watchdogMs rejected with RangeError");

  // 15. T09-BUG-01 / T09-BUG-02 / T09-BUG-03 (Linux): normal-exit child cleanup, external SIGKILL tree reap, SIGINT sandbox cleanup
  if (process.platform === "linux") {
    const countByEnvMarker = (marker) => {
      let count = 0;
      for (const entry of fs.readdirSync("/proc")) {
        if (!/^\d+$/.test(entry)) continue;
        const pid = Number(entry);
        if (pid === process.pid) continue;
        try {
          if (fs.readFileSync(`/proc/${pid}/environ`, "utf8").includes(marker)) count++;
        } catch {}
      }
      return count;
    };

    // T09-BUG-01: passing test spawns unref'd background child -> 0 survivors after exit 0
    const bgMarker = `TEAR_JEST_T09_BG_${process.pid}_${Date.now()}`;
    const bgRes = runJest(
      ["--config", fixturesConfig, "test/fixtures/bg-child-pass.dst.test.mjs", "--maxWorkers=1"],
      { TEAR_T09_MARKER: bgMarker },
    );
    assert.equal(bgRes.status, 0, `T09-BUG-01 passing bg-child test failed:\n${bgRes.stdout}\n${bgRes.stderr}`);
    assert.equal(countByEnvMarker(`TEAR_T09_MARKER=${bgMarker}`), 0, "T09-BUG-01: background child survived normal worker exit!");
    console.log("[PASS] 15a. T09-BUG-01: passing test background child reaped on normal worker exit (survivors=0)");

    // T09-BUG-02: external SIGKILL of worker reaps 2-level child tree
    const killMarker = `TEAR_JEST_T09_KILL_${process.pid}_${Date.now()}`;
    const killStart = Date.now();
    await new Promise((resolve, reject) => {
      const proc = spawn(
        process.execPath,
        [JEST_ENTRY, "--config", fixturesConfig, "test/fixtures/kill-tree.dst.test.mjs", "--maxWorkers=1"],
        {
          cwd: pkgRoot,
          env: {
            ...process.env,
            NODE_OPTIONS: buildNodeOptions(),
            ...(resolvedTearBin !== undefined ? { TEAR_BIN: resolvedTearBin } : {}),
            TEAR_DST_WATCHDOG_MS: "15000",
            TEAR_T09_MARKER: killMarker,
          },
          stdio: ["ignore", "pipe", "pipe"],
        },
      );
      let out = "";
      let killed = false;
      const killWorkerOnce = () => {
        if (killed || !proc.pid) return;
        killed = true;
        const procs = [];
        for (const e of fs.readdirSync("/proc")) {
          if (!/^\d+$/.test(e)) continue;
          try {
            const cmd = fs.readFileSync(`/proc/${e}/cmdline`, "utf8").split("\0").join(" ");
            const stat = fs.readFileSync(`/proc/${e}/stat`, "utf8");
            const f = stat.slice(stat.lastIndexOf(")") + 2).split(" ");
            procs.push({ pid: Number(e), ppid: Number(f[1]), cmd });
          } catch {}
        }
        const tree = new Set([proc.pid]);
        let changed = true;
        while (changed) {
          changed = false;
          for (const p of procs) {
            if (!tree.has(p.pid) && tree.has(p.ppid)) {
              tree.add(p.pid);
              changed = true;
            }
          }
        }
        const worker = procs.find((p) => tree.has(p.pid) && p.cmd.includes("runners/jest/src/worker.ts"));
        assert.ok(worker, "T09-BUG-02: failed to locate Jest worker.ts process");
        try {
          process.kill(worker.pid, "SIGKILL");
        } catch {}
      };
      proc.stdout.on("data", (d) => {
        out += d.toString();
        if (out.includes("__TEAR_JEST_KILL_TREE_READY__")) killWorkerOnce();
      });
      proc.once("exit", () => resolve());
      proc.once("error", reject);
    });
    const killWallMs = Date.now() - killStart;
    assert.equal(countByEnvMarker(`TEAR_T09_MARKER=${killMarker}`), 0, "T09-BUG-02: descendant tree survived worker SIGKILL!");
    assert.ok(killWallMs < 6000, `T09-BUG-02: Jest stalled ${killWallMs}ms after worker SIGKILL (expected < 6000ms)`);
    console.log(`[PASS] 15b. T09-BUG-02: externally SIGKILLed Jest worker reaped all descendants in ${killWallMs}ms (survivors=0)`);

    // T09-BUG-03: SIGINT cleans up all /tmp/tear-dst-* sandboxes
    const sigintTmp = fs.mkdtempSync(path.join(tmpDir, "sigint-tmp-"));
    await new Promise((resolve, reject) => {
      const proc = spawn(
        process.execPath,
        [JEST_ENTRY, "--config", fixturesConfig, "test/fixtures/kill-tree.dst.test.mjs", "--maxWorkers=1"],
        {
          cwd: pkgRoot,
          env: {
            ...process.env,
            NODE_OPTIONS: buildNodeOptions(),
            ...(resolvedTearBin !== undefined ? { TEAR_BIN: resolvedTearBin } : {}),
            TMPDIR: sigintTmp,
            TEAR_DST_WATCHDOG_MS: "15000",
          },
          stdio: ["ignore", "pipe", "pipe"],
        },
      );
      let out = "";
      let sent = false;
      proc.stdout.on("data", (d) => {
        out += d.toString();
        if (!sent && out.includes("__TEAR_JEST_KILL_TREE_READY__")) {
          sent = true;
          proc.kill("SIGINT");
        }
      });
      proc.once("exit", () => resolve());
      proc.once("error", reject);
    });
    const leakedDirs = fs.readdirSync(sigintTmp).filter((name) => name.startsWith("tear-dst-"));
    assert.equal(leakedDirs.length, 0, `T09-BUG-03: SIGINT leaked sandbox dirs: ${leakedDirs.join(", ")}`);
    console.log("[PASS] 15c. T09-BUG-03: SIGINT cleaned up all tear-dst-* sandboxes (leaked=0)");
  }

  // 16. End-to-end tear export --runner jest -> real @tear/jest-runner (buggy FAILS exit 1, fixed PASSES exit 0)
  const tearBin = resolvedTearBin ?? "tear";
  const tearTestRes = spawnSync(
    tearBin,
    ["test", "examples/query-cache-ts/gc.tear.ts", "--plant-bug", "--runs", "200", "--seed", "1", "--json"],
    { cwd: repoRoot, encoding: "utf8", maxBuffer: 20 * 1024 * 1024 },
  );
  assert.equal(
    tearTestRes.status,
    1,
    `tear test --plant-bug expected exit 1, got ${tearTestRes.status}:\n${tearTestRes.stdout}\n${tearTestRes.stderr}`,
  );
  const tearTestJson = JSON.parse(tearTestRes.stdout);
  const replayToken = tearTestJson.lastReplayToken;
  assert.ok(
    typeof replayToken === "string" && replayToken.startsWith("tpbt1_"),
    `Expected tpbt1_ replay token from tear test, got: ${String(replayToken)}`,
  );

  const exportDir = path.join(tmpDir, "export-e2e");
  const exportTmpDir = path.join(tmpDir, "export-tmpdir");
  fs.mkdirSync(exportDir, { recursive: true });
  fs.mkdirSync(exportTmpDir, { recursive: true });
  const buggyOut = path.join(exportDir, "gc-buggy.dst.test.ts");
  const fixedOut = path.join(exportDir, "gc-fixed.dst.test.ts");

  const expBuggy = spawnSync(
    tearBin,
    [
      "export",
      "examples/query-cache-ts/gc.tear.ts",
      "--plant-bug",
      "--include-bug",
      "--replay",
      replayToken,
      "--runner",
      "jest",
      "--out",
      buggyOut,
    ],
    { cwd: repoRoot, encoding: "utf8" },
  );
  assert.equal(expBuggy.status, 0, `tear export --runner jest --include-bug failed:\n${expBuggy.stdout}\n${expBuggy.stderr}`);

  const expFixed = spawnSync(
    tearBin,
    [
      "export",
      "examples/query-cache-ts/gc.tear.ts",
      "--plant-bug",
      "--replay",
      replayToken,
      "--runner",
      "jest",
      "--out",
      fixedOut,
    ],
    { cwd: repoRoot, encoding: "utf8" },
  );
  assert.equal(expFixed.status, 0, `tear export --runner jest (fixed) failed:\n${expFixed.stdout}\n${expFixed.stderr}`);

  const exportJestConfig = path.join(exportDir, "jest.export.config.mjs");
  const jestIndexUrl = new URL("../src/index.ts", import.meta.url).href;
  const localRequire = createRequire(import.meta.url);
  const tsTransformPath = localRequire.resolve("@tear/jest-runner/ts-transform");
  // Verify ts-transform takes the stripTypeScriptTypes fast path (no source map, no eager typescript load)
  // on erasable ESM .ts files importing scoped packages ("@jest/globals", "@tear/host/dst") and JSDoc @param.
  const tsTransform = localRequire(tsTransformPath);
  const tsPkgEntry = localRequire.resolve("typescript");
  const erasableSample = [
    'import { expect, test } from "@jest/globals";',
    'import { dst, openTest } from "@tear/host/dst";',
    "/** @param {number} n */",
    "export const addOne = (n: number): number => n + 1;",
  ].join("\n");
  const fastOut = tsTransform.process(erasableSample, path.join(exportDir, "sample.dst.test.ts"), {
    supportsStaticESM: true,
  });
  assert.equal(
    fastOut.map,
    undefined,
    "ts-transform should take stripTypeScriptTypes fast path (map === undefined) for erasable ESM TS with scoped imports & JSDoc",
  );
  assert.equal(
    tsPkgEntry in localRequire.cache,
    false,
    "ts-transform fast path should not eagerly load typescript",
  );
  // CommonJS output (as Jest asks for a testEnvironment/runner) must not keep import.meta,
  // or Node treats the module as ESM and "exports is not defined" fails the whole suite.
  const cjsOut = tsTransform.process(
    "export default import.meta.url;",
    path.join(exportDir, "cjs-sample.ts"),
    { supportsStaticESM: false },
  );
  assert.equal(
    cjsOut.code.includes("import.meta"),
    false,
    "ts-transform CommonJS output must not keep import.meta",
  );
  fs.writeFileSync(
    exportJestConfig,
    [
      `import { createJestDstPreset } from ${JSON.stringify(jestIndexUrl)};`,
      `export default {`,
      `  ...createJestDstPreset(),`,
      `  rootDir: ${JSON.stringify(exportDir)},`,
      `  cacheDirectory: ${JSON.stringify(path.join(tmpDir, "jest-cache"))},`,
      `  testMatch: ["<rootDir>/*.dst.test.ts"],`,
      `  extensionsToTreatAsEsm: [".ts"],`,
      `  transform: { "^.+\\.ts$": ${JSON.stringify(tsTransformPath)} },`,
      `  transformIgnorePatterns: [],`,
      `};`,
      "",
    ].join("\n"),
    "utf8",
  );

  const countExportEnvMarker = (marker) => {
    if (process.platform !== "linux") return 0;
    let count = 0;
    for (const entry of fs.readdirSync("/proc")) {
      if (!/^\d+$/.test(entry)) continue;
      const pid = Number(entry);
      if (pid === process.pid) continue;
      try {
        if (fs.readFileSync(`/proc/${pid}/environ`, "utf8").includes(marker)) count++;
      } catch {}
    }
    return count;
  };

  const exportTag = `TEAR_JEST_EXPORT_E2E_${process.pid}_${Date.now()}`;
  const jestExpBug = runJest(["--config", exportJestConfig, path.basename(buggyOut)], {
    TMPDIR: exportTmpDir,
    TEAR_E2E_EXPORT_TAG: exportTag,
  });
  assert.equal(
    jestExpBug.status,
    1,
    `Exported buggy Jest test expected exit 1, got ${jestExpBug.status}:\n${jestExpBug.stdout}\n${jestExpBug.stderr}`,
  );
  const jestExpBugOut = jestExpBug.stdout + jestExpBug.stderr;
  assert.match(
    jestExpBugOut,
    /\bTestFailure\b/,
    `Exported buggy Jest test missing the check's TestFailure:\n${jestExpBugOut}`,
  );
  assert.match(
    jestExpBugOut,
    /query-gc-ts: assert:observers-agree/,
    `Exported buggy Jest test missing the failing step name:\n${jestExpBugOut}`,
  );
  assert.equal(
    fs.readdirSync(exportTmpDir).filter((n) => n.startsWith("tear-dst-")).length,
    0,
    "Exported buggy Jest run leaked tear-dst-* sandbox dir(s)!",
  );
  assert.equal(
    countProcessesMatching(path.join(pkgRoot, "src", "worker.ts")) +
      countExportEnvMarker(`TEAR_E2E_EXPORT_TAG=${exportTag}`),
    0,
    "Exported buggy Jest run left stray worker process(es)!",
  );

  const jestExpFix = runJest(["--config", exportJestConfig, path.basename(fixedOut)], {
    TMPDIR: exportTmpDir,
    TEAR_E2E_EXPORT_TAG: exportTag,
  });
  assert.equal(
    jestExpFix.status,
    0,
    `Exported fixed Jest test expected exit 0, got ${jestExpFix.status}:\n${jestExpFix.stdout}\n${jestExpFix.stderr}`,
  );
  assert.equal(
    fs.readdirSync(exportTmpDir).filter((n) => n.startsWith("tear-dst-")).length,
    0,
    "Exported fixed Jest run leaked tear-dst-* sandbox dir(s)!",
  );
  assert.equal(
    countProcessesMatching(path.join(pkgRoot, "src", "worker.ts")) +
      countExportEnvMarker(`TEAR_E2E_EXPORT_TAG=${exportTag}`),
    0,
    "Exported fixed Jest run left stray worker process(es)!",
  );
  console.log(
    `[PASS] 16. E2E tear export --runner jest -> @tear/jest-runner (token=${replayToken.slice(0, 14)}...): buggy FAILED (exit=1, observers-agree TestFailure, ${jestExpBug.wallMs}ms), fixed PASSED (exit=0, ${jestExpFix.wallMs}ms), leaked=0, stray=0`,
  );

  console.log("\nALL PHASE-4 JEST DST CONFORMANCE CHECKS PASSED!");
} finally {
  cleanupTmpDir();
}
