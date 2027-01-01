import { gen, property } from "../../../src/index.ts";
import { propTest } from "../../../src/adapters/node/index.ts";
import { recordRun } from "./record-run.ts";

propTest(
  "same name",
  { seed: 1n, failureDir: "none" },
  property(gen.int({ min: 0, max: 1000 }), (n) => {
    recordRun("node-same-name-second.ts");
    if (n > 500) throw new Error("node second file fixture failure");
  }),
);
