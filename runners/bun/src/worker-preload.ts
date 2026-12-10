/**
 * Inner `tear det exec` worker preload for `@tear/bun-runner`.
 *
 * Loaded AFTER `@tear/host/preload` and `@tear/host/preload-builtins` and BEFORE any
 * test module evaluates. Uses `createRequire` for `node:fs` / `node:path` so no static
 * `node:*` ESM namespace is frozen before `wrapBuiltins()`, initializes `initDstWorker()`,
 * syncs `process.pid` from `TEAR_SHM`, and wraps `bun:test` via `mock.module` (including
 * `default` export for CJS/default imports, all overloads & modifiers, `jest.setTimeout`,
 * and `onTestFinished`).
 */
import { createRequire } from "node:module";
import * as bunTestNS from "bun:test";
import { TEAR_DEFAULT_EPOCH_NS, currentDstController, initDstWorker } from "@tear/host/dst";

const INSTALLED_KEY = Symbol.for("@tear/bun-runner/worker-preload-installed");
const globalRec = globalThis as Record<symbol, unknown>;

if (!globalRec[INSTALLED_KEY]) {
  globalRec[INSTALLED_KEY] = true;

  const nodeRequire = createRequire(import.meta.url);
  const fsMod = nodeRequire("node:fs") as typeof import("node:fs");
  const pathMod = nodeRequire("node:path") as typeof import("node:path");

  const TEAR_SHM_VPID_OFFSET = 80;
  const shmPath = process.env["TEAR_SHM_PATH"] ?? "";
  const shmPresent = shmPath.length > 0;

  const rawOpenSync = fsMod.openSync.bind(fsMod);
  const rawReadSync = fsMod.readSync.bind(fsMod);
  const rawCloseSync = fsMod.closeSync.bind(fsMod);

  const syncProcessPid = (): void => {
    if (!shmPresent) return;
    let fd: number | undefined;
    try {
      fd = rawOpenSync(shmPath, "r");
      const buf = Buffer.allocUnsafe(8);
      if (rawReadSync(fd, buf, 0, 8, TEAR_SHM_VPID_OFFSET) === 8) {
        const vpid = Number(buf.readBigUInt64LE(0));
        if (Number.isSafeInteger(vpid) && vpid > 0 && process.pid !== vpid) {
          Object.defineProperty(process, "pid", {
            value: vpid,
            writable: false,
            enumerable: true,
            configurable: true,
          });
        }
      }
    } catch {
      // Best-effort sync; retain startup PID if SHM is unavailable.
    } finally {
      if (fd !== undefined) {
        try {
          rawCloseSync(fd);
        } catch {
          // Ignore close error.
        }
      }
    }
  };

  const suiteSeed = process.env["TEAR_DST_SEED"]
    ? BigInt.asUintN(64, BigInt(process.env["TEAR_DST_SEED"]))
    : 1n;

  const epochNs = process.env["TEAR_DST_EPOCH_NS"]
    ? BigInt(process.env["TEAR_DST_EPOCH_NS"])
    : TEAR_DEFAULT_EPOCH_NS;

  const dataDir = process.env["TEAR_DATA_DIR"] ?? "";
  const projectRoot = process.env["TEAR_DST_ROOT"] || process.cwd();
  const absFile = process.env["TEAR_BUN_FILE"]
    ? pathMod.resolve(projectRoot, process.env["TEAR_BUN_FILE"])
    : pathMod.resolve(projectRoot, "unknown.test.ts");
  const relFile = pathMod.relative(pathMod.resolve(projectRoot), absFile).replace(/\\/g, "/");
  const failOnLeakedTimers = process.env["TEAR_DST_FAIL_ON_LEAKED_TIMERS"] === "1";

  initDstWorker({ suiteSeed, epochNs, dataDir });
  syncProcessPid();

  // Snapshot all bun:test exports BEFORE mock.module() updates live ESM bindings.
  const raw = { ...bunTestNS };
  const rawDescribe = raw.describe;
  const rawXDescribe = raw.xdescribe;
  const rawTest = raw.test;
  const rawXTest = raw.xtest;
  const rawBeforeAll = raw.beforeAll;
  const rawAfterAll = raw.afterAll;
  const rawOnTestFinished = raw.onTestFinished;

  type HookFn = (...args: unknown[]) => unknown;
  interface DescribeScope {
    readonly name: string;
    readonly parent: DescribeScope | null;
    readonly beforeEachHooks: HookFn[];
    readonly afterEachHooks: HookFn[];
  }

  const rootScope: DescribeScope = {
    name: "",
    parent: null,
    beforeEachHooks: [],
    afterEachHooks: [],
  };
  let currentScope: DescribeScope = rootScope;
  let activeTestName: string | null = null;
  let activeTestFinishedHooks: HookFn[] | null = null;
  const seenNames = new Map<string, number>();

  const normalizeLabel = (label: unknown): string => {
    if (typeof label === "function") return label.name || "anonymous";
    return String(label);
  };

  const scopeChain = (scope: DescribeScope): DescribeScope[] => {
    const chain: DescribeScope[] = [];
    let cur: DescribeScope | null = scope;
    while (cur !== null) {
      chain.push(cur);
      cur = cur.parent;
    }
    chain.reverse();
    return chain;
  };

  const allocateSeedName = (leafName: string, scope: DescribeScope): string => {
    const parts: string[] = [];
    for (const s of scopeChain(scope)) {
      if (s.name.length > 0) parts.push(s.name);
    }
    parts.push(leafName);
    const fullName = parts.join(" > ");
    const occ = seenNames.get(fullName) ?? 0;
    seenNames.set(fullName, occ + 1);
    return occ > 0 ? `${fullName}#${occ}` : fullName;
  };

  const neutralizeTimeoutOpt = (opts: unknown): unknown => {
    if (opts === undefined || typeof opts === "number") return 0;
    if (opts !== null && typeof opts === "object") {
      return { ...(opts as Record<string, unknown>), timeout: 0 };
    }
    return 0;
  };

  const invokeMaybeCallback = async (fn: HookFn, args: unknown[]): Promise<void> => {
    if (fn.length > args.length) {
      await new Promise<void>((resolve, reject) => {
        const done = (err?: unknown): void => {
          if (err !== undefined && err !== null) reject(err);
          else resolve();
        };
        try {
          const res = fn(...args, done);
          if (res !== null && res !== undefined && typeof (res as Promise<unknown>).then === "function") {
            (res as Promise<unknown>).then(() => resolve(), reject);
          }
        } catch (err) {
          reject(err);
        }
      });
      return;
    }
    await fn(...args);
  };

  const wrapTestBody = (seedName: string, scope: DescribeScope, fn: HookFn, extraArgs: unknown[] = []): (() => Promise<void>) => {
    return async () => {
      const controller = currentDstController();
      if (controller === null || !shmPresent) {
        throw new Error(
          "@tear/bun-runner/worker-preload requires a tear det exec worker (TEAR_SHM_PATH missing). " +
            'Configure bunfig.toml with `[test] preload = ["@tear/bun-runner/preload"]`.',
        );
      }
      if (activeTestName !== null) {
        throw new Error(
          `@tear/bun-runner: concurrent overlapping tests are not supported within a single DST worker (active: "${activeTestName}")`,
        );
      }

      syncProcessPid();
      activeTestName = seedName;
      const finishedHooks: HookFn[] = [];
      activeTestFinishedHooks = finishedHooks;
      try {
        controller._beginTest({
          file: relFile,
          absFile,
          fullName: seedName,
        });
      } catch (err) {
        activeTestName = null;
        activeTestFinishedHooks = null;
        throw err;
      }

      const chain = scopeChain(scope);
      let primaryError: { has: true; err: unknown } | { has: false } = { has: false };
      let teardownError: { has: true; err: unknown } | { has: false } = { has: false };

      try {
        for (const s of chain) {
          for (const hook of s.beforeEachHooks) {
            await invokeMaybeCallback(hook, []);
          }
        }
        await invokeMaybeCallback(fn, extraArgs);
      } catch (err) {
        primaryError = { has: true, err };
      } finally {
        try {
          // 1. User afterEach hooks (inner -> outer)
          for (let i = chain.length - 1; i >= 0; i--) {
            const hooks = chain[i]!.afterEachHooks;
            for (let j = hooks.length - 1; j >= 0; j--) {
              try {
                await invokeMaybeCallback(hooks[j]!, []);
              } catch (hookErr) {
                if (!primaryError.has) {
                  primaryError = { has: true, err: hookErr };
                }
              }
            }
          }
          // 2. User onTestFinished hooks (LIFO) AFTER afterEach and BEFORE _endTest()
          while (finishedHooks.length > 0) {
            const fin = finishedHooks.pop()!;
            try {
              await invokeMaybeCallback(fin, []);
            } catch (finErr) {
              if (!primaryError.has) {
                primaryError = { has: true, err: finErr };
              }
            }
          }
        } finally {
          activeTestName = null;
          activeTestFinishedHooks = null;
          try {
            await controller._endTest({ failOnLeakedTimers });
          } catch (endErr) {
            teardownError = { has: true, err: endErr };
          }
        }
      }

      if (primaryError.has) throw primaryError.err;
      if (teardownError.has) throw teardownError.err;
    };
  };

  const formatEachTitle = (template: string, row: unknown, index: number): string => {
    const values = Array.isArray(row) ? row : [row];
    let argIdx = 0;
    let out = template.replace(/%([%sdifjo#])/g, (_m, spec: string) => {
      if (spec === "%") return "%";
      if (spec === "#") return String(index);
      const val = values[argIdx++];
      if (spec === "j") return JSON.stringify(val);
      return String(val);
    });
    if (row !== null && typeof row === "object" && !Array.isArray(row)) {
      const rec = row as Record<string, unknown>;
      out = out.replace(/\$([A-Za-z_$][\w$]*)/g, (m, key: string) =>
        Object.prototype.hasOwnProperty.call(rec, key) ? String(rec[key]) : m,
      );
    }
    return out;
  };

  const normalizeTestArgs = (
    label: unknown,
    arg1?: unknown,
    arg2?: unknown,
  ): { readonly name: string; readonly fn: HookFn | undefined; readonly opts: unknown; readonly isOneArg: boolean } => {
    const name = normalizeLabel(label);
    if (arg1 === undefined && arg2 === undefined) {
      return { name, fn: undefined, opts: undefined, isOneArg: true };
    }
    // Support 3-arg overload: test(name, optionsObj, fn)
    if (typeof arg1 === "object" && arg1 !== null && typeof arg2 === "function") {
      return { name, fn: arg2 as HookFn, opts: arg1, isOneArg: false };
    }
    return { name, fn: typeof arg1 === "function" ? (arg1 as HookFn) : undefined, opts: arg2, isOneArg: false };
  };

  const makeTestRegistrar = (rawFn: (...args: unknown[]) => unknown) => {
    return (label: unknown, arg1?: unknown, arg2?: unknown): unknown => {
      const { name, fn, opts, isOneArg } = normalizeTestArgs(label, arg1, arg2);
      const scope = currentScope;
      const seedName = allocateSeedName(name, scope);
      if (isOneArg) {
        return rawFn(name);
      }
      if (fn === undefined) {
        return rawFn(name, arg1, neutralizeTimeoutOpt(opts));
      }
      return rawFn(name, wrapTestBody(seedName, scope, fn), neutralizeTimeoutOpt(opts));
    };
  };

  const makeSkipRegistrar = (rawFn: (...args: unknown[]) => unknown) => {
    return (label: unknown, arg1?: unknown, arg2?: unknown): unknown => {
      const { name, fn, opts, isOneArg } = normalizeTestArgs(label, arg1, arg2);
      allocateSeedName(name, currentScope);
      if (isOneArg) {
        return rawFn(name);
      }
      if (fn === undefined) {
        return rawFn(name, arg1);
      }
      return rawFn(name, fn, neutralizeTimeoutOpt(opts));
    };
  };

  const makeEachRegistrar = (rawTargetFn: (...args: unknown[]) => unknown, skipBody: boolean) => {
    return (table: readonly unknown[]) => {
      return (label: unknown, arg1?: unknown, arg2?: unknown): void => {
        const { name: template, fn, opts } = normalizeTestArgs(label, arg1, arg2);
        const scope = currentScope;
        let idx = 0;
        for (const row of table) {
          const title = formatEachTitle(template, row, idx++);
          const seedName = allocateSeedName(title, scope);
          const rowArgs = Array.isArray(row) ? row : [row];
          if (skipBody || fn === undefined) {
            if (fn === undefined) rawTargetFn(title);
            else rawTargetFn(title, () => fn(...rowArgs), neutralizeTimeoutOpt(opts));
          } else {
            rawTargetFn(title, wrapTestBody(seedName, scope, fn, rowArgs), neutralizeTimeoutOpt(opts));
          }
        }
      };
    };
  };

  const rejectConcurrent = (): never => {
    throw new Error(
      "@tear/bun-runner: test.concurrent is not supported within a single DST worker; run DST tests sequentially",
    );
  };

  const rejectConcurrentDescribe = (): never => {
    throw new Error(
      "@tear/bun-runner: describe.concurrent is not supported within a single DST worker; run DST suites sequentially",
    );
  };

  const rawTestAny = rawTest as unknown as Record<string, (...args: unknown[]) => unknown>;
  const rawTestBase = rawTest as unknown as (...args: unknown[]) => unknown;
  const rawTestOnly = rawTest.only as unknown as (...args: unknown[]) => unknown;
  const rawTestSkip = rawTest.skip as unknown as (...args: unknown[]) => unknown;
  const rawTestTodo = rawTest.todo as unknown as (...args: unknown[]) => unknown;
  const rawTestFailing = rawTest.failing as unknown as (...args: unknown[]) => unknown;
  const rawTestSerial = (typeof rawTestAny["serial"] === "function" ? rawTestAny["serial"] : rawTestBase);

  const wrappedTestBase = makeTestRegistrar(rawTestBase);
  const wrappedTestOnly = makeTestRegistrar(rawTestOnly);
  const wrappedTestSkip = makeSkipRegistrar(rawTestSkip);
  const wrappedTestTodo = makeSkipRegistrar(rawTestTodo);
  const wrappedTestFailing = makeTestRegistrar(rawTestFailing);
  const wrappedTestSerial = makeTestRegistrar(rawTestSerial);

  const wrappedConcurrent = Object.assign(rejectConcurrent, {
    only: rejectConcurrent,
    skip: wrappedTestSkip,
    todo: wrappedTestTodo,
    each: () => rejectConcurrent,
  });

  const testOnlyObj = Object.assign(wrappedTestOnly, {
    each: makeEachRegistrar(rawTestOnly, false),
  });
  const testSkipObj = Object.assign(wrappedTestSkip, {
    each: makeEachRegistrar(rawTestSkip, true),
  });
  const testTodoObj = Object.assign(wrappedTestTodo, {
    each: makeEachRegistrar(rawTestTodo, true),
  });
  const testFailingObj = Object.assign(wrappedTestFailing, {
    each: makeEachRegistrar(rawTestFailing, false),
  });
  const testSerialObj = Object.assign(wrappedTestSerial, {
    only: testOnlyObj,
    skip: testSkipObj,
    todo: testTodoObj,
    failing: testFailingObj,
    each: makeEachRegistrar(rawTestSerial, false),
  });

  const wrappedTest = Object.assign(wrappedTestBase, {
    only: testOnlyObj,
    skip: testSkipObj,
    todo: testTodoObj,
    failing: testFailingObj,
    serial: testSerialObj,
    each: makeEachRegistrar(rawTestBase, false),
    if: (cond: unknown): unknown => (cond ? wrappedTest : testSkipObj),
    skipIf: (cond: unknown): unknown => (cond ? testSkipObj : wrappedTest),
    todoIf: (cond: unknown): unknown => (cond ? testTodoObj : wrappedTest),
    failingIf: (cond: unknown): unknown => (cond ? testFailingObj : wrappedTest),
    serialIf: (cond: unknown): unknown => (cond ? testSerialObj : wrappedTest),
    concurrentIf: (cond: unknown): unknown => (cond ? wrappedConcurrent : wrappedTest),
    concurrent: wrappedConcurrent,
  });

  const makeDescribeRegistrar = (rawFn: (...args: unknown[]) => unknown) => {
    return (arg0: unknown, arg1?: unknown, arg2?: unknown): unknown => {
      // 1-arg anonymous describe(fn)
      if (typeof arg0 === "function" && arg1 === undefined && arg2 === undefined) {
        const fn = arg0 as () => unknown;
        const name = normalizeLabel(fn);
        const parent = currentScope;
        const child: DescribeScope = { name, parent, beforeEachHooks: [], afterEachHooks: [] };
        return rawFn(name, () => {
          const prev = currentScope;
          currentScope = child;
          try {
            return fn();
          } finally {
            currentScope = prev;
          }
        });
      }
      const name = normalizeLabel(arg0);
      // 1-arg describe.todo("name") / describe.skip("name")
      if (arg1 === undefined && arg2 === undefined) {
        return rawFn(name);
      }
      // 3-arg describe(name, optionsObj, fn)
      let fn: (() => unknown) | undefined;
      let opts: unknown;
      if (typeof arg1 === "object" && arg1 !== null && typeof arg2 === "function") {
        opts = arg1;
        fn = arg2 as () => unknown;
      } else if (typeof arg1 === "function") {
        fn = arg1 as () => unknown;
        opts = arg2;
      }
      if (fn === undefined) {
        return rawFn(name, arg1);
      }
      const body = fn;
      const parent = currentScope;
      const child: DescribeScope = {
        name,
        parent,
        beforeEachHooks: [],
        afterEachHooks: [],
      };
      const wrappedBody = () => {
        const prev = currentScope;
        currentScope = child;
        try {
          return body();
        } finally {
          currentScope = prev;
        }
      };
      if (opts !== undefined) {
        return rawFn(name, neutralizeTimeoutOpt(opts), wrappedBody);
      }
      return rawFn(name, wrappedBody);
    };
  };

  const rawDescribeAny = rawDescribe as unknown as Record<string, (...args: unknown[]) => unknown>;
  const rawDescribeBase = rawDescribe as unknown as (...args: unknown[]) => unknown;
  const rawDescribeOnly = rawDescribe.only as unknown as (...args: unknown[]) => unknown;
  const rawDescribeSkip = rawDescribe.skip as unknown as (...args: unknown[]) => unknown;
  const rawDescribeTodo = (typeof rawDescribeAny["todo"] === "function" ? rawDescribeAny["todo"] : rawDescribeSkip);
  const rawDescribeSerial = (typeof rawDescribeAny["serial"] === "function" ? rawDescribeAny["serial"] : rawDescribeBase);

  const wrappedDescribeBase = makeDescribeRegistrar(rawDescribeBase);
  const wrappedDescribeOnly = makeDescribeRegistrar(rawDescribeOnly);
  const wrappedDescribeSkip = makeDescribeRegistrar(rawDescribeSkip);
  const wrappedDescribeTodo = makeDescribeRegistrar(rawDescribeTodo);
  const wrappedDescribeSerial = makeDescribeRegistrar(rawDescribeSerial);
  const wrappedXDescribe = makeDescribeRegistrar(rawXDescribe as unknown as (...args: unknown[]) => unknown);

  const makeDescribeEach = (target: (label: unknown, fn: () => unknown) => unknown) => {
    return (table: readonly unknown[]) => {
      return (label: unknown, fn: (...args: unknown[]) => unknown): void => {
        const template = normalizeLabel(label);
        let idx = 0;
        for (const row of table) {
          const title = formatEachTitle(template, row, idx++);
          const rowArgs = Array.isArray(row) ? row : [row];
          target(title, () => fn(...rowArgs));
        }
      };
    };
  };

  const wrappedDescribeConcurrent = Object.assign(rejectConcurrentDescribe, {
    only: rejectConcurrentDescribe,
    skip: wrappedDescribeSkip,
    todo: wrappedDescribeTodo,
    each: () => rejectConcurrentDescribe,
  });

  const describeOnlyObj = Object.assign(wrappedDescribeOnly, {
    each: makeDescribeEach(wrappedDescribeOnly),
  });
  const describeSkipObj = Object.assign(wrappedDescribeSkip, {
    each: makeDescribeEach(wrappedDescribeSkip),
  });
  const describeTodoObj = Object.assign(wrappedDescribeTodo, {
    each: makeDescribeEach(wrappedDescribeTodo),
  });
  const describeSerialObj = Object.assign(wrappedDescribeSerial, {
    only: describeOnlyObj,
    skip: describeSkipObj,
    todo: describeTodoObj,
    each: makeDescribeEach(wrappedDescribeSerial),
  });

  const wrappedDescribe = Object.assign(wrappedDescribeBase, {
    only: describeOnlyObj,
    skip: describeSkipObj,
    todo: describeTodoObj,
    serial: describeSerialObj,
    each: makeDescribeEach(wrappedDescribeBase),
    if: (cond: unknown): unknown => (cond ? wrappedDescribe : describeSkipObj),
    skipIf: (cond: unknown): unknown => (cond ? describeSkipObj : wrappedDescribe),
    todoIf: (cond: unknown): unknown => (cond ? describeTodoObj : wrappedDescribe),
    serialIf: (cond: unknown): unknown => (cond ? describeSerialObj : wrappedDescribe),
    concurrentIf: (cond: unknown): unknown => (cond ? wrappedDescribeConcurrent : wrappedDescribe),
    concurrent: wrappedDescribeConcurrent,
  });

  const wrappedBeforeEach = (fn: HookFn, _timeout?: unknown): void => {
    currentScope.beforeEachHooks.push(fn);
  };

  const wrappedAfterEach = (fn: HookFn, _timeout?: unknown): void => {
    currentScope.afterEachHooks.push(fn);
  };

  const wrappedBeforeAll = (fn: HookFn, _timeout?: unknown): unknown => {
    return (rawBeforeAll as unknown as (f: HookFn, t?: number) => unknown)(fn, 0);
  };

  const wrappedAfterAll = (fn: HookFn, _timeout?: unknown): unknown => {
    return (rawAfterAll as unknown as (f: HookFn, t?: number) => unknown)(fn, 0);
  };

  const wrappedSetDefaultTimeout = (_ms?: number): void => {
    // No-op inside DST worker: virtual clock jumps must never trigger real-time Bun timeouts.
  };

  const wrappedOnTestFinished = (fn: HookFn, _timeout?: unknown): void => {
    if (activeTestFinishedHooks !== null) {
      activeTestFinishedHooks.push(fn);
      return;
    }
    if (typeof rawOnTestFinished === "function") {
      (rawOnTestFinished as unknown as (f: HookFn) => void)(fn);
    }
  };

  const wrappedJest = {
    ...raw.jest,
    setTimeout: wrappedSetDefaultTimeout,
  };

  const wrappedXTest = makeSkipRegistrar(rawXTest as unknown as (...args: unknown[]) => unknown);

  rawAfterAll(async () => {
    if (activeTestName !== null) {
      activeTestName = null;
      activeTestFinishedHooks = null;
      const controller = currentDstController();
      if (controller !== null) {
        await controller._endTest({ failOnLeakedTimers });
      }
    }
  });

  const mockedExports: Record<string, unknown> = {
    ...raw,
    describe: wrappedDescribe,
    xdescribe: wrappedXDescribe,
    test: wrappedTest,
    it: wrappedTest,
    xtest: wrappedXTest,
    xit: wrappedXTest,
    beforeEach: wrappedBeforeEach,
    afterEach: wrappedAfterEach,
    beforeAll: wrappedBeforeAll,
    afterAll: wrappedAfterAll,
    onTestFinished: wrappedOnTestFinished,
    setDefaultTimeout: wrappedSetDefaultTimeout,
    jest: wrappedJest,
  };
  mockedExports["default"] = mockedExports;

  raw.mock.module("bun:test", () => mockedExports);

  // Also patch the CJS `require("bun:test")` object and `Bun.jest()` factory so CJS
  // `const bt = require("bun:test")` receives the exact same wrapped DST lifecycle.
  try {
    const cjsBunTest = nodeRequire("bun:test") as Record<string, unknown>;
    if (cjsBunTest && typeof cjsBunTest === "object") {
      Object.assign(cjsBunTest, mockedExports);
    }
  } catch {
    // Best-effort CJS patch.
  }
  const bunAny = Bun as unknown as { jest?: (...args: unknown[]) => Record<string, unknown> };
  if (typeof bunAny.jest === "function") {
    const origBunJest = bunAny.jest.bind(Bun);
    bunAny.jest = (...args: unknown[]) => {
      const res = origBunJest(...args);
      return res && typeof res === "object" ? Object.assign(res, mockedExports) : mockedExports;
    };
  }
}
