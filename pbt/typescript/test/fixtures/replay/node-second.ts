import { gen, property } from "../../../src/index.ts";
import { propTest } from "../../../src/adapters/node/index.ts";

propTest(
  "second file fails",
  { seed: 1n, maxRuns: 1, failureDir: "none" },
  property(gen.constant(2), () => {
    throw new Error("node second file fixture failure");
  }),
);
