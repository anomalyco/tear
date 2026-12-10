import { test as nodeTest } from "node:test";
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

/** The options `node:test` takes before the test function. */
export interface NodeTestOptions {
  readonly timeout?: number;
  readonly todo?: boolean | string;
  readonly skip?: boolean | string;
}

/**
 * `node:test`'s registration shape: `test(name, options?, fn?)`, plus its `skip`, `only`
 * and `todo` variants. Unlike the other hosts' `test(name, fn, timeout?)`, node takes the
 * timeout inside an options object, which is why it has its own adapter.
 */
export interface NodeTestFn {
  (name: string, fn: () => Promise<void>): unknown;
  (name: string, options: NodeTestOptions, fn: () => Promise<void>): unknown;
  readonly skip?: NodeTestFn;
  readonly only?: NodeTestFn;
  readonly todo?: (name: string, options?: NodeTestOptions) => unknown;
}

const nodeTestFn = nodeTest as unknown as NodeTestFn;

function nodeHostTest(rawTest: NodeTestFn = nodeTestFn): HostTestFn {
  const register = (
    registrar: NodeTestFn,
    name: string,
    fn: () => Promise<void>,
    timeout?: number,
  ): unknown => (timeout === undefined ? registrar(name, fn) : registrar(name, { timeout }, fn));

  const host: HostTestFn = (name, fn, timeout) => register(rawTest, name, fn, timeout);
  const skip = rawTest.skip;
  const only = rawTest.only;
  const todo = rawTest.todo;
  if (skip) host.skip = (name, fn, timeout) => register(skip, name, fn, timeout);
  if (only) host.only = (name, fn, timeout) => register(only, name, fn, timeout);
  if (todo) host.todo = (name) => todo(name);
  return host;
}

/**
 * Binds `@tear/pbt` to `node:test`, or to any function of its shape. A failing property's
 * replay command is scoped to that test with `--test-name-pattern`.
 */
export function createNodePropTest(customTest: NodeTestFn = nodeTestFn): PropTestFn {
  return createPropTest(
    () => nodeHostTest(customTest),
    (name) => testNameFilteredCommand("node --test", name, "--test-name-pattern"),
  );
}

export const propTest: PropTestFn = createNodePropTest();

export type {
  AdapterTestOptions,
  DefaultTestCommand,
  HostTestFn,
  PropTestFn,
  RunnableProperty,
  RunnablePropertyInput,
};
