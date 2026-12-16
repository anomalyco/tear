import { randomBytes } from "node:crypto";
import { MASK64, assertU64 } from "../core/prng.ts";
import { normalizeIdentityFile } from "./identity.ts";
import {
  DEFAULT_MAX_VALUE_CHARS,
  type SuppressibleHealthCheckCode,
  parseMaxValueChars,
} from "./report.ts";

export type BuiltinProfileName = "pr" | "nightly" | "replay";
export type ProfileName = BuiltinProfileName | (string & {});

export interface ProfileConfig {
  readonly name: string;
  readonly maxRuns: number;
  readonly targetSteps: number;
  readonly maxShrinkTrials: number;
  readonly maxShrinkStalls: number;
  readonly slowCaseMs: number | null;
  readonly totalGenerationTimeoutMs: number | null;
}

const BUILTIN_PROFILES: Record<BuiltinProfileName, ProfileConfig> = {
  pr: {
    name: "pr",
    maxRuns: 100,
    targetSteps: 50,
    maxShrinkTrials: 1000,
    maxShrinkStalls: 200,
    slowCaseMs: 2000,
    totalGenerationTimeoutMs: 30000,
  },
  nightly: {
    name: "nightly",
    maxRuns: 1000,
    targetSteps: 250,
    maxShrinkTrials: 5000,
    maxShrinkStalls: 500,
    slowCaseMs: 10000,
    totalGenerationTimeoutMs: null,
  },
  replay: {
    name: "replay",
    maxRuns: 1,
    targetSteps: 0,
    maxShrinkTrials: 0,
    maxShrinkStalls: 0,
    slowCaseMs: null,
    totalGenerationTimeoutMs: null,
  },
};

const CUSTOM_PROFILES = new Map<string, ProfileConfig>();

export function registerProfile(
  name: string,
  overrides: Partial<Omit<ProfileConfig, "name">>,
  base: BuiltinProfileName = "pr",
): ProfileConfig {
  const baseCfg = BUILTIN_PROFILES[base];
  const cfg: ProfileConfig = { ...baseCfg, ...overrides, name };
  CUSTOM_PROFILES.set(name, cfg);
  return cfg;
}

export function getProfileConfig(name: string): ProfileConfig {
  if (Object.prototype.hasOwnProperty.call(BUILTIN_PROFILES, name)) {
    return BUILTIN_PROFILES[name as BuiltinProfileName];
  }
  const custom = CUSTOM_PROFILES.get(name);
  if (custom) return custom;
  throw new RangeError(
    "Unknown PBT profile '" +
      name +
      "'. Expected 'pr', 'nightly', 'replay', or a registered custom profile.",
  );
}

export function parseSeedString(raw: string): bigint {
  const trimmed = raw.trim();
  let val: bigint;
  if (/^(?:0[xX][0-9a-fA-F]+|[0-9]+)$/.test(trimmed)) {
    val = BigInt(trimmed);
  } else {
    throw new RangeError(
      "Invalid PBT_SEED '" + raw + "': expected unsigned 64-bit decimal or 0x hex integer",
    );
  }
  if (val < 0n || val > MASK64) {
    throw new RangeError("PBT_SEED out of u64 range [0, 2^64 - 1]: " + raw);
  }
  return val;
}

/**
 * Parses `PBT_MAX_RUNS` (§5.2, §12.1): a positive decimal integer. Returns `undefined` when
 * unset or blank. When set it replaces `max_runs` from the profile and from code.
 */
export function parseMaxRunsEnv(raw: string | undefined): number | undefined {
  const trimmed = raw?.trim();
  if (trimmed === undefined || trimmed === "") return undefined;
  const n = Number(trimmed);
  if (!/^[0-9]+$/.test(trimmed) || !Number.isSafeInteger(n) || n < 1) {
    throw new RangeError("Invalid PBT_MAX_RUNS '" + raw + "': expected a positive decimal integer");
  }
  return n;
}

export function randomSeed64(): bigint {
  const bytes = randomBytes(8);
  const view = new DataView(bytes.buffer, bytes.byteOffset, 8);
  return view.getBigUint64(0, false);
}

export interface PropertyOptions {
  readonly name?: string;
  readonly testId?: string;
  /** The test file, used in the replay token's identity (§7.1.1); adapters pass the runner's. */
  readonly testFile?: string;
  readonly propertyId?: string;
  readonly title?: string;
  readonly profile?: ProfileName;
  readonly seed?: bigint | number;
  readonly replay?: string;
  readonly maxRuns?: number;
  readonly targetSteps?: number;
  readonly maxShrinkTrials?: number;
  readonly maxShrinkStalls?: number;
  readonly slowCaseMs?: number | null;
  readonly failureDir?: string;
  readonly showStats?: boolean;
  readonly suppressHealthChecks?: readonly SuppressibleHealthCheckCode[];
  readonly testCommand?: string;
  /**
   * Coverage requirements (§8.4): label → minimum percentage of valid runs (`0` = at least once).
   * Labels come from `gen.label` and `collect` (category `"events"`). Also set with `.cover(label, pct)`.
   */
  readonly cover?: Readonly<Record<string, number>>;
  /** Characters printed per counterexample value before `… (N more characters)`; 0 = no limit. */
  readonly maxValueChars?: number;
  readonly env?: Record<string, string | undefined>;
}

export interface ResolvedRunConfig {
  readonly testName: string;
  readonly testId: string;
  /** The normalized test file, or `null` when the host does not know it. */
  readonly testFile: string | null;
  readonly propertyId: string;
  readonly propertyTitle: string;
  readonly profileName: string;
  readonly maxRuns: number;
  readonly targetSteps: number;
  readonly maxShrinkTrials: number;
  readonly maxShrinkStalls: number;
  readonly slowCaseMs: number | null;
  readonly totalGenerationTimeoutMs: number | null;
  readonly seed: bigint;
  readonly replayToken: string | null;
  /** Whether the token came from PBT_REPLAY (process-wide) rather than a per-call option. */
  readonly replayFromEnv: boolean;
  readonly failureDir: string | undefined;
  readonly envFailureDir: string | undefined;
  readonly showStats: boolean;
  readonly suppressedChecks: ReadonlySet<SuppressibleHealthCheckCode>;
  readonly testCommand: string;
  readonly maxValueChars: number;
}

const HEALTH_CHECK_CODES: ReadonlySet<string> = new Set([
  "FilterTooMuch",
  "DataTooLarge",
  "TooSlow",
  "FlakyFailure",
  "UnexpectedPass",
  "InsufficientCoverage",
]);
const SUPPRESSIBLE_HEALTH_CHECK_CODES: ReadonlySet<string> = new Set([
  "FilterTooMuch",
  "DataTooLarge",
  "TooSlow",
]);
const U32_MAX = 0xFFFFFFFF;

/** A count option: an integer in [0, 2^32 - 1]. */
function count(name: string, n: number): number {
  if (!Number.isInteger(n) || n < 0 || n > U32_MAX) {
    throw new RangeError(name + " must be an integer in [0, " + String(U32_MAX) + "], got " + String(n));
  }
  return n;
}

/** A counterexample value limit option: a non-negative safe integer (0 = no limit). */
function maxValueCharsOption(raw: number): number {
  if (typeof raw !== "number" || !Number.isSafeInteger(raw) || raw < 0) {
    throw new RangeError(
      "Invalid maxValueChars '" + String(raw) + "': expected a non-negative integer (0 = no limit)",
    );
  }
  return raw;
}

/** A time limit option: `null` (none) or a non-negative number of milliseconds. */
function limitMs(name: string, ms: number | null): number | null {
  if (ms !== null && (typeof ms !== "number" || !Number.isFinite(ms) || ms < 0)) {
    throw new RangeError(name + " must be null or a non-negative number of milliseconds, got " + String(ms));
  }
  return ms;
}

/**
 * Drops explicit `undefined` option properties so merging options never clobbers a previously
 * configured default with an absent value.
 */
export function definedPropertyOptions(opts: PropertyOptions | undefined): PropertyOptions {
  if (opts === undefined) return {};
  const out: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(opts)) {
    if (value === undefined) continue;
    if (key === "cover" && typeof value === "object" && value !== null) {
      const cover: Record<string, number> = {};
      for (const [label, minPercent] of Object.entries(value as Record<string, number | undefined>)) {
        if (minPercent !== undefined) cover[label] = minPercent;
      }
      out[key] = cover;
    } else {
      out[key] = value;
    }
  }
  return out as PropertyOptions;
}

export function resolveRunConfig(opts: PropertyOptions = {}): ResolvedRunConfig {
  const env = opts.env ?? process.env;
  const envProfile = env.PBT_PROFILE?.trim() || undefined;
  const envReplay = env.PBT_REPLAY?.trim() || undefined;
  const envSeed = env.PBT_SEED?.trim() || undefined;
  const envFailureDir = env.PBT_FAILURE_DIR?.trim() || undefined;
  const envStatsRaw = env.PBT_STATS?.trim();
  const envStats =
    envStatsRaw !== undefined && (envStatsRaw === "1" || envStatsRaw.toLowerCase() === "true");

  const replayToken = envReplay ?? opts.replay ?? null;
  const profileName = replayToken !== null ? "replay" : (envProfile ?? opts.profile ?? "pr");
  if (replayToken === null && profileName === "replay") {
    throw new RangeError("profile 'replay' requires PBT_REPLAY=tpbt1_... to be set");
  }
  const baseProfile = getProfileConfig(profileName);

  // Precedence (§5.2): env vars > per-test code overrides > built-in profile defaults.
  // Under replay PBT_SEED and PBT_MAX_RUNS are ignored entirely, including invalid values (§12.1).
  const envMaxRuns = replayToken !== null ? undefined : parseMaxRunsEnv(env.PBT_MAX_RUNS);
  const maxRuns =
    replayToken !== null
      ? 1
      : envMaxRuns !== undefined
        ? envMaxRuns
        : envProfile !== undefined
          ? baseProfile.maxRuns
          : (opts.maxRuns ?? baseProfile.maxRuns);
  const targetSteps =
    replayToken !== null
      ? 0
      : envProfile !== undefined
        ? baseProfile.targetSteps
        : (opts.targetSteps ?? baseProfile.targetSteps);
  const maxShrinkTrials =
    replayToken !== null
      ? 0
      : envProfile !== undefined
        ? baseProfile.maxShrinkTrials
        : (opts.maxShrinkTrials ?? baseProfile.maxShrinkTrials);
  const maxShrinkStalls =
    replayToken !== null
      ? 0
      : envProfile !== undefined
        ? baseProfile.maxShrinkStalls
        : (opts.maxShrinkStalls ?? baseProfile.maxShrinkStalls);
  const slowCaseMs =
    replayToken !== null
      ? null
      : opts.slowCaseMs !== undefined && envProfile === undefined
        ? opts.slowCaseMs
        : baseProfile.slowCaseMs;

  let seed: bigint;
  if (replayToken !== null) {
    seed = 0n;
  } else if (envSeed !== undefined) {
    seed = parseSeedString(envSeed);
  } else if (opts.seed !== undefined) {
    seed = typeof opts.seed === "bigint" ? opts.seed : BigInt(opts.seed);
    assertU64(seed, "options.seed");
  } else {
    seed = randomSeed64();
  }

  const testName = opts.name ?? opts.testId ?? "property";
  const testId = opts.testId ?? testName;
  const propertyId = opts.propertyId ?? "default";
  const propertyTitle = opts.title ?? testName;
  const testCommand = opts.testCommand ?? "bun test";

  for (const code of opts.suppressHealthChecks ?? []) {
    if (!HEALTH_CHECK_CODES.has(code)) {
      throw new RangeError("Unknown health check '" + String(code) + "' in suppressHealthChecks");
    }
    if (!SUPPRESSIBLE_HEALTH_CHECK_CODES.has(code)) {
      throw new RangeError("HealthCheck '" + String(code) + "' cannot be suppressed");
    }
  }

  const optionMaxValueChars =
    opts.maxValueChars === undefined ? undefined : maxValueCharsOption(opts.maxValueChars);

  return {
    testName,
    testId,
    testFile: opts.testFile === undefined ? null : normalizeIdentityFile(opts.testFile),
    propertyId,
    propertyTitle,
    profileName: baseProfile.name,
    maxRuns: count("maxRuns", maxRuns),
    targetSteps: count("targetSteps", targetSteps),
    maxShrinkTrials: count("maxShrinkTrials", maxShrinkTrials),
    maxShrinkStalls: count("maxShrinkStalls", maxShrinkStalls),
    slowCaseMs: limitMs("slowCaseMs", slowCaseMs),
    totalGenerationTimeoutMs: limitMs("totalGenerationTimeoutMs", baseProfile.totalGenerationTimeoutMs),
    seed,
    replayToken,
    replayFromEnv: envReplay !== undefined,
    failureDir: opts.failureDir,
    envFailureDir,
    showStats: envStats || Boolean(opts.showStats),
    suppressedChecks: new Set(opts.suppressHealthChecks ?? []),
    testCommand,
    maxValueChars:
      parseMaxValueChars(env.PBT_MAX_VALUE_CHARS) ?? optionMaxValueChars ?? DEFAULT_MAX_VALUE_CHARS,
  };
}
