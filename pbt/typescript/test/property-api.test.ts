import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { runInNewContext } from "node:vm";
import { describe, expect, test } from "bun:test";
import {
  ChoiceAtom,
  ChoiceSource,
  PlainTape,
  PropertyFailureError,
  SpanKind,
  TokenDecodeError,
  UsageError,
  assume,
  checkProperty,
  collect,
  decodeToken,
  encodeToken,
  gen,
  property,
  registerProfile,
  target,
} from "../src/index.ts";
import { ChoiceRng as SplitMix64, MASK64, TAG_TARGET, deriveSubseed } from "../src/core/prng.ts";
import { core, u64 } from "../src/core/wasm.ts";

const atomRank = (v: bigint, w: bigint, z: bigint): bigint => u64(core.rank_of(v, w, z));
const rankToValue = (r: bigint, w: bigint, z: bigint): bigint => u64(core.value_of_rank(r, w, z));

describe("Self-tests using @tear/pbt properties", () => {
  test("atomRank and rankToValue form an exact bijection across u64 domains", () => {
    property(
      gen.uint64(),
      gen.uint64(),
      gen.uint64(),
      (width, rawVal, rawAnchor) => {
        const val = width === 0n ? rawVal : rawVal % width;
        const anchor = width === 0n ? rawAnchor : rawAnchor % width;
        const rk = atomRank(val, width, anchor);
        if (width >= 1n) {
          expect(rk < width).toBe(true);
        }
        expect(rankToValue(rk, width, anchor)).toBe(val);
        expect(atomRank(anchor, width, anchor)).toBe(0n);
      },
    ).check({ seed: 101n, failureDir: "none" });
  });

  test("tpbt2_ token encoding and decoding round-trips arbitrary generated tapes", () => {
    const atomSpecGen = gen.tuple(
      gen.uint64({ min: 1n, max: 10000n }),
      gen.uint64({ min: 0n, max: 9999n }),
      gen.uint64({ min: 0n, max: 9999n }),
    );
    property(
      gen.uint64(),
      gen.array(atomSpecGen, { minLength: 0, maxLength: 10 }),
      (seed, specs) => {
        const atoms = specs.map(
          ([w, v, z]) => new ChoiceAtom(v % w, w, z % w),
        );
        const spans =
          atoms.length > 0 ? [{ kind: SpanKind.Arg, start: 0, end: atoms.length }] : [];
        const pt = new PlainTape(atoms, spans);

        const tape = pt;

        const tok = encodeToken(seed, tape);
        const dec = decodeToken(tok);
        expect(dec.seed).toBe(seed);
        expect(dec.tape.toJSON()).toEqual(tape.toJSON());
        expect(encodeToken(dec.seed, dec.tape)).toBe(tok);
      },
    ).check({ seed: 202n, failureDir: "none" });
  });

  test("gen.string produces valid UTF-8 scalar sequences without U+FFFD corruption", () => {
    const enc = new TextEncoder();
    const dec = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });
    property(gen.string({ minLength: 0, maxLength: 24, charset: "unicode" }), (s) => {
      const roundtripped = dec.decode(enc.encode(s));
      expect(roundtripped).toBe(s);
    }).check({ seed: 303n, failureDir: "none" });
  });

  test("SplitMix64.below(width) stays strictly inside [0, width - 1]", () => {
    property(
      gen.uint64(),
      gen.uint64({ min: 1n, max: MASK64 }),
      (seed, width) => {
        const rng = new SplitMix64(seed);
        const drawn = rng.below(width);
        expect(drawn >= 0n && drawn < width).toBe(true);
      },
    ).check({ seed: 404n, failureDir: "none" });
  });
});

describe("checkProperty options", () => {
  test("accepts options before the generators, applying seed and maxRuns", () => {
    const first: number[] = [];
    const report = checkProperty({ seed: 123n, maxRuns: 5, failureDir: "none", env: {} }, gen.int(0, 100), (n) => {
      first.push(n);
    });
    expect(report.runs).toBe(5);
    expect(first).toHaveLength(5);

    const second: number[] = [];
    checkProperty({ seed: 123n, maxRuns: 5, failureDir: "none", env: {} }, gen.int(0, 100), (n) => {
      second.push(n);
    });
    expect(second).toEqual(first);

    // env: {} keeps PBT_PROFILE / PBT_MAX_RUNS from changing the default run count.
    expect(checkProperty({ env: {}, failureDir: "none" }, gen.int(0, 3), () => {}).runs).toBe(100);
  });
});

describe("Public API, environment variables, async properties & failure DB lifecycle", () => {
  test("explicit undefined options do not clobber withOptions defaults", () => {
    const prop = property(gen.constant(1), () => {
      throw new Error("boom");
    }).withOptions({ testFile: "tests/base.test.ts", title: "base" });
    const fail = (p: typeof prop): PropertyFailureError => {
      try {
        p.check({
          seed: 1n,
          maxRuns: 1,
          failureDir: "none",
          env: {},
          testFile: undefined,
          title: undefined,
        });
      } catch (err) {
        if (err instanceof PropertyFailureError) return err;
        throw err;
      }
      throw new Error("expected the property to fail");
    };
    for (const p of [prop, prop.withOptions({ testFile: undefined, title: undefined })]) {
      const err = fail(p);
      expect(err.message).toContain('✗ property › default "base"');
      expect(decodeToken(err.token!).identity?.file).toBe("tests/base.test.ts");
    }
  });

  test("explicit undefined cover entries do not clobber withOptions cover defaults", () => {
    const prop = property(gen.constant(1), (_x, cx) => {
      cx.collect("a");
    }).withOptions({ cover: { a: 50 } });
    const report = prop.check({
      seed: 1,
      maxRuns: 10,
      failureDir: "none",
      env: {},
      cover: { a: undefined } as unknown as Record<string, number>,
    });
    expect(report.coverage).toHaveLength(1);
    expect(report.coverage[0]).toMatchObject({ label: "a", minPercent: 50, status: "met" });
  });

  test("assume rejecting an xfailExample fails the run", () => {
    const options = { seed: 1n, maxRuns: 2, failureDir: "none", env: {} };
    const prop = property(gen.int(0, 5), (n) => assume(n < 100));

    expect(() => prop.xfailExample([100]).check(options)).toThrow("assume rejected example #1");
    expect(prop.example([100]).check(options)).toMatchObject({ status: "passed", runs: 2, rejected: 0 });
  });

  test("a fulfilled promise from another realm cannot satisfy an xfail example", async () => {
    const resolved: Promise<void> = runInNewContext("Promise.resolve()");
    const options = { seed: 1n, maxRuns: 2, failureDir: "none", env: {} };
    const prop = property(gen.int(1, 2), (n) => n === 0 ? resolved : Promise.resolve());

    await expect(prop.xfailExample([0]).run(options)).rejects.toMatchObject({ code: "UnexpectedPass" });
    expect((await prop.example([0]).check(options)).status).toBe("passed");
  });

  test("supports async callbacks with ambient assume/collect across await boundaries", async () => {
    let executed = 0;
    await property(
      gen.int({ min: -20, max: 20 }),
      gen.string({ maxLength: 6, charset: "alphanumeric" }),
      async (n, s) => {
        await Promise.resolve();
        assume(n >= 0);
        collect(s.length === 0 ? "empty" : "non-empty");
        executed += 1;
        expect(n >= 0).toBe(true);
      },
    )
      .example([0, ""])
      .run({ seed: 15n, maxRuns: 25, failureDir: "none", env: {} });

    expect(executed).toBe(26); // 1 explicit example + 25 valid random runs
  });

  test("PBT_MAX_RUNS replaces the run count from code and from the profile", () => {
    const runs = (opts: Record<string, unknown>) => {
      let count = 0;
      property(gen.int({ min: 0, max: 100 }), () => {
        count += 1;
      }).check({ failureDir: "none", ...opts });
      return count;
    };
    expect(runs({ env: { PBT_MAX_RUNS: " 7 " } })).toBe(7);
    expect(runs({ maxRuns: 30, env: { PBT_MAX_RUNS: "7" } })).toBe(7);
    expect(runs({ env: { PBT_MAX_RUNS: "7", PBT_PROFILE: "nightly" } })).toBe(7);
    expect(runs({ maxRuns: 30, env: { PBT_MAX_RUNS: "" } })).toBe(30);
    expect(() => runs({ env: { PBT_MAX_RUNS: "0" } })).toThrow("PBT_MAX_RUNS");
    expect(() => runs({ env: { PBT_MAX_RUNS: "ten" } })).toThrow("PBT_MAX_RUNS");
  });

  test("honours PBT_SEED, PBT_PROFILE, and PBT_REPLAY environment overrides", () => {
    registerProfile("fast-ci", { maxRuns: 12, targetSteps: 0 });
    let count = 0;
    property(gen.int({ min: 0, max: 100 }), () => {
      count += 1;
    }).check({
      env: { PBT_PROFILE: "fast-ci", PBT_SEED: "0x2a", PBT_FAILURE_DIR: "none" },
    });
    expect(count).toBe(12);

    // Capture a failing property's replay token, then reproduce in 1 step via PBT_REPLAY
    let failure: PropertyFailureError | null = null;
    try {
      property(gen.array(gen.int({ min: 0, max: 50 }), { maxLength: 12 }), (xs) => {
        const rev = xs.slice().reverse();
        expect(xs).toEqual(rev);
      }).check({
        name: "array-palindrome",
        env: { PBT_SEED: "42", PBT_FAILURE_DIR: "none" },
      });
    } catch (err) {
      failure = err as PropertyFailureError;
    }
    expect(failure).toBeInstanceOf(PropertyFailureError);
    expect(failure!.minimalArgs).toEqual([[0, 1]]);
    expect(failure!.message).toContain(
      process.platform === "win32"
        ? "$env:PBT_REPLAY='" + failure!.token! + "';"
        : "PBT_REPLAY=" + failure!.token!,
    );

    let replayCalls = 0;
    let replayedErr: PropertyFailureError | null = null;
    try {
      property(gen.array(gen.int({ min: 0, max: 50 }), { maxLength: 12 }), (xs) => {
        replayCalls += 1;
        const rev = xs.slice().reverse();
        expect(xs).toEqual(rev);
      }).check({
        name: "array-palindrome",
        env: { PBT_REPLAY: failure!.token!, PBT_FAILURE_DIR: "none" },
      });
    } catch (err) {
      replayedErr = err as PropertyFailureError;
    }
    expect(replayCalls).toBe(1); // Zero search, zero shrinking!
    expect(replayedErr).toBeInstanceOf(PropertyFailureError);
    expect(replayedErr!.minimalArgs).toEqual([[0, 1]]);

    // Malformed PBT_REPLAY fails immediately with TokenDecodeError
    expect(() => {
      property(gen.int(), () => {}).check({
        env: { PBT_REPLAY: "tpbt1_not_valid!" },
      });
    }).toThrow(TokenDecodeError);
  });

  test("PBT_SEED and PBT_MAX_RUNS are ignored when PBT_REPLAY is set (§12.1)", () => {
    const token = encodeToken(1n, new PlainTape([new ChoiceAtom(0n, 2n, 0n)]));
    const prop = property(gen.bool(), () => {});
    const reports = [
      prop.check({ env: { PBT_REPLAY: token, PBT_MAX_RUNS: "0", PBT_FAILURE_DIR: "none" } }),
      prop.check({
        env: {
          PBT_REPLAY: token,
          PBT_SEED: "not-a-seed",
          PBT_MAX_RUNS: "0",
          PBT_FAILURE_DIR: "none",
        },
      }),
    ];
    for (const report of reports) {
      expect(report.status).toBe("passed");
      expect(report.runs).toBe(1);
    }
  });

  test("persists failing witness to .tear-failures, replays first on rerun, and prunes once fixed", () => {
    const tmpDir = mkdtempSync(join(tmpdir(), "tear-pbt-e2e-"));
    try {
      let bugActive = true;
      const runSuite = () => {
        let seenValues: number[] = [];
        try {
          property(gen.int({ min: 0, max: 500 }), (n) => {
            seenValues.push(n);
            if (bugActive && n >= 77) {
              throw new Error("boom >= 77");
            }
          }).check({
            testId: "threshold-77",
            seed: 999n,
            failureDir: tmpDir,
          });
        } catch (err) {
          return { err, seenValues };
        }
        return { err: null, seenValues };
      };

      const first = runSuite();
      expect(first.err).toBeInstanceOf(PropertyFailureError);
      expect((first.err as PropertyFailureError).minimalArgs).toEqual([77]);

      // Second run while bug is still active: Phase 2 replays [77] on the very first call!
      const second = runSuite();
      expect(second.err).toBeInstanceOf(PropertyFailureError);
      expect(second.seenValues[0]).toBe(77);

      // Fix the bug -> Phase 2 passes, Phase 3 passes, Phase 5 prunes and removes file!
      bugActive = false;
      const third = runSuite();
      expect(third.err).toBeNull();
      expect(existsSync(tmpDir + "/threshold-77.jsonl")).toBe(false);
    } finally {
      rmSync(tmpDir, { recursive: true, force: true });
    }
  });


  test("target() enforces isFinite(score) and records mutSeed in Phase 4 failure tokens", () => {
    for (const bad of [Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY]) {
      expect(() => {
        property(gen.int({ min: 0, max: 10 }), () => {
          target(bad);
        }).check({ seed: 1n, failureDir: "none" });
      }).toThrow(UsageError);
    }

    let phase4Err: PropertyFailureError | null = null;
    try {
      property(gen.int({ min: 0, max: 1000 }), (x) => {
        target(-Math.abs(x - 333), "near-333");
        expect(x).not.toBe(333);
      }).check({ seed: 12n, maxRuns: 20, targetSteps: 40, failureDir: "none", env: {} });
    } catch (err) {
      phase4Err = err as PropertyFailureError;
    }
    expect(phase4Err).toBeInstanceOf(PropertyFailureError);
    expect(phase4Err!.minimalArgs).toEqual([333]);
    const dec = decodeToken(phase4Err!.token!);
    expect(dec.seed).toBe(deriveSubseed(12n, 11n, TAG_TARGET));
  });

  test("gen.float64 normalizes -0.0 bounds and gen.recursive defaults maxDepth to 5", () => {
    const fGen = gen.float64({ min: -0.0, max: -0.0, allowNegZero: false });
    for (let s = 0n; s < 16n; s++) {
      const v = fGen.draw(ChoiceSource.forExploration(new SplitMix64(s), s % 2n === 0n));
      expect(Object.is(v, +0.0)).toBe(true);
    }

    type Tree = number | { left: Tree; right: Tree };
    const treeGen: ReturnType<typeof gen.recursive<Tree>> = gen.recursive<Tree>(
      gen.int({ min: 0, max: 9 }),
      (sub) => gen.tuple(sub, sub).map(([left, right]) => ({ left, right })),
    );
    const depthOf = (t: Tree): number =>
      typeof t === "number" ? 0 : 1 + Math.max(depthOf(t.left), depthOf(t.right));
    const v0 = treeGen.draw(ChoiceSource.forExploration(new SplitMix64(0n), true));
    expect(depthOf(v0)).toBe(5);
  });
});
