import { gen, property } from "../../../src/index.ts";
import { propTest } from "../../../src/adapters/node/index.ts";

propTest(
  "-1 is handled",
  { seed: 1n, maxRuns: 1, failureDir: "none" },
  property(gen.constant(1), () => {
    throw new Error("node leading dash fixture failure");
  }),
);
