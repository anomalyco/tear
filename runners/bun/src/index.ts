import { fileURLToPath } from "node:url";

export { isDstModuleSpecifier, shouldIsolateInTear } from "./detect.ts";
export {
  type JUnitCaseStatus,
  type JUnitParseResult,
  type JUnitTestCase,
  decodeXmlEntities,
  parseJUnitXml,
} from "./junit.ts";
export {
  type ConfigureDstOptions,
  type DstHandle,
  type DstTestSession,
  type DstStandin,
  type DstSystemSession,
  type OpenTestOptions,
  type OpenSystemOptions,
  type Schedule,
  TEAR_DEFAULT_EPOCH_NS,
  dst,
  openComponent,
  openTest,
  openSystem,
} from "@tear/host/dst";

/** Absolute path to `@tear/bun-runner/preload` for programmatic `bun test --preload` usage. */
const MODULE_EXT = import.meta.url.endsWith(".ts") ? ".ts" : ".js";
export const TEAR_BUN_PRELOAD: string = fileURLToPath(new URL(`./preload${MODULE_EXT}`, import.meta.url));
