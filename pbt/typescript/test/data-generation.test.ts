import { describe, expect, test } from "bun:test";
import { ChoiceRng as SplitMix64 } from "../src/core/prng.ts";
import { ChoiceSource } from "../src/engine/source.ts";
import { MAX_TAPE_ATOMS } from "../src/engine/tape.ts";
import { gen } from "../src/gen/combinators.ts";
import { Gen } from "../src/gen/gen-core.ts";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { HealthCheckError, PropertyFailureError } from "../src/engine/report.ts";
import { collect, target } from "../src/engine/context.ts";
import { property } from "../src/property.ts";
import { SampleError, regenerate, sample } from "../src/sample.ts";

const ENV = { PBT_FAILURE_DIR: "none" };

const EDGES = new Set([0, 1, 127, 255, 32767, 65535, 1_000_000]);

function edgeHits(g: Gen<number>, seeds: number): number {
  let hits = 0;
  for (let s = 0; s < seeds; s++) {
    if (EDGES.has(g.draw(ChoiceSource.forExploration(new SplitMix64(BigInt(s)))))) hits++;
  }
  return hits;
}

describe("per-generator edge bias (§4.7 edges)", () => {
  const count = gen.int(0, 1_000_000);

  test("edges are on by default and edges(false) removes them", () => {
    expect(edgeHits(count, 400)).toBeGreaterThan(20);
    expect(edgeHits(count.edges(false), 400)).toBe(0);
    expect(edgeHits(gen.edges(count, false), 400)).toBe(0);
  });

  test("the innermost edges wins and the outer setting is restored", () => {
    const pair = gen.tuple(count.edges(true), count).edges(false);
    let inner = 0;
    let outer = 0;
    for (let s = 0; s < 400; s++) {
      const [a, b] = pair.draw(ChoiceSource.forExploration(new SplitMix64(BigInt(s))));
      if (EDGES.has(a)) inner++;
      if (EDGES.has(b)) outer++;
    }
    expect(inner).toBeGreaterThan(20);
    expect(outer).toBe(0);
  });
});

describe("sample and regenerate (§5.5)", () => {
  const tool = gen.oneOf(
    gen.record({ tool: gen.constant("read"), n: gen.int(0, 3) }).label("tool:read"),
    gen.record({ tool: gen.constant("shell"), cmd: gen.string({ maxLength: 4 }) }).label("tool:shell"),
  );

  test("is deterministic and takes a number or a bigint seed", () => {
    const a = sample(tool, { seed: 42, count: 20 });
    const b = sample(tool, { seed: 42n, count: 20 });
    expect(a.length).toBe(20);
    expect(b).toEqual(a);
    expect(sample(tool, { seed: 43, count: 20 })).not.toEqual(a);
  });

  test("draws the same values as the property's Phase 3 with the same seed", () => {
    const seen: unknown[] = [];
    property(tool, (v) => {
      seen.push(v);
    }).check({ seed: 7, maxRuns: 30, env: ENV });
    const drawn: unknown[] = sample(tool, { seed: 7, count: 30 }).map((s) => s.value);
    expect(drawn).toEqual(seen);
  });

  test("every token regenerates its value; another generator's tokens are refused", () => {
    for (const s of sample(tool, { seed: 1, count: 25 })) {
      expect(regenerate(tool, s.token)).toEqual(s.value);
      expect(s.labels.length).toBe(1);
      expect(s.labels[0]).toBe(s.value.tool === "read" ? "tool:read" : "tool:shell");
    }
    const bad = sample(gen.array(gen.int(0, 1000), { minLength: 3 }), { seed: 1, count: 1 })[0]!;
    expect(() => regenerate(tool, bad.token)).toThrow(SampleError);
  });

  test("skips values a filter rejects, and gives up when nothing passes", () => {
    const even = gen.int(0, 100).filter((n) => n % 2 === 0, 1);
    const drawn = sample(even, { seed: 5, count: 10 });
    expect(drawn.every((s) => s.value % 2 === 0)).toBe(true);
    expect(() => sample(gen.int(0, 100).filter(() => false, 1), { seed: 5, count: 3 })).toThrow(SampleError);
  });

  test("a draw past MAX_TAPE_ATOMS is a SampleError in sample and regenerate", () => {
    // Same as Rust's SampleError::DataTooLarge: one value may not exceed the tape's atom limit.
    const runaway = new Gen<number>((src) => {
      for (let i = 0; i <= MAX_TAPE_ATOMS; i++) src.drawAtom(2n, 0n);
      return 0;
    });
    expect(() => sample(runaway, { seed: 1, count: 1 })).toThrow(SampleError);
    const token = sample(gen.constant(0), { seed: 1, count: 1 })[0]!.token;
    expect(() => regenerate(runaway, token)).toThrow(SampleError);
  });

  test("a draw past MAX_TAPE_SPANS is a SampleError in sample and a DataTooLarge health check in a property", () => {
    // Each element draws one atom and two spans (Elem plus tuple Custom), so 40000
    // elements stay under the atom cap while crossing the span cap.
    const overSpan = gen.array(gen.tuple(gen.constant(0), gen.constant(0)), {
      minLength: 40000,
      maxLength: 40000,
    });
    expect(() => sample(overSpan, { seed: 1, count: 1 })).toThrow(SampleError);
    let code: string | undefined;
    try {
      property(overSpan, () => {}).check({ seed: 1, maxRuns: 1, env: ENV });
    } catch (err) {
      code = err instanceof HealthCheckError ? err.code : undefined;
    }
    expect(code).toBe("DataTooLarge");
    const atCap = gen.array(gen.tuple(gen.constant(0), gen.constant(0)), {
      minLength: 32767,
      maxLength: 32767,
    });
    expect(sample(atCap, { seed: 1, count: 1 })[0]!.value.length).toBe(32767);
  });

  test("a zero-atom filter that crosses the span cap is DataTooLarge, not a filter rejection", () => {
    // constant(0) draws no atoms, so only the span cap stops the retry loop: Arg + one Alt per
    // attempt. Overflow must win over the FilterRejected an exhausted loop would report.
    const never = gen.constant(0).filter(() => false, 70_000);
    expect(() => sample(never, { seed: 1, count: 1 })).toThrow(SampleError);
    let code: string | undefined;
    try {
      property(never, () => {}).check({ seed: 1, maxRuns: 1, env: ENV });
    } catch (err) {
      code = err instanceof HealthCheckError ? err.code : undefined;
    }
    expect(code).toBe("DataTooLarge");
  });
});

describe("check() and run() return a report (§12.4)", () => {
  const n = gen.int(0, 100).label("n");

  test("a passing run reports runs, statistics with labels, and best targets", () => {
    const report = property(gen.oneOf(n, gen.constant(-1).label("neg")), (v) => {
      collect(v % 2 === 0 ? "even" : "odd", "parity");
      target(v, "big");
    }).check({ seed: 3, maxRuns: 50, env: ENV });
    expect(report.status).toBe("passed");
    expect(report.failure).toBeNull();
    expect(report.seed).toBe(3n);
    expect(report.runs).toBe(50);
    expect(report.rejected).toBe(0);
    const events = report.statistics.filter((s) => s.category === "events");
    expect(events.map((s) => s.tag).sort()).toEqual(["n", "neg"]);
    expect(events.reduce((a, s) => a + s.runs, 0)).toBe(50);
    expect(report.statistics.filter((s) => s.category === "parity").reduce((a, s) => a + s.runs, 0)).toBe(50);
    expect(report.targets.length).toBe(1);
    expect(report.targets[0]!.label).toBe("big");
    expect(report.targets[0]!.score).toBeGreaterThanOrEqual(90);
  });

  test("a failure keeps throwing the printed report and carries the counterexample and token", () => {
    let caught: unknown;
    try {
      property(n, (v) => {
        if (v >= 10) throw new Error("planted: too big");
      }).check({ seed: 3, env: ENV });
    } catch (err) {
      caught = err;
    }
    expect(caught).toBeInstanceOf(PropertyFailureError);
    const err = caught as PropertyFailureError;
    expect(err.message).toContain(
      process.platform === "win32" ? "$env:PBT_REPLAY='" : "PBT_REPLAY=",
    );
    const report = err.propertyReport!;
    expect(report.status).toBe("failed");
    expect(report.failure!.verdict).toBe("AssertionFailed");
    expect(report.failure!.message).toContain("planted");
    expect(report.failure!.counterexample).toBe("10");
    expect(report.failure!.args).toEqual([10]);
    expect(regenerate(n, report.failure!.token!)).toBe(10);
  });

  test("an async property resolves to the report", async () => {
    const report = await property(n, async () => {}).check({ seed: 1, maxRuns: 5, env: ENV });
    expect(report.runs).toBe(5);
    expect((await property(n, () => {}).run({ seed: 1, maxRuns: 6, env: ENV })).runs).toBe(6);
  });
});

describe("coverage requirements (§8.4)", () => {
  // About 10% of values are "rare"; "common" is everything else.
  const kind = gen.frequency([
    [9, gen.int(0, 100).label("common")],
    [1, gen.int(0, 100).label("rare")],
  ]);

  test("met requirements pass without extra runs and are reported", () => {
    const report = property(kind, () => {})
      .cover("common", 50)
      .cover("rare", 1)
      .check({ seed: 11, maxRuns: 200, env: ENV });
    expect(report.status).toBe("passed");
    expect(report.runs).toBe(200);
    expect(report.coverage.map((c) => [c.label, c.minPercent, c.status])).toEqual([
      ["common", 50, "met"],
      ["rare", 1, "met"],
    ]);
    const rare = report.coverage[1]!;
    expect(rare.percent).toBeCloseTo((rare.runs / 200) * 100, 10);
    expect(report.neverHit).toEqual([]);
  });

  test("an uncertain requirement extends Phase 3 in batches of 100 until it is decided", () => {
    const report = property(kind, () => {}).cover("rare", 5).check({ seed: 11, maxRuns: 100, env: ENV });
    expect(report.coverage[0]!.status).toBe("met");
    expect(report.runs).toBeGreaterThan(100);
    expect(report.runs % 100).toBe(0);
  });

  test("a planted shortfall fails with InsufficientCoverage and keeps printing", () => {
    let caught: unknown;
    try {
      property(kind, () => {}).cover("rare", 30).check({ seed: 11, maxRuns: 100, env: ENV });
    } catch (err) {
      caught = err;
    }
    expect(caught).toBeInstanceOf(HealthCheckError);
    const err = caught as HealthCheckError;
    expect(err.message).toContain("InsufficientCoverage");
    expect(err.message).toContain("rare");
    const report = err.propertyReport!;
    expect(report.failure!.verdict).toBe("InsufficientCoverage");
    expect(report.coverage[0]!.status).toBe("insufficient");
  });

  test("a declared label that is never hit fails and is listed in neverHit", () => {
    let caught: unknown;
    try {
      property(kind, () => {}).cover("ghost", 0).check({ seed: 11, maxRuns: 20, env: ENV });
    } catch (err) {
      caught = err;
    }
    const report = (caught as HealthCheckError).propertyReport!;
    expect(report.status).toBe("failed");
    expect(report.neverHit).toEqual(["ghost"]);
    expect(report.coverage[0]!.status).toBe("undecided");
    expect(report.runs).toBe(20 * 100);
    expect((caught as HealthCheckError).message).toContain("never hit");
  });

  test("requirements outside [0, 100] are usage errors", () => {
    expect(() => property(kind, () => {}).cover("rare", 101)).toThrow(RangeError);
    expect(() => property(kind, () => {}).cover("rare", Number.NaN)).toThrow(RangeError);
  });
});

describe("set and map drop the labels of rejected duplicates (§4.6, §4.7 label)", () => {
  // Every key collides, so each entry after the first is a rejected duplicate.
  const collidingMap = gen.map(
    gen.constant(true),
    gen.oneOf(gen.constant(0).label("zero"), gen.constant(1).label("one")),
    { minLength: 0, maxLength: 8 },
  );
  // Every element is equal; the branch that drew it names it.
  const collidingSet = gen.set(gen.oneOf(gen.constant(0).label("a"), gen.constant(0).label("b")), {
    minLength: 0,
    maxLength: 8,
  });

  test("sample() labels only the entries that survive", () => {
    let nonempty = 0;
    for (const s of sample(collidingMap, { seed: 3, count: 200 })) {
      expect(s.labels).toEqual([...s.value.values()].map((v) => (v === 0 ? "zero" : "one")));
    }
    for (const s of sample(collidingSet, { seed: 3, count: 200 })) {
      expect(s.labels.length).toBeLessThanOrEqual(s.value.size);
      if (s.value.size > 0) nonempty++;
    }
    expect(nonempty).toBeGreaterThan(0);
  });

  test("cover() counts only the entries that survive", () => {
    let ones = 0;
    const mapReport = property(collidingMap, (m) => {
      if ([...m.values()].includes(1)) ones++;
    })
      .cover("one", 0)
      .check({ seed: 11, maxRuns: 300, env: ENV });
    expect(mapReport.coverage[0]!.runs).toBe(ones);

    let nonempty = 0;
    const setReport = property(collidingSet, (s) => {
      if (s.size > 0) nonempty++;
    })
      .cover("a", 0)
      .cover("b", 0)
      .check({ seed: 11, maxRuns: 300, env: ENV });
    expect(setReport.coverage[0]!.runs + setReport.coverage[1]!.runs).toBe(nonempty);
  });
});
