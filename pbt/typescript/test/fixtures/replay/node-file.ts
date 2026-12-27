import { gen, property } from "../../../src/index.ts";
import { propTest } from "../../../src/adapters/node/index.ts";

propTest(
  "stays small",
  { seed: 1n, maxRuns: 1, failureDir: "none" },
  property(gen.constant(1), () => {
    throw new Error("node replay fixture failure");
  }),
);
