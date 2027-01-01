import { describe, expect, test } from "bun:test";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { createBunPropTest, propTest as bunPropTest } from "@tear/pbt/bun";
import { createJestPropTest, type PropTestFn as JestPropTestFn } from "@tear/pbt/jest";
import { createNodePropTest } from "@tear/pbt/node";
import { createVitestPropTest, type PropTestFn as VitestPropTestFn } from "@tear/pbt/vitest";
import { HealthCheckError, PropertyFailureError, collect, decodeToken, gen, property } from "@tear/pbt";
import {
  escapeRegExp,
  formatEnvCommand,
  replayCommandPath,
  shellQuote,
  testNameFilterPattern,
  testNameFilteredCommand,
} from "../src/adapters/shared.ts";
import { loadVitestModule } from "../src/adapters/vitest/resolve.ts";

const LINE_TERMINATORS = ["\n", "\r", "\r\n", "\u2028", "\u2029"];

/**
 * Whether an end-anchored pattern could match `candidate`. JavaScript's `$` also matches just
 * before a final line terminator, so "name$" matches "name\n" as well as "name".
 */
function couldEndWith(candidate: string, name: string): boolean {
  return candidate.endsWith(name) || LINE_TERMINATORS.some((t) => candidate.endsWith(name + t));
}

/** Unquotes the one shell word `shellQuote` produced, rejecting anything it wouldn't produce. */
function unquoteShellWord(word: string, platform: string = process.platform): string {
  if (platform === "win32") {
    if (word === "@('--%')") return "--%";
    if (!word.startsWith("'") || !word.endsWith("'") || word.length < 2) {
      throw new Error("not a PowerShell single-quoted word: " + word);
    }
    let out = "";
    const end = word.length - 1;
    for (let i = 1; i < end; i++) {
      const ch = word[i]!;
      if (ch === "'" || (ch >= "\u2018" && ch <= "\u201B")) {
        if (i + 1 >= end || word[i + 1] !== ch) {
          throw new Error("unescaped single quote in " + word);
        }
        out += ch;
        i += 1;
      } else {
        out += ch;
      }
    }
    return out;
  }
  let out = "";
  for (let i = 0; i < word.length; i++) {
    const ch = word[i]!;
    if (ch === "'") {
      i += 1;
      while (i < word.length && word[i] !== "'") {
        out += word[i];
        i += 1;
      }
      if (i >= word.length) throw new Error("unterminated single quote in " + word);
    } else if (ch === "\\") {
      i += 1;
      if (i >= word.length) throw new Error("dangling backslash in " + word);
      out += word[i];
    } else {
      throw new Error("unquoted character in " + word);
    }
  }
  return out;
}

/** Registers one always-failing property through an adapter and returns the command it prints. */
async function replayCommandFor(make: (host: any) => any, name: string): Promise<string> {
  let run: (() => Promise<void>) | undefined;
  const registrar = (
    registeredName: string,
    optionsOrFn?: unknown,
    fn?: () => Promise<void>,
  ): void => {
    if (registeredName !== name) return;
    run = typeof optionsOrFn === "function" ? (optionsOrFn as () => Promise<void>) : fn;
  };
  const host = Object.assign(registrar, { skip: registrar, only: registrar, todo: () => {} });
  const propTest = make(host);
  propTest(
    name,
    { seed: 1n, maxRuns: 1, failureDir: "none" },
    property(gen.bool(), () => {
      throw new Error("always fails");
    }),
  );
  if (run === undefined) throw new Error("the adapter did not register the test");
  try {
    await run();
  } catch (err) {
    expect(err).toBeInstanceOf(PropertyFailureError);
    return (err as PropertyFailureError).details.testCommand;
  }
  throw new Error("expected the property to fail");
}

describe("Host framework adapters (@tear/pbt/bun, @tear/pbt/vitest, @tear/pbt/jest)", () => {
  // 1. Real live @tear/pbt/bun propTest executing directly as top-level bun:test cases!
  bunPropTest(
    "bun adapter runs plain property with examples and exploration in one test",
    { seed: 101n, maxRuns: 25, failureDir: "none" },
    property(gen.int({ min: -50, max: 50 }), gen.int({ min: -50, max: 50 }), (a, b) => {
      expect(a + b).toBe(b + a);
    }).example([0, 0]),
  );


  bunPropTest.skip(
    "bun adapter supports propTest.skip",
    property(gen.bool(), () => {
      throw new Error("should not execute when skipped");
    }),
  );

  test("adapters keep withOptions({testFile}) when the runner has no test file", async () => {
    const registered: { name: string; fn: () => Promise<void> }[] = [];
    const hostFn = Object.assign(
      (name: string, fn: () => Promise<void>) => {
        registered.push({ name, fn });
      },
      { skip: () => {}, only: () => {}, todo: () => {} },
    );
    const pTest = createBunPropTest(hostFn, () => undefined);
    pTest(
      "base-file",
      { seed: 1n, maxRuns: 1, failureDir: "none", env: {} },
      property(gen.constant(1), () => {
        throw new Error("boom");
      }).withOptions({ testFile: "tests/base.test.ts" }),
    );
    let caught: unknown;
    try {
      await registered[0]!.fn();
    } catch (err) {
      caught = err;
    }
    expect(caught).toBeInstanceOf(PropertyFailureError);
    expect(decodeToken((caught as PropertyFailureError).token!).identity?.file).toBe(
      "tests/base.test.ts",
    );
  });

  test("adapter runner defaults sit below withOptions, which sits below explicit per-call options", async () => {
    const registered: { name: string; fn: () => Promise<void> }[] = [];
    const hostFn = Object.assign(
      (testName: string, fn: () => Promise<void>) => {
        registered.push({ name: testName, fn });
      },
      { skip: () => {}, only: () => {}, todo: () => {} },
    );
    const pTest = createBunPropTest(hostFn);
    const base = () =>
      property(gen.constant(1), () => {
        throw new Error("boom");
      }).withOptions({
        name: "base-name",
        testId: "base-id",
        title: "base-title",
        testFile: "tests/base.test.ts",
      });
    pTest("runner-name", { seed: 1n, maxRuns: 1, failureDir: "none", env: {} }, base());
    pTest(
      "runner-name",
      {
        seed: 1n,
        maxRuns: 1,
        failureDir: "none",
        env: {},
        name: "call-name",
        testId: "call-id",
        title: "call-title",
        testFile: "tests/call.test.ts",
      },
      base(),
    );

    const run = async (index: number): Promise<PropertyFailureError> => {
      let caught: unknown;
      try {
        await registered[index]!.fn();
      } catch (err) {
        caught = err;
      }
      expect(caught).toBeInstanceOf(PropertyFailureError);
      return caught as PropertyFailureError;
    };

    expect(registered.map((r) => r.name)).toEqual(["runner-name", "runner-name"]);
    const baseErr = await run(0);
    expect(baseErr.details.testName).toBe("base-name");
    expect(baseErr.details.propertyTitle).toBe("base-title");
    const baseIdentity = decodeToken(baseErr.token!).identity;
    expect(baseIdentity?.name).toBe("base-id");
    expect(baseIdentity?.file).toBe("tests/base.test.ts");

    const callErr = await run(1);
    expect(callErr.details.testName).toBe("call-name");
    expect(callErr.details.propertyTitle).toBe("call-title");
    const callIdentity = decodeToken(callErr.token!).identity;
    expect(callIdentity?.name).toBe("call-id");
    expect(callIdentity?.file).toBe("tests/call.test.ts");
  });

  test("vitest and jest adapters execute all 5 phases, coverage checks, and format framework replay commands", async () => {
    const runCapturedSuite = async (
      factory: (host: any) => VitestPropTestFn | JestPropTestFn,
    ): Promise<{ name: string; error: unknown }[]> => {
      const registered: { name: string; fn: () => Promise<void>; timeout?: number }[] = [];
      const hostFn = Object.assign(
        (name: string, fn: () => Promise<void>, timeout?: number) => {
          registered.push({ name, fn, timeout });
        },
        {
          skip: () => {},
          only: (name: string, fn: () => Promise<void>, timeout?: number) => {
            registered.push({ name, fn, timeout });
          },
          todo: () => {},
        },
      );

      const pTest = factory(hostFn);

      pTest(
        "passing-addition",
        { seed: 11n, maxRuns: 15, failureDir: "none", timeout: 5000 },
        property(gen.int({ min: 0, max: 100 }), (x) => {
          expect(x).toBeGreaterThanOrEqual(0);
        }),
      );

      pTest(
        "shrunk-failure",
        { seed: 12n, maxRuns: 30, failureDir: "none" },
        property(gen.int({ min: 0, max: 500 }), (x) => {
          expect(x).toBeLessThan(25);
        }),
      );

      pTest(
        "coverage-unmet",
        { seed: 13n, maxRuns: 100, failureDir: "none" },
        property(gen.int({ min: 0, max: 100 }), (x) => {
          if (x > 1000) collect("never");
        }).cover("never", 30),
      );

      const outcomes: { name: string; error: unknown }[] = [];
      for (const item of registered) {
        try {
          await item.fn();
          outcomes.push({ name: item.name, error: null });
        } catch (err) {
          outcomes.push({ name: item.name, error: err });
        }
      }
      return outcomes;
    };

    const vitestResults = await runCapturedSuite(createVitestPropTest);
    expect(vitestResults[0]!.error).toBeNull();
    expect(vitestResults[1]!.error).toBeInstanceOf(PropertyFailureError);
    const vitestFail = vitestResults[1]!.error as PropertyFailureError;
    expect(vitestFail.minimalArgs).toEqual([25]);
    expect(vitestFail.message).toContain("npx vitest run");
    expect(vitestFail.message).toContain(
      process.platform === "win32" ? "$env:PBT_REPLAY='tpbt2_" : "PBT_REPLAY=tpbt2_",
    );
    expect(vitestResults[2]!.error).toBeInstanceOf(HealthCheckError);
    expect((vitestResults[2]!.error as HealthCheckError).code).toBe("InsufficientCoverage");

    const jestResults = await runCapturedSuite(createJestPropTest);
    expect(jestResults[0]!.error).toBeNull();
    expect(jestResults[1]!.error).toBeInstanceOf(PropertyFailureError);
    const jestFail = jestResults[1]!.error as PropertyFailureError;
    expect(jestFail.minimalArgs).toEqual([25]);
    expect(jestFail.message).toContain("npx jest");
    expect(jestResults[2]!.error).toBeInstanceOf(HealthCheckError);
    expect((jestResults[2]!.error as HealthCheckError).code).toBe("InsufficientCoverage");
  });
});

describe("Adapter replay commands are scoped to the failing test (§12.2)", () => {
  // Bun knows its test file, and Bun 1.5 exposes it through expect.getState() too. The synthetic
  // hosts here have no file. The file-scoped cases below supply one explicitly.
  const bunWithoutFile = (host: Parameters<typeof createBunPropTest>[0]) =>
    createBunPropTest(host, () => undefined);
  const vitestWithoutFile = (host: Parameters<typeof createVitestPropTest>[0]) =>
    createVitestPropTest(host, () => undefined);
  const jestWithoutFile = (host: Parameters<typeof createJestPropTest>[0]) =>
    createJestPropTest(host, () => undefined);

  const runFailingProperty = async (
    factory: (host: any) => VitestPropTestFn | JestPropTestFn,
    name: string,
    options: { testCommand?: string } = {},
  ): Promise<string> => {
    const registered: { name: string; fn: () => Promise<void> }[] = [];
    const hostFn = Object.assign(
      (testName: string, fn: () => Promise<void>) => {
        registered.push({ name: testName, fn });
      },
      { skip: () => {}, only: () => {}, todo: () => {} },
    );
    const pTest = factory(hostFn);
    pTest(
      name,
      { seed: 7n, maxRuns: 1, failureDir: "none", ...options },
      property(gen.int({ min: 0, max: 10 }), () => {
        throw new Error("always fails");
      }),
    );
    try {
      await registered[0]!.fn();
    } catch (err) {
      return (err as Error).message;
    }
    throw new Error("expected the property to fail");
  };

  test("shell quote and regex escape keep names literal", () => {
    expect(escapeRegExp("a+b (c) [d] {e} ^$ .*?|\\")).toBe(
      "a\\+b \\(c\\) \\[d\\] \\{e\\} \\^\\$ \\.\\*\\?\\|\\\\",
    );
    expect(shellQuote("it's", "linux")).toBe("'it'\\''s'");
    expect(shellQuote("it's", "darwin")).toBe("'it'\\''s'");
    expect(shellQuote("it's", "win32")).toBe("'it''s'");
    expect(shellQuote("it's")).toBe(process.platform === "win32" ? "'it''s'" : "'it'\\''s'");
    expect(shellQuote("it\u2018\u2019\u201A\u201Bs", "linux")).toBe("'it\u2018\u2019\u201A\u201Bs'");
    expect(shellQuote("it\u2018\u2019\u201A\u201Bs", "darwin")).toBe("'it\u2018\u2019\u201A\u201Bs'");
    expect(shellQuote("it\u2018\u2019\u201A\u201Bs", "win32")).toBe(
      "'it\u2018\u2018\u2019\u2019\u201A\u201A\u201B\u201Bs'",
    );
    expect(unquoteShellWord(shellQuote("it's", "linux"), "linux")).toBe("it's");
    expect(unquoteShellWord(shellQuote("it's", "win32"), "win32")).toBe("it's");
    expect(
      unquoteShellWord(shellQuote("it\u2018\u2019\u201A\u201Bs", "win32"), "win32"),
    ).toBe("it\u2018\u2019\u201A\u201Bs");
    expect(() => unquoteShellWord("'''", "win32")).toThrow("unescaped single quote");
    expect(() => unquoteShellWord("'it\u2019'", "win32")).toThrow("unescaped single quote");
    expect(testNameFilteredCommand("bun test", "a+b")).toBe("bun test -t='a\\+b$'");
    expect(testNameFilteredCommand("bun test", "it's", "-t", "linux")).toBe(
      "bun test -t='it'\\''s$'",
    );
    expect(testNameFilteredCommand("bun test", "it's", "-t", "win32")).toBe(
      "bun test -t='it''s$'",
    );
    expect(testNameFilteredCommand("bun test", 'a"b" c', "-t", "linux")).toBe(
      "bun test -t='a\"b\" c$'",
    );
    expect(testNameFilteredCommand("bun test", 'a"b" c', "-t", "win32")).toBe(
      "bun test -t='a\\x22b\\x22 c$'",
    );
    const winDoubleQuotePattern = testNameFilterPattern('a"b" c', "win32");
    expect(new RegExp(winDoubleQuotePattern).test('a"b" c')).toBe(true);
    expect(new RegExp(winDoubleQuotePattern).test("ab c")).toBe(false);
    expect(testNameFilteredCommand("node --test", "a+b", "--test-name-pattern")).toBe(
      "node --test --test-name-pattern='a\\+b$'",
    );
    expect(replayCommandPath(path.join(process.cwd(), "-dash.test.ts"))).toBe(
      "'./-dash.test.ts'",
    );
    expect(replayCommandPath("dir/it's.test.ts", false, "linux")).toBe("'dir/it'\\''s.test.ts'");
    expect(replayCommandPath("dir/it's.test.ts", false, "win32")).toBe("'dir/it''s.test.ts'");
    expect(shellQuote("--%", "linux")).toBe("'--%'");
    expect(shellQuote("--%", "darwin")).toBe("'--%'");
    expect(shellQuote("--%", "win32")).toBe("@('--%')");
    expect(unquoteShellWord(shellQuote("--%", "win32"), "win32")).toBe("--%");
    expect(formatEnvCommand("PBT_EXTRA", "--%", "bun test", "linux")).toBe(
      "PBT_EXTRA=--% bun test",
    );
    expect(formatEnvCommand("PBT_EXTRA", "--%", "bun test", "win32")).toBe(
      "$env:PBT_EXTRA='--%'; bun test",
    );
    expect(formatEnvCommand("NODE_OPTIONS", "--experimental-vm-modules", "npx jest", "linux")).toBe(
      "NODE_OPTIONS=--experimental-vm-modules npx jest",
    );
    expect(formatEnvCommand("NODE_OPTIONS", "--experimental-vm-modules", "npx jest", "win32")).toBe(
      "$env:NODE_OPTIONS='--experimental-vm-modules'; npx jest",
    );
  });

  test("replay command paths use forward slashes like the identity path", () => {
    // Windows `path.relative` returns backslashes; the printed replay command must still carry a
    // path a reader can copy across platforms, matching `normalizeIdentityFile` in engine/identity.ts.
    expect(replayCommandPath("sub\\b.test.ts")).toBe("'sub/b.test.ts'");
    expect(replayCommandPath("sub\\b.test.ts", true)).toBe("'./sub/b.test.ts'");
    expect(replayCommandPath("-dash\\x.test.ts")).toBe("'./-dash/x.test.ts'");
    const outside = path.resolve(process.cwd(), "..", "other\\b.test.ts");
    expect(replayCommandPath(outside)).toBe("'" + outside.replace(/\\/g, "/") + "'");
    expect(replayCommandPath("normal/path.test.ts")).toBe("'normal/path.test.ts'");
  });

  test("replay filters escape line terminators and NUL, so the command stays one line", () => {
    for (const ch of ["\n", "\r", "\u2028", "\u2029", "\0"]) {
      const name = "line" + ch + "break" + ch;
      const pattern = escapeRegExp(name) + "$";
      expect(pattern).not.toContain(ch);
      const quoted = shellQuote(pattern);
      expect(quoted).not.toMatch(/[\n\r\u2028\u2029\0]/);
      expect(unquoteShellWord(quoted)).toBe(pattern);
      expect(new RegExp(pattern).test(name)).toBe(true);
      const command = testNameFilteredCommand("bun test", name);
      expect(command).not.toMatch(/[\n\r\u2028\u2029\0]/);
    }
  });

  test("the escaped filter stays exact for names drawn from line terminators and NUL", async () => {
    const alphabet = ["a", "Z", " ", "+", "(", "\n", "\r", "\u2028", "\u2029", "\0"];
    const nameGen = gen
      .array(gen.constantFrom(...alphabet), { minLength: 1, maxLength: 8 })
      .map((parts) => parts.join(""));
    await property(nameGen, async (name) => {
      const command = testNameFilteredCommand("bun test", name);
      const prefix = "bun test -t=";
      expect(command.startsWith(prefix)).toBe(true);
      expect(command).not.toMatch(/[\n\r\u2028\u2029\0]/);
      const pattern = unquoteShellWord(command.slice(prefix.length));
      const filter = new RegExp(pattern);
      expect(filter.test(name)).toBe(true);
      expect(filter.test("suite " + name)).toBe(true);
      expect(filter.test(name + "x")).toBe(false);
    }).check({ seed: 123n, maxRuns: 24, failureDir: "none" });
  });

  test("the filter is end-anchored only, so a test inside describe still matches", () => {
    expect(testNameFilteredCommand("bun test", "inner")).toBe("bun test -t='inner$'");
  });

  test("bun, vitest and jest append an escaped, end-anchored -t name filter", async () => {
    const name = "fails on a+b (and 'quotes')";
    const filter =
      process.platform === "win32"
        ? " -t='fails on a\\+b \\(and ''quotes''\\)$'"
        : " -t='fails on a\\+b \\(and '\\''quotes'\\''\\)$'";
    expect(await runFailingProperty(bunWithoutFile, name)).toContain("bun test" + filter);
    expect(await runFailingProperty(vitestWithoutFile, name)).toContain(
      "npx vitest run" + filter,
    );
    expect(await runFailingProperty(jestWithoutFile, name)).toContain("npx jest" + filter);
  });

  test("node --test appends an escaped, end-anchored --test-name-pattern filter", async () => {
    const name = "fails on a+b (and 'quotes')";
    const filter =
      process.platform === "win32"
        ? " --test-name-pattern='fails on a\\+b \\(and ''quotes''\\)$'"
        : " --test-name-pattern='fails on a\\+b \\(and '\\''quotes'\\''\\)$'";
    const registered: { name: string; fn: () => Promise<void> }[] = [];
    const registrar = (testName: string, optionsOrFn?: unknown, fn?: () => Promise<void>) => {
      const run = typeof optionsOrFn === "function" ? (optionsOrFn as () => Promise<void>) : fn!;
      registered.push({ name: testName, fn: run });
    };
    const nodeTest = Object.assign(registrar, { skip: registrar, only: registrar, todo: () => {} });
    const pTest = createNodePropTest(nodeTest);
    pTest(
      name,
      { seed: 7n, maxRuns: 1, failureDir: "none" },
      property(gen.int({ min: 0, max: 10 }), () => {
        throw new Error("always fails");
      }),
    );
    const report = await registered[0]!.fn().then(
      () => "",
      (err: unknown) => (err as Error).message,
    );
    expect(report).toContain("node --test" + filter);
  });

  test("every adapter prints a shell-quoted, escaped, end-anchored filter for arbitrary names", async () => {
    const savedNodeOptions = process.env.NODE_OPTIONS;
    delete process.env.NODE_OPTIONS;
    try {
      const adapters = [
        { base: "bun test", flag: "-t", make: bunWithoutFile },
        { base: "npx vitest run", flag: "-t", make: vitestWithoutFile },
        { base: "npx jest", flag: "-t", make: jestWithoutFile },
        {
          base: "node --test",
          flag: "--test-name-pattern",
          make: (host: any) => createNodePropTest(host, { testFile: () => undefined }),
        },
      ] as const;
      const nameGen = gen.string({ minLength: 1, maxLength: 12, charset: "unicode" });
      await property(nameGen, gen.array(nameGen, { minLength: 0, maxLength: 4 }), async (name, others) => {
        for (const adapter of adapters) {
          const command = await replayCommandFor(adapter.make as (host: any) => any, name);
          const prefix = adapter.base + " " + adapter.flag + "=";
          expect(command.startsWith(prefix)).toBe(true);
          const argument = command.slice(prefix.length);
          const pattern = unquoteShellWord(argument);
          expect(argument).toBe(shellQuote(pattern));
          expect(pattern).toBe(testNameFilterPattern(name));

          const filter = new RegExp(pattern);
          expect(filter.test(name)).toBe(true);
          expect(filter.test("suite " + name)).toBe(true);
          expect(filter.test(name + "x")).toBe(false);
          for (const other of others) {
            if (couldEndWith(other, name)) continue;
            expect(filter.test(other)).toBe(false);
          }
        }
      }).check({ seed: 123n, maxRuns: 24, failureDir: "none" });
    } finally {
      if (savedNodeOptions === undefined) delete process.env.NODE_OPTIONS;
      else process.env.NODE_OPTIONS = savedNodeOptions;
    }
  });

  test("an explicit testCommand is printed verbatim, without a name filter", async () => {
    const report = await runFailingProperty(jestWithoutFile, "named", {
      testCommand: "npx jest test/money.test.ts",
    });
    expect(report).toContain("npx jest test/money.test.ts");
    expect(report).not.toContain("-t='named$'");
  });

  test("a wrapper forwarding testCommand: undefined keeps the adapter's runner command", async () => {
    // Wrapper helpers spread `{ testCommand: opts?.testCommand }` over the adapter's options; an
    // explicit undefined must fall back to the adapter's command, not the bare "bun test" default.
    const report = await runFailingProperty(jestWithoutFile, "wrapped", { testCommand: undefined });
    expect(report).toContain("npx jest -t='wrapped$'");
    expect(report).not.toContain("bun test");
  });
});

describe("Replay commands name the file and flags the runner needs", () => {
  // A replay line that collects a different suite (or no test at all) can pass vacuously, which is
  // worse than no replay. The vitest and node adapters therefore name the test file, and node
  // repeats the loader/type flags its test process inherited.
  test("the vitest replay command names the file that registered the property", async () => {
    const file = path.join(process.cwd(), "test", "counter.tear.ts");
    const command = await replayCommandFor(
      (host) => createVitestPropTest(host, () => file),
      "named",
    );
    expect(command).toBe("npx vitest run 'test/counter.tear.ts' -t='named$'");
  });

  test("a vitest test file outside the working directory is printed absolute", async () => {
    const command = await replayCommandFor(
      (host) => createVitestPropTest(host, () => "/work/app/test/counter.tear.ts"),
      "named",
    );
    expect(command).toBe("npx vitest run '/work/app/test/counter.tear.ts' -t='named$'");
  });

  test("the vitest replay command keeps its old shape when the file is unknown", async () => {
    const command = await replayCommandFor(
      (host) => createVitestPropTest(host, () => undefined),
      "named",
    );
    expect(command).toBe("npx vitest run -t='named$'");
  });
});

describe("Vitest ESM module resolution (#583)", () => {
  test("on Linux and macOS, uses bare import('vitest') directly without touching resolve or entryPath", async () => {
    for (const platform of ["linux", "darwin"] as const) {
      const bareTest = () => {};
      const bareExpect = () => {};
      const attempted: string[] = [];
      let resolveCalled = false;
      let entryPathCalled = false;
      let cwdCalled = false;

      const mod = await loadVitestModule({
        platform,
        entryPath: () => {
          entryPathCalled = true;
          return "/opt/vitest/dist/workers/forks.js";
        },
        cwd: () => {
          cwdCalled = true;
          return "/work/project";
        },
        resolve: () => {
          resolveCalled = true;
          return "file:///other/vitest/dist/index.js";
        },
        importModule: async (specifier) => {
          attempted.push(specifier);
          if (specifier === "vitest") {
            return { test: bareTest, expect: bareExpect };
          }
          return { test: () => {}, expect: () => {} };
        },
      });

      expect(attempted).toEqual(["vitest"]);
      expect(resolveCalled).toBe(false);
      expect(entryPathCalled).toBe(false);
      expect(cwdCalled).toBe(false);
      expect(mod?.test).toBe(bareTest);
      expect(mod?.expect).toBe(bareExpect);
    }
  });

  test("on Windows, imports the resolved file:// URL first so Vitest 5 bare-specifier failures are avoided", async () => {
    const vitestUrl = "file:///C:/project/node_modules/vitest/dist/index.js";
    const fakeTest = () => {};
    const fakeExpect = () => {};
    const attempted: string[] = [];

    const mod = await loadVitestModule({
      platform: "win32",
      entryPath: undefined,
      resolve: (specifier) => {
        expect(specifier).toBe("vitest");
        return vitestUrl;
      },
      importModule: async (specifier) => {
        attempted.push(specifier);
        if (specifier === "vitest") {
          throw new Error("ERR_MODULE_NOT_FOUND: bare specifier fails on Windows Vitest 5");
        }
        return { test: fakeTest, expect: fakeExpect };
      },
    });

    expect(attempted).toEqual([vitestUrl]);
    expect(mod?.test).toBe(fakeTest);
    expect(mod?.expect).toBe(fakeExpect);
  });

  test("on Windows, prefers resolving relative to the running Vitest worker entry when two Vitest installs exist", async () => {
    const entry = path.resolve("npx-cache", "node_modules", "vitest", "dist", "workers", "forks.js");
    const expectedParent = pathToFileURL(entry).href;
    const activeUrl = "file:///C:/npx-cache/node_modules/vitest/dist/index.js";
    const localUrl = "file:///C:/project/node_modules/vitest/dist/index.js";
    const activeTest = () => {};
    const localTest = () => {};
    const resolveCalls: Array<[string, string | undefined]> = [];
    const attempted: string[] = [];

    const mod = await loadVitestModule({
      platform: "win32",
      entryPath: () => entry,
      resolve: (specifier, parent) => {
        resolveCalls.push([specifier, parent]);
        return parent === expectedParent ? activeUrl : localUrl;
      },
      importModule: async (specifier) => {
        attempted.push(specifier);
        return specifier === activeUrl ? { test: activeTest } : { test: localTest };
      },
    });

    expect(resolveCalls).toEqual([["vitest", expectedParent]]);
    expect(attempted).toEqual([activeUrl]);
    expect(mod?.test).toBe(activeTest);
  });

  test("on Windows, lazily continues to cwd resolution when earlier file:// URL import fails or lacks test", async () => {
    const cwdDir = path.resolve("workspace");
    const expectedCwdParent = pathToFileURL(path.join(cwdDir, "package.json")).href;
    const moduleUrl = "file:///C:/broken/node_modules/vitest/dist/index.js";
    const cwdUrl = "file:///C:/workspace/node_modules/vitest/dist/index.js";
    const cwdTest = () => {};
    const cwdExpect = () => {};

    // Case A: module-relative URL import throws -> falls through to cwd URL
    const attemptedOnThrow: string[] = [];
    const modAfterThrow = await loadVitestModule({
      platform: "win32",
      entryPath: undefined,
      cwd: () => cwdDir,
      resolve: (_specifier, parent) => (parent === expectedCwdParent ? cwdUrl : moduleUrl),
      importModule: async (specifier) => {
        attemptedOnThrow.push(specifier);
        if (specifier === moduleUrl) throw new Error("broken module");
        if (specifier === cwdUrl) return { test: cwdTest, expect: cwdExpect };
        throw new Error("unexpected bare import");
      },
    });
    expect(attemptedOnThrow).toEqual([moduleUrl, cwdUrl]);
    expect(modAfterThrow?.test).toBe(cwdTest);
    expect(modAfterThrow?.expect).toBe(cwdExpect);

    // Case B: module-relative URL loads without test() -> still tries cwd URL
    const attemptedOnMissingTest: string[] = [];
    const modAfterMissingTest = await loadVitestModule({
      platform: "win32",
      entryPath: undefined,
      cwd: () => cwdDir,
      resolve: (_specifier, parent) => (parent === expectedCwdParent ? cwdUrl : moduleUrl),
      importModule: async (specifier) => {
        attemptedOnMissingTest.push(specifier);
        if (specifier === moduleUrl) return { expect: () => {} };
        if (specifier === cwdUrl) return { test: cwdTest, expect: cwdExpect };
        throw new Error("unexpected bare import");
      },
    });
    expect(attemptedOnMissingTest).toEqual([moduleUrl, cwdUrl]);
    expect(modAfterMissingTest?.test).toBe(cwdTest);
    expect(modAfterMissingTest?.expect).toBe(cwdExpect);
  });

  test("on Windows, never rejects when entryPath() or cwd() throws (e.g. ENOENT) and falls back cleanly", async () => {
    const bareTest = () => {};
    const attempted: string[] = [];

    const mod = await loadVitestModule({
      platform: "win32",
      entryPath: () => {
        throw Object.assign(new Error("ENOENT"), { code: "ENOENT" });
      },
      cwd: () => {
        throw Object.assign(new Error("ENOENT"), { code: "ENOENT" });
      },
      resolve: () => {
        throw new Error("ERR_MODULE_NOT_FOUND");
      },
      importModule: async (specifier) => {
        attempted.push(specifier);
        return { test: bareTest };
      },
    });

    expect(attempted).toEqual(["vitest"]);
    expect(mod?.test).toBe(bareTest);
  });

  test("on Windows, skips resolved .cjs URLs (including percent-encoded ones) so vitest/index.cjs is never imported", async () => {
    const entry = path.resolve("npx-cache", "node_modules", "vitest", "dist", "workers", "forks.js");
    const entryParent = pathToFileURL(entry).href;
    const bareTest = () => {};
    const attempted: string[] = [];

    const mod = await loadVitestModule({
      platform: "win32",
      entryPath: () => entry,
      cwd: () => path.resolve("workspace"),
      resolve: (_specifier, parent) => {
        if (parent === entryParent) {
          return "file:///C:/project/node_modules/vitest/index%2Ecjs";
        }
        if (parent === undefined) {
          return "file:///C:/project/node_modules/vitest/index.cjs";
        }
        return "file:///C:/project/node_modules/vitest/index.cjs?v=1";
      },
      importModule: async (specifier) => {
        attempted.push(specifier);
        return { test: bareTest };
      },
    });

    expect(attempted).toEqual(["vitest"]);
    expect(mod?.test).toBe(bareTest);
  });

  test("on Windows, falls back to bare import('vitest') when file:// resolution or URL import fails", async () => {
    const fakeTest = () => {};

    // Case 1: import.meta.resolve unavailable
    const noResolveAttempted: string[] = [];
    const modNoResolve = await loadVitestModule({
      platform: "win32",
      entryPath: undefined,
      resolve: undefined,
      importModule: async (specifier) => {
        noResolveAttempted.push(specifier);
        return { test: fakeTest };
      },
    });
    expect(noResolveAttempted).toEqual(["vitest"]);
    expect(modNoResolve?.test).toBe(fakeTest);

    // Case 2: import(file://...) throws, falls back to bare "vitest"
    const urlFailAttempted: string[] = [];
    const modUrlFail = await loadVitestModule({
      platform: "win32",
      entryPath: undefined,
      cwd: undefined,
      resolve: () => "file:///nonexistent/vitest/dist/index.js",
      importModule: async (specifier) => {
        urlFailAttempted.push(specifier);
        if (specifier.startsWith("file:")) {
          throw new Error("cannot import file URL");
        }
        return { test: fakeTest };
      },
    });
    expect(urlFailAttempted).toEqual(["file:///nonexistent/vitest/dist/index.js", "vitest"]);
    expect(modUrlFail?.test).toBe(fakeTest);

    // Case 3: resolve returns non-file specifier, skips directly to bare "vitest"
    const nonFileAttempted: string[] = [];
    const modNonFile = await loadVitestModule({
      platform: "win32",
      entryPath: undefined,
      resolve: () => "vitest",
      cwd: undefined,
      importModule: async (specifier) => {
        nonFileAttempted.push(specifier);
        return { test: fakeTest };
      },
    });
    expect(nonFileAttempted).toEqual(["vitest"]);
    expect(modNonFile?.test).toBe(fakeTest);

    // Case 4: everything fails, returns null cleanly
    const modMissing = await loadVitestModule({
      platform: "win32",
      entryPath: undefined,
      cwd: undefined,
      resolve: () => {
        throw new Error("ERR_MODULE_NOT_FOUND");
      },
      importModule: async () => {
        throw new Error("ERR_MODULE_NOT_FOUND");
      },
    });
    expect(modMissing).toBeNull();
  });

  test("resolves Vitest's real ESM entry (not index.cjs) and loads test and expect", async () => {
    const resolved = import.meta.resolve("vitest");
    expect(resolved.startsWith("file:")).toBe(true);
    expect(resolved.endsWith(".cjs")).toBe(false);

    const mod = await loadVitestModule();
    expect(typeof mod?.test).toBe("function");
    expect(typeof mod?.expect).toBe("function");
  });
});
