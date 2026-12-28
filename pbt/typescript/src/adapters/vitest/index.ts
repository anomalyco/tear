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
  expectTestFile,
  replayCommandPath,
  testNameFilteredCommand,
} from "../shared.ts";

let importedVitestTest: HostTestFn | null = null;
let importedVitestExpect: unknown = null;
try {
  const vitestModuleName: string = "vitest";
  const mod = (await import(vitestModuleName)) as { test?: unknown; expect?: unknown };
  if (typeof mod?.test === "function") {
    importedVitestTest = mod.test as HostTestFn;
  }
  importedVitestExpect = mod?.expect ?? null;
} catch {
  // vitest package not active in this process; falls back to global test/it or createVitestPropTest
}

function resolveDefaultVitestTest(): HostTestFn {
  if (importedVitestTest) return importedVitestTest;
  const g = globalThis as Record<string, unknown>;
  if (typeof g.test === "function") return g.test as HostTestFn;
  if (typeof g.it === "function") return g.it as HostTestFn;
  throw new UsageError(
    "@anomaly/tear/pbt/vitest could not locate Vitest's test() function. Run inside Vitest or pass test to createVitestPropTest(test).",
  );
}

/**
 * The file Vitest is running, from its test state, available only inside a running test. The
 * worker's resolved config does not carry the CLI's `--config` (Vitest does not serialize
 * `configFile`), so a project that runs these tests under its own config must pass
 * `testCommand` to print that config in the replay line.
 */
function vitestTestFile(): string | undefined {
  return expectTestFile(importedVitestExpect ?? (globalThis as Record<string, unknown>).expect);
}

export function createVitestPropTest(
  customTest?: HostTestFn,
  resolveTestFile: () => string | undefined = vitestTestFile,
): PropTestFn {
  return createPropTest(
    () => customTest ?? resolveDefaultVitestTest(),
    (name: string, ctx: ReplayContext) =>
      testNameFilteredCommand(
        ctx.testFile === undefined
          ? "npx vitest run"
          : "npx vitest run " + replayCommandPath(ctx.testFile),
        name,
      ),
    resolveTestFile,
    (name: string) => {
      const describePath = expectDescribePath(
        importedVitestExpect ?? (globalThis as Record<string, unknown>).expect,
        name,
        " > ",
      );
      return describePath === undefined ? {} : { describePath };
    },
  );
}

export const propTest: PropTestFn = createVitestPropTest();

export type {
  AdapterTestOptions,
  DefaultTestCommand,
  HostTestFn,
  PropTestFn,
  ReplayContext,
  RunnableProperty,
  RunnablePropertyInput,
};
