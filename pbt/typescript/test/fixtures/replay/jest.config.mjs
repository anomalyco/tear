import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
const root = resolve(here, "../../..");

export default {
  rootDir: here,
  testEnvironment: "node",
  testMatch: ["<rootDir>/jest-node-options.ts"],
  testSequencer: resolve(here, "path-order-sequencer.mjs"),
  extensionsToTreatAsEsm: [".ts"],
  transform: {
    "^.+\\.ts$": resolve(root, "smoke/jest-ts-transformer.mjs"),
  },
};
