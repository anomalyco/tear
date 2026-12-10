import { test } from "bun:test";
import { gen, property } from "../src/index.ts";
import { createBunPropTest } from "../src/adapters/bun/index.ts";

// A whole property marked as an expected failure: bun's test.failing passes while the property
// fails, and would fail the moment the planted bug were fixed.
createBunPropTest(test.failing)(
  "known bug: sums past 100 are rejected",
  { failureDir: "none", maxShrinkTrials: 50 },
  property(gen.int({ min: 0, max: 100 }), gen.int({ min: 0, max: 100 }), (a, b) => {
    if (a + b > 100) throw new Error("planted bug");
  }),
);
