import { test as nodeTest } from "node:test";
import {
  type AdapterTestOptions,
  type DefaultTestCommand,
  type HostTestFn,
  type PropTestFn,
  type ReplayContext,
  type RunnableProperty,
  type RunnablePropertyInput,
  createPropTest,
  escapeRegExp,
  replayCommandPath,
  shellQuote,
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

/**
 * How the replay command finds the test again. Node hands a `--test` child the file it runs
 * (`process.argv[1]`) and the options it inherited (`process.execArgv`), so the command can name
 * both; without them it names the runner alone, which may find no test at all (and pass).
 */
export interface NodeReplayInfo {
  /** The test file, defaulting to the entry script of a `node --test` child process. */
  readonly testFile?: () => string | undefined;
  /** The node options to repeat, defaulting to the child's `process.execArgv`. */
  readonly execArgv?: () => readonly string[];
}

const nodeTestFn = nodeTest as unknown as NodeTestFn;

/**
 * Node options that decide whether a test file loads at all: module hooks (a TypeScript loader
 * such as `tsx`), TypeScript transform modes and package conditions. The `node --test` child
 * inherits them in `process.execArgv` together with node's own defaults, which must not be
 * repeated.
 */
const LOADING_FLAGS = new Set([
  "--import",
  "--loader",
  "--require",
  "--conditions",
  "--experimental-transform-types",
  "--experimental-strip-types",
  "--no-experimental-strip-types",
  "--experimental-detect-module",
  "--no-experimental-detect-module",
]);

/** The loading options among `--import`, `--loader`, `--require` and `--conditions` take a value. */
const LOADING_FLAGS_WITH_VALUE = new Set(["--import", "--loader", "--require", "--conditions"]);

/** The loading options in `execArgv`, deduplicated and shell-quoted, in their original order. */
export function nodeLoadingFlags(execArgv: readonly string[]): string[] {
  const out: string[] = [];
  for (let i = 0; i < execArgv.length; i++) {
    const arg = execArgv[i]!;
    const eq = arg.indexOf("=");
    const name = eq === -1 ? arg : arg.slice(0, eq);
    if (!LOADING_FLAGS.has(name)) continue;
    let flag = name;
    if (LOADING_FLAGS_WITH_VALUE.has(name)) {
      const value = eq === -1 ? execArgv[++i] : arg.slice(eq + 1);
      if (value === undefined) continue;
      flag = name + " " + shellQuote(value);
    }
    if (!out.includes(flag)) out.push(flag);
  }
  return out;
}

/**
 * A replay command that runs one test of one file with node's own test runner, repeating the
 * loader and TypeScript options the failing run used.
 */
export function nodeReplayCommand(
  testName: string,
  info: { readonly testFile?: string; readonly execArgv?: readonly string[] } = {},
): string {
  const parts = ["node"];
  for (const flag of nodeLoadingFlags(info.execArgv ?? [])) parts.push(flag);
  parts.push("--test", "--test-name-pattern", shellQuote(escapeRegExp(testName) + "$"));
  if (info.testFile !== undefined) parts.push(replayCommandPath(info.testFile));
  return parts.join(" ");
}

/** The file a `node --test` child process is running, when this is one. */
function nodeTestFile(): string | undefined {
  if (process.env.NODE_TEST_CONTEXT === undefined) return undefined;
  const entry = process.argv[1];
  return entry === undefined || entry === "" ? undefined : entry;
}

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
 * replay command names its file and repeats the loader flags node loaded it with.
 */
export function createNodePropTest(
  customTest: NodeTestFn = nodeTestFn,
  replay: NodeReplayInfo = {},
): PropTestFn {
  const testFile = replay.testFile ?? nodeTestFile;
  const execArgv = replay.execArgv ?? (() => process.execArgv);
  return createPropTest(
    () => nodeHostTest(customTest),
    (name: string) =>
      nodeReplayCommand(name, { testFile: testFile(), execArgv: execArgv() }),
  );
}

export const propTest: PropTestFn = createNodePropTest();

export type {
  AdapterTestOptions,
  DefaultTestCommand,
  HostTestFn,
  PropTestFn,
  ReplayContext,
  RunnableProperty,
  RunnablePropertyInput,
};
