import {
  quotePowerShellString,
  replayCommandPath,
  shellQuote,
  testNameFilterPattern,
} from "../shared.ts";

/** The loading options that take a value: module hooks (a loader such as `tsx`) and conditions. */
const LOADING_FLAGS_WITH_VALUE = new Set(["--import", "--loader", "--require", "--conditions"]);

/** Takes a value too, but node uses only the last one. */
const PACKAGE_MAP = "--experimental-package-map";
const TEST_ISOLATION = "--experimental-test-isolation";

const TRANSFORM_TYPES = "experimental-transform-types";
const STRIP_TYPES = "experimental-strip-types";

/** The loading options that are on or off, in the order they are printed. */
const LOADING_TOGGLES = [
  TRANSFORM_TYPES,
  STRIP_TYPES,
  "experimental-detect-module",
  "experimental-import-text",
  "experimental-require-module",
  "preserve-symlinks",
  "preserve-symlinks-main",
];

const LOADING_ALIASES = new Map([
  ["-r", "--require"],
  ["-C", "--conditions"],
  ["--experimental-loader", "--loader"],
  ["--test-isolation", TEST_ISOLATION],
  ["--strip-types", "--experimental-strip-types"],
  ["--no-strip-types", "--no-experimental-strip-types"],
  ["--require-module", "--experimental-require-module"],
  ["--no-require-module", "--no-experimental-require-module"],
]);

/**
 * Internal platform-parameterized implementation of `nodeLoadingFlags` (kept out of the public
 * `@anomaly/tear/pbt/node` entry so `nodeLoadingFlags` preserves its 1-argument signature).
 */
export function nodeLoadingFlagsForPlatform(
  execArgv: readonly string[],
  platform: string,
): string[] {
  const loaders = new Set<string>();
  let hasLoader = false;
  let testRunner = false;
  let testIsolation: "none" | "process" | undefined;
  let sawIsolationNone = false;
  let packageMap: string | undefined;
  // Without an entry for an option, node's default decides, in the replay too.
  const toggles = new Map<string, boolean>();
  for (let i = 0; i < execArgv.length; i++) {
    const arg = execArgv[i]!;
    const eq = arg.indexOf("=");
    const key = eq === -1 ? arg : arg.slice(0, eq);
    // Node reads `_` as `-` in the name of a long option.
    const dashed = key.startsWith("--") ? key.replaceAll("_", "-") : key;
    const name = LOADING_ALIASES.get(dashed) ?? dashed;
    if (name === TEST_ISOLATION) {
      const value = eq === -1 ? execArgv[++i] : arg.slice(eq + 1);
      if (value === "none") {
        testIsolation = "none";
        sawIsolationNone = true;
      } else if (value === "process") {
        testIsolation = "process";
      }
      continue;
    }
    if (name === "--test") {
      testRunner = true;
      continue;
    }
    if (name === "--no-test") {
      testRunner = false;
      continue;
    }
    if (name === PACKAGE_MAP || LOADING_FLAGS_WITH_VALUE.has(name)) {
      const value = eq === -1 ? execArgv[++i] : arg.slice(eq + 1);
      if (value === undefined) continue;
      // Node rejects a separate argument starting with `-` ("requires an argument"), so join
      // dash-prefixed values with `=`. Empty values stay space-separated (`--flag ''`).
      // Inline `=` values on PowerShell use plain single-quoted literals (never `@('--%')`).
      const inline = value.startsWith("-");
      const quoted =
        inline && platform === "win32"
          ? quotePowerShellString(value)
          : shellQuote(value, platform);
      const flag = name + (inline ? "=" : " ") + quoted;
      if (name === PACKAGE_MAP) {
        packageMap = flag;
      } else {
        if (name === "--loader") hasLoader = true;
        loaders.add(flag);
      }
      continue;
    }
    if (!name.startsWith("--")) continue;
    const on = !name.startsWith("--no-");
    const option = name.slice(on ? 2 : 5);
    toggles.set(option, on);
    // Transforming types turns stripping on. Turning it off leaves stripping as it was.
    if (on && option === TRANSFORM_TYPES) toggles.set(STRIP_TYPES, true);
  }
  if (toggles.get(TRANSFORM_TYPES) && toggles.get(STRIP_TYPES)) toggles.delete(STRIP_TYPES);

  const out = [...loaders];
  if (packageMap !== undefined) out.push(packageMap);
  for (const option of LOADING_TOGGLES) {
    const on = toggles.get(option);
    if (on !== undefined) out.push((on ? "--" : "--no-") + option);
  }
  // Node skips standalone `--loader` hooks under `--test --test-isolation=none`, so carry the
  // effective isolation when a loader is present and `none` appeared (including overriding a
  // shell's `NODE_OPTIONS=--test-isolation=none` back to `process` when the failing run didn't
  // run in isolated-none mode). Print `--experimental-test-isolation` so Node 22 accepts it too.
  if (hasLoader && sawIsolationNone) {
    out.push(
      TEST_ISOLATION + "=" + (testRunner && testIsolation === "none" ? "none" : "process"),
    );
  }
  return out;
}

/**
 * Internal platform-parameterized implementation of `nodeReplayCommand`.
 */
export function nodeReplayCommandForPlatform(
  testName: string,
  info: { readonly testFile?: string; readonly execArgv?: readonly string[] },
  platform: string,
): string {
  const parts = ["node"];
  for (const flag of nodeLoadingFlagsForPlatform(info.execArgv ?? [], platform)) parts.push(flag);
  const pattern = testNameFilterPattern(testName, platform);
  const quotedPattern =
    platform === "win32" ? quotePowerShellString(pattern) : shellQuote(pattern, platform);
  parts.push("--test", "--test-name-pattern=" + quotedPattern);
  if (info.testFile !== undefined) parts.push(replayCommandPath(info.testFile, false, platform));
  return parts.join(" ");
}
