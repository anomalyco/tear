import { AsyncLocalStorage } from "node:async_hooks";
import { statSync } from "node:fs";
import { describePathOf } from "../../engine/failure-scope.ts";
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
 * How the replay command finds the test again. The `node:test` context carries the failing
 * test's `filePath`; without it, a single entry script is the only file the command can name
 * safely. The process's options decide what the file needs to load.
 */
export interface NodeReplayInfo {
  /** The test file, defaulting to `node:test`'s file path or a single entry script. */
  readonly testFile?: () => string | undefined;
  /** The node options to repeat, defaulting to the child's `process.execArgv`. */
  readonly execArgv?: () => readonly string[];
}

interface NodeTestContext {
  readonly filePath?: unknown;
  readonly fullName?: unknown;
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

const LOADING_ALIASES = new Map([
  ["-r", "--require"],
  ["-C", "--conditions"],
  ["--experimental-loader", "--loader"],
]);

/** The loading options in `execArgv`, deduplicated and shell-quoted, in their original order. */
export function nodeLoadingFlags(execArgv: readonly string[]): string[] {
  const out: string[] = [];
  for (let i = 0; i < execArgv.length; i++) {
    const arg = execArgv[i]!;
    const eq = arg.indexOf("=");
    const key = eq === -1 ? arg : arg.slice(0, eq);
    const name = LOADING_ALIASES.get(key) ?? key;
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
  parts.push(
    "--test",
    "--test-name-pattern=" + shellQuote(escapeRegExp(testName) + "$"),
  );
  if (info.testFile !== undefined) parts.push(replayCommandPath(info.testFile));
  return parts.join(" ");
}

/** The file the current Node process is running, when it has exactly one file argument. */
function nodeTestFile(): string | undefined {
  const args = process.argv.slice(1);
  if (args.length !== 1) return undefined;
  const entry = args[0];
  if (entry === undefined || entry === "") return undefined;
  try {
    return statSync(entry).isFile() ? entry : undefined;
  } catch {
    return undefined;
  }
}

function nodeContextFile(t: NodeTestContext | undefined): string | undefined {
  const filePath = t?.filePath;
  return typeof filePath === "string" && filePath !== "" ? filePath : undefined;
}

function nodeHostTest(
  rawTest: NodeTestFn = nodeTestFn,
  onFile?: (file: string | undefined) => void,
  contexts?: AsyncLocalStorage<NodeTestContext | undefined>,
): HostTestFn {
  const register = (
    registrar: NodeTestFn,
    name: string,
    fn: () => Promise<void>,
    timeout?: number,
  ): unknown => {
    const run = (t?: NodeTestContext): Promise<void> => {
      onFile?.(nodeContextFile(t));
      return contexts === undefined ? fn() : contexts.run(t, fn);
    };
    return timeout === undefined ? registrar(name, run) : registrar(name, { timeout }, run);
  };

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
  let contextFile: string | undefined;
  const contexts = new AsyncLocalStorage<NodeTestContext | undefined>();
  const configuredFile = replay.testFile;
  const testFile = () =>
    configuredFile !== undefined ? configuredFile() : (contextFile ?? nodeTestFile());
  const execArgv = replay.execArgv ?? (() => process.execArgv);
  return createPropTest(
    () =>
      nodeHostTest(
        customTest,
        (file) => {
          contextFile = file;
        },
        contexts,
      ),
    (name: string) =>
      nodeReplayCommand(name, { testFile: testFile(), execArgv: execArgv() }),
    undefined,
    (name: string) => {
      const context = contexts.getStore();
      const file =
        configuredFile !== undefined
          ? configuredFile()
          : (nodeContextFile(context) ?? nodeTestFile());
      const describePath = describePathOf(context?.fullName, name, " > ");
      return {
        ...(file === undefined ? {} : { testFile: file }),
        ...(describePath === undefined ? {} : { describePath }),
      };
    },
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
