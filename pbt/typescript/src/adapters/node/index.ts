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

/** The loading options that take a value: module hooks (a loader such as `tsx`) and conditions. */
const LOADING_FLAGS_WITH_VALUE = new Set(["--import", "--loader", "--require", "--conditions"]);

const LOADING_ALIASES = new Map([
  ["-r", "--require"],
  ["-C", "--conditions"],
  ["--experimental-loader", "--loader"],
  ["--strip-types", "--experimental-strip-types"],
  ["--no-strip-types", "--no-experimental-strip-types"],
]);

/**
 * The options in `execArgv` that decide whether a test file loads at all, deduplicated and
 * shell-quoted: loaders and conditions in their original order, then what the type and
 * module-detection flags add up to. The `node --test` child inherits them in `process.execArgv`
 * together with node's own defaults, which must not be repeated.
 *
 * Those flags are added up because the replay's `node --test` reorders them for its child: first
 * the options that differ from node's defaults, then the arguments that aren't among those. So
 * `--experimental-transform-types --no-strip-types` would strip types there. The older name,
 * `--no-experimental-strip-types`, stays last, and Node 22 takes it too.
 */
export function nodeLoadingFlags(execArgv: readonly string[]): string[] {
  const loaders = new Set<string>();
  // Undefined while no flag sets them: node's default or `NODE_OPTIONS` decides, in the replay too.
  let transform: boolean | undefined;
  let strip: boolean | undefined;
  let detect: boolean | undefined;
  for (let i = 0; i < execArgv.length; i++) {
    const arg = execArgv[i]!;
    const eq = arg.indexOf("=");
    const key = eq === -1 ? arg : arg.slice(0, eq);
    // Node reads `_` as `-` in the name of a long option.
    const dashed = key.startsWith("--") ? key.replaceAll("_", "-") : key;
    const name = LOADING_ALIASES.get(dashed) ?? dashed;
    if (LOADING_FLAGS_WITH_VALUE.has(name)) {
      const value = eq === -1 ? execArgv[++i] : arg.slice(eq + 1);
      if (value !== undefined) loaders.add(name + " " + shellQuote(value));
      continue;
    }
    if (!name.startsWith("--") || eq !== -1) continue;
    const on = !name.startsWith("--no-");
    switch (on ? name.slice(2) : name.slice(5)) {
      case "experimental-transform-types":
        transform = on;
        // Transforming types turns stripping on. Turning it off leaves stripping as it was.
        if (on) strip = true;
        break;
      case "experimental-strip-types":
        strip = on;
        break;
      case "experimental-detect-module":
        detect = on;
        break;
    }
  }

  const out = [...loaders];
  const toggle = (on: boolean, option: string) => out.push((on ? "--" : "--no-") + option);
  if (transform !== undefined) toggle(transform, "experimental-transform-types");
  if (strip !== undefined && !(strip && transform)) toggle(strip, "experimental-strip-types");
  if (detect !== undefined) toggle(detect, "experimental-detect-module");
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
function entryScript(): string | undefined {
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
  rawTest: NodeTestFn,
  contexts: AsyncLocalStorage<NodeTestContext | undefined>,
): HostTestFn {
  const register = (
    registrar: NodeTestFn,
    name: string,
    fn: () => Promise<void>,
    timeout?: number,
  ): unknown => {
    const run = (t?: NodeTestContext): Promise<void> => contexts.run(t, fn);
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
 * replay command names its file and repeats the loader flags node loaded it with, and its token
 * belongs to that file.
 *
 * A function that doesn't pass on `node:test`'s context hides the file. The command and the saved
 * failures then use a single entry script, but the token names no file: whether there is one
 * depends on how node was started, and the replay would refuse a token from another kind of run.
 */
export function createNodePropTest(
  customTest: NodeTestFn = nodeTestFn,
  replay: NodeReplayInfo = {},
): PropTestFn {
  const contexts = new AsyncLocalStorage<NodeTestContext | undefined>();
  const testFile = replay.testFile ?? (() => nodeContextFile(contexts.getStore()));
  const fallbackFile = replay.testFile === undefined ? entryScript : () => undefined;
  const execArgv = replay.execArgv ?? (() => process.execArgv);
  return createPropTest(
    () => nodeHostTest(customTest, contexts),
    (name: string, ctx: ReplayContext) =>
      nodeReplayCommand(name, { testFile: ctx.testFile ?? fallbackFile(), execArgv: execArgv() }),
    testFile,
    (name: string) => ({
      testFile: fallbackFile(),
      describePath: describePathOf(contexts.getStore()?.fullName, name, " > "),
    }),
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
