import { expect } from "@jest/globals";
import { gen, property } from "../../../src/index.ts";
import { propTest } from "../../../src/adapters/jest/index.ts";

propTest(
  "round-trips",
  { seed: 1n, maxRuns: 1, failureDir: "none" },
  property(gen.constant(1), () => {
    expect(1).toBe(2);
  }),
);
