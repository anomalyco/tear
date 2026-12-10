import { UsageError } from "../../engine/context.ts";
import {
  type AdapterTestOptions,
  type DefaultTestCommand,
  type HostTestFn,
  type PropTestFn,
  type RunnableProperty,
  type RunnablePropertyInput,
  createPropTest,
  testNameFilteredCommand,
} from "../shared.ts";

let importedJestTest: HostTestFn | null = null;
try {
  const jestModuleName: string = "@jest/globals";
  const mod = (await import(jestModuleName)) as { test?: unknown };
  if (typeof mod?.test === "function") {
    importedJestTest = mod.test as HostTestFn;
  }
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

export function createJestPropTest(customTest?: HostTestFn): PropTestFn {
  return createPropTest(
    () => customTest ?? resolveDefaultJestTest(),
    (name) => testNameFilteredCommand("npx jest", name),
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
