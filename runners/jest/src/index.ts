import { fileURLToPath } from "node:url";
import {
  type ConfigureDstOptions,
  type DstHandle,
  type DstTestSession,
  type DstSystemSession,
  type OpenTestOptions,
  type OpenSystemOptions,
  type Schedule,
  type ServiceController,
  type ServiceReplySpec,
  type ServiceStepOptions,
  type ServiceWireFrame,
  type StepScheduleOptions,
  TEAR_DEFAULT_EPOCH_NS,
  dst,
  fnv1a64,
  openComponent,
  openTest,
  openSystem,
  virtualPidForFile,
} from "@tear/host/dst";
import { TearJestRunner } from "./runner.ts";
import {
  serializeRunnerOptions,
  type SerializedTearJestRunnerOptions,
  type TearJestIsolateMode,
  type TearJestRunnerOptions,
} from "./options.ts";

export {
  TEAR_DEFAULT_EPOCH_NS,
  TearJestRunner,
  dst,
  fnv1a64,
  openComponent,
  openTest,
  openSystem,
  virtualPidForFile,
};
export type {
  ConfigureDstOptions,
  DstHandle,
  DstTestSession,
  DstSystemSession,
  OpenTestOptions,
  OpenSystemOptions,
  Schedule,
  SerializedTearJestRunnerOptions,
  ServiceController,
  ServiceReplySpec,
  ServiceStepOptions,
  ServiceWireFrame,
  StepScheduleOptions,
  TearJestIsolateMode,
  TearJestRunnerOptions,
};

export interface JestDstPresetBaseConfig extends Record<string, unknown> {
  readonly setupFilesAfterEnv?: readonly string[];
  readonly moduleNameMapper?: Readonly<Record<string, string | readonly string[]>>;
  readonly globals?: Readonly<Record<string, unknown>>;
  readonly testEnvironmentOptions?: Readonly<Record<string, unknown>>;
}

export interface JestDstPresetConfig extends Record<string, unknown> {
  readonly runner: string;
  readonly testEnvironment: string;
  readonly setupFilesAfterEnv: string[];
  readonly moduleNameMapper: Record<string, string | readonly string[]>;
  readonly testEnvironmentOptions: Record<string, unknown> & {
    readonly __tearDstOptions: SerializedTearJestRunnerOptions;
  };
  readonly globals?: Record<string, unknown>;
}

const MODULE_EXT = import.meta.url.endsWith(".ts") ? ".ts" : ".js";
const RUNNER_PATH = fileURLToPath(new URL(`./runner${MODULE_EXT}`, import.meta.url));
const ENVIRONMENT_PATH = fileURLToPath(new URL(`./environment${MODULE_EXT}`, import.meta.url));
const SETUP_PATH = fileURLToPath(new URL(`./setup${MODULE_EXT}`, import.meta.url));
const DST_BRIDGE_PATH = fileURLToPath(new URL("./dst-bridge.cjs", import.meta.url));

/**
 * Returns a drop-in Jest project preset that wires `TearJestRunner`,
 * `TearJestEnvironment`, `setup.ts`, and the `@tear/jest-runner` VM bridge.
 *
 * Options are stored in `testEnvironmentOptions.__tearDstOptions` so user
 * `globals` are never overwritten; pass optional `baseConfig` to safely merge
 * `setupFilesAfterEnv`, `moduleNameMapper`, `globals`, and `testEnvironmentOptions`.
 */
export function createJestDstPreset(
  opts: TearJestRunnerOptions = {},
  baseConfig: JestDstPresetBaseConfig = {},
): JestDstPresetConfig {
  const existingSetup = Array.isArray(baseConfig.setupFilesAfterEnv)
    ? [...baseConfig.setupFilesAfterEnv]
    : [];
  const setupFilesAfterEnv = existingSetup.includes(SETUP_PATH)
    ? existingSetup
    : [SETUP_PATH, ...existingSetup];

  const moduleNameMapper: Record<string, string | readonly string[]> = {
    "^@anomaly/tear/jest$": DST_BRIDGE_PATH,
    "^@anomaly/tear/dst$": DST_BRIDGE_PATH,
    "^@tear/jest-runner$": DST_BRIDGE_PATH,
    "^@tear/host/dst$": DST_BRIDGE_PATH,
    ...(baseConfig.moduleNameMapper ?? {}),
  };

  const testEnvironmentOptions = {
    ...(baseConfig.testEnvironmentOptions ?? {}),
    __tearDstOptions: serializeRunnerOptions(opts),
  };

  return {
    ...baseConfig,
    runner: RUNNER_PATH,
    testEnvironment: ENVIRONMENT_PATH,
    setupFilesAfterEnv,
    moduleNameMapper,
    testEnvironmentOptions,
    ...(baseConfig.globals !== undefined ? { globals: { ...baseConfig.globals } } : {}),
  };
}

export default TearJestRunner;
