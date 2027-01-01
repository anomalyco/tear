import { describe, expect } from "vitest";
import { PropertyFailureError, decodeToken, gen, property } from "@tear/pbt";
import { createVitestPropTest, propTest } from "@tear/pbt/vitest";

const globalsAtLoad = {
  test: (globalThis as Record<string, unknown>).test,
  it: (globalThis as Record<string, unknown>).it,
  expect: (globalThis as Record<string, unknown>).expect,
};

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

describe("vitest adapter without globals", () => {
  propTest(
    "resolves Vitest's ESM test and expect without globals: true",
    { seed: 7n, maxRuns: 1, failureDir: "none" },
    property(gen.constant(1), async () => {
      // Confirm globals: true is off before and during execution so registration and test-file
      // state both come from the ESM import.
      expect(globalsAtLoad.test).toBeUndefined();
      expect(globalsAtLoad.it).toBeUndefined();
      expect(globalsAtLoad.expect).toBeUndefined();
      expect((globalThis as Record<string, unknown>).test).toBeUndefined();
      expect((globalThis as Record<string, unknown>).it).toBeUndefined();
      expect((globalThis as Record<string, unknown>).expect).toBeUndefined();

      let run: (() => Promise<void>) | undefined;
      const host = Object.assign(
        (_name: string, fn: () => Promise<void>) => {
          run = fn;
        },
        { skip: () => {}, only: () => {}, todo: () => {} },
      );
      createVitestPropTest(host)(
        "inner",
        { seed: 1n, maxRuns: 1, failureDir: "none" },
        property(gen.constant(1), () => {
          throw new Error("expected probe failure");
        }),
      );
      let caught: unknown;
      try {
        await run!();
      } catch (err) {
        caught = err;
      }
      expect(caught).toBeInstanceOf(PropertyFailureError);
      const fail = caught as PropertyFailureError;
      expect(fail.details.testCommand).toContain("smoke/vitest.smoke.ts");
      expect(decodeToken(fail.token!).identity?.file).toContain("smoke/vitest.smoke.ts");
    }),
  );
});
