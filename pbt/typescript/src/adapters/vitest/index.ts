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

let importedVitestTest: HostTestFn | null = null;
try {
  const vitestModuleName: string = "vitest";
  const mod = (await import(vitestModuleName)) as { test?: unknown };
  if (typeof mod?.test === "function") {
    importedVitestTest = mod.test as HostTestFn;
  }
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

export function createVitestPropTest(customTest?: HostTestFn): PropTestFn {
  return createPropTest(
    () => customTest ?? resolveDefaultVitestTest(),
    (name) => testNameFilteredCommand("npx vitest run", name),
  );
}

export const propTest: PropTestFn = createVitestPropTest();

export type {
  AdapterTestOptions,
  DefaultTestCommand,
  HostTestFn,
  PropTestFn,
  RunnableProperty,
  RunnablePropertyInput,
};
