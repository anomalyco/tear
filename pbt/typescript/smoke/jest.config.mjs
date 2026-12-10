import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const smokeDir = dirname(fileURLToPath(import.meta.url));
const pkgRoot = resolve(smokeDir, "..");

export default {
  rootDir: pkgRoot,
  testEnvironment: "node",
  testMatch: ["<rootDir>/smoke/jest.smoke.ts"],
  extensionsToTreatAsEsm: [".ts"],
  transform: {
    "^.+\\.ts$": resolve(smokeDir, "jest-ts-transformer.mjs"),
  },
  moduleNameMapper: {
    "^@tear/pbt/vitest$": "<rootDir>/src/adapters/vitest/index.ts",
    "^@tear/pbt/jest$": "<rootDir>/src/adapters/jest/index.ts",
    "^@tear/pbt/bun$": "<rootDir>/src/adapters/bun/index.ts",
    "^@tear/pbt$": "<rootDir>/src/index.ts",
  },
};
