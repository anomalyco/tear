import { spawn, spawnSync } from "node:child_process";
import { virtualPidForFile } from "@tear/host/dst";
import { tearPool } from "../src/index.ts";
import crypto from "node:crypto";
import fs from "node:fs";
import { createRequire } from "node:module";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const pkgRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const repoRoot = path.resolve(pkgRoot, "..", "..");
const localRequire = createRequire(import.meta.url);
const vitestPkgPath = localRequire.resolve("vitest/package.json");
const vitestBinField = JSON.parse(fs.readFileSync(vitestPkgPath, "utf8")).bin;
const VITEST_ENTRY = path.resolve(
  path.dirname(vitestPkgPath),
  typeof vitestBinField === "string" ? vitestBinField : vitestBinField.vitest,
);

function isExecutableFile(filePath) {
  try {
    const st = fs.statSync(filePath);
    if (!st.isFile()) return false;
    if (process.platform !== "win32") fs.accessSync(filePath, fs.constants.X_OK);
    return true;
  } catch {
    return false;
  }
}

/** Auto-discovers TEAR_BIN: $TEAR_BIN -> $CARGO_TARGET_DIR/{release,debug} -> <repo>/target/{release,debug}. */
function resolveTearBin() {
  const fromEnv = process.env["TEAR_BIN"];
  if (fromEnv && fromEnv.trim().length > 0) return fromEnv.trim();

  const binName = process.platform === "win32" ? "tear.exe" : "tear";
  const roots = [];
  if (process.env["CARGO_TARGET_DIR"] && process.env["CARGO_TARGET_DIR"].trim().length > 0) {
    roots.push(path.resolve(process.env["CARGO_TARGET_DIR"].trim()));
  }
  roots.push(path.join(repoRoot, "target"));

  for (const root of roots) {
    for (const profile of ["release", "debug"]) {
      const candidate = path.join(root, profile, binName);
      if (isExecutableFile(candidate)) return candidate;
    }
  }
  return undefined;
}

const RESOLVED_TEAR_BIN = resolveTearBin();

function runVitest(args, extraEnv = {}) {
  const env = {
    ...process.env,
    ...(RESOLVED_TEAR_BIN ? { TEAR_BIN: RESOLVED_TEAR_BIN } : {}),
    ...extraEnv,
  };
  const start = performance.now();
  const res = spawnSync(process.execPath, [VITEST_ENTRY, "run", ...args], {
    cwd: pkgRoot,
    env,
    encoding: "utf8",
  });
  const wallMs = Math.round(performance.now() - start);
  return {
    status: res.status,
    signal: res.signal,
    stdout: res.stdout ?? "",
    stderr: res.stderr ?? "",
    output: (res.stdout ?? "") + "\n" + (res.stderr ?? ""),
    wallMs,
  };
}

function bundleFingerprints(dir) {
  const files = fs.readdirSync(dir).filter((f) => f.endsWith(".json")).sort();
  const bundle = {};
  for (const f of files) {
    bundle[f] = JSON.parse(fs.readFileSync(path.join(dir, f), "utf8"));
  }
  return Buffer.from(JSON.stringify(bundle, null, 2) + "\n", "utf8");
}

function sha256(buf) {
  return crypto.createHash("sha256").update(buf).digest("hex");
}

/** Counts any live Linux processes whose /proc/<pid>/environ contains `marker`. */
function countProcessesWithEnvMarker(marker) {
  if (process.platform !== "linux") return 0;
  let count = 0;
  for (const entry of fs.readdirSync("/proc")) {
    if (!/^\d+$/.test(entry)) continue;
    const pid = Number(entry);
    if (pid === process.pid) continue;
    try {
      const envRaw = fs.readFileSync(`/proc/${pid}/environ`, "utf8");
      if (envRaw.includes(marker)) count++;
    } catch {
      // Process exited or unreadable.
    }
  }
  return count;
}

function assert(cond, msg) {
  if (!cond) {
    throw new Error(msg);
  }
}

const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), "tear-vitest-verify-"));
let tmpCleaned = false;
function cleanupTmpRoot() {
  if (tmpCleaned) return;
  tmpCleaned = true;
  fs.rmSync(tmpRoot, { recursive: true, force: true });
}
process.once("exit", cleanupTmpRoot);
for (const sig of ["SIGINT", "SIGTERM"]) {
  process.once(sig, () => {
    cleanupTmpRoot();
    process.exit(sig === "SIGINT" ? 130 : 143);
  });
}

try {
  // 1. Full suite run 1 & run 2 with --maxWorkers=4 AND TEAR_DST_FAIL_ON_LEAKED_TIMERS=1 -> 0-byte diff
  const run1Dir = path.join(tmpRoot, "run1");
  const run2Dir = path.join(tmpRoot, "run2");
  const r1 = runVitest(["--maxWorkers=4"], {
    TEAR_DST_FINGERPRINT_DIR: run1Dir,
    TEAR_DST_FAIL_ON_LEAKED_TIMERS: "1",
  });
  assert(r1.status === 0, `Run 1 (FAIL_ON_LEAKED_TIMERS=1) failed (exit=${r1.status}):\n${r1.output}`);

  const r2 = runVitest(["--maxWorkers=4"], {
    TEAR_DST_FINGERPRINT_DIR: run2Dir,
    TEAR_DST_FAIL_ON_LEAKED_TIMERS: "1",
  });
  assert(r2.status === 0, `Run 2 (FAIL_ON_LEAKED_TIMERS=1) failed (exit=${r2.status}):\n${r2.output}`);

  const b1 = bundleFingerprints(run1Dir);
  const b2 = bundleFingerprints(run2Dir);
  const h1 = sha256(b1);
  const h2 = sha256(b2);
  assert(Buffer.compare(b1, b2) === 0, `Run 1 vs Run 2 fingerprint mismatch!\nrun1=${h1}\nrun2=${h2}`);
  console.log(`[PASS] Run-twice 0-byte diff (--maxWorkers=4, FAIL_ON_LEAKED_TIMERS=1): sha256=${h1} (run1=${r1.wallMs}ms, run2=${r2.wallMs}ms)`);

  // 2. --maxWorkers=1 across all DST files -> 0-byte diff vs --maxWorkers=4
  const max1Dir = path.join(tmpRoot, "max1");
  const rMax1 = runVitest(["--maxWorkers=1"], {
    TEAR_DST_FINGERPRINT_DIR: max1Dir,
    TEAR_DST_FAIL_ON_LEAKED_TIMERS: "1",
  });
  assert(rMax1.status === 0, `--maxWorkers=1 run failed (exit=${rMax1.status}):\n${rMax1.output}`);
  const bMax1 = bundleFingerprints(max1Dir);
  const hMax1 = sha256(bMax1);
  assert(Buffer.compare(b1, bMax1) === 0, `--maxWorkers=4 vs --maxWorkers=1 fingerprint mismatch!\nmax4=${h1}\nmax1=${hMax1}`);
  console.log(`[PASS] --maxWorkers=1 vs --maxWorkers=4 0-byte diff: sha256=${hMax1} (max1=${rMax1.wallMs}ms)`);

  // Verify compliance-entropy actually recorded 135 UUIDs and OpenSSL ed25519 keys
  const parsed = JSON.parse(b1.toString("utf8"));
  assert(parsed["compliance-entropy.json"].uuids.length === 135, "expected 135 UUIDs");
  assert(parsed["compliance-entropy.json"].pubDer.length > 0, "expected ed25519 pubDer");
  assert(parsed["compliance-clock.json"].directRow.dt === "2026-01-01 00:05:00", "expected SQLite virtual clock");
  assert(parsed["compliance-child-process.json"].childNow === parsed["compliance-child-process.json"].parentNow, "expected child_process virtual clock match");
  console.log(`[PASS] Fingerprints verified: 135 UUIDs, OpenSSL ed25519, SQLite virtual clock, child_process survival, 4 parallel workers`);

  // 3. Standalone -t "isolation B" matches full-run isolation B byte-for-byte
  const isoDir = path.join(tmpRoot, "iso-only");
  const rIso = runVitest(["test/isolation.dst.test.ts", "-t", "isolation B"], {
    TEAR_DST_FINGERPRINT_DIR: isoDir,
    TEAR_DST_FAIL_ON_LEAKED_TIMERS: "1",
  });
  assert(rIso.status === 0, `Standalone -t "isolation B" failed (exit=${rIso.status}):\n${rIso.output}`);
  const fullIsoB = fs.readFileSync(path.join(run1Dir, "isolation-B.json"));
  const onlyIsoB = fs.readFileSync(path.join(isoDir, "isolation-B.json"));
  assert(
    Buffer.compare(fullIsoB, onlyIsoB) === 0,
    `isolation B standalone mismatch!\nfull:\n${fullIsoB}\nonly:\n${onlyIsoB}`,
  );
  console.log(`[PASS] Isolation B full-run === standalone -t "isolation B": sha256=${sha256(onlyIsoB)}`);

  // 4. isolate: "test" resets dynamic import singleton state between tests
  const rIsoTest = runVitest(
    ["--config", "vitest.planted.config.ts", "test/planted/isolate-test.dst.test.ts"],
    { TEAR_DST_ISOLATE: "test", TEAR_DST_FAIL_ON_LEAKED_TIMERS: "1" },
  );
  assert(rIsoTest.status === 0, `isolate: "test" check failed (exit=${rIsoTest.status}):\n${rIsoTest.output}`);
  console.log(`[PASS] isolate: "test" dynamic import singleton reset verified (${rIsoTest.wallMs}ms)`);

  // 4b. Vitest's own node:inspector url() probe passes, but app code calling it is still refused
  const rInspector = runVitest(["--config", "vitest.planted.config.ts", "test/planted/inspector-url.dst.test.ts"]);
  assert(rInspector.status === 1, `Planted inspector.url() expected exit 1, got ${rInspector.status}:\n${rInspector.output}`);
  assert(
    rInspector.output.includes("node:inspector url to inspector called directly"),
    `Planted inspector.url() missing the refusal:\n${rInspector.output}`,
  );
  console.log(`[PASS] App code calling node:inspector url() is still refused (exit=1)`);

  // 5. Planted assertion failure -> exit 1 + clean Vitest diff
  const rFail = runVitest(["--config", "vitest.planted.config.ts", "test/planted/planted-fail.dst.test.ts"]);
  assert(rFail.status === 1, `Planted fail expected exit 1, got ${rFail.status}:\n${rFail.output}`);
  assert(
    rFail.output.includes("expected 2 to be 3"),
    `Planted fail missing expected diff:\n${rFail.output}`,
  );
  console.log(`[PASS] Planted assertion failure caught (exit=1, clean Vitest diff)`);

  // 6. Planted leaked ref'd timer -> exit 1 naming the leaked timer
  const rLeak = runVitest(
    ["--config", "vitest.planted.config.ts", "test/planted/leaked-timer.dst.test.ts"],
    { TEAR_DST_FAIL_ON_LEAKED_TIMERS: "1" },
  );
  assert(rLeak.status === 1, `Leaked timer expected exit 1, got ${rLeak.status}:\n${rLeak.output}`);
  assert(
    rLeak.output.includes("Leaked 1 ref'd timer(s)") && rLeak.output.includes("timeout@"),
    `Leaked timer output did not name leaked timer:\n${rLeak.output}`,
  );
  console.log(`[PASS] Planted failOnLeakedTimers caught (exit=1, named leaked timeout)`);

  // 7. Grandchild-spawning watchdog kill test (watchdogMs: 800, < 3000ms, 0 stray workers/grandchildren)
  const marker = `TEAR_WATCHDOG_MARKER_${process.pid}_${Date.now()}`;
  const rDog = runVitest(
    ["--config", "vitest.planted.config.ts", "test/planted/watchdog-hang.dst.test.ts"],
    { TEAR_DST_WATCHDOG_MS: "800", TEAR_WATCHDOG_RUN_TAG: marker },
  );
  assert(rDog.status !== 0, `Watchdog hang expected non-zero exit, got ${rDog.status}:\n${rDog.output}`);
  assert(rDog.wallMs < 3000, `Watchdog hang took too long: ${rDog.wallMs}ms (limit 3000ms)`);
  assert(
    rDog.output.includes("exceeded watchdogMs=800ms"),
    `Watchdog output missing watchdog notice:\n${rDog.output}`,
  );
  const stray = countProcessesWithEnvMarker(`TEAR_WATCHDOG_RUN_TAG=${marker}`);
  assert(stray === 0, `Found ${stray} stray worker/grandchild process(es) after watchdog kill!`);
  console.log(`[PASS] Whole-tree watchdog kill verified (exit=${rDog.status}, wall=${rDog.wallMs}ms < 3000ms, stray=0)`);

  // 8. Stock forks pool + @tear/vitest-pool/setup fails loud
  const rStock = runVitest(["--config", "vitest.stock.config.ts", "test/planted/stock-pool-fail.test.ts"]);
  assert(rStock.status === 1, `Stock pool negative check expected exit 1, got ${rStock.status}:\n${rStock.output}`);
  assert(
    rStock.output.includes("@anomaly/tear/vitest/setup requires a @anomaly/tear/vitest worker"),
    `Stock pool negative check missing fail-loud error:\n${rStock.output}`,
  );
  console.log(`[PASS] Stock-pool fail-loud check verified (exit=1, clear setup error)`);

  // 9. T09-BUG-04: file-keyed deterministic vpid (distinct across files, matches virtualPidForFile)
  const pidA = parsed["parallel-a.json"].pid;
  const pidB = parsed["parallel-b.json"].pid;
  assert(
    pidA === Number(virtualPidForFile("test/parallel-a.dst.test.ts")),
    `Expected parallel-a pid ${pidA} === ${Number(virtualPidForFile("test/parallel-a.dst.test.ts"))}`,
  );
  assert(
    pidB === Number(virtualPidForFile("test/parallel-b.dst.test.ts")),
    `Expected parallel-b pid ${pidB} === ${Number(virtualPidForFile("test/parallel-b.dst.test.ts"))}`,
  );
  assert(pidA !== pidB, `Expected distinct file-keyed pids, got ${pidA} === ${pidB}`);
  console.log(`[PASS] T09-BUG-04: file-keyed deterministic vpid verified (a=${pidA}, b=${pidB})`);

  // 10. t10-03: future epochs 2030 & 2031 finish cleanly without hanging on testfileFinished
  const rFuture = runVitest(
    ["--config", "vitest.planted.config.ts", "test/planted/future-epochs.dst.test.ts"],
    { TEAR_DST_WATCHDOG_MS: "5000" },
  );
  assert(rFuture.status === 0, `t10-03 future epochs failed (exit=${rFuture.status}):\n${rFuture.output}`);
  assert(rFuture.wallMs < 3000, `t10-03 future epochs took too long (${rFuture.wallMs}ms)`);
  console.log(`[PASS] t10-03: future epochs 2030/2031 completed cleanly in ${rFuture.wallMs}ms`);

  // 11. t08-B6 / t10-04: explicit { timeout: 50 } / hook timeout survives +300s virtual advance
  const rTimeout = runVitest(
    ["--config", "vitest.planted.config.ts", "test/planted/explicit-timeout.dst.test.ts"],
    { TEAR_DST_FAIL_ON_LEAKED_TIMERS: "1" },
  );
  assert(rTimeout.status === 0, `t08-B6/t10-04 explicit timeout failed (exit=${rTimeout.status}):\n${rTimeout.output}`);
  assert(rTimeout.wallMs < 3000, `t08-B6/t10-04 explicit timeout took too long (${rTimeout.wallMs}ms)`);
  console.log(`[PASS] t08-B6/t10-04: explicit 50ms test/hook timeout survived +310s virtual jump (${rTimeout.wallMs}ms)`);

  // 12. t08-B1 / t08-B3: sequence.hooks="list" + onTestFinished cleanup + dst access
  const rHooks = runVitest(["--config", "vitest.hooks-list.config.ts"]);
  assert(rHooks.status === 0, `t08-B1/B3 lifecycle hooks failed (exit=${rHooks.status}):\n${rHooks.output}`);
  console.log(`[PASS] t08-B1/t08-B3: sequence.hooks="list" and user onTestFinished cleanup verified`);

  // 13. t08-B2: throwing user afterEach still runs _endTest (catches leaked timer & isolates next test)
  const rThrowAfter = runVitest(
    ["--config", "vitest.planted.config.ts", "test/planted/throwing-aftereach.dst.test.ts"],
    { TEAR_DST_FAIL_ON_LEAKED_TIMERS: "1" },
  );
  assert(rThrowAfter.status === 1, `t08-B2 expected exit 1, got ${rThrowAfter.status}`);
  assert(
    rThrowAfter.output.includes("Leaked 1 ref'd timer(s)") && rThrowAfter.output.includes("1 passed"),
    `t08-B2 expected leaked timer caught AND second test passed:\n${rThrowAfter.output}`,
  );
  console.log(`[PASS] t08-B2: throwing user afterEach still ran _endTest and isolated next test`);

  // 14. t08-B4: test.concurrent fails loud
  const rConc = runVitest([
    "--config",
    "vitest.planted.config.ts",
    "test/planted/concurrent-fail.dst.test.ts",
  ]);
  assert(rConc.status === 1, `t08-B4 test.concurrent expected exit 1, got ${rConc.status}`);
  assert(
    rConc.output.includes("test.concurrent is not supported within a single DST worker"),
    `t08-B4 missing fail-loud error:\n${rConc.output}`,
  );
  console.log(`[PASS] t08-B4: test.concurrent failed loud with actionable error`);

  // 15. t08-B5: test.fails with leak-only error must NOT pass green
  const rFailsLeak = runVitest(
    ["--config", "vitest.planted.config.ts", "test/planted/fails-leak.dst.test.ts"],
    { TEAR_DST_FAIL_ON_LEAKED_TIMERS: "1" },
  );
  assert(rFailsLeak.status === 1, `t08-B5 test.fails + leak expected exit 1, got ${rFailsLeak.status}:\n${rFailsLeak.output}`);
  assert(
    rFailsLeak.output.includes("Leaked 1 ref'd timer(s)"),
    `t08-B5 missing leaked timer error:\n${rFailsLeak.output}`,
  );
  console.log(`[PASS] t08-B5: test.fails does not mask failOnLeakedTimers`);

  // 16. t08-B7: --no-isolate hits loud error in configResolved
  const rNoIso = runVitest(["--no-isolate", "test/isolation.dst.test.ts"]);
  assert(rNoIso.status === 1, `t08-B7 --no-isolate expected exit 1, got ${rNoIso.status}:\n${rNoIso.output}`);
  assert(
    rNoIso.output.includes("requires `test.isolate = true`"),
    `t08-B7 --no-isolate missing loud error:\n${rNoIso.output}`,
  );
  console.log(`[PASS] t08-B7: --no-isolate failed loud as required`);

  // 17. T09-BUG-02 & T09-BUG-03 (Linux): externally SIGKILLed worker reaps descendants without 10s stall;
  //     SIGINT cleans up all /tmp/tear-dst-* sandboxes
  if (process.platform === "linux") {
    const killMarker = `TEAR_VITEST_T09_KILL_${process.pid}_${Date.now()}`;
    const killStart = performance.now();
    await new Promise((resolve, reject) => {
      const proc = spawn(
        process.execPath,
        [VITEST_ENTRY, "run", "--config", "vitest.planted.config.ts", "--maxWorkers=1", "test/planted/kill-tree.dst.test.ts"],
        {
          cwd: pkgRoot,
          env: {
            ...process.env,
            ...(RESOLVED_TEAR_BIN ? { TEAR_BIN: RESOLVED_TEAR_BIN } : {}),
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
        // Walk /proc descendants of proc.pid to find ONLY the vitest forks.js worker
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
        const worker = procs.find((p) => tree.has(p.pid) && p.cmd.includes("workers/forks.js"));
        assert(worker, "T09-BUG-02: failed to locate Vitest forks.js worker process");
        try {
          process.kill(worker.pid, "SIGKILL");
        } catch {}
      };
      proc.stdout.on("data", (d) => {
        out += d.toString();
        if (out.includes("__TEAR_KILL_TREE_READY__")) killWorkerOnce();
      });
      proc.stderr.on("data", (d) => {
        out += d.toString();
      });
      proc.once("exit", () => resolve());
      proc.once("error", reject);
    });
    const killWall = Math.round(performance.now() - killStart);
    const survivors = countProcessesWithEnvMarker(`TEAR_T09_MARKER=${killMarker}`);
    assert(survivors === 0, `T09-BUG-02: found ${survivors} surviving descendant(s) after worker SIGKILL!`);
    assert(killWall < 6000, `T09-BUG-02: Vitest stalled ${killWall}ms on close after worker SIGKILL (expected < 6000ms)`);
    console.log(`[PASS] T09-BUG-02: externally SIGKILLed Vitest worker reaped all descendants in ${killWall}ms (survivors=0)`);

    // T09-BUG-03: SIGINT leaves 0 leaked tear-dst-* dirs in private TMPDIR
    const sigintTmp = fs.mkdtempSync(path.join(tmpRoot, "sigint-tmp-"));
    await new Promise((resolve, reject) => {
      const proc = spawn(
        process.execPath,
        [VITEST_ENTRY, "run", "--config", "vitest.planted.config.ts", "--maxWorkers=1", "test/planted/kill-tree.dst.test.ts"],
        {
          cwd: pkgRoot,
          env: {
            ...process.env,
            ...(RESOLVED_TEAR_BIN ? { TEAR_BIN: RESOLVED_TEAR_BIN } : {}),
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
        if (!sent && out.includes("__TEAR_KILL_TREE_READY__")) {
          sent = true;
          proc.kill("SIGINT");
        }
      });
      proc.once("exit", () => resolve());
      proc.once("error", reject);
    });
    const leakedDirs = fs.readdirSync(sigintTmp).filter((name) => name.startsWith("tear-dst-"));
    assert(leakedDirs.length === 0, `T09-BUG-03: SIGINT leaked sandbox dirs: ${leakedDirs.join(", ")}`);
    console.log(`[PASS] T09-BUG-03: SIGINT cleaned up all tear-dst-* sandboxes (leaked=0)`);
  }

  // 18. Validate invalid epochMs / watchdogMs throw RangeError
  for (const badEpoch of [NaN, Infinity, -Infinity, -1]) {
    let threw = false;
    try {
      tearPool({ epochMs: badEpoch });
    } catch (err) {
      threw = err instanceof RangeError;
    }
    assert(threw, `Expected RangeError for epochMs=${String(badEpoch)}`);
  }
  for (const badWatchdog of [0, -5, NaN, Infinity]) {
    let threw = false;
    try {
      tearPool({ watchdogMs: badWatchdog });
    } catch (err) {
      threw = err instanceof RangeError;
    }
    assert(threw, `Expected RangeError for watchdogMs=${String(badWatchdog)}`);
  }
  console.log("[PASS] Option validation: invalid epochMs and watchdogMs throw RangeError");

  // 19. End-to-end tear export -> real @tear/vitest-pool (buggy FAILS exit 1, fixed PASSES exit 0)
  const tearBin = RESOLVED_TEAR_BIN ?? "tear";
  const tearTestRes = spawnSync(
    tearBin,
    ["test", "examples/query-cache-ts/gc.tear.ts", "--plant-bug", "--runs", "200", "--seed", "1", "--json"],
    { cwd: repoRoot, encoding: "utf8", maxBuffer: 20 * 1024 * 1024 },
  );
  assert(
    tearTestRes.status === 1,
    `tear test --plant-bug expected exit 1, got ${tearTestRes.status}:\n${tearTestRes.stdout}\n${tearTestRes.stderr}`,
  );
  const tearTestJson = JSON.parse(tearTestRes.stdout);
  const replayToken = tearTestJson.lastReplayToken;
  assert(
    typeof replayToken === "string" && replayToken.startsWith("tpbt1_"),
    `Expected tpbt1_ replay token from tear test, got: ${String(replayToken)}`,
  );

  const exportDir = path.join(tmpRoot, "export-e2e");
  const exportTmpDir = path.join(tmpRoot, "export-tmpdir");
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
      "vitest",
      "--out",
      buggyOut,
    ],
    { cwd: repoRoot, encoding: "utf8" },
  );
  assert(expBuggy.status === 0, `tear export --include-bug failed:\n${expBuggy.stdout}\n${expBuggy.stderr}`);
  const expFixed = spawnSync(
    tearBin,
    [
      "export",
      "examples/query-cache-ts/gc.tear.ts",
      "--plant-bug",
      "--replay",
      replayToken,
      "--runner",
      "vitest",
      "--out",
      fixedOut,
    ],
    { cwd: repoRoot, encoding: "utf8" },
  );
  assert(expFixed.status === 0, `tear export (fixed) failed:\n${expFixed.stdout}\n${expFixed.stderr}`);

  const vitestExportConfig = path.join(exportDir, "vitest.export.config.mjs");
  const vitestIndexUrl = new URL("../src/index.ts", import.meta.url).href;
  fs.writeFileSync(
    vitestExportConfig,
    [
      `import { tearVitestPlugin } from ${JSON.stringify(vitestIndexUrl)};`,
      `export default {`,
      `  plugins: [tearVitestPlugin()],`,
      `  resolve: { alias: { "@anomaly/tear/dst": ${JSON.stringify(path.join(repoRoot, "hosts", "typescript", "src", "dst", "index.ts"))} } },`,
      `  test: {`,
      `    dir: ${JSON.stringify(exportDir)},`,
      `    include: ["*.dst.test.ts"],`,
      `  },`,
      `};`,
      "",
    ].join("\n"),
    "utf8",
  );

  const exportTag = `TEAR_VITEST_EXPORT_E2E_${process.pid}_${Date.now()}`;
  const rExpBug = runVitest(["--config", vitestExportConfig, buggyOut], {
    TMPDIR: exportTmpDir,
    TEAR_E2E_EXPORT_TAG: exportTag,
  });
  assert(rExpBug.status === 1, `Exported buggy Vitest test expected exit 1, got ${rExpBug.status}:\n${rExpBug.output}`);
  assert(
    rExpBug.output.includes("TestFailure"),
    `Exported buggy Vitest test missing the check's TestFailure:\n${rExpBug.output}`,
  );
  assert(
    rExpBug.output.includes("query-gc-ts: assert:observers-agree"),
    `Exported buggy Vitest test missing the failing step name:\n${rExpBug.output}`,
  );
  const leakedBugDirs = fs.readdirSync(exportTmpDir).filter((n) => n.startsWith("tear-dst-"));
  assert(leakedBugDirs.length === 0, `Exported buggy Vitest run leaked sandbox dirs: ${leakedBugDirs.join(", ")}`);
  const strayBugWorkers = countProcessesWithEnvMarker(`TEAR_E2E_EXPORT_TAG=${exportTag}`);
  assert(strayBugWorkers === 0, `Exported buggy Vitest run left ${strayBugWorkers} stray worker(s)!`);

  const rExpFix = runVitest(["--config", vitestExportConfig, fixedOut], {
    TMPDIR: exportTmpDir,
    TEAR_E2E_EXPORT_TAG: exportTag,
  });
  assert(rExpFix.status === 0, `Exported fixed Vitest test expected exit 0, got ${rExpFix.status}:\n${rExpFix.output}`);
  const leakedFixDirs = fs.readdirSync(exportTmpDir).filter((n) => n.startsWith("tear-dst-"));
  assert(leakedFixDirs.length === 0, `Exported fixed Vitest run leaked sandbox dirs: ${leakedFixDirs.join(", ")}`);
  const strayFixWorkers = countProcessesWithEnvMarker(`TEAR_E2E_EXPORT_TAG=${exportTag}`);
  assert(strayFixWorkers === 0, `Exported fixed Vitest run left ${strayFixWorkers} stray worker(s)!`);
  console.log(
    `[PASS] E2E tear export -> @tear/vitest-pool (token=${replayToken.slice(0, 14)}...): buggy FAILED (exit=1, observers-agree TestFailure, ${rExpBug.wallMs}ms), fixed PASSED (exit=0, ${rExpFix.wallMs}ms), leaked=0, stray=0`,
  );

  console.log("ALL @tear/vitest-pool CONFORMANCE CHECKS PASSED!");
} catch (err) {
  console.error(`FAIL: ${err instanceof Error ? err.message : String(err)}`);
  process.exitCode = 1;
} finally {
  cleanupTmpRoot();
}
