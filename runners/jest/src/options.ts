import {
  TEAR_DEFAULT_EPOCH_NS,
  type DetNetMode,
} from "@tear/host/dst";

export type TearJestIsolateMode = "file" | "test";

export interface TearJestRunnerOptions {
  /** Path to the `tear` CLI binary. Defaults to `TEAR_BIN` env or `findTearBinary()`. */
  readonly tearBin?: string;
  /** Suite-level 64-bit deterministic seed. Defaults to `TEAR_DST_SEED` env or `1n`. */
  readonly seed?: bigint | number | string;
  /** Default virtual epoch in milliseconds. Defaults to `TEAR_DEFAULT_EPOCH_NS` (2026-01-01T00:00:00Z). */
  readonly epochMs?: number;
  /** Default virtual epoch in nanoseconds (takes precedence over `epochMs`). */
  readonly epochNs?: bigint | string;
  /** Isolation granularity: `"file"` (default, 1 cold worker per file) or `"test"` (1 cold worker per test). */
  readonly isolate?: TearJestIsolateMode;
  /** Fail tests that leave ref'd timers pending after `afterEach`. Default: `false`. */
  readonly failOnLeakedTimers?: boolean;
  /** Real parent wall-clock timeout per worker in ms. Defaults to `TEAR_DST_WATCHDOG_MS` env or `60_000`. */
  readonly watchdogMs?: number;
  /** Ring-1 network policy for worker boot. Defaults to `"loopback"`. */
  readonly net?: DetNetMode;
  /** Skip Linux user/net/uts unshare(). */
  readonly noNamespaces?: boolean;
  /** Additional Node `execArgv` flags appended after `-- <nodePath>`. */
  readonly extraExecArgv?: readonly string[];
}

export interface SerializedTearJestRunnerOptions {
  readonly tearBin?: string;
  readonly seed?: string;
  readonly epochMs?: number;
  readonly epochNs?: string;
  readonly isolate?: TearJestIsolateMode;
  readonly failOnLeakedTimers?: boolean;
  readonly watchdogMs?: number;
  readonly net?: DetNetMode;
  readonly noNamespaces?: boolean;
  readonly extraExecArgv?: readonly string[];
}

const MAX_U64 = (1n << 64n) - 1n;
const MAX_EPOCH_MS = 18_446_744_073_709;

function validateSeedNumber(seed: number): number {
  if (!Number.isFinite(seed) || !Number.isSafeInteger(seed) || seed < 0) {
    throw new RangeError(
      `@tear/jest-runner: seed must be a finite non-negative safe integer (or u64 bigint/string), got ${String(seed)}`,
    );
  }
  return seed;
}

function validateSeedValue(seed: bigint | number | string): bigint {
  if (typeof seed === "number") {
    return BigInt(validateSeedNumber(seed));
  }
  if (typeof seed === "string" && seed.trim().length === 0) {
    throw new RangeError(`@tear/jest-runner: seed must be a non-empty u64 integer, got ${JSON.stringify(seed)}`);
  }
  let parsed: bigint;
  try {
    parsed = typeof seed === "bigint" ? seed : BigInt(seed);
  } catch {
    throw new RangeError(`@tear/jest-runner: seed must be a u64 integer, got ${String(seed)}`);
  }
  if (parsed < 0n || parsed > MAX_U64) {
    throw new RangeError(
      `@tear/jest-runner: seed must be within [0, 2^64 - 1], got ${String(seed)}`,
    );
  }
  return parsed;
}

function validateEpochMs(epochMs: number): number {
  if (!Number.isFinite(epochMs) || !Number.isInteger(epochMs) || epochMs < 0 || epochMs > MAX_EPOCH_MS) {
    throw new RangeError(
      `@tear/jest-runner: epochMs must be a finite integer in [0, ${MAX_EPOCH_MS}], got ${String(epochMs)}`,
    );
  }
  return epochMs;
}

function validateEpochNs(epochNs: bigint | string): bigint {
  if (typeof epochNs === "string" && epochNs.trim().length === 0) {
    throw new RangeError(`@tear/jest-runner: epochNs must be a non-empty u64 integer, got ${JSON.stringify(epochNs)}`);
  }
  let parsed: bigint;
  try {
    parsed = typeof epochNs === "bigint" ? epochNs : BigInt(epochNs);
  } catch {
    throw new RangeError(`@tear/jest-runner: epochNs must be a u64 integer, got ${String(epochNs)}`);
  }
  if (parsed < 0n || parsed > MAX_U64) {
    throw new RangeError(
      `@tear/jest-runner: epochNs must be within [0, 2^64 - 1], got ${String(epochNs)}`,
    );
  }
  return parsed;
}

function validateWatchdogMs(watchdogMs: number): number {
  if (!Number.isFinite(watchdogMs) || watchdogMs <= 0) {
    throw new RangeError(
      `@tear/jest-runner: watchdogMs must be a finite positive number, got ${String(watchdogMs)}`,
    );
  }
  return watchdogMs;
}

export function serializeRunnerOptions(opts: TearJestRunnerOptions = {}): SerializedTearJestRunnerOptions {
  let seedStr: string | undefined;
  if (opts.seed !== undefined) {
    seedStr = String(validateSeedValue(opts.seed));
  }
  const epochMs = opts.epochMs !== undefined ? validateEpochMs(opts.epochMs) : undefined;
  const epochNsStr = opts.epochNs !== undefined ? String(validateEpochNs(opts.epochNs)) : undefined;
  const watchdogMs = opts.watchdogMs !== undefined ? validateWatchdogMs(opts.watchdogMs) : undefined;
  return {
    ...(opts.tearBin !== undefined ? { tearBin: opts.tearBin } : {}),
    ...(seedStr !== undefined ? { seed: seedStr } : {}),
    ...(epochMs !== undefined ? { epochMs } : {}),
    ...(epochNsStr !== undefined ? { epochNs: epochNsStr } : {}),
    ...(opts.isolate !== undefined ? { isolate: opts.isolate } : {}),
    ...(opts.failOnLeakedTimers !== undefined ? { failOnLeakedTimers: opts.failOnLeakedTimers } : {}),
    ...(watchdogMs !== undefined ? { watchdogMs } : {}),
    ...(opts.net !== undefined ? { net: opts.net } : {}),
    ...(opts.noNamespaces !== undefined ? { noNamespaces: opts.noNamespaces } : {}),
    ...(opts.extraExecArgv !== undefined ? { extraExecArgv: [...opts.extraExecArgv] } : {}),
  };
}

export function extractRawRunnerOptions(projectConfig: {
  readonly testEnvironmentOptions?: Record<string, unknown>;
  readonly globals?: Record<string, unknown>;
}): unknown {
  return (
    projectConfig.testEnvironmentOptions?.["__tearDstOptions"] ??
    projectConfig.globals?.["__tearDstOptions"]
  );
}

export function parseRunnerOptions(raw: unknown): TearJestRunnerOptions {
  if (raw === null || typeof raw !== "object") return {};
  const obj = raw as Record<string, unknown>;
  const out: Record<string, unknown> = {};
  if (typeof obj["tearBin"] === "string") out["tearBin"] = obj["tearBin"];
  if (typeof obj["seed"] === "string" || typeof obj["seed"] === "bigint") {
    out["seed"] = obj["seed"];
  } else if (typeof obj["seed"] === "number") {
    out["seed"] = validateSeedNumber(obj["seed"]);
  }
  if (typeof obj["epochMs"] === "number") {
    out["epochMs"] = validateEpochMs(obj["epochMs"]);
  }
  if (typeof obj["epochNs"] === "string" || typeof obj["epochNs"] === "bigint") {
    out["epochNs"] = obj["epochNs"];
  }
  if (obj["isolate"] === "file" || obj["isolate"] === "test") {
    out["isolate"] = obj["isolate"];
  }
  if (typeof obj["failOnLeakedTimers"] === "boolean") {
    out["failOnLeakedTimers"] = obj["failOnLeakedTimers"];
  }
  if (typeof obj["watchdogMs"] === "number") {
    out["watchdogMs"] = validateWatchdogMs(obj["watchdogMs"]);
  }
  if (obj["net"] === "loopback" || obj["net"] === "strict" || obj["net"] === "inherit") {
    out["net"] = obj["net"];
  }
  if (typeof obj["noNamespaces"] === "boolean") {
    out["noNamespaces"] = obj["noNamespaces"];
  }
  if (Array.isArray(obj["extraExecArgv"])) {
    out["extraExecArgv"] = obj["extraExecArgv"].filter((a): a is string => typeof a === "string");
  }
  return out as TearJestRunnerOptions;
}

export function resolveSuiteSeed(opts: TearJestRunnerOptions): bigint {
  if (opts.seed !== undefined) {
    return validateSeedValue(opts.seed);
  }
  const envSeed = process.env["TEAR_DST_SEED"];
  if (envSeed !== undefined && envSeed.trim().length > 0) {
    return validateSeedValue(envSeed.trim());
  }
  return 1n;
}

export function resolveEpochNs(opts: TearJestRunnerOptions): bigint {
  if (opts.epochNs !== undefined) {
    return validateEpochNs(opts.epochNs);
  }
  if (opts.epochMs !== undefined) {
    return BigInt(validateEpochMs(opts.epochMs)) * 1_000_000n;
  }
  const envEpoch = process.env["TEAR_DST_EPOCH_NS"];
  if (envEpoch !== undefined && envEpoch.trim().length > 0) {
    return validateEpochNs(envEpoch.trim());
  }
  return TEAR_DEFAULT_EPOCH_NS;
}

export function resolveWatchdogMs(opts: TearJestRunnerOptions): number {
  if (opts.watchdogMs !== undefined) return validateWatchdogMs(opts.watchdogMs);
  const envMs = process.env["TEAR_DST_WATCHDOG_MS"];
  if (envMs !== undefined && envMs.trim().length > 0) {
    const parsed = Number(envMs);
    if (Number.isFinite(parsed) && parsed > 0) return parsed;
  }
  return 60_000;
}

export function resolveIsolateMode(opts: TearJestRunnerOptions): TearJestIsolateMode {
  if (opts.isolate === "file" || opts.isolate === "test") return opts.isolate;
  const envMode = process.env["TEAR_DST_ISOLATE"];
  if (envMode === "file" || envMode === "test") return envMode;
  return "file";
}

export function resolveFailOnLeakedTimers(opts: TearJestRunnerOptions): boolean {
  if (opts.failOnLeakedTimers !== undefined) return opts.failOnLeakedTimers;
  const envVal = process.env["TEAR_DST_FAIL_ON_LEAKED_TIMERS"];
  return envVal === "1" || envVal === "true";
}
