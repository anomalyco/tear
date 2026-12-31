import { UsageError } from "../../engine/context.ts";
import { expectDescribePath } from "../../engine/failure-scope.ts";
import {
  type AdapterTestOptions,
  type DefaultTestCommand,
  type HostTestFn,
  type PropTestFn,
  type ReplayContext,
  type RunnableProperty,
  type RunnablePropertyInput,
  createPropTest,
  replayCommandPath,
  expectTestFile,
  shellQuote,
  testNameFilteredCommand,
} from "../shared.ts";

let importedJestTest: HostTestFn | null = null;
let importedJestExpect: unknown = null;
try {
  const jestModuleName: string = "@jest/globals";
  const mod = (await import(jestModuleName)) as { test?: unknown; expect?: unknown };
  if (typeof mod?.test === "function") {
    importedJestTest = mod.test as HostTestFn;
  }
  importedJestExpect = mod?.expect ?? null;
} catch {
  // @jest/globals not active; falls back to Jest's injected global test/it or createJestPropTest
}

function resolveDefaultJestTest(): HostTestFn {
  if (importedJestTest) return importedJestTest;
  const g = globalThis as Record<string, unknown>;
  if (typeof g.test === "function") return g.test as HostTestFn;
  if (typeof g.it === "function") return g.it as HostTestFn;
  throw new UsageError(
    "@anomaly/tear/pbt/jest could not locate Jest's test() function. Run inside Jest or pass test to createJestPropTest(test).",
  );
}

/**
 * The `NODE_OPTIONS` the failing Jest run used, so the replay command can repeat it. Normal
 * Jest runs need `--experimental-vm-modules` for ESM; it may arrive in `NODE_OPTIONS` or as a
 * Node flag in `process.execArgv`.
 */
function jestNodeOptions(): string | undefined {
  const fromEnv = process.env.NODE_OPTIONS?.trim() ?? "";
  const fromExecArgv = process.execArgv.some(
    (arg) => arg === "--experimental-vm-modules" || arg.startsWith("--experimental-vm-modules="),
  )
    ? "--experimental-vm-modules"
    : "";
  if (fromEnv === "") return fromExecArgv || undefined;
  if (fromExecArgv !== "" && !fromEnv.split(/\s+/).includes("--experimental-vm-modules")) {
    return fromEnv + " " + fromExecArgv;
  }
  return fromEnv;
}

function shellEnvAssignment(name: string, value: string): string {
  return (
    name +
    "=" +
    (/^[A-Za-z0-9_@%+=:,./-]+$/.test(value) ? value : shellQuote(value))
  );
}

/**
 * The file Jest is running, from its test state, available only inside a running test. Jest does
 * not expose the CLI's `--config` or `--testMatch` flags to the worker, so a project that runs
 * these tests under its own config or match pattern must pass `testCommand` to print those flags
 * in the replay line.
 */
function jestTestFile(): string | undefined {
  return expectTestFile(importedJestExpect ?? (globalThis as Record<string, unknown>).expect);
}

export function createJestPropTest(
  customTest?: HostTestFn,
  resolveTestFile: () => string | undefined = jestTestFile,
): PropTestFn {
  return createPropTest(
    () => customTest ?? resolveDefaultJestTest(),
    (name: string, ctx: ReplayContext) => {
      const nodeOptions = jestNodeOptions();
      const command = testNameFilteredCommand(
        ctx.testFile === undefined
          ? "npx jest"
          : "npx jest --runTestsByPath " + replayCommandPath(ctx.testFile),
        name,
      );
      return nodeOptions === undefined
        ? command
        : shellEnvAssignment("NODE_OPTIONS", nodeOptions) + " " + command;
    },
    resolveTestFile,
    (name: string) => {
      const describePath = expectDescribePath(
        importedJestExpect ?? (globalThis as Record<string, unknown>).expect,
        name,
        " ",
      );
      return describePath === undefined ? {} : { describePath };
    },
  );
}

export const propTest: PropTestFn = createJestPropTest();

export type {
  AdapterTestOptions,
  DefaultTestCommand,
  HostTestFn,
  PropTestFn,
  RunnableProperty,
  RunnablePropertyInput,
};
