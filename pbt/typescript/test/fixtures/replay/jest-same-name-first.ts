import { gen, property } from "../../../src/index.ts";
import { propTest } from "../../../src/adapters/jest/index.ts";

propTest(
  "same name",
  { seed: 1n, failureDir: "none" },
  property(gen.int({ min: 0, max: 1000 }), (n) => {
    if (n > 500) throw new Error("jest first file fixture failure");
  }),
);
