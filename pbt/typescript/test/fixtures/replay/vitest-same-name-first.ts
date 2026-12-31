import { gen, property } from "../../../src/index.ts";
import { propTest } from "../../../src/adapters/vitest/index.ts";
import { recordRun } from "./record-run.ts";

propTest(
  "same name",
  { seed: 1n, failureDir: "none" },
  property(gen.int({ min: 0, max: 1000 }), () => recordRun("vitest-same-name-first.ts")),
);
