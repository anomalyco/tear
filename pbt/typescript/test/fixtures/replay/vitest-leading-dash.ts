import { expect } from "vitest";
import { gen, property } from "../../../src/index.ts";
import { propTest } from "../../../src/adapters/vitest/index.ts";

propTest(
  "-1 is handled",
  { seed: 1n, maxRuns: 1, failureDir: "none" },
  property(gen.constant(1), () => {
    expect(1).toBe(2);
  }),
);
