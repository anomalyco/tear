import { createJestDstPreset } from "@tear/jest-runner";

export default {
  ...createJestDstPreset(),
  testMatch: ["<rootDir>/*.dst.test.mjs"],
  transform: {},
};
