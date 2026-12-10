import { createJestDstPreset } from "@tear/jest-runner";

export default {
  projects: [
    {
      displayName: "unit",
      testEnvironment: "node",
      testMatch: ["<rootDir>/test/unit.test.mjs"],
      transform: {},
    },
    {
      displayName: "dst",
      ...createJestDstPreset(),
      testMatch: ["<rootDir>/test/*.dst.test.mjs"],
      transform: {},
    },
  ],
};
