import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, spyOn, test } from "bun:test";
import { decodeToken, encodeToken } from "../src/core/token.ts";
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
    await adapter("a.test.ts").add(passes(), 1n)();
    expect(entries()).toEqual([]);
    expect(warnings.some((w) => w.includes("legacy") && w.includes(name))).toBe(true);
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
                'describe("outer", () => describe("parser", () => propTest("shared", opts, bad)));',
                'describe("outer", () => describe("encoder", () => propTest("shared", opts, good)));',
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
        expect(saved[0]!.describePath).toContain("outer");
        expect(saved[0]!.describePath).toContain("parser");

        let recordedWarnings = "";
        try { recordedWarnings = readFileSync(join(root, "warnings.txt"), "utf8"); } catch {}
        const duplicateLines = recordedWarnings.split("\n").filter((line) => line.includes("duplicate property"));
        expect(duplicateLines.length, initial.output).toBeGreaterThan(0);
        expect(duplicateLines.every((line) => line.includes("'duplicate'")), initial.output).toBe(true);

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
        expect(store.load()).toEqual([]);
      } finally {
        rmSync(root, { recursive: true, force: true });
      }
    }, 60_000);
  }
});
