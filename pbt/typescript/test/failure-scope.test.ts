import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, spyOn, test } from "bun:test";
import { decodeToken, encodeToken } from "../src/core/token.ts";
import { ChoiceAtom } from "../src/engine/atom.ts";
import { PlainTape } from "../src/engine/tape.ts";
import { ScopedFailureFile } from "../src/engine/failure-scope.ts";
import { normalizeIdentityFile } from "../src/engine/identity.ts";
import { runAdapterProperty } from "../src/property.ts";
import { type HostTestFn, createPropTest } from "../src/adapters/shared.ts";
import { type NodeTestFn, createNodePropTest } from "../src/adapters/node/index.ts";
import { FailureFile, PropertyFailureError, gen, property } from "../src/index.ts";

const nums = gen.int({ min: 0, max: 1_000_000 });
const pkg = fileURLToPath(new URL("..", import.meta.url));

let dir: string;
let serial = 0;
let name: string;
let warnings: string[];
let warn: ReturnType<typeof spyOn>;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "tear-pbt-scope-"));
  name = "round-trips-" + String(++serial);
  warnings = [];
  warn = spyOn(console, "warn").mockImplementation((...args: unknown[]) => {
    warnings.push(args.map(String).join(" "));
  });
});

afterEach(() => {
  warn.mockRestore();
  rmSync(dir, { recursive: true, force: true });
});

function options() {
  return {
    seed: 14n,
    maxRuns: 1,
    maxShrinkTrials: 0,
    targetSteps: 0,
    failureDir: dir,
    env: {},
  };
}

function fails() {
  return property(nums, () => {
    throw new Error("saved bug");
  });
}

function passes() {
  return property(nums, () => {});
}

/** Fails only on the saved counterexample, which seed 1 does not draw again. */
function replayOnly(value: number) {
  return property(nums, (v) => {
    if (v === value) throw new Error("saved bug");
  });
}

function entries() {
  return new FailureFile(name, dir).load()!;
}

function savedValue(error: unknown): number {
  expect(error).toBeInstanceOf(PropertyFailureError);
  return (error as PropertyFailureError).minimalArgs![0] as number;
}

function checkError(run: () => unknown): unknown {
  try {
    run();
  } catch (error) {
    return error;
  }
  return null;
}

async function asyncError(run: Promise<unknown>): Promise<unknown> {
  try {
    await run;
  } catch (error) {
    return error;
  }
  return null;
}

function adapter(file: string) {
  const registered: (() => Promise<void>)[] = [];
  const host: HostTestFn = (_name, fn) => {
    registered.push(fn);
  };
  const propTest = createPropTest(() => host, "test", () => resolve(file));
  return {
    add(prop: ReturnType<typeof fails> | ReturnType<typeof passes>, seed = 14n) {
      propTest(name, { ...options(), seed }, prop);
      return registered[registered.length - 1]!;
    },
  };
}

describe("saved failures belong to one test file and property (#290)", () => {
  test("a passing property in another file keeps the failing property's saved failure", async () => {
    const a = adapter("a.test.ts");
    const b = adapter("b.test.ts");
    let saved: number | null = null;
    const runA = a.add(
      property(nums, (v) => {
        if (saved === null || v === saved) throw new Error("saved bug");
      }),
    );
    const value = savedValue(await asyncError(runA()));
    saved = value;
    expect(entries()).toHaveLength(1);

    await b.add(passes(), 1n)();
    expect(entries()).toHaveLength(1);

    const again = await asyncError(runA());
    expect(again).toBeInstanceOf(PropertyFailureError);
    expect(warnings.filter((w) => w.includes("duplicate"))).toEqual([]);
  });

  test("two files with the same property name keep both failures and prune only their own", async () => {
    const a = adapter("a.test.ts");
    const b = adapter("b.test.ts");
    const failA = a.add(fails());
    const failB = b.add(fails());
    await asyncError(failA());
    await asyncError(failB());
    expect(entries().map((e) => decodeToken(e.token).identity?.file).sort()).toEqual([
      "a.test.ts",
      "b.test.ts",
    ]);

    await a.add(passes(), 1n)();
    expect(entries().map((e) => decodeToken(e.token).identity?.file)).toEqual(["b.test.ts"]);

    await b.add(passes(), 1n)();
    expect(entries()).toEqual([]);
  });

  test("overlapping processes save and prune different scopes without losing entries", async () => {
    // Both processes reach ScopedFailureFile.save with a snapshot from before either save.
    // The first commits, then the second commits from that same original snapshot.
    const worker = join(dir, "worker.ts");
    writeFileSync(worker, [
      'import { existsSync, writeFileSync } from "node:fs";',
      'import { join } from "node:path";',
      'import { gen, property, PropertyFailureError, FailureFile } from ' + JSON.stringify(join(pkg, "src/index.ts")) + ';',
      'import { runAdapterProperty } from ' + JSON.stringify(join(pkg, "src/property.ts")) + ';',
      'import { ScopedFailureFile } from ' + JSON.stringify(join(pkg, "src/engine/failure-scope.ts")) + ';',
      'const [dir, name, who, mode, first, contend] = process.argv.slice(2);',
      'const wait = (file: string) => {',
      '  const start = Date.now();',
      '  const sleep = new Int32Array(new SharedArrayBuffer(4));',
      '  while (!existsSync(join(dir, file))) {',
      '    if (Date.now() - start > 5000) throw Error("barrier timed out: " + file);',
      '    Atomics.wait(sleep, 0, 0, 5);',
      '  }',
      '};',
      'const save = ScopedFailureFile.prototype.save;',
      'ScopedFailureFile.prototype.save = function(entries) {',
      '  writeFileSync(join(dir, who + ".ready"), "");',
      '  wait((who === "a" ? "b" : "a") + ".ready");',
      '  if (who !== first) wait(contend === "true" ? "first.inside" : "first.done");',
      '  if (who !== first && contend === "true") writeFileSync(join(dir, "second.attempt"), "");',
      '  const out = save.call(this, entries);',
      '  if (who === first) writeFileSync(join(dir, "first.done"), "");',
      '  return out;',
      '};',
      'const write = FailureFile.prototype.save;',
      'FailureFile.prototype.save = function(entries) {',
      '  if (who === first && contend === "true") {',
      '    writeFileSync(join(dir, "first.inside"), "");',
      '    wait("second.attempt");',
      '    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 100);',
      '  }',
      '  return write.call(this, entries);',
      '};',
      'const opts = { testId: name, seed: 14n, maxRuns: 1, maxShrinkTrials: 0, targetSteps: 0, failureDir: dir, env: {} };',
      'const prop = property(gen.int({ min: 0, max: 1000000 }), () => { if (mode === "fail") throw Error("saved bug"); });',
      'try { await runAdapterProperty(prop, { owner: {}, testFile: who + ".test.ts" }, opts);',
      '  if (mode === "fail") throw Error("expected property failure");',
      '} catch (error) { if (!(error instanceof PropertyFailureError) || mode !== "fail") throw error; }',
      '',
    ].join("\n"));

    async function overlap(a: "fail" | "pass", b: "fail" | "pass", first: "a" | "b", contend = false) {
      for (const marker of ["a.ready", "b.ready", "first.done", "first.inside", "second.attempt"]) rmSync(join(dir, marker), { force: true });
      const children = (["a", "b"] as const).map((who) =>
        Bun.spawn([process.execPath, worker, dir, name, who, who === "a" ? a : b, first, String(contend)], {
          stdout: "pipe", stderr: "pipe",
        }),
      );
      await Promise.all(children.map(async (child) => {
        const output = Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text()]);
        expect(await child.exited, (await output).join("\n")).toBe(0);
      }));
    }

    await overlap("fail", "fail", "a");
    expect(entries().map((e) => e.testFile).sort()).toEqual(["a.test.ts", "b.test.ts"]);

    // A's passing run must not overwrite B's newer saved entry, even if its prune commits last.
    await overlap("pass", "fail", "b");
    expect(entries().map((e) => e.testFile)).toEqual(["b.test.ts"]);

    // Here both workers actually attempt a write while the first owns the lock.
    rmSync(new FailureFile(name, dir).path!, { force: true });
    await overlap("fail", "fail", "a", true);
    expect(entries().map((e) => e.testFile)).toEqual(["a.test.ts", "b.test.ts"]);
  }, 15_000);

  test("stale unchanged and passing snapshots cannot undo a concurrent prune or replacement", () => {
    const file = new FailureFile(name, dir);
    const scope = () => new ScopedFailureFile(file, name, "a.test.ts", undefined, {});
    const old = {
      v: 1 as const, testId: name, origin: { property: "p", operator: "assertion", verdict: "assertionFailed" as const },
      token: encodeToken(14n, new PlainTape([new ChoiceAtom(5n, 10n)])),
      flaky: false, recordedAt: "2026-01-01T00:00:00Z", testFile: "a.test.ts",
    };
    file.save([old]);
    const first = scope();
    const second = scope();
    first.load();
    const unchanged = second.load()!;
    first.save([]);
    second.save(unchanged);
    expect(file.load()).toEqual([]);

    file.save([old]);
    const passing = scope();
    const replacing = scope();
    passing.load();
    replacing.load();
    const replacement = { ...old, token: encodeToken(14n, new PlainTape([new ChoiceAtom(8n, 10n)])), recordedAt: "2026-01-02T00:00:00Z" };
    replacing.save([replacement]);
    passing.save([]);
    expect(file.load()).toEqual([replacement]);
  });

  test("concurrent new witnesses for one scoped origin keep the simpler tape", () => {
    const file = new FailureFile(name, dir);
    const scope = () => new ScopedFailureFile(file, name, "a.test.ts", undefined, {});
    const witness = (value: bigint, flaky = false) => ({
      v: 1 as const, testId: name, origin: { property: "p", operator: "assertion", verdict: "assertionFailed" as const },
      token: encodeToken(14n, new PlainTape([new ChoiceAtom(value, 10n)])),
      flaky, recordedAt: "2026-01-01T00:00:00Z", testFile: "a.test.ts",
    });
    const a = scope();
    const b = scope();
    a.load();
    b.load();
    a.save([witness(2n)]);
    b.save([witness(7n)]);
    expect(file.load()).toEqual([witness(2n)]);
    // Flaky failures replace even when their tape is not simpler.
    const c = scope();
    c.load();
    a.save([witness(3n, true)]);
    c.save([witness(8n, true)]);
    expect(file.load()).toEqual([witness(8n, true)]);
  });

  test("a worker that exits while holding the save lock does not block future saves", () => {
    const file = new FailureFile(name, dir);
    const worker = join(dir, "crash.ts");
    writeFileSync(worker, [
      'import { FailureFile } from ' + JSON.stringify(join(pkg, "src/index.ts")) + ';',
      'const [name, dir] = process.argv.slice(2);',
      'const file = new FailureFile(name!, dir!);',
      'file.update(() => process.exit(0));',
      'throw Error("the worker did not enter the locked update");',
      '',
    ].join("\n"));
    const result = spawnSync(process.execPath, [worker, name, dir], { encoding: "utf8", timeout: 5000 });
    expect(result.status, result.stderr).toBe(0);
    expect(existsSync(file.path! + ".lock")).toBe(true);
    expect(checkError(() => fails().check({ ...options(), testId: name, testFile: "a.test.ts" }))).toBeInstanceOf(PropertyFailureError);
    expect(file.load()).toHaveLength(1);
    expect(readdirSync(dir).filter((n) => n.includes(".jsonl.lock"))).toEqual([]);
  });

  test("a runner without describe introspection replays but cannot prune or overwrite a known scope", async () => {
    const file = "a.test.ts";
    const modern = { owner: {}, testFile: file, describePath: "nested" };
    const old = { owner: {}, testFile: file, describePathUnavailable: true };
    const opts = { ...options(), testId: name, testFile: file };
    const value = savedValue(await asyncError(runAdapterProperty(fails(), modern, opts)));
    const saved = entries();
    expect(saved).toHaveLength(1);
    expect(saved[0]!.describePath).toBe("nested");

    // This seed does not independently draw the saved counterexample.
    const replay = await asyncError(runAdapterProperty(replayOnly(value), old, { ...opts, seed: 1n }));
    expect(savedValue(replay)).toBe(value);
    expect(entries()).toEqual(saved);
    expect(warnings.some((w) => w.includes("describe path") && w.includes("retained"))).toBe(true);

    await runAdapterProperty(passes(), old, { ...opts, seed: 1n });
    expect(entries()).toEqual(saved);
    // A runner that knows the exact scope can still prune the fixed failure normally.
    await runAdapterProperty(passes(), modern, { ...opts, seed: 1n });
    expect(entries()).toEqual([]);
  });

  test("standalone properties with different test files keep separate failures", () => {
    const value = savedValue(
      checkError(() => fails().check({ ...options(), testId: name, testFile: "a.ts" })),
    );
    passes().check({ ...options(), testId: name, testFile: "b.ts", seed: 1n });
    expect(entries()).toHaveLength(1);
    expect(
      checkError(() =>
        replayOnly(value).check({ ...options(), testId: name, testFile: "a.ts", seed: 1n }),
      ),
    ).toBeInstanceOf(PropertyFailureError);
  });

  test("node:test separates the same property name across files", async () => {
    const registered: ((t?: unknown) => Promise<void>)[] = [];
    const host = ((_: string, a: unknown, b?: unknown) => {
      registered.push((typeof a === "function" ? a : b) as (t?: unknown) => Promise<void>);
    }) as unknown as NodeTestFn;
    const propTest = createNodePropTest(host);
    propTest(name, options(), fails());
    propTest(name, { ...options(), seed: 1n }, passes());
    const value = savedValue(
      await asyncError(registered[0]!({ filePath: resolve("a.test.ts"), fullName: name })),
    );
    await registered[1]!({ filePath: resolve("b.test.ts"), fullName: name });
    expect(entries()).toHaveLength(1);

    propTest(name, { ...options(), seed: 1n }, replayOnly(value));
    expect(
      await asyncError(registered[2]!({ filePath: resolve("a.test.ts"), fullName: name })),
    ).toBeInstanceOf(PropertyFailureError);
  });

  test("without node:test's context, a saved failure belongs to the entry script", async () => {
    const savedArgv = process.argv;
    process.argv = ["node", fileURLToPath(import.meta.url)];
    try {
      const registered: (() => Promise<void>)[] = [];
      const host = ((_: string, run: () => Promise<void>) => registered.push(run)) as NodeTestFn;
      createNodePropTest(host)(name, options(), fails());
      savedValue(await asyncError(registered[0]!()));
      expect(entries().map((e) => e.testFile)).toEqual([
        normalizeIdentityFile(fileURLToPath(import.meta.url)),
      ]);
    } finally {
      process.argv = savedArgv;
    }
  });

  test("duplicate properties in the same file and scope warn", async () => {
    const a = adapter("a.test.ts");
    const first = a.add(fails());
    const second = a.add(passes());
    await asyncError(first());
    expect(warnings.filter((w) => w.includes("duplicate"))).toEqual([]);
    await second();
    const duplicates = warnings.filter((w) => w.includes("duplicate"));
    expect(duplicates).toHaveLength(1);
    expect(duplicates[0]).toContain(name);
    expect(duplicates[0]).toContain("a.test.ts");
  });

  test("rerunning the same registered property does not warn about a duplicate", async () => {
    const run = adapter("a.test.ts").add(passes());
    await run();
    await run();
    expect(warnings.filter((w) => w.includes("duplicate"))).toEqual([]);
  });

  test("different standalone properties with the same key warn", () => {
    const first = passes();
    first.check({ ...options(), testId: name });
    first.check({ ...options(), testId: name });
    expect(warnings.filter((w) => w.includes("duplicate"))).toEqual([]);
    passes().check({ ...options(), testId: name });
    expect(warnings.filter((w) => w.includes("duplicate"))).toHaveLength(1);
  });
});

describe("legacy saved failures remain readable (#290)", () => {
  function legacy(file: string | null): number {
    const scratch = mkdtempSync(join(tmpdir(), "tear-pbt-legacy-"));
    try {
      const value = savedValue(
        checkError(() =>
          fails().check({
            ...options(),
            failureDir: scratch,
            testId: name,
            ...(file === null ? {} : { testFile: file }),
          }),
        ),
      );
      const old = new FailureFile(name, scratch).load()![0]!;
      const decoded = decodeToken(old.token);
      const token = encodeToken(
        decoded.seed,
        decoded.tape,
        file === null ? undefined : { name, file },
      );
      mkdirSync(dir, { recursive: true });
      writeFileSync(
        new FailureFile(name, dir).path!,
        JSON.stringify({
          v: 1,
          testId: name,
          origin: old.origin,
          token,
          flaky: false,
          recordedAt: "2026-01-01T00:00:00.000Z",
        }) + "\n",
      );
      return value;
    } finally {
      rmSync(scratch, { recursive: true, force: true });
    }
  }

  for (const file of [null, "a.test.ts"] as const) {
    test(
      "replays and migrates a legacy entry " + (file === null ? "without a file" : "with a file"),
      async () => {
        const value = legacy(file);
        const a = adapter("a.test.ts");
        expect(await asyncError(a.add(replayOnly(value), 1n)())).toBeInstanceOf(
          PropertyFailureError,
        );
        expect(entries()).toHaveLength(1);
        expect(entries()[0]).toMatchObject({ testId: name, testFile: "a.test.ts" });

        await adapter("b.test.ts").add(passes(), 1n)();
        expect(entries()).toHaveLength(1);

        await a.add(passes(), 1n)();
        expect(entries()).toEqual([]);
      },
    );
  }

  test("a legacy entry that names a file is left alone by another file", async () => {
    const value = legacy("a.test.ts");
    const before = entries();
    await adapter("b.test.ts").add(passes(), 1n)();
    expect(entries()).toEqual(before);
    expect(await asyncError(adapter("a.test.ts").add(replayOnly(value), 1n)())).toBeInstanceOf(
      PropertyFailureError,
    );
  });

  test("a legacy entry without a file that now passes is removed with a warning", async () => {
    legacy(null);
    const saved = entries()[0]!;
    await adapter("a.test.ts").add(passes(), 1n)();
    expect(entries()).toEqual([]);
    const warning = warnings.find((w) => w.includes("removed legacy") && w.includes(name));
    expect(warning).toContain(saved.token);
    expect(warning).toContain(JSON.stringify(saved.origin));
  });

  test("a passing Bun sibling cannot discard a legacy witness from its file before its owner runs", () => {
    const value = legacy("a.test.ts");
    const path = new FailureFile(name, dir).path!;
    const before = readFileSync(path, "utf8");
    const fixture = join(dir, "a.test.ts");
    writeFileSync(fixture, [
      'import { describe } from "bun:test";',
      'import { writeFileSync } from "node:fs";',
      'import { gen, property } from ' + JSON.stringify(join(pkg, "src/index.ts")) + ';',
      'import { propTest } from ' + JSON.stringify(join(pkg, "src/adapters/bun/index.ts")) + ';',
      'const opts = { seed: 1n, maxRuns: 1, maxShrinkTrials: 0, targetSteps: 0, failureDir: ".", env: {} };',
      'const n = gen.int({ min: 0, max: 1000000 });',
      'describe("encoder", () => propTest(' + JSON.stringify(name) + ', opts, property(n, () => { writeFileSync("encoder.ran", ""); })));',
      'describe("parser", () => propTest(' + JSON.stringify(name) + ', opts, property(n, v => {',
      '  if (v === ' + value + ') throw Error("saved bug");',
      '})));',
    ].join("\n"));
    const run = (...args: string[]) =>
      spawnSync(process.execPath, ["test", "./a.test.ts", ...args], { cwd: dir, encoding: "utf8" });
    const passing = run("-t=^encoder");
    expect(passing.status, passing.stderr).toBe(0);
    expect(existsSync(join(dir, "encoder.ran"))).toBe(true);
    expect(existsSync(path) && readFileSync(path, "utf8")).toBe(before);
    const all = run();
    expect(all.status, all.stderr).toBe(1);
    expect(all.stderr + all.stdout).toContain("saved bug");
  });

  test("a new failure in another file preserves a legacy entry that names its file", async () => {
    legacy("a.test.ts");
    await asyncError(adapter("b.test.ts").add(fails())());
    expect(entries()).toHaveLength(2);
  });
});

type Runner = "bun" | "vitest" | "jest" | "node";

describe("runner integrations separate saved failures by file and describe path (#290)", () => {
  for (const runner of ["bun", "vitest", "jest", "node"] as const) {
    test(runner + " keeps same-named properties apart and warns on exact duplicates", () => {
      const root = mkdtempSync(join(pkg, "scope-test-"));
      try {
        writeFileSync(join(root, "package.json"), '{"private":true,"type":"module"}\n');
        const failures = join(root, "failures");
        const moduleFor = (r: Runner): string =>
          r === "bun" ? "bun:test" : r === "vitest" ? "vitest" : r === "jest" ? "@jest/globals" : "node:test";
        const adapterPath = join(pkg, "src", "adapters", runner, "index.ts");
        const indexPath = join(pkg, "src", "index.ts");
        const importPath = (from: string): string => relative(root, from).replace(/\\/g, "/");

        const log = join(root, "values.txt");
        const source = (second: boolean): string => [
          'import { appendFileSync, writeFileSync } from "node:fs";',
          'const originalWarn = console.warn;',
          'console.warn = (...args: unknown[]) => { appendFileSync(' + JSON.stringify(join(root, "warnings.txt")) + ', args.map(String).join(" ") + "\\n"); originalWarn(...args); };',          'import { describe } from ' + JSON.stringify(moduleFor(runner)) + ";",
          'import { gen, property } from ' + JSON.stringify(importPath(indexPath)) + ";",
          'import { propTest } from ' + JSON.stringify(importPath(adapterPath)) + ";",
          'const mode = process.env.SCOPE_MODE;',
          'const opts = { seed: mode === "initial" ? 14n : 1n, maxRuns: 1, maxShrinkTrials: 0, targetSteps: 0, failureDir: ' + JSON.stringify(failures) + " };",
          'const n = gen.int({ min: 0, max: 1000000 });',
          'const good = property(n, () => {});',
          'const bad = property(n, (v) => {',
          '  if (mode === "initial") writeFileSync(' + JSON.stringify(log) + ', String(v));',
          '  if (mode === "initial" || (mode === "replay" && v === Number(process.env.SCOPE_VALUE))) throw new Error("scope fixture bug");',
          '});',
          ...(second
            ? ['propTest("shared", opts, good);']
            : [
                'const parser = () => describe("outer", () => describe("parser", () => propTest("shared", opts, bad)));',
                'const encoder = () => describe("outer", () => describe("encoder", () => propTest("shared", opts, good)));',
                'if (mode === "initial") { parser(); encoder(); } else { if (mode !== "unique") encoder(); parser(); }',
                'describe("duplicates", () => { propTest("duplicate", opts, good); propTest("duplicate", opts, good); });',
                'describe("separate-one", () => propTest("distinct", opts, good));',
                'describe("separate-two", () => propTest("distinct", opts, good));',
              ]),
          "",
        ].join("\n");

        writeFileSync(join(root, "a.test.ts"), source(false));
        writeFileSync(join(root, "b.test.ts"), source(true));

        const run = (files: string[], mode: string, value = -1) => {
          const env: NodeJS.ProcessEnv = {
            ...process.env,
            NO_COLOR: "1",
            FORCE_COLOR: "0",
            SCOPE_MODE: mode,
            SCOPE_VALUE: String(value),
          };
          for (const key of Object.keys(env)) {
            if (key.startsWith("PBT_")) delete env[key];
          }
          delete env.NODE_OPTIONS;
          let command = "node";
          let args: string[] = [];
          if (runner === "bun") {
            command = process.execPath;
            args = ["test", ...files.map((f) => "./" + f)];
          } else if (runner === "node") {
            args = ["--test", "--test-isolation=none", ...files];
          } else if (runner === "vitest") {
            writeFileSync(
              join(root, "vitest.config.mjs"),
              "export default " + JSON.stringify({ test: { include: files, fileParallelism: false } }) + ";\n",
            );
            args = [join(pkg, "node_modules", "vitest", "vitest.mjs"), "run", "--config", join(root, "vitest.config.mjs")];
          } else {
            env.NODE_OPTIONS = "--experimental-vm-modules";
            writeFileSync(
              join(root, "jest.config.mjs"),
              "export default " +
                JSON.stringify({
                  rootDir: root,
                  testEnvironment: "node",
                  testMatch: ["<rootDir>/*.test.ts"],
                  extensionsToTreatAsEsm: [".ts"],
                  transform: { "^.+\\.ts$": join(pkg, "smoke", "jest-ts-transformer.mjs") },
                }) +
                ";\n",
            );
            args = [
              join(pkg, "node_modules", "jest", "bin", "jest.js"),
              "--config",
              join(root, "jest.config.mjs"),
              "--runInBand",
              "--runTestsByPath",
              ...files.map((f) => join(root, f)),
            ];
          }
          const result = spawnSync(command, args, {
            cwd: root,
            env,
            encoding: "utf8",
            timeout: 30_000,
            maxBuffer: 16 * 1024 * 1024,
          });
          if (result.error) throw result.error;
          return { status: result.status, output: (result.stdout ?? "") + (result.stderr ?? "") };
        };

        const store = new FailureFile("shared", failures);
        const initial = run(["a.test.ts"], "initial");
        expect(initial.status, initial.output).toBe(1);
        const saved = store.load()!;
        if (saved.length !== 1) throw new Error("expected one saved failure:\n" + initial.output);
        expect(saved[0]!.testFile).toContain("a.test.ts");
        const hasDescribePath = runner !== "bun" || typeof expect.getState === "function";
        if (hasDescribePath) {
          expect(saved[0]!.describePath).toContain("outer");
          expect(saved[0]!.describePath).toContain("parser");
        } else {
          expect(saved[0]!.describePath).toBeUndefined();
        }

        let recordedWarnings = "";
        try { recordedWarnings = readFileSync(join(root, "warnings.txt"), "utf8"); } catch {}
        const duplicateLines = recordedWarnings.split("\n").filter((line) => line.includes("duplicate property"));
        expect(duplicateLines.length, initial.output).toBeGreaterThan(0);
        if (hasDescribePath) {
          expect(duplicateLines.every((line) => line.includes("'duplicate'")), initial.output).toBe(true);
        } else {
          expect(duplicateLines.some((line) => line.includes("'shared'") && line.includes("retained")), initial.output).toBe(true);
          expect(duplicateLines.some((line) => line.includes("'duplicate'")), initial.output).toBe(true);
        }

        const value = Number(readFileSync(log, "utf8"));

        const other = run(["b.test.ts"], "replay", value);
        expect(other.status, other.output).toBe(0);
        expect(store.load()).toHaveLength(1);

        const replay = run(["a.test.ts", "b.test.ts"], "replay", value);
        expect(replay.status, replay.output).toBe(1);
        expect(replay.output).toContain("scope fixture bug");
        expect(store.load()).toHaveLength(1);

        const fixed = run(["a.test.ts", "b.test.ts"], "fixed");
        expect(fixed.status, fixed.output).toBe(0);
        if (hasDescribePath) {
          expect(store.load()).toEqual([]);
        } else {
          // Without a describe path, even an all-pass run cannot attribute the witness to the
          // sibling it actually belongs to. Once the duplicate is removed, normal prune works.
          expect(store.load()).toHaveLength(1);
          expect(fixed.output).toContain("Saved failures are retained");
          const unique = run(["a.test.ts"], "unique");
          expect(unique.status, unique.output).toBe(0);
          expect(store.load()).toEqual([]);
        }
      } finally {
        rmSync(root, { recursive: true, force: true });
      }
    }, 60_000);
  }
});

describe("Bun registrations without a discoverable describe path (#290)", () => {
  for (const [style, pass, fail, testId, distinct] of [
    ["default same name", 'propTest("same", opts, good)', 'propTest("same", opts, bad)', "same", false],
    ["explicit shared testId", 'propTest("passing", { ...opts, testId: "shared" }, good)', 'propTest("failing", { ...opts, testId: "shared" }, bad)', "shared", false],
    [".withOptions identity", 'propTest("passing", opts, good.withOptions({ testId: "shared" }))', 'propTest("failing", opts, bad.withOptions({ testId: "shared" }))', "shared", false],
    ["lazy property identity", 'propTest("passing", opts, () => good.withOptions({ testId: "shared" }))', 'propTest("failing", opts, () => bad.withOptions({ testId: "shared" }))', "shared", false],
    ["lazy custom file identity", 'propTest("passing", opts, good.withOptions({ testId: "shared", testFile: "custom.ts" }))', 'propTest("failing", opts, () => bad.withOptions({ testId: "shared", testFile: "custom.ts" }))', "shared", false],
    ["distinct explicit IDs", 'propTest("same", { ...opts, testId: "passing" }, () => good)', 'propTest("same", { ...opts, testId: "failing" }, () => bad)', "failing", true],
  ] as const) {
    test(style + " retains a rare failure across a passing-first replay", () => {
      const root = mkdtempSync(join(tmpdir(), "tear-bun-identity-"));
      try {
        const failures = join(root, "failures");
        const value = join(root, "value.txt");
        const passingRun = join(root, "passing-run.txt");
        const source = [
          'import { describe } from "bun:test";',
          'import { writeFileSync } from "node:fs";',
          'import { gen, property } from ' + JSON.stringify(join(pkg, "src/index.ts")) + ';',
          'import { propTest } from ' + JSON.stringify(join(pkg, "src/adapters/bun/index.ts")) + ';',
          'const mode = process.env.SCOPE_MODE;',
          'const opts = { seed: mode === "initial" ? 14n : 1n, maxRuns: 1, maxShrinkTrials: 0, targetSteps: 0, failureDir: ' + JSON.stringify(failures) + ' };',
          'const n = gen.int({ min: 0, max: 1000000 });',
          'const good = property(n, () => writeFileSync(' + JSON.stringify(passingRun) + ', mode));',
          'const bad = property(n, (v) => {',
          '  if (mode === "initial") writeFileSync(' + JSON.stringify(value) + ', String(v));',
          '  if (mode === "initial" || (mode === "replay" && v === Number(process.env.SCOPE_VALUE))) throw Error("rare witness");',
          '});',
          'const passing = () => describe("passing suite", () => { ' + pass + '; });',
          'const failing = () => describe("failing suite", () => { ' + fail + '; });',
          'if (mode === "initial") { failing(); passing(); } else { if (mode !== "unique") passing(); failing(); }',
          '',
        ].join("\n");
        const file = join(root, "fixture.test.ts");
        writeFileSync(file, source);
        function run(mode: string, saved = "", filter?: string) {
          const env = { ...process.env, SCOPE_MODE: mode, SCOPE_VALUE: saved };
          for (const key of Object.keys(env)) if (key.startsWith("PBT_")) delete (env as NodeJS.ProcessEnv)[key];
          const result = spawnSync(process.execPath, ["test", file, ...(filter === undefined ? [] : ["-t=" + filter])], {
            cwd: root, env, encoding: "utf8", timeout: 5000,
          });
          if (result.error) throw result.error;
          return { status: result.status, output: result.stdout + result.stderr };
        }
        const store = new FailureFile(testId, failures);
        const initial = run("initial");
        expect(initial.status, initial.output).toBe(1);
        expect(store.load()).toHaveLength(1);
        const saved = readFileSync(value, "utf8");
        // Filter only the passing sibling: an excluded registration still owns its saved failure.
        const filtered = run("replay", saved, "^passing suite");
        expect(filtered.status, filtered.output).toBe(0);
        expect(readFileSync(passingRun, "utf8")).toBe("replay");
        expect(store.load()).toHaveLength(1);
        for (let i = 0; i < 2; i++) {
          const replay = run("replay", saved);
          expect(replay.status, replay.output).toBe(1);
          expect(replay.output).toContain("rare witness");
          expect(store.load()).toHaveLength(1);
        }
        const fixed = run("fixed", saved);
        expect(fixed.status, fixed.output).toBe(0);
        const ambiguous = !distinct && typeof expect.getState !== "function";
        if (ambiguous) {
          expect(fixed.output).toContain("Saved failures are retained");
          expect(store.load()).toHaveLength(1);
          const unique = run("unique");
          expect(unique.status, unique.output).toBe(0);
        }
        expect(store.load()).toEqual([]);
      } finally {
        rmSync(root, { recursive: true, force: true });
      }
    });
  }
});
