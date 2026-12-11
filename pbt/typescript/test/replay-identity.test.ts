import { describe, expect, test } from "bun:test";
import {
  ChoiceAtom,
  PlainTape,
  PropertyFailureError,
  UsageError,
  collect,
  encodeToken,
  gen,
  property,
} from "../src/index.ts";

/**
 * Issue #11: `PBT_REPLAY` replays a token against any property in the run, so a token from one
 * property can make another pass on a tape it never produced, and a third property's filtered
 * generator turns the foreign tape into a generic `ReplayRejected`.
 *
 * A token must be bound to the property (or the generator shape) that produced it. Binding it
 * needs a token-format/interface decision; these tests pin the behaviour and currently fail.
 */

const ENV = { PBT_FAILURE_DIR: "none" };

function caught(run: () => unknown): unknown {
  try {
    run();
  } catch (err) {
    return err;
  }
  throw new Error("expected the run to throw");
}

/** A failing property's replay token, from a real run. */
function tokenOf(prop: { check(opts: Record<string, unknown>): unknown }): string {
  const err = caught(() => prop.check({ seed: 1n, maxRuns: 100, failureDir: "none", env: ENV }));
  expect(err).toBeInstanceOf(PropertyFailureError);
  return (err as PropertyFailureError).token!;
}

describe("a replay token is bound to the property that produced it (issue #11)", () => {
  test("a foreign token does not make an unrelated property pass", () => {
    const first = property(gen.int({ min: 0, max: 1000 }), (x) => {
      expect(x).toBeLessThan(500);
    });
    // The reported shape: an unrelated property that fails on its own, with a coverage
    // requirement that cannot stop a replay (§8.3 does not evaluate coverage under PBT_REPLAY).
    const second = property(gen.int({ min: 0, max: 10 }), (x) => {
      collect(x === 5 ? "five" : "other");
      expect(x).not.toBe(5);
    }).cover("five", 30);
    const foreign = tokenOf(first);

    const err = caught(() =>
      second.check({ failureDir: "none", env: { ...ENV, PBT_REPLAY: foreign } }),
    );
    expect(err).toBeInstanceOf(UsageError);
    expect((err as Error).message).toMatch(/token/i);
    expect((err as Error).message).toMatch(/property|generator/i);
  });

  test("a foreign token is a clear mismatch, not a generic FilterRejected", () => {
    const first = property(gen.int({ min: 0, max: 1000 }), (x) => {
      expect(x).toBeLessThan(500);
    });
    const third = property(
      gen.string({ maxLength: 8, charset: "ascii_printable" }).filter((s) => s.length > 3),
      (s) => {
        expect(s.length).toBeGreaterThan(3);
      },
    );
    const foreign = tokenOf(first);

    const err = caught(() =>
      third.check({ failureDir: "none", env: { ...ENV, PBT_REPLAY: foreign } }),
    );
    expect(err).toBeInstanceOf(UsageError);
    // Today: "replay tape aborted during generation: FilterRejected".
    expect((err as Error).message).not.toContain("FilterRejected");
    expect((err as Error).message).toMatch(/token/i);
  });

  test("a property still replays its own token", () => {
    const second = property(gen.int({ min: 0, max: 10 }), (x) => {
      expect(x).not.toBe(5);
    });
    const own = tokenOf(second);
    const err = caught(() =>
      second.check({ failureDir: "none", env: { ...ENV, PBT_REPLAY: own } }),
    );
    expect(err).toBeInstanceOf(PropertyFailureError);
  });

  test("a token from one named property is refused by another, naming the owner", () => {
    const first = property(gen.int({ min: 0, max: 1000 }), (x) => {
      expect(x).toBeLessThan(500);
    }).withOptions({ name: "first named property" });
    const foreign = tokenOf(first);

    const second = property(gen.int({ min: 0, max: 1000 }), (x) => {
      expect(x).toBeLessThan(1000);
    }).withOptions({ name: "second named property" });
    const err = caught(() =>
      second.check({ failureDir: "none", env: { ...ENV, PBT_REPLAY: foreign } }),
    );
    expect(err).toBeInstanceOf(UsageError);
    expect((err as Error).message).toContain("this token belongs to 'first named property'");
    expect((err as Error).message).toContain("replay one property at a time; use -t/--filter");
  });

  test("PBT_REPLAY runs one property at a time in a process", () => {
    // An identity-less token and two passing properties that both accept its shape: only the
    // process-wide claim stops the second from replaying it (§7.5).
    const token = encodeToken(3n, new PlainTape([new ChoiceAtom(0n, 2n, 0n)]));
    const first = property(gen.bool(), () => {}).withOptions({ name: "scope first" });

    // The same property may replay again (the claim is its own).
    const own = first.check({ failureDir: "none", env: { ...ENV, PBT_REPLAY: token } });
    expect(own.runs).toBe(1);

    const second = property(gen.bool(), () => {}).withOptions({ name: "scope second" });
    const err = caught(() =>
      second.check({ failureDir: "none", env: { ...ENV, PBT_REPLAY: token } }),
    );
    expect(err).toBeInstanceOf(UsageError);
    expect((err as Error).message).toContain("replay one property at a time; use -t/--filter");
  });
});
