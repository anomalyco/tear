import path from "node:path";
import { UsageError } from "../engine/context.ts";
import { type PropertyOptions } from "../engine/profile.ts";
import { formatEnvCommand, quotePowerShellString, shellQuote } from "../engine/report.ts";
import { Property, runAdapterProperty, withOptionDefaults } from "../property.ts";

export { formatEnvCommand, quotePowerShellString, shellQuote };

export type RunnableProperty = Property<any, any>;
export type RunnablePropertyInput = RunnableProperty | (() => RunnableProperty);

/**
 * What an adapter knows about the run when it builds a replay command. The test file comes from
 * the runner when it exposes it (Vitest's or Jest's test state, `Bun.main`, node:test's
 * `filePath`), or from Node's single-file entry-script fallback for the command; without a file
 * the command names the runner alone, which can collect a different suite than the one that
 * failed (and skip every test in it).
 */
export interface ReplayContext {
  /** Absolute path of the test file that registered the property, when the runner tells. */
  readonly testFile?: string;
}

/**
 * The runner command printed in replay instructions, or a builder for it from the test name.
 * A builder lets an adapter scope the command to one test (§12.2).
 */
export type DefaultTestCommand = string | ((testName: string, ctx: ReplayContext) => string);

/**
 * A path for a replay command: relative to the working directory when it is under it, so the
 * printed line is short and copy-pastes from where the test ran, and absolute otherwise.
 * Relative paths are prefixed with `./` when they start with `-`, so they are not read as
 * options, or when `dotted` asks for it. Backslashes are normalized to forward slashes so the
 * command reads the same across platforms, matching `normalizeIdentityFile` in engine/identity.ts.
 * Shell-quoted either way.
 */
export function replayCommandPath(
  file: string,
  dotted = false,
  platform: string = process.platform,
): string {
  const rel = path.relative(process.cwd(), file);
  const inside = rel !== "" && !rel.startsWith("..") && !path.isAbsolute(rel);
  const shown = inside ? (dotted || rel.startsWith("-") ? "./" + rel : rel) : file;
  return shellQuote(shown.replace(/\\/g, "/"), platform);
}

/** The file Vitest or Jest is running, from its `expect` state, set only inside a running test. */
export function expectTestFile(expect: unknown): string | undefined {
  const expectLike = expect as { getState?: () => { testPath?: unknown } } | null | undefined;
  try {
    const testPath = expectLike?.getState?.().testPath;
    return typeof testPath === "string" && testPath !== "" ? testPath : undefined;
  } catch {
    return undefined;
  }
}

/** Escapes a literal string for use inside a regular expression. */
export function escapeRegExp(value: string): string {
  // Line terminators and NUL are escaped too: a printed replay command stays on one line, and
  // POSIX execve cannot carry NUL in argv.
  return value.replace(/[.*+?^${}()|[\]\\\n\r\u2028\u2029\0]/g, (ch) => {
    switch (ch) {
      case "\n":
        return "\\n";
      case "\r":
        return "\\r";
      case "\u2028":
        return "\\u2028";
      case "\u2029":
        return "\\u2029";
      case "\0":
        return "\\x00";
      default:
        return "\\" + ch;
    }
  });
}

/**
 * Builds the end-anchored regex pattern for a runner's test-name filter. On Windows, embedded
 * double quotes are escaped as `\x22` so Windows PowerShell 5.1 does not strip `"` when
 * forwarding arguments to native executables.
 */
export function testNameFilterPattern(
  testName: string,
  platform: string = process.platform,
): string {
  const escaped = escapeRegExp(testName);
  const safe = platform === "win32" ? escaped.replace(/"/g, "\\x22") : escaped;
  return safe + "$";
}

/**
 * Scopes a runner command to one test with its name filter (the runner's `-t`, or `flag` when it
 * spells it differently, as `node --test` does). The pattern is escaped and anchored at the end,
 * so a test whose name has another's as a prefix doesn't match, while a test inside a `describe`
 * block (whose runner name is "suite name") still does. The pattern is joined to its flag with
 * `=`, so a name that starts with `-` is still read as the filter value, and shell-quoted so
 * spaces, regex punctuation and leading dashes in the name survive the shell.
 */
export function testNameFilteredCommand(
  baseCommand: string,
  testName: string,
  flag = "-t",
  platform: string = process.platform,
): string {
  const pattern = testNameFilterPattern(testName, platform);
  const quoted =
    platform === "win32" ? quotePowerShellString(pattern) : shellQuote(pattern, platform);
  return baseCommand + " " + flag + "=" + quoted;
}

export interface AdapterTestOptions extends PropertyOptions {
  /**
   * Optional per-test wall-clock timeout in milliseconds forwarded to the host test framework.
   */
  readonly timeout?: number;
}

export interface HostTestFn {
  (name: string, fn: () => Promise<void>, timeout?: number): unknown;
  skip?: (name: string, fn: () => Promise<void>, timeout?: number) => unknown;
  only?: (name: string, fn: () => Promise<void>, timeout?: number) => unknown;
  // Rest parameters so runners whose todo() takes more arguments (bun's test.failing.todo) still fit.
  todo?: (name: string, ...rest: never[]) => unknown;
}

export interface PropTestFn {
  (name: string, prop: RunnablePropertyInput): void;
  (name: string, options: AdapterTestOptions, prop: RunnablePropertyInput): void;
  skip: {
    (name: string, prop: RunnablePropertyInput): void;
    (name: string, options: AdapterTestOptions, prop: RunnablePropertyInput): void;
  };
  only: {
    (name: string, prop: RunnablePropertyInput): void;
    (name: string, options: AdapterTestOptions, prop: RunnablePropertyInput): void;
  };
  todo: (name: string) => void;
}

function isRunnableProperty(val: unknown): val is RunnableProperty {
  return val instanceof Property;
}

function parsePropTestArgs(
  name: string,
  arg2: AdapterTestOptions | RunnablePropertyInput,
  arg3?: RunnablePropertyInput,
): { readonly opts: AdapterTestOptions; readonly propInput: RunnablePropertyInput } {
  if (!name || typeof name !== "string") {
    throw new UsageError("propTest requires a non-empty test name string");
  }
  if (arg3 !== undefined) {
    return {
      opts: (arg2 ?? {}) as AdapterTestOptions,
      propInput: arg3,
    };
  }
  if (typeof arg2 === "function" || isRunnableProperty(arg2)) {
    return {
      opts: {},
      propInput: arg2,
    };
  }
  throw new UsageError(
    "propTest('" + name + "', ...) requires a Property as its final argument",
  );
}

/** What a runner knows about the running test for its saved failures. */
export interface AdapterFailureContext {
  readonly testFile?: string;
  readonly describePath?: string;
  /** The runner cannot distinguish multiple registrations sharing this failure identity. */
  readonly ambiguousScope?: boolean;
  /** A legacy entry lacks the scope needed to tell sibling registrations apart. */
  readonly sharesLegacyScope?: () => boolean;
  /** The runner could not report the current test's describe path, even if one exists. */
  readonly describePathUnavailable?: boolean;
}

/**
 * Builds a §12-compliant propTest registrar around any host framework's test() function.
 * Executes all 5 phases (Examples -> Failure DB -> Seeded Exploration -> Targeting -> Shrinking)
 * within a single host framework test case.
 */
export function createPropTest(
  resolveHostTest: () => HostTestFn,
  defaultTestCommand: DefaultTestCommand,
  resolveTestFile?: () => string | undefined,
  resolveFailureContext?: (name: string) => AdapterFailureContext,
  registerFailureContext?: (
    name: string,
    opts: AdapterTestOptions,
    prop: RunnablePropertyInput,
  ) => (prop: RunnableProperty) => AdapterFailureContext,
): PropTestFn {
  const makeRunner = (
    name: string,
    opts: AdapterTestOptions,
    propInput: RunnablePropertyInput,
  ): (() => Promise<void>) => {
    const registration = {};
    const registeredContext = registerFailureContext?.(name, opts, propInput);
    return async () => {
      // Resolved inside the test, where the runner knows its test file (Vitest's and Jest's
      // expect state and node:test's TestContext only exist there).
      const testFile = resolveTestFile?.();
      const command =
        typeof defaultTestCommand === "function"
          ? defaultTestCommand(name, { testFile })
          : defaultTestCommand;
      const prop = typeof propInput === "function" ? propInput() : propInput;
      if (!isRunnableProperty(prop)) {
        throw new UsageError(
          "propTest('" + name + "') callback did not return a Property",
        );
      }
      const { timeout: _timeout, ...propOpts } = opts;
      // Precedence: runner-derived defaults < .withOptions() < explicit non-undefined per-call
      // options. Explicit undefined per-call values are dropped by the runner's option merge.
      const runnerDefaults: PropertyOptions = {
        name,
        testId: name,
        testFile,
        title: name,
        testCommand: command,
      };
      const failureContext = resolveFailureContext?.(name);
      await runAdapterProperty(
        withOptionDefaults(prop, runnerDefaults),
        { owner: registration, ...failureContext, ...registeredContext?.(prop) },
        propOpts,
      );
    };
  };

  const register = (
    mode: "normal" | "skip" | "only",
    name: string,
    arg2: AdapterTestOptions | RunnablePropertyInput,
    arg3?: RunnablePropertyInput,
  ): void => {
    const { opts, propInput } = parsePropTestArgs(name, arg2, arg3);
    const hostTest = resolveHostTest();
    const fn = makeRunner(name, opts, propInput);
    if (mode === "skip") {
      if (typeof hostTest.skip === "function") {
        hostTest.skip(name, fn, opts.timeout);
        return;
      }
      return;
    }
    if (mode === "only") {
      if (typeof hostTest.only === "function") {
        hostTest.only(name, fn, opts.timeout);
        return;
      }
    }
    hostTest(name, fn, opts.timeout);
  };

  const propTest = ((
    name: string,
    arg2: AdapterTestOptions | RunnablePropertyInput,
    arg3?: RunnablePropertyInput,
  ): void => {
    register("normal", name, arg2, arg3);
  }) as PropTestFn;

  propTest.skip = ((
    name: string,
    arg2: AdapterTestOptions | RunnablePropertyInput,
    arg3?: RunnablePropertyInput,
  ): void => {
    register("skip", name, arg2, arg3);
  }) as PropTestFn["skip"];

  propTest.only = ((
    name: string,
    arg2: AdapterTestOptions | RunnablePropertyInput,
    arg3?: RunnablePropertyInput,
  ): void => {
    register("only", name, arg2, arg3);
  }) as PropTestFn["only"];

  propTest.todo = (name: string): void => {
    const hostTest = resolveHostTest();
    if (typeof hostTest.todo === "function") {
      hostTest.todo(name);
    }
  };

  return propTest;
}
