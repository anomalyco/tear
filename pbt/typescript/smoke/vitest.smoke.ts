import { expect } from "vitest";
import { gen, property } from "@tear/pbt";
import { propTest } from "@tear/pbt/vitest";

propTest(
  "vitest adapter runs a real plain property with examples, collect, and target",
  { seed: 2026n, maxRuns: 25, targetSteps: 10, failureDir: "none" },
  property(gen.array(gen.int({ min: -50, max: 50 }), { maxLength: 12 }), (xs, cx) => {
    const sorted = xs.slice().sort((a, b) => a - b);
    expect(sorted.length).toBe(xs.length);
    for (let i = 1; i < sorted.length; i++) {
      expect(sorted[i]! >= sorted[i - 1]!).toBe(true);
    }
    cx.collect(xs.length === 0 ? "empty" : "non-empty");
    cx.target(xs.length, "len");
  }).example([[3, -1, 2]]),
);

propTest(
  "vitest adapter runs an async property that awaits between draws",
  { seed: 42n, maxRuns: 15, failureDir: "none" },
  property(gen.string({ maxLength: 8 }), async (text, cx) => {
    const echoed = await new Promise<string>((resolve) => setTimeout(() => resolve(text), 0));
    expect(echoed).toBe(text);
    cx.collect(text.length === 0 ? "empty" : "non-empty");
  }),
);
