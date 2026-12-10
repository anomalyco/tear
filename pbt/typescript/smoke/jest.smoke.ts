import { expect } from "@jest/globals";
import { gen, property } from "@tear/pbt";
import { propTest } from "@tear/pbt/jest";

propTest(
  "jest adapter runs a real plain property with examples, collect, and target",
  { seed: 2026n, maxRuns: 25, targetSteps: 10, failureDir: "none" },
  property(gen.tuple(gen.int({ min: -100, max: 100 }), gen.int({ min: -100, max: 100 })), ([a, b], cx) => {
    expect(a + b).toBe(b + a);
    cx.collect(a === b ? "equal" : "distinct");
    cx.target(Math.abs(a - b), "spread");
  }).example([[7, -7]]),
);

propTest(
  "jest adapter runs an async property that awaits between draws",
  { seed: 42n, maxRuns: 15, failureDir: "none" },
  property(gen.string({ maxLength: 8 }), async (text, cx) => {
    const echoed = await new Promise<string>((resolve) => setTimeout(() => resolve(text), 0));
    expect(echoed).toBe(text);
    cx.collect(text.length === 0 ? "empty" : "non-empty");
  }),
);
