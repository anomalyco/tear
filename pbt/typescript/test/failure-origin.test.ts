import { describe, expect, test } from "bun:test";
import { runInNewContext } from "node:vm";
import { PropertyFailureError, gen, property } from "../src/index.ts";
import {
  type FailureOrigin,
  type FailureVerdict,
  TaggedPropertyFailure,
  errorMessageOf,
  extractFailureOrigin,
} from "../src/engine/context.ts";

const origin = (err: unknown): FailureOrigin => extractFailureOrigin(err, "P");

const failureOf = (run: () => unknown): PropertyFailureError => {
  try {
    run();
  } catch (err) {
    if (err instanceof PropertyFailureError) return err;
    throw err;
  }
  throw new Error("expected the property to fail");
};

describe("error classification (§6.4)", () => {
  test("a built-in programmer error, or a subclass, is a defect", () => {
    class CustomTypeError extends TypeError {}
    class CustomRangeError extends RangeError {}
    const thrown: [string, () => unknown][] = [
      ["TypeError", () => new TypeError("x")],
      ["ReferenceError", () => new ReferenceError("x")],
      ["RangeError", () => new RangeError("x")],
      ["SyntaxError", () => new SyntaxError("x")],
      ["TypeError subclass", () => new CustomTypeError("x")],
      ["RangeError subclass", () => new CustomRangeError("x")],
    ];
    for (const [name, make] of thrown) {
      expect({ name, origin: origin(make()) }).toEqual({
        name,
        origin: { property: "P", operator: "defect", verdict: "defect" },
      });
    }
  });

  test("anything else thrown is an assertion failure", () => {
    class AssertionError extends Error {}
    const thrown: [string, () => unknown][] = [
      ["Error", () => new Error("x")],
      ["Error subclass", () => new AssertionError("x")],
      ["a string", () => "boom"],
      ["a number", () => 7],
      ["undefined", () => undefined],
      ["a plain object", () => ({ message: "boom" })],
    ];
    for (const [name, make] of thrown) {
      expect({ name, origin: origin(make()) }).toEqual({
        name,
        origin: { property: "P", operator: "assertion", verdict: "assertionFailed" },
      });
    }
  });

  test("a tagged failure keeps its own origin, so cx.fail is an assertion failure", () => {
    expect(origin(new TaggedPropertyFailure("nope"))).toEqual({
      property: "P",
      operator: "assertion",
      verdict: "assertionFailed",
    });
    expect(origin(new TaggedPropertyFailure("nope", { property: "P_NEG", operator: "neg" }))).toEqual({
      property: "P_NEG",
      operator: "neg",
      verdict: "assertionFailed",
    });
    expect(origin(new TaggedPropertyFailure("nope", { operator: "defect", verdict: "defect" }))).toEqual({
      property: "P",
      operator: "defect",
      verdict: "defect",
    });
  });

  test("the report says Defect for a thrown TypeError, and AssertionFailed for a failed assertion", () => {
    const defect = failureOf(() =>
      property(gen.constant(0), () => {
        throw new TypeError("undefined is not an object");
      }).check({ seed: 1n, failureDir: "none" }),
    );
    expect(defect.origin).toEqual({ property: defect.details.propertyId, operator: "defect", verdict: "defect" });
    expect(defect.details.verdictLabel).toBe("Defect");
    expect(defect.message).toContain("Verdict: Defect");

    const assertion = failureOf(() =>
      property(gen.constant(0), (_n, cx) => {
        cx.fail("nope", { property: "P_NEG", operator: "neg" });
      }).check({ seed: 1n, failureDir: "none" }),
    );
    expect(assertion.origin).toEqual({ property: "P_NEG", operator: "neg", verdict: "assertionFailed" });
    expect(assertion.details.verdictLabel).toBe("AssertionFailed");
  });
});

describe("errors from another realm (§6.4)", () => {
  /** Throws a snippet in a fresh V8 context and returns what it threw. */
  const thrownInVm = (code: string): unknown => {
    try {
      runInNewContext(code);
    } catch (err) {
      return err;
    }
    throw new Error("the snippet did not throw");
  };

  test("a cross-realm built-in error is a defect", () => {
    const cases: [string, string][] = [
      ["null.foo", "TypeError"],
      ["missingName", "ReferenceError"],
      ["new Array(-1)", "RangeError"],
      ["JSON.parse('{')", "SyntaxError"],
    ];
    for (const [code, name] of cases) {
      const err = thrownInVm(code);
      expect({ code, constructor: (err as Error).constructor.name }).toEqual({ code, constructor: name });
      expect({ code, origin: origin(err) }).toEqual({
        code,
        origin: { property: "P", operator: "defect", verdict: "defect" },
      });
    }
  });

  test("a cross-realm plain Error is an assertion failure", () => {
    expect(origin(thrownInVm("throw new Error('assertion')"))).toEqual({
      property: "P",
      operator: "assertion",
      verdict: "assertionFailed",
    });
  });

  test("errorMessageOf reads a cross-realm Error's message", () => {
    expect(errorMessageOf(thrownInVm("null.foo"))).toContain("null");
    expect(errorMessageOf(thrownInVm("throw new Error('assertion')"))).toBe("assertion");
    expect(errorMessageOf(new Error("plain"))).toBe("plain");
    expect(errorMessageOf("boom")).toBe("boom");
  });

  test("a property that throws a cross-realm TypeError reports a Defect", () => {
    const failure = failureOf(() =>
      property(gen.constant(0), () => {
        throw thrownInVm("null.foo");
      }).check({ seed: 1n, failureDir: "none" }),
    );
    expect(failure.origin).toEqual({ property: failure.details.propertyId, operator: "defect", verdict: "defect" });
    expect(failure.details.verdictLabel).toBe("Defect");
  });
});

describe("shrinking keeps the failure's class (§6.4)", () => {
  // The body fails on every input, with a TypeError on the simplest oneOf branch ("type") and a
  // plain Error (a failed assertion) on the other. The verdict reported for a run, primary or
  // harvested while shrinking, must be the class of the minimal input it shrank to: with the
  // classification, a shrink toward the other class is a different origin and is never adopted.
  const mode = gen.oneOf(gen.constant("type"), gen.constant("plain"));
  const LABELS: Record<FailureVerdict, string> = { assertionFailed: "AssertionFailed", defect: "Defect" };

  const expectedVerdict = (args: readonly unknown[]): FailureVerdict => {
    if (args[0] === "type") return "defect";
    if (args[0] === "plain") return "assertionFailed";
    throw new Error("unexpected minimal arguments");
  };

  const checkReported = (origin: FailureOrigin, args: readonly unknown[], where: string): FailureVerdict => {
    const expected = expectedVerdict(args);
    expect([where, origin.verdict]).toEqual([where, expected]);
    expect([where, origin.operator]).toEqual([where, expected === "defect" ? "defect" : "assertion"]);
    return expected;
  };

  test("a run reports the verdict of the failure it shrank to, never the other's", () => {
    let sawDefect = false;
    let sawAssertion = false;
    property(gen.uint64(), (seed) => {
      let err: PropertyFailureError | null = null;
      try {
        property(mode, (m) => {
          if (m === "type") throw new TypeError("crash");
          throw new Error("assertion");
        }).check({ seed, maxRuns: 8, failureDir: "none", maxShrinkTrials: 200 });
      } catch (caught) {
        if (!(caught instanceof PropertyFailureError)) throw caught;
        err = caught;
      }
      expect(err).not.toBeNull();
      const primary = checkReported(err!.origin, err!.minimalArgs, "primary");
      expect(err!.details.verdictLabel).toBe(LABELS[primary]);
      for (const secondary of err!.details.secondaryFailures ?? []) {
        checkReported(secondary.origin, secondary.minimalArgs, "secondary");
      }
      if (primary === "defect") sawDefect = true;
      else sawAssertion = true;
    }).check({ seed: 20241207n, maxRuns: 40, failureDir: "none" });
    // Both classes were actually exercised, so the run above checked both directions.
    expect(sawDefect).toBe(true);
    expect(sawAssertion).toBe(true);
  });
});
