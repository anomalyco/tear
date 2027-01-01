import { describe, expect, test } from "bun:test";
import { assume, collect, target } from "../src/engine/context.ts";
import { HealthCheckError, PropertyFailureError } from "../src/engine/report.ts";
import { gen } from "../src/gen/combinators.ts";
import { property } from "../src/property.ts";

describe("Shrinker & 5-phase execution loop", () => {
  test("shrinks coupled pair and redistributes integer mass cleanly", () => {
    let caught: PropertyFailureError | null = null;
    try {
      property(
        gen.int({ min: 0, max: 1000 }),
        gen.int({ min: 0, max: 1000 }),
        (a, b) => {
          if (a + b >= 1000) {
            throw new Error("sum reached 1000");
          }
        },
      ).check({ seed: 7n, failureDir: "none" });
    } catch (err) {
      caught = err as PropertyFailureError;
    }
    expect(caught).toBeInstanceOf(PropertyFailureError);
    expect(caught!.minimalArgs).toEqual([0, 1000]);
    expect(caught!.token?.startsWith("tpbt2_")).toBe(true);
  });

  test("deletes elements from a full array followed by more fields (§6.2 Pass 3, D19)", () => {
    // The array is full (maxLength 3), so it drew no terminating coin; deleting an item must
    // not let the next field's atom be read as a continuation coin.
    const item = gen.record({
      kind: gen.int({ min: 0, max: 9 }),
      xs: gen.array(gen.int({ min: 0, max: 20 }), { maxLength: 3 }),
    });
    const input = gen.record({ items: gen.array(item, { maxLength: 3 }), n: gen.int({ min: 0, max: 20 }) });
    const sum = (v: { items: { kind: number; xs: number[] }[]; n: number }) =>
      v.n + v.items.reduce((s, it) => s + it.kind + it.xs.reduce((a, b) => a + b, 0), 0);
    for (let seed = 1n; seed <= 15n; seed++) {
      let caught: PropertyFailureError | null = null;
      try {
        property(input, (v) => {
          if (sum(v) >= 30) throw new Error("sum reached 30");
        }).check({ seed, failureDir: "none" });
      } catch (err) {
        caught = err as PropertyFailureError;
      }
      expect(caught).toBeInstanceOf(PropertyFailureError);
      expect(caught!.minimalArgs).toEqual([{ items: [{ kind: 0, xs: [10] }], n: 20 }]);
    }
  });

  test("harvests and shrinks secondary bugs discovered during shrinking", () => {
    let caught: PropertyFailureError | null = null;
    try {
      property(gen.int({ min: -100, max: 100 }), (n, cx) => {
        if (n <= -50) cx.fail("neg bug", { property: "P_NEG", operator: "neg" });
        if (n >= 10) cx.fail("pos bug", { property: "P_POS", operator: "pos" });
      }).check({ seed: 4n, failureDir: "none" });
    } catch (err) {
      caught = err as PropertyFailureError;
    }
    expect(caught).toBeInstanceOf(PropertyFailureError);
    expect(caught!.minimalArgs).toEqual([-50]);
    expect(caught!.details.secondaryFailures?.length).toBe(1);
    expect(caught!.details.secondaryFailures![0]!.minimalArgs).toEqual([10]);
  });

  test("guided target() hill-climbs narrow needle not hit in random phase", () => {
    let caught: PropertyFailureError | null = null;
    try {
      property(gen.int({ min: 0, max: 500 }), (x) => {
        target(-Math.abs(x - 333), "distance-to-333");
        expect(x).not.toBe(333);
      }).check({
        seed: 12n,
        maxRuns: 20,
        targetSteps: 120,
        failureDir: "none",
      });
    } catch (err) {
      caught = err as PropertyFailureError;
    }
    expect(caught).toBeInstanceOf(PropertyFailureError);
    expect(caught!.minimalArgs).toEqual([333]);
  });

  test("enforces FilterTooMuch, UnexpectedPass and FlakyFailure health checks", () => {
    // FilterTooMuch on 50 consecutive rejections
    expect(() => {
      property(gen.int({ min: 0, max: 100 }), () => {
        assume(false);
      }).check({ seed: 1n, failureDir: "none" });
    }).toThrow(HealthCheckError);

    // UnexpectedPass when xfailExample passes
    let unexpected: HealthCheckError | null = null;
    try {
      property(gen.int({ min: 0, max: 10 }), (n) => {
        expect(n).toBeGreaterThanOrEqual(0);
      })
        .xfailExample([5])
        .check({ seed: 1n, failureDir: "none" });
    } catch (err) {
      unexpected = err as HealthCheckError;
    }
    expect(unexpected).toBeInstanceOf(HealthCheckError);
    expect(unexpected!.code).toBe("UnexpectedPass");

    // FlakyFailure when failure disappears on confirmation replay (non-suppressible!)
    let calls = 0;
    let flaky: HealthCheckError | null = null;
    try {
      property(gen.int({ min: 0, max: 50 }), () => {
        calls += 1;
        if (calls === 3) {
          throw new Error("transient one-off flake");
        }
      }).check({ seed: 9n, failureDir: "none" });
    } catch (err) {
      flaky = err as HealthCheckError;
    }
    expect(flaky).toBeInstanceOf(HealthCheckError);
    expect(flaky!.code).toBe("FlakyFailure");
    expect(flaky!.message).toContain(
      process.platform === "win32" ? "$env:PBT_REPLAY='tpbt2_" : "PBT_REPLAY=tpbt2_",
    );
  });

  test("formats collect() statistics table in canonical §8.3 order", () => {
    const printed: string[] = [];
    const log = console.log;
    console.log = (...args: unknown[]) => printed.push(args.join(" "));
    let report;
    try {
      report = property(gen.int({ min: 0, max: 99 }), (n) => {
        if (n % 25 === 3) {
          // Rejected trials keep nothing they collected.
          collect("discarded-tag");
          assume(false);
        }
        collect(n % 5 === 0 ? "exact" : "extended");
      }).check({ testId: "sql-prefix-bound", seed: 5n, maxRuns: 100, failureDir: "none", showStats: true });
    } finally {
      console.log = log;
    }
    const exact = report.statistics.find((s) => s.tag === "exact")!.runs;
    const extended = report.statistics.find((s) => s.tag === "extended")!.runs;
    expect(exact + extended).toBe(100);
    expect(printed.length).toBe(1);
    const table = printed[0]!;
    const pct = (k: number): string => ((k / 100) * 100).toFixed(1).padStart(5);
    expect(table).toBe(
      'Statistics for "sql-prefix-bound" (100 valid runs, ' + String(report.rejected) + " rejected):\n" +
        "  [events]\n" +
        "    extended : " + pct(extended) + "% (" + String(extended) + "/100 runs, " + String(extended) + " hits)\n" +
        "    exact    : " + pct(exact) + "% (" + String(exact) + "/100 runs, " + String(exact) + " hits)",
    );
    expect(report.rejected).toBeGreaterThan(0);
    expect(table).not.toContain("discarded-tag");
  });
});
