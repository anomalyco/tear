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

export function createBunPropTest(customTest: HostTestFn = bunTest as unknown as HostTestFn): PropTestFn {
  return createPropTest(() => customTest, (name) => testNameFilteredCommand("bun test", name));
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
