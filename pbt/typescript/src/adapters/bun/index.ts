import { test as bunTest } from "bun:test";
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

export function createBunPropTest(
  customTest: HostTestFn = bunTest as unknown as HostTestFn,
  // `bun test` sets `Bun.main` to each test file as it runs it.
  resolveTestFile: () => string | undefined = () => Bun.main,
): PropTestFn {
  return createPropTest(
    () => customTest,
    (name) => testNameFilteredCommand("bun test", name),
    resolveTestFile,
  );
}

export const propTest: PropTestFn = createBunPropTest();

export type {
  AdapterTestOptions,
  DefaultTestCommand,
  HostTestFn,
  PropTestFn,
  RunnableProperty,
  RunnablePropertyInput,
};
