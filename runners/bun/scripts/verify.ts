import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { decodeXmlEntities, parseJUnitXml, shouldIsolateInTear } from "../src/index.ts";

const pkgRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const repoRoot = path.resolve(pkgRoot, "..", "..");

function isExecutableFile(filePath: string): boolean {
  try {
    const st = fs.statSync(filePath);
    if (!st.isFile()) return false;
    if (process.platform !== "win32") fs.accessSync(filePath, fs.constants.X_OK);
    return true;
  } catch {
    return false;
  }
}

function resolveTearBin(): string {
  const fromEnv = process.env["TEAR_BIN"]?.trim();
  if (fromEnv && fromEnv.length > 0) return fromEnv;

  const binName = process.platform === "win32" ? "tear.exe" : "tear";
  const roots: string[] = [];
  const cargoTarget = process.env["CARGO_TARGET_DIR"]?.trim();
  if (cargoTarget) roots.push(path.resolve(cargoTarget));
  roots.push(path.join(repoRoot, "target"));

  for (const r of roots) {
    for (const profile of ["release", "debug"]) {
      const cand = path.join(r, profile, binName);
      if (isExecutableFile(cand)) return cand;
    }
  }
  throw new Error("Could not locate tear binary; set TEAR_BIN=/path/to/tear");
}

const TEAR_BIN = resolveTearBin();

function runCmd(
  bin: string,
  args: string[],
  cwd: string,
  extraEnv: Record<string, string> = {},
): { status: number | null; stdout: string; stderr: string; output: string; wallMs: number } {
  const start = performance.now();
  const res = spawnSync(bin, args, {
    cwd,
    env: {
      ...process.env,
      TEAR_BIN,
      ...extraEnv,
    },
    encoding: "utf8",
  });
  const wallMs = Math.round(performance.now() - start);
  const stdout = res.stdout ?? "";
  const stderr = res.stderr ?? "";
  return {
    status: res.status,
    stdout,
    stderr,
    output: stdout + "\n" + stderr,
    wallMs,
  };
}

function writeBunfig(dir: string, preloads: readonly string[] = ["@tear/bun-runner/preload"]): void {
  const nmTear = path.join(dir, "node_modules", "@tear");
  fs.mkdirSync(nmTear, { recursive: true });
  const hostLink = path.join(nmTear, "host");
  const runnerLink = path.join(nmTear, "bun-runner");
  if (!fs.existsSync(hostLink)) {
    fs.symlinkSync(path.join(repoRoot, "hosts", "typescript"), hostLink, "dir");
  }
  if (!fs.existsSync(runnerLink)) {
    fs.symlinkSync(pkgRoot, runnerLink, "dir");
  }
  const nmAnomalyTear = path.join(dir, "node_modules", "@anomaly", "tear");
  if (!fs.existsSync(nmAnomalyTear)) {
    fs.mkdirSync(nmAnomalyTear, { recursive: true });
    fs.symlinkSync(path.join(repoRoot, "hosts", "typescript"), path.join(nmAnomalyTear, "host"), "dir");
    fs.symlinkSync(pkgRoot, path.join(nmAnomalyTear, "bun"), "dir");
    fs.writeFileSync(
      path.join(nmAnomalyTear, "package.json"),
      JSON.stringify({
        name: "@anomaly/tear",
        type: "module",
        exports: {
          "./dst": "./host/src/dst/index.ts",
          "./bun": "./bun/src/index.ts",
          "./bun/preload": "./bun/src/preload.ts",
        },
      }),
    );
  }
  fs.writeFileSync(
    path.join(dir, "bunfig.toml"),
    `[test]\npreload = [${preloads.map((p) => JSON.stringify(p)).join(", ")}]\n`,
    "utf8",
  );
}

function step(name: string, fn: () => void): void {
  const t0 = performance.now();
  fn();
  const dt = Math.round(performance.now() - t0);
  console.log(`[PASS] ${name} (${dt}ms)`);
}

// 1. Unit tests for Blocker 7 (lexer detect.ts) & Blocker 5 (linear XML/CDATA junit.ts)
step("unit: detect.ts lexer (comments/strings/import-type/@anomaly/tear) & junit.ts linear XML/CDATA", () => {
  // Runtime specifiers
  assert.equal(shouldIsolateInTear('import { dst } from "@tear/host/dst";', "a.test.ts"), true);
  assert.equal(shouldIsolateInTear("import { dst } from '@anomaly/tear-host/dst';", "a.test.ts"), true);
  assert.equal(shouldIsolateInTear('const m = await import("@tear/bun-runner");', "a.test.ts"), true);
  assert.equal(shouldIsolateInTear('const m = require("@anomaly/tear-bun-runner");', "a.test.ts"), true);
  assert.equal(shouldIsolateInTear('import { dst } from "@anomaly/tear/dst";', "a.test.ts"), true);
  assert.equal(shouldIsolateInTear('export { dst } from "@anomaly/tear/bun";', "a.test.ts"), true);
  assert.equal(shouldIsolateInTear("// @tear-dst\nimport { test } from 'bun:test';", "plain.test.ts"), true);
  assert.equal(shouldIsolateInTear("import { test } from 'bun:test';", "foo.dst.test.ts"), true);
  assert.equal(shouldIsolateInTear("import { test } from 'bun:test';", "foo.test.ts"), false);

  // Opt-out in real comments
  assert.equal(
    shouldIsolateInTear('// @tear-no-dst\nimport { dst } from "@tear/host/dst";', "foo.dst.test.ts"),
    false,
  );
  assert.equal(
    shouldIsolateInTear('/* @tear-no-dst */\nimport { dst } from "@tear/host/dst";', "foo.dst.test.ts"),
    false,
  );

  // Blocker 7: directives/imports inside strings, templates, comments, or import type MUST NOT match
  assert.equal(
    shouldIsolateInTear('const s = "// @tear-dst"; const t = `/* @tear-dst */`;', "plain.test.ts"),
    false,
  );
  assert.equal(
    shouldIsolateInTear('const s = "// @tear-no-dst";\nimport { dst } from "@tear/host/dst";', "a.test.ts"),
    true,
  );
  assert.equal(
    shouldIsolateInTear('// import { dst } from "@tear/host/dst";\nconst x = 1;', "plain.test.ts"),
    false,
  );
  assert.equal(
    shouldIsolateInTear('import type { DstHandle } from "@tear/host/dst";\nexport const x = 1;', "plain.test.ts"),
    false,
  );
  assert.equal(
    shouldIsolateInTear('import { type DstHandle } from "@tear/host/dst";\nexport const x = 1;', "plain.test.ts"),
    false,
  );
  assert.equal(
    shouldIsolateInTear('export type { DstHandle } from "@anomaly/tear/dst";', "plain.test.ts"),
    false,
  );

  // Final Blocker 2: regex literals & TSX text with backticks/slashes
  assert.equal(
    shouldIsolateInTear("const r = /\\`/g;\nimport { dst } from \"@tear/host/dst\";", "a.test.ts"),
    true,
  );
  assert.equal(
    shouldIsolateInTear("const r = /foo\\/*/g;\nimport { dst } from \"@tear/host/dst\";", "a.test.ts"),
    true,
  );
  assert.equal(
    shouldIsolateInTear("const r = /\\/\\/ @tear-no-dst/;\nimport { dst } from \"@tear/host/dst\";", "a.test.ts"),
    true,
  );
  assert.equal(
    shouldIsolateInTear("export const C = () => <div>use `foo</div>;\nimport { dst } from \"@tear/host/dst\";", "ui.test.tsx"),
    true,
  );
  assert.equal(
    shouldIsolateInTear("export const C = () => <div>use `foo</div>;", "ui.test.tsx"),
    false,
  );

  // Blocker 5: linear XML/CDATA parser edge cases
  assert.equal(decodeXmlEntities("&#x110000;"), "&#x110000;");
  assert.equal(decodeXmlEntities("&#99999999;"), "&#99999999;");

  const xml = `<?xml version="1.0" encoding="UTF-8"?>
<testsuites>
  <testsuite name="t.test.ts" tests="6" failures="3" skipped="2">
    <testcase name="passes &amp; ok" classname="" time="0.001" />
    <testsuite name="outer" tests="5">
      <testsuite name="inner" tests="5">
        <testcase name="skips" classname="inner &gt; outer" time="0"><skipped /></testcase>
        <testcase name="todo item" classname="inner &gt; outer" time="0"><skipped message="TODO" /></testcase>
        <testcase name="fails &quot;x&gt;y&quot;" classname="inner &gt; outer" time="0.002">
          <failure type="Error" message="a > b &amp; c &apos;d&apos;"><![CDATA[part1 </testcase> ]]><![CDATA[part2]]></failure>
        </testcase>
        <testcase name="self-closing fail" classname="inner &gt; outer" time="0.001">
          <failure type="AssertionError" message="boom > 0" />
        </testcase>
        <testcase name="errors" classname="inner &gt; outer" time="0.001">
          <error type="TypeError" message="err">line1&#10;line2&#xA;end</error>
        </testcase>
      </testsuite>
    </testsuite>
  </testsuite>
</testsuites>`;
  const parsed = parseJUnitXml(xml);
  assert.equal(parsed.cases.length, 6);
  assert.equal(parsed.cases[0]!.name, "passes & ok");
  assert.deepEqual(parsed.cases[0]!.suites, []);
  assert.equal(parsed.cases[1]!.status, "skip");
  assert.deepEqual(parsed.cases[1]!.suites, ["outer", "inner"]);
  assert.equal(parsed.cases[2]!.status, "todo");
  assert.equal(parsed.cases[3]!.name, 'fails "x>y"');
  assert.equal(parsed.cases[3]!.status, "fail");
  assert.equal(parsed.cases[3]!.failureMessage, "a > b & c 'd'");
  assert.equal(parsed.cases[3]!.failureBody, "part1 </testcase> part2");
  assert.equal(parsed.cases[4]!.status, "fail");
  assert.equal(parsed.cases[4]!.failureMessage, "boom > 0");
  assert.equal(parsed.cases[5]!.status, "fail");
  assert.equal(parsed.cases[5]!.failureType, "TypeError");
  assert.equal(parsed.cases[5]!.failureBody, "line1\nline2\nend");
});

const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), "tear-bun-runner-verify-"));
const hostDstPath = path.join(repoRoot, "hosts", "typescript", "src", "dst", "index.ts");

try {
  // 2. Mixed plain + DST test files + bit-exact determinism (including bun:sqlite & named node:fs ESM import)
  step("mixed plain + DST + bit-exact determinism (incl. bun:sqlite & named node:fs ESM)", () => {
    const suiteDir = path.join(tmpRoot, "mixed");
    fs.mkdirSync(suiteDir, { recursive: true });
    writeBunfig(suiteDir);

    fs.writeFileSync(
      path.join(suiteDir, "plain.test.ts"),
      `import { expect, test } from "bun:test";
test("plain test has no TEAR_SHM_PATH", () => {
  expect(process.env["TEAR_SHM_PATH"]).toBeUndefined();
  expect(2 + 2).toBe(4);
});
`,
    );

    const fpFile1 = path.join(tmpRoot, "fp1.json");
    const fpFile2 = path.join(tmpRoot, "fp2.json");

    fs.writeFileSync(
      path.join(suiteDir, "det.dst.test.ts"),
      `import crypto from "node:crypto";
import { statSync, writeFileSync } from "node:fs";
import path from "node:path";
import { Database } from "bun:sqlite";
import { describe, expect, test } from "bun:test";
import { dst } from ${JSON.stringify(hostDstPath)};

describe("deterministic suite", () => {
  test("rings 0-3 + bun:sqlite + named node:fs ESM fingerprint", async () => {
    expect(process.env["TEAR_BUN_WORKER"]).toBe("1");
    expect(dst.nowMs()).toBe(1767225600000);
    const t0 = Date.now();
    const order: string[] = [];
    setTimeout(() => order.push("t500"), 500);
    setTimeout(() => order.push("t100"), 100);
    await dst.advanceMs(1000);
    const t1 = Date.now();
    expect(t1 - t0).toBe(1000);
    expect(order).toEqual(["t100", "t500"]);

    // Blocker 1 check: named ESM import from node:fs sees deterministic Ring-3 virtual mtime/ino
    const p = path.join(dst.dataDir, "probe.txt");
    writeFileSync(p, "hello", "utf8");
    const st = statSync(p);

    const db = new Database(":memory:");
    const row = db.query("SELECT random() AS r, hex(randomblob(8)) AS b").get() as { r: number; b: string };
    db.close();

    const fp = {
      t0,
      t1,
      pid: process.pid,
      rand: [Math.random(), Math.random()],
      uuid: crypto.randomUUID(),
      order,
      sqlite: row,
      fsIno: Number(st.ino),
      fsMtimeMs: Math.round(st.mtimeMs),
    };
    const out = process.env["FP_OUT"];
    if (out) writeFileSync(out, JSON.stringify(fp), "utf8");
  });

  test.skip("skipped dst test", () => {
    throw new Error("must not run");
  });
});
`,
    );

    const r1 = runCmd(process.execPath, ["test"], suiteDir, { FP_OUT: fpFile1, TEAR_DST_SEED: "42" });
    assert.equal(r1.status, 0, `run 1 failed:\n${r1.output}`);
    assert.match(r1.output, /2 pass/);
    assert.match(r1.output, /1 skip/);

    const r2 = runCmd(process.execPath, ["test"], suiteDir, { FP_OUT: fpFile2, TEAR_DST_SEED: "42" });
    assert.equal(r2.status, 0, `run 2 failed:\n${r2.output}`);

    const fp1 = fs.readFileSync(fpFile1, "utf8");
    const fp2 = fs.readFileSync(fpFile2, "utf8");
    assert.equal(fp1, fp2, `determinism mismatch:\nrun1: ${fp1}\nrun2: ${fp2}`);
  });

  // 3. Blocker 2: Coexisting .tsx Bun.plugin in BOTH [tear, plugin] and [plugin, tear] preload orders
  step("Blocker 2: coexisting .tsx Bun.plugin in both preload orders", () => {
    for (const order of ["tear-first", "plugin-first"] as const) {
      const coDir = path.join(tmpRoot, `coexist-${order}`);
      fs.mkdirSync(coDir, { recursive: true });
      const customPluginPath = path.join(coDir, "custom-tsx-plugin.ts");
      fs.writeFileSync(
        customPluginPath,
        `Bun.plugin({
  name: "custom-tsx-marker",
  setup(build) {
    build.onLoad({ filter: /\.tsx$/ }, async (args) => {
      const src = await Bun.file(args.path).text();
      return { contents: src.replace(/__CUSTOM_PLUGIN_VAL__/g, "777"), loader: "tsx" };
    });
  },
});
`,
      );
      writeBunfig(
        coDir,
        order === "tear-first"
          ? ["@tear/bun-runner/preload", customPluginPath]
          : [customPluginPath, "@tear/bun-runner/preload"],
      );

      fs.writeFileSync(
        path.join(coDir, "plain-ui.test.tsx"),
        `import { expect, test } from "bun:test";
test("plain tsx transformed by user plugin", () => {
  const v = Number("__CUSTOM_PLUGIN_VAL__");
  expect(v).toBe(777);
});
`,
      );
      fs.writeFileSync(
        path.join(coDir, "det.dst.test.ts"),
        `import { expect, test } from "bun:test";
import { dst } from ${JSON.stringify(hostDstPath)};
test("dst coexists with tsx plugin", async () => {
  await dst.advanceMs(250);
  expect(dst.elapsedMs()).toBe(250);
});
`,
      );

      const res = runCmd(process.execPath, ["test"], coDir);
      assert.equal(res.status, 0, `coexist (${order}) failed:\n${res.output}`);
      assert.match(res.output, /2 pass/);
    }
  });

  // 4. Blocker 3: Throwing user afterEach with open dst.standin still runs _endTest() and doesn't hang
  step("Blocker 3: throwing user afterEach closes standin & lets subsequent test pass", () => {
    const aeDir = path.join(tmpRoot, "aftereach-throw");
    fs.mkdirSync(aeDir, { recursive: true });
    writeBunfig(aeDir);

    fs.writeFileSync(
      path.join(aeDir, "ae.dst.test.ts"),
      `import { afterEach, describe, expect, test } from "bun:test";
import { dst } from ${JSON.stringify(hostDstPath)};

let count = 0;
describe("throwing afterEach", () => {
  afterEach(() => {
    count++;
    if (count === 1) throw new Error("USER_AFTER_EACH_BOOM");
  });

  test("first opens standin and user afterEach throws", async () => {
    const api = await dst.standin("svc", [{ json: { ok: true } }]);
    const r = await fetch(api.url).then((x) => x.json());
    expect(r).toEqual({ ok: true });
    // Intentionally leave standin open: _endTest() MUST close it even though afterEach throws!
  });

  test("second runs cleanly after _endTest reset", async () => {
    await dst.advanceMs(500);
    expect(dst.elapsedMs()).toBe(500);
  });
});
`,
    );

    const res = runCmd(process.execPath, ["test"], aeDir, { TEAR_DST_WATCHDOG_MS: "10000" });
    assert.notEqual(res.status, 0, "first test must fail with USER_AFTER_EACH_BOOM");
    assert.match(res.output, /USER_AFTER_EACH_BOOM/);
    assert.match(res.output, /1 pass/);
    assert.match(res.output, /1 fail/);
    assert.ok(res.wallMs < 8_000, `throwing afterEach hung (${res.wallMs}ms)`);
  });

  // 5. Blocker 4: True fullName + duplicate #occ (-t invariant seeds) + explicit per-test timeout neutralized + test.concurrent rejected
  step("Blocker 4: -t invariant seeds, duplicate #occ, explicit timeout neutralized, concurrent rejected", () => {
    const b4Dir = path.join(tmpRoot, "blocker4");
    fs.mkdirSync(b4Dir, { recursive: true });
    writeBunfig(b4Dir);

    const seedsAll = path.join(tmpRoot, "seeds-all.json");
    const seedsFiltered = path.join(tmpRoot, "seeds-filtered.json");

    fs.writeFileSync(
      path.join(b4Dir, "seeds.dst.test.ts"),
      `import fs from "node:fs";
import { describe, expect, setDefaultTimeout, test } from "bun:test";
import { dst } from ${JSON.stringify(hostDstPath)};

setDefaultTimeout(25);

const out = process.env["SEEDS_OUT"];
const rec: Record<string, string> = {};
function record(key: string) {
  rec[key] = dst.seed.toString();
  if (out) fs.writeFileSync(out, JSON.stringify(rec), "utf8");
}

describe("outer", () => {
  describe("inner", () => {
    test("dup", () => {
      record("dup0");
      expect(dst.seed > 0n).toBe(true);
    });
    test("dup", () => {
      record("dup1");
      expect(dst.seed > 0n).toBe(true);
    });
    test("target with explicit 100ms timeout", async () => {
      record("target");
      await dst.advanceMs(600_000);
      expect(dst.elapsedMs()).toBe(600_000);
    }, 100);
    test.todo("future todo case", () => {});
  });
});
`,
    );

    const rAll = runCmd(process.execPath, ["test"], b4Dir, { SEEDS_OUT: seedsAll, TEAR_DST_SEED: "99" });
    assert.equal(rAll.status, 0, `blocker4 full run failed:\n${rAll.output}`);
    assert.match(rAll.output, /3 pass/);
    assert.match(rAll.output, /1 todo/);

    // Blocker 5 check too: outer.*inner filter works because nested describes are synthesized in true order!
    const rFilt = runCmd(
      process.execPath,
      ["test", "-t", "outer.*inner.*target"],
      b4Dir,
      { SEEDS_OUT: seedsFiltered, TEAR_DST_SEED: "99" },
    );
    assert.equal(rFilt.status, 0, `blocker4 -t run failed:\n${rFilt.output}`);
    assert.match(rFilt.output, /1 pass/);

    const allMap = JSON.parse(fs.readFileSync(seedsAll, "utf8")) as Record<string, string>;
    const filtMap = JSON.parse(fs.readFileSync(seedsFiltered, "utf8")) as Record<string, string>;
    assert.notEqual(allMap["dup0"], allMap["dup1"], "duplicate test names must get distinct #occ seeds");
    assert.equal(allMap["target"], filtMap["target"], "seed must be -t filter invariant");

    // test.concurrent must fail loudly
    const concFile = path.join(b4Dir, "conc.dst.test.ts");
    fs.writeFileSync(
      concFile,
      `import { test } from "bun:test";
import { dst } from ${JSON.stringify(hostDstPath)};
test.concurrent("not allowed", () => { void dst.nowMs(); });
`,
    );
    const rConc = runCmd(process.execPath, ["test", concFile], b4Dir);
    assert.notEqual(rConc.status, 0, "test.concurrent must fail");
    assert.match(rConc.output, /test\.concurrent is not supported/);
  });

  // 5b. Final Blocker 1: default/CJS bun:test, 1-arg todo, 3-arg options overload, describe(Class), test.serial, jest.setTimeout, onTestFinished
  step("Final Blocker 1: CJS/default bun:test, overloads, modifiers, jest.setTimeout, onTestFinished", () => {
    const fb1Dir = path.join(tmpRoot, "final-blocker1");
    fs.mkdirSync(fb1Dir, { recursive: true });
    writeBunfig(fb1Dir);

    // 1) ESM default import + overloads + modifiers + onTestFinished ordering
    fs.writeFileSync(
      path.join(fb1Dir, "esm-default.dst.test.ts"),
      `import bt from "bun:test";
import { dst } from ${JSON.stringify(hostDstPath)};

bt.jest.setTimeout(50);

class MyWidget {}
const events: string[] = [];

bt.describe(MyWidget, () => {
  bt.afterEach(() => {
    events.push("afterEach");
  });

  bt.test("3-arg options overload neutralizes timeout", { timeout: 100 }, async () => {
    bt.onTestFinished(() => {
      // Must run AFTER afterEach and BEFORE _endTest() (dst still active!)
      events.push("onTestFinished:" + String(dst.elapsedMs()));
    });
    await dst.advanceMs(600_000);
    bt.expect(dst.elapsedMs()).toBe(600_000);
  });

  bt.test.serial("serial modifier runs with active dst", async () => {
    bt.expect(events).toEqual(["afterEach", "onTestFinished:600000"]);
    await dst.advanceMs(123);
    bt.expect(dst.elapsedMs()).toBe(123);
  });

  bt.test.todo("one-arg todo without callback");
});
`,
    );

    // 2) CJS require("bun:test")
    fs.writeFileSync(
      path.join(fb1Dir, "cjs-req.dst.test.ts"),
      `const bt = require("bun:test");
const { dst } = require(${JSON.stringify(hostDstPath)});

bt.test("cjs require(bun:test) gets wrapped dst lifecycle", async () => {
  const t0 = dst.nowMs();
  await dst.advanceMs(500);
  bt.expect(dst.nowMs() - t0).toBe(500);
});
`,
    );

    const r = runCmd(process.execPath, ["test"], fb1Dir);
    assert.equal(r.status, 0, `Final Blocker 1 failed:\n${r.output}`);
    assert.match(r.output, /3 pass/);
    assert.match(r.output, /1 todo/);
  });

  // 6. Blocker 5: 0-test DST file passes cleanly
  step("Blocker 5: 0-test platform-guarded DST file passes cleanly", () => {
    const emptyDir = path.join(tmpRoot, "empty-dst");
    fs.mkdirSync(emptyDir, { recursive: true });
    writeBunfig(emptyDir);
    fs.writeFileSync(
      path.join(emptyDir, "guarded.dst.test.ts"),
      `import { dst } from ${JSON.stringify(hostDstPath)};
void dst;
// No tests registered (e.g. platform-guarded file)
`,
    );
    const res = runCmd(process.execPath, ["test"], emptyDir);
    assert.equal(res.status, 0, `0-test DST file should not fail:\n${res.output}`);
  });

  // 7. Parallel --parallel=2 per-file TEAR_SHM isolation
  step("bun test --parallel=2 per-file TEAR_SHM isolation", () => {
    const parDir = path.join(tmpRoot, "parallel");
    fs.mkdirSync(parDir, { recursive: true });
    writeBunfig(parDir);

    fs.writeFileSync(
      path.join(parDir, "a.dst.test.ts"),
      `import { expect, test } from "bun:test";
import { dst } from ${JSON.stringify(hostDstPath)};
test("file A advances +5000ms", async () => {
  const t0 = dst.nowMs();
  await dst.advanceMs(5000);
  expect(dst.nowMs() - t0).toBe(5000);
  expect(Date.now() - t0).toBe(5000);
});
`,
    );

    fs.writeFileSync(
      path.join(parDir, "b.dst.test.ts"),
      `import { expect, test } from "bun:test";
import { dst } from ${JSON.stringify(hostDstPath)};
test("file B advances +90000ms", async () => {
  const t0 = dst.nowMs();
  await dst.advanceMs(90_000);
  expect(dst.nowMs() - t0).toBe(90_000);
  expect(Date.now() - t0).toBe(90_000);
});
`,
    );

    const res = runCmd(process.execPath, ["test", "--parallel=2"], parDir);
    assert.equal(res.status, 0, `parallel run failed:\n${res.output}`);
    assert.match(res.output, /2 pass/);
  });

  // 8. Failure cases: assertion failure, top-level throw, leaked timer, watchdog timeout
  step("failure propagation: assertion, top-level throw, leaked timer, watchdog", () => {
    const failDir = path.join(tmpRoot, "failures");
    fs.mkdirSync(failDir, { recursive: true });
    writeBunfig(failDir);

    const assertFile = path.join(failDir, "assert.dst.test.ts");
    fs.writeFileSync(
      assertFile,
      `import { expect, test } from "bun:test";
import { dst } from ${JSON.stringify(hostDstPath)};
test("exact assertion message", () => {
  expect(dst.nowMs()).toBe(123456);
});
`,
    );
    const ra = runCmd(process.execPath, ["test", assertFile], failDir);
    assert.notEqual(ra.status, 0, "assertion failure must exit non-zero");
    assert.match(ra.output, /123456/);

    const crashFile = path.join(failDir, "crash.dst.test.ts");
    fs.writeFileSync(
      crashFile,
      `// @tear-dst
throw new Error("TOP_LEVEL_BOOM_SENTINEL");
`,
    );
    const rc = runCmd(process.execPath, ["test", crashFile], failDir);
    assert.notEqual(rc.status, 0, "top-level throw must exit non-zero");
    assert.match(rc.output, /TOP_LEVEL_BOOM_SENTINEL/);

    const leakFile = path.join(failDir, "leak.dst.test.ts");
    fs.writeFileSync(
      leakFile,
      `import { test } from "bun:test";
import { dst } from ${JSON.stringify(hostDstPath)};
test("leaks timer", () => {
  void dst.nowMs();
  setTimeout(() => {}, 10_000);
});
`,
    );
    const rl = runCmd(process.execPath, ["test", leakFile], failDir, {
      TEAR_DST_FAIL_ON_LEAKED_TIMERS: "1",
    });
    assert.notEqual(rl.status, 0, "leaked timer must fail when TEAR_DST_FAIL_ON_LEAKED_TIMERS=1");
    assert.match(rl.output, /Leaked 1 ref'd timer/);

    const hangFile = path.join(failDir, "hang.dst.test.ts");
    fs.writeFileSync(
      hangFile,
      `import { test } from "bun:test";
import { dst } from ${JSON.stringify(hostDstPath)};
test("hangs forever", async () => {
  void dst.nowMs();
  await new Promise(() => {});
});
`,
    );
    const rh = runCmd(process.execPath, ["test", hangFile], failDir, {
      TEAR_DST_WATCHDOG_MS: "1500",
    });
    assert.notEqual(rh.status, 0, "a test that never settles must exit non-zero");
    // Bun 1.5 fails a pending test itself once the event loop is empty; older Bun leaves it to the watchdog.
    assert.match(rh.output, /watchdog timeout|never settled/i);
    assert.ok(rh.wallMs < 15_000, `never-settling test took too long: ${rh.wallMs}ms`);

    const blockFile = path.join(failDir, "block.dst.test.ts");
    fs.writeFileSync(
      blockFile,
      `import { test } from "bun:test";
import { dst } from ${JSON.stringify(hostDstPath)};
test("blocks forever", () => {
  void dst.nowMs();
  for (;;) {}
});
`,
    );
    const rw = runCmd(process.execPath, ["test", blockFile], failDir, {
      TEAR_DST_WATCHDOG_MS: "1500",
    });
    assert.notEqual(rw.status, 0, "watchdog timeout must exit non-zero");
    assert.match(rw.output, /watchdog timeout/i);
    assert.ok(rw.wallMs < 15_000, `watchdog took too long: ${rw.wallMs}ms`);
  });

  // 9. Real tear export --runner bun E2E (local-host *.tear.ts AND process-host *.system.ts)
  step("E2E: tear export --runner bun on local-host *.tear.ts", () => {
    const gcFile = path.join(repoRoot, "examples", "query-cache-ts", "gc.tear.ts");
    const findRes = runCmd(TEAR_BIN, ["test", gcFile, "--plant-bug", "--runs", "200", "--json"], repoRoot);
    const tokenMatch = /tpbt1_[A-Za-z0-9_-]+/.exec(findRes.output);
    assert.ok(tokenMatch, `could not find replay token for gc.tear.ts:\n${findRes.output}`);
    const token = tokenMatch[0];

    const outDir = path.join(tmpRoot, "e2e-single");
    fs.mkdirSync(outDir, { recursive: true });
    writeBunfig(outDir);
    const outFile = path.join(outDir, "gc.dst.test.ts");

    const expRes = runCmd(
      TEAR_BIN,
      ["export", gcFile, "--plant-bug", "--replay", token, "--runner", "bun", "--out", outFile],
      repoRoot,
    );
    assert.equal(expRes.status, 0, `tear export failed:\n${expRes.output}`);
    const generated = fs.readFileSync(outFile, "utf8");
    assert.ok(generated.includes('import { test } from "bun:test";'), generated);
    assert.ok(generated.includes('import { currentDstController, dst, openTest } from "@anomaly/tear/dst";'), generated);

    const runRes = runCmd(process.execPath, ["test", outFile], outDir);
    assert.equal(runRes.status, 0, `exported local-host test failed:\n${runRes.output}`);
    assert.match(runRes.output, /1 pass/);
  });

  step("E2E: tear export --runner bun on process-host *.system.ts", () => {
    const sysFile = path.join(repoRoot, "examples", "two-host-race", "chat.system.ts");
    // PCT is needed to find this task-order race (the default schedule misses it).
    const findRes = runCmd(
      TEAR_BIN,
      ["test", sysFile, "--plant-bug", "--schedule", "pct", "--runs", "40", "--json"],
      repoRoot,
    );
    const tokenMatch = /tpbt1_[A-Za-z0-9_-]+/.exec(findRes.output);
    assert.ok(tokenMatch, `could not find replay token for chat.system.ts:\n${findRes.output}`);
    const token = tokenMatch[0];

    const outDir = path.join(tmpRoot, "e2e-system");
    fs.mkdirSync(outDir, { recursive: true });
    writeBunfig(outDir);
    const outFile = path.join(outDir, "chat.dst.test.ts");

    const expRes = runCmd(
      TEAR_BIN,
      ["export", sysFile, "--plant-bug", "--replay", token, "--runner", "bun", "--out", outFile],
      repoRoot,
    );
    assert.equal(expRes.status, 0, `tear export system failed:\n${expRes.output}`);
    const generated = fs.readFileSync(outFile, "utf8");
    assert.ok(generated.includes('import { test } from "bun:test";'), generated);
    assert.ok(generated.includes('import { openSystem } from "@anomaly/tear/dst";'), generated);

    const runRes = runCmd(process.execPath, ["test", outFile], outDir);
    assert.equal(runRes.status, 0, `exported process-host system test failed:\n${runRes.output}`);
    assert.match(runRes.output, /1 pass/);
  });

  console.log("\nALL @tear/bun-runner VERIFICATION CHECKS PASSED.");
} finally {
  fs.rmSync(tmpRoot, { recursive: true, force: true });
}
