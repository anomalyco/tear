import { describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  ChoiceAtom,
  FailureFile,
  Gen,
  type SpanKind,
  HealthCheckError,
  PlainTape,
  PropertyFailureError,
  UsageError,
  assume,
  collect,
  decodeToken,
  encodeToken,
  gen,
  property,
  regenerate,
  registerProfile,
  target,
} from "../src/index.ts";
import { CoreRun, type TrialReport } from "../src/core/run.ts";

/** Behaviour the shared core loop settles for TypeScript (docs/architecture/pbt-bindings.md). */

const ENV = { PBT_FAILURE_DIR: "none" };

function caught(run: () => unknown): unknown {
  try {
    run();
  } catch (err) {
    return err;
  }
  throw new Error("expected the run to throw");
}

function busyWait(ms: number): void {
  const until = performance.now() + ms;
  while (performance.now() < until) {
    // spin
  }
}

function quietly<T>(run: () => T): T {
  const warn = console.warn;
  console.warn = () => {};
  try {
    return run();
  } finally {
    console.warn = warn;
  }
}

describe("replaying a token (PBT_REPLAY)", () => {
  test("a tape the generator no longer accepts fails instead of passing silently", () => {
    const fives = new PlainTape(Array.from({ length: 16 }, () => new ChoiceAtom(5n, 10n, 0n)));
    const err = caught(() =>
      property(gen.int({ min: 0, max: 9 }).filter((x) => x !== 5), () => {}).check({
        env: { ...ENV, PBT_REPLAY: encodeToken(3n, fives) },
      }),
    );
    expect(err).toBeInstanceOf(UsageError);
    expect((err as Error).message).toContain("replay tape aborted during generation");
  });

  test("a failing replay re-encodes the choices it used with the property's identity", () => {
    const token = encodeToken(3n, new PlainTape([new ChoiceAtom(7n, 101n, 0n)]));
    const err = caught(() =>
      property(gen.int({ min: 0, max: 100 }), () => {
        throw new Error("always");
      }).check({ env: { ...ENV, PBT_REPLAY: token } }),
    ) as PropertyFailureError;
    expect(err).toBeInstanceOf(PropertyFailureError);
    expect(err.token).not.toBe(token);
    expect(decodeToken(err.token!).tape.atoms.map((a) => a.value)).toEqual([7n]);
    expect(err.minimalArgs).toEqual([7]);
  });

  test("a passing replay counts gen.label labels, as exploration does", () => {
    const token = encodeToken(3n, new PlainTape([new ChoiceAtom(7n, 101n, 0n)]));
    const report = property(gen.int({ min: 0, max: 100 }).label("drawn"), () => {}).check({
      env: { ...ENV, PBT_REPLAY: token },
    });
    expect(report.statistics).toEqual([{ category: "events", tag: "drawn", runs: 1, hits: 1 }]);
  });

  test("a collected tag keeps a leading byte order mark", () => {
    const prop = property(gen.constant(1), (_v, cx) => cx.collect("\uFEFFtag"));
    const report = prop.check({ seed: 1n, maxRuns: 1, failureDir: "none", env: {} });
    expect(report.statistics.map((s) => s.tag)).toEqual(["\uFEFFtag"]);
  });

  test("a passing replay keeps its statistics", () => {
    const token = encodeToken(3n, new PlainTape([new ChoiceAtom(7n, 101n, 0n)]));
    const report = property(gen.int({ min: 0, max: 100 }), (x) => {
      collect(x === 7 ? "seven" : "other");
    }).check({ env: { ...ENV, PBT_REPLAY: token } });
    expect(report.runs).toBe(1);
    expect(report.statistics).toEqual([{ category: "events", tag: "seven", runs: 1, hits: 1 }]);
  });
});

describe("health checks", () => {
  test("DataTooLarge reports the run's seed, which reproduces it", () => {
    const huge = new Gen<number>((src) => {
      for (let i = 0; i < 70_000; i++) src.drawAtom(2n);
      return 0;
    });
    const err = caught(() => property(huge, () => {}).check({ seed: 5n, env: ENV })) as HealthCheckError;
    expect(err).toBeInstanceOf(HealthCheckError);
    expect(err.code).toBe("DataTooLarge");
    expect(err.details.seed).toBe(5n);
  });

  test("the rejection guard looks after every attempt, passing ones too", () => {
    // 8 passes, 91 rejections, then passes from attempt 100: 91 of 100 rejected.
    let calls = 0;
    const err = caught(() =>
      property(gen.int({ min: 0, max: 9 }), () => {
        calls += 1;
        if (calls > 8 && calls < 100) assume(false);
      }).check({ seed: 1n, maxRuns: 100, env: ENV }),
    ) as HealthCheckError;
    expect(err).toBeInstanceOf(HealthCheckError);
    expect(err.code).toBe("FilterTooMuch");
    expect(calls).toBe(100);
  });

  test("slow rejected trials count toward TooSlow", () => {
    let calls = 0;
    const err = quietly(() =>
      caught(() =>
        property(gen.int({ min: 0, max: 9 }), () => {
          calls += 1;
          if (calls <= 3) {
            busyWait(25);
            assume(false);
          }
        }).check({ seed: 1n, slowCaseMs: 5, env: ENV }),
      ),
    ) as HealthCheckError;
    expect(err).toBeInstanceOf(HealthCheckError);
    expect(err.code).toBe("TooSlow");
  });

  test("the Phase 3 time budget counts rejected trials", () => {
    registerProfile("tight-budget", { slowCaseMs: null, totalGenerationTimeoutMs: 30 });
    const err = caught(() =>
      property(gen.int({ min: 0, max: 9 }), () => {
        busyWait(10);
        assume(false);
      }).check({ seed: 1n, profile: "tight-budget", env: ENV }),
    ) as HealthCheckError;
    expect(err).toBeInstanceOf(HealthCheckError);
    expect(err.code).toBe("TooSlow");
  });
});

describe("the trial report", () => {
  test("a passing exploration trial without scores reports no tape, but keeps its labels", () => {
    const seen: TrialReport[] = [];
    const original = CoreRun.prototype.reportTrial;
    CoreRun.prototype.reportTrial = function (t: TrialReport) {
      seen.push(t);
      original.call(this, t);
    };
    try {
      property(gen.int({ min: 0, max: 9 }).label("n"), () => {}).check({ seed: 1n, maxRuns: 20, env: ENV });
      property(gen.int({ min: 0, max: 9 }), (n: number) => target(n, "n")).check({ seed: 1n, maxRuns: 20, env: ENV });
    } finally {
      CoreRun.prototype.reportTrial = original;
    }
    const plain = seen.filter((t) => t.targets.length === 0);
    expect(plain.length).toBe(20);
    expect(plain.every((t) => t.outcome.kind === "passed" && t.atoms === 0 && t.spans.length === 0 && t.labels.length === 1)).toBe(true);
    const scored = seen.filter((t) => t.targets.length > 0);
    expect(scored.length).toBeGreaterThan(0);
    expect(scored.every((t) => t.atoms > 0 && t.spans.length > 0)).toBe(true);
  });
});

describe("bad input at the core's boundary", () => {
  test("a call with bad input fails with its reason and the next call works", () => {
    const good = new PlainTape([new ChoiceAtom(17n, 62n, 0n)], [{ kind: 0, start: 0, end: 1 }]);
    const badKind = new PlainTape([new ChoiceAtom(17n, 62n, 0n)], [{ kind: 9 as SpanKind, start: 0, end: 1 }]);
    const badSpan = new PlainTape([new ChoiceAtom(17n, 62n, 0n)], [{ kind: 0, start: 0, end: 5 }]);
    expect(() => encodeToken(3n, badKind)).toThrow(RangeError);
    expect(() => encodeToken(3n, badSpan)).toThrow("span out of atom bounds");
    expect(decodeToken(encodeToken(3n, good)).seed).toBe(3n);
    expect(property(gen.int({ min: 0, max: 9 }), () => {}).check({ seed: 1n, maxRuns: 3, env: ENV }).runs).toBe(3);
  });

  test("numeric options and health-check names are checked before the core sees them", () => {
    const p = property(gen.int({ min: 0, max: 9 }), () => {});
    expect(() => p.check({ seed: 1n, maxRuns: -1, env: ENV })).toThrow("maxRuns");
    expect(() => p.check({ seed: 1n, maxShrinkTrials: 2 ** 32, env: ENV })).toThrow("maxShrinkTrials");
    expect(() => p.check({ seed: 1n, targetSteps: 1.5, env: ENV })).toThrow("targetSteps");
    expect(() => p.check({ seed: 1n, slowCaseMs: -5, env: ENV })).toThrow("slowCaseMs");
    expect(() =>
      p.check({ seed: 1n, suppressHealthChecks: ["NotACheck" as "TooSlow"], env: ENV }),
    ).toThrow("Unknown health check");
    for (const code of ["FlakyFailure", "UnexpectedPass", "InsufficientCoverage"]) {
      expect(() =>
        p.check({ seed: 1n, suppressHealthChecks: [code as "TooSlow"], env: ENV }),
      ).toThrow("HealthCheck '" + code + "' cannot be suppressed");
    }
    expect(p.check({ seed: 1n, maxRuns: 2, env: ENV }).runs).toBe(2);
  });
});

describe("shrinking", () => {
  test("a candidate that misuses the API doesn't stop the shrink", () => {
    let failed = false;
    const err = caught(() =>
      property(gen.int({ min: 0, max: 1000 }), (x) => {
        if (failed && x < 10) target(Number.NaN);
        if (x > 50) {
          failed = true;
          throw new Error("too big");
        }
      }).check({ seed: 2n, env: ENV }),
    ) as PropertyFailureError;
    expect(err).toBeInstanceOf(PropertyFailureError);
    expect(err.minimalArgs).toEqual([51]);
  });
});

describe("a generator that throws", () => {
  class Id {
    readonly n: number;
    constructor(n: number) {
      if (n === 0) throw new Error("id must not be 0");
      this.n = n;
    }
  }

  test("on a shrink candidate doesn't hide the failure being shrunk", async () => {
    const id = gen.int(0, 1000).edges(false).map((n) => new Id(n));
    const body = (i: Id): void => {
      if (i.n > 500) throw new Error("real bug");
    };
    const errors = [
      caught(() => property(id, body).check({ seed: 7, env: ENV })),
      await property(id, async (i) => body(i)).run({ seed: 7, env: ENV }).catch((err: unknown) => err),
    ] as PropertyFailureError[];
    for (const err of errors) {
      expect(err).toBeInstanceOf(PropertyFailureError);
      expect(err.message).toContain("real bug");
      expect(err.minimalArgs).toEqual([new Id(501)]);
      expect(regenerate(id, err.token!)).toEqual(new Id(501));
    }
  });

  test("while shrinking still reports the value a property was given, not what it changed it to", () => {
    const ids = gen.array(gen.int(0, 1000).edges(false).map((n) => new Id(n)), { minLength: 1 });
    const err = caught(() =>
      property(ids, (xs) => {
        while (xs.length > 0) if (xs.pop()!.n > 500) throw new Error("real bug");
      }).check({ seed: 7, env: ENV }),
    ) as PropertyFailureError;
    expect(err).toBeInstanceOf(PropertyFailureError);
    expect(err.minimalArgs).toEqual([[new Id(501)]]);
    expect(regenerate(ids, err.token!)).toEqual([new Id(501)]);
  });

  test("while exploring or targeting fails with the seed and the original error", () => {
    const bad = new TypeError("bad draw");
    for (const goodDraws of [0, 2]) {
      let draws = 0;
      const g = gen.int(0, 1000).map((n) => {
        if (++draws > goodDraws) throw bad;
        return n;
      });
      const err = caught(() => property(g, (n) => target(n)).check({ seed: 7, maxRuns: 2, env: ENV })) as Error;
      expect(err.message).toContain("bad draw");
      expect(err.message).toContain(
        process.platform === "win32" ? "$env:PBT_SEED='7';" : "PBT_SEED=7 ",
      );
      expect(err.cause).toBe(bad);
    }
  });

  test("on a confirmation, explicit or saved replay is not swallowed", () => {
    const bad = new Error("bad draw");
    let draws = 0;
    const second = gen.int(0, 1000).map((n) => {
      if (++draws === 2) throw bad;
      return n;
    });
    const fails = (): void => {
      throw new Error("real bug");
    };
    expect(caught(() => property(second, fails).check({ seed: 7, env: ENV }))).toBe(bad);

    const broken = gen.int(0, 1000).map((): number => {
      throw bad;
    });
    const token = encodeToken(3n, new PlainTape([new ChoiceAtom(501n, 1001n, 0n)]));
    expect(caught(() => property(broken, fails).check({ env: { ...ENV, PBT_REPLAY: token } }))).toBe(bad);

    const failureDir = mkdtempSync(join(tmpdir(), "tear-pbt-generator-throws-"));
    try {
      const origin = { property: "default", operator: "assertion", verdict: "assertionFailed" } as const;
      const recordedAt = "2026-01-01T00:00:00.000Z";
      new FailureFile("saved", failureDir).save([{ v: 1, testId: "saved", origin, token, flaky: false, recordedAt }]);
      // Failing pinned examples must not count as the failure being shrunk.
      const p = property(broken, fails).xfailExample([1]).xfailExample([2]);
      expect(caught(() => p.check({ testId: "saved", failureDir, env: {} }))).toBe(bad);
    } finally {
      rmSync(failureDir, { recursive: true, force: true });
    }
  });
});
