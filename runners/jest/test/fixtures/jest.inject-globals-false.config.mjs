import { createJestDstPreset } from "@tear/jest-runner";

export default createJestDstPreset({}, {
  injectGlobals: false,
  testMatch: ["<rootDir>/inject-globals-false.dst.test.mjs"],
  transform: {},
});
