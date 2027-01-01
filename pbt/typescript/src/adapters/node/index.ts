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
} from "../shared.ts";
import { nodeLoadingFlagsForPlatform, nodeReplayCommandForPlatform } from "./replay.ts";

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
  /** The node options to repeat, defaulting to `NODE_OPTIONS`, then `process.execArgv`. */
  readonly execArgv?: () => readonly string[];
}

interface NodeTestContext {
  readonly filePath?: unknown;
  readonly fullName?: unknown;
}

const nodeTestFn = nodeTest as unknown as NodeTestFn;

/**
 * `NODE_OPTIONS` flags that consume the next whitespace-separated token when written without `=`.
 * Node stops parsing `NODE_OPTIONS` at the first non-option token (or bare `-`) that is not an
 * option value, so knowing which flags take a separate argument distinguishes `--title word --import`
 * from `--no-warnings word --import` and `word --import`.
 */
const NODE_OPTIONS_WITH_VALUE = new Set([
  "-C",
  "-r",
  "--allow-fs-read",
  "--allow-fs-write",
  "--bench-isolation",
  "--bench-name-pattern",
  "--bench-reporter",
  "--bench-reporter-destination",
  "--bench-samples",
  "--bench-warmup",
  "--conditions",
  "--cpu-prof-dir",
  "--cpu-prof-interval",
  "--cpu-prof-name",
  "--debug-port",
  "--diagnostic-dir",
  "--disable-proto",
  "--disable-warning",
  "--dns-result-order",
  "--experimental-default-type",
  "--experimental-loader",
  "--experimental-package-map",
  "--experimental-test-isolation",
  "--heap-prof-dir",
  "--heap-prof-interval",
  "--heap-prof-name",
  "--heapsnapshot-near-heap-limit",
  "--heapsnapshot-signal",
  "--icu-data-dir",
  "--import",
  "--input-type",
  "--inspect-port",
  "--inspect-publish-uid",
  "--loader",
  "--localstorage-file",
  "--max-http-header-size",
  "--max-old-space-size-percentage",
  "--network-family-autoselection-attempt-timeout",
  "--openssl-config",
  "--redirect-warnings",
  "--report-dir",
  "--report-directory",
  "--report-filename",
  "--report-signal",
  "--require",
  "--secure-heap",
  "--secure-heap-min",
  "--snapshot-blob",
  "--test-coverage-branches",
  "--test-coverage-exclude",
  "--test-coverage-functions",
  "--test-coverage-include",
  "--test-coverage-lines",
  "--test-global-setup",
  "--test-isolation",
  "--test-name-pattern",
  "--test-random-seed",
  "--test-reporter",
  "--test-reporter-destination",
  "--test-rerun-failures",
  "--test-shard",
  "--test-skip-pattern",
  "--title",
  "--tls-cipher-list",
  "--tls-keylog",
  "--trace-event-categories",
  "--trace-event-file-pattern",
  "--trace-require-module",
  "--unhandled-rejections",
  "--use-largepages",
  "--v8-pool-size",
  "--watch-kill-signal",
  "--watch-path",
]);

/**
 * The options in a `NODE_OPTIONS` value, split as node splits it: at spaces outside double quotes.
 * Only inside the quotes does a backslash escape the next character. Node stops parsing at the
 * first non-option word (or bare `-`) that is not consumed as a preceding flag's value.
 */
function splitNodeOptions(value: string): string[] {
  const tokens: string[] = [];
  let arg = "";
  let quoted = false;
  for (let i = 0; i < value.length; i++) {
    const c = value[i]!;
    if (c === '"') {
      quoted = !quoted;
    } else if (c === " " && !quoted) {
      if (arg !== "") tokens.push(arg);
      arg = "";
    } else {
      arg += c === "\\" && quoted ? (value[++i] ?? "") : c;
    }
  }
  if (arg !== "") tokens.push(arg);

  const args: string[] = [];
  for (let i = 0; i < tokens.length; i++) {
    const token = tokens[i]!;
    if (!token.startsWith("-") || token === "-") break;
    args.push(token);
    if (token.includes("=")) continue;
    const dashed = token.startsWith("--") ? token.replaceAll("_", "-") : token;
    if (NODE_OPTIONS_WITH_VALUE.has(dashed) && i + 1 < tokens.length) {
      args.push(tokens[++i]!);
    }
  }
  return args;
}

/**
 * The options this process runs with, in the order node reads them. A direct run or
 * `--test-isolation=none` has those from `NODE_OPTIONS` only there, not in `process.execArgv`.
 */
function processOptions(): string[] {
  return [...splitNodeOptions(process.env.NODE_OPTIONS ?? ""), ...process.execArgv];
}

/**
 * The options in `execArgv` that decide whether and how a test file loads, deduplicated and
 * shell-quoted: loaders and conditions in their original order, the package map, then what the
 * options that are on or off add up to. The `node --test` child inherits them in
 * `process.execArgv` together with node's own defaults, which must not be repeated.
 *
 * The type flags are added up because the replay's `node --test` reorders them for its child: first
 * the options that differ from node's defaults, then the arguments that aren't among those. So
 * `--experimental-transform-types --no-strip-types` would strip types there. The older name,
 * `--no-experimental-strip-types`, stays last. Node 22 takes only the `experimental-` names of this
 * option and of `--require-module`.
 */
export function nodeLoadingFlags(execArgv: readonly string[]): string[] {
  return nodeLoadingFlagsForPlatform(execArgv, process.platform);
}

/**
 * A replay command that runs one test of one file with node's own test runner, repeating the
 * options the failing run loaded it with.
 */
export function nodeReplayCommand(
  testName: string,
  info: { readonly testFile?: string; readonly execArgv?: readonly string[] } = {},
): string {
  return nodeReplayCommandForPlatform(testName, info, process.platform);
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
 * replay command names its file and repeats the flags node loaded it with, and its token belongs
 * to that file.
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
  const execArgv = replay.execArgv ?? processOptions;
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
