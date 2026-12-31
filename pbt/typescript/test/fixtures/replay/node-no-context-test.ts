import { test } from "node:test";
import { gen, property } from "../../../src/index.ts";
import { createNodePropTest } from "../../../src/adapters/node/index.ts";

// Hides node:test's context, which has the file. Node finds this file by its `-test` suffix.
const propTest = createNodePropTest((name: string, fn: unknown) =>
  test(name, () => (fn as () => Promise<void>)()),
);

propTest(
  "hides its file",
  { seed: 1n, maxRuns: 1, failureDir: "none" },
  property(gen.constant(1), () => {
    throw new Error("node no context fixture failure");
  }),
);
