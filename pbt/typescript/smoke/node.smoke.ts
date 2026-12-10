import { test } from "node:test";
import assert from "node:assert/strict";
import { gen, property } from "@tear/pbt";
import { propTest } from "@tear/pbt/node";

test("node:test runs alongside the adapter", () => {
  assert.equal(1 + 1, 2);
});

propTest(
  "node adapter runs a real plain property with examples, collect, and target",
  { seed: 2026n, maxRuns: 25, targetSteps: 10, failureDir: "none" },
  property(gen.tuple(gen.int({ min: -100, max: 100 }), gen.int({ min: -100, max: 100 })), ([a, b], cx) => {
    assert.equal(a + b, b + a);
    cx.collect(a === b ? "equal" : "distinct");
    cx.target(Math.abs(a - b), "spread");
  }).example([[7, -7]]),
);

propTest(
  "node adapter runs an async property with a per-test timeout",
  { seed: 42n, maxRuns: 15, failureDir: "none", timeout: 10_000 },
  property(gen.string({ maxLength: 8 }), async (text, cx) => {
    const echoed = await new Promise<string>((resolve) => setTimeout(() => resolve(text), 0));
    assert.equal(echoed, text);
    cx.collect(text.length === 0 ? "empty" : "non-empty");
  }),
);
