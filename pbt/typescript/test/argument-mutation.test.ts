import { describe, expect, test } from "bun:test";
import { copyShared } from "../src/engine/copy.ts";
import { PropertyFailureError, gen, property, regenerate } from "../src/index.ts";

const options = { failureDir: "none", seed: 7 } as const;

/** Sums `xs` by emptying it, as code that edits its input does. */
function total(xs: number[]): number {
  let sum = 0;
  while (xs.length > 0) sum += xs.pop()!;
  return sum;
}

function body(xs: number[]): void {
  if (total(xs) >= 50) throw new Error("sum too big");
}

function failureOf(check: () => unknown): PropertyFailureError {
  try {
    check();
  } catch (err) {
    if (err instanceof PropertyFailureError) return err;
    throw err;
  }
  throw new Error("the property passed");
}

describe("a property that changes its argument", () => {
  test("reports the value it was given, the one the token regenerates", () => {
    const g = gen.array(gen.int(0, 100));
    const err = failureOf(() => property(g, body).check(options));
    expect(err.minimalArgs).toEqual([[50]]);
    expect(err.message).toContain("Minimal counterexample:\n    [50]\n");
    expect(regenerate(g, err.token!)).toEqual([50]);
  });

  test("reports every argument it was given when it is async", async () => {
    const p = property(gen.array(gen.int(0, 100)), gen.array(gen.int(0, 100)), async (xs, ys) => {
      await Promise.resolve();
      if (total(xs) + total(ys) >= 50) throw new Error("sum too big");
    });
    const err = (await Promise.resolve(p.check(options)).catch((e: unknown) => e)) as PropertyFailureError;
    expect(err).toBeInstanceOf(PropertyFailureError);
    const [xs, ys] = err.minimalArgs as [number[], number[]];
    expect(total([...xs, ...ys])).toBe(50);
  });

  test("fails the same way every time on gen.constant and gen.constantFrom", () => {
    for (const g of [gen.constant<number[]>([50]), gen.constantFrom<number[]>([50], [60])]) {
      expect(failureOf(() => property(g, body).check(options)).minimalArgs).toEqual([[50]]);
      expect(failureOf(() => property(g, body).check(options)).minimalArgs).toEqual([[50]]);
    }
  });

  test("fails on a pinned example at every check, and shows it", () => {
    const p = property(gen.array(gen.int(0, 1)), body).example([[50]]);
    for (let i = 0; i < 2; i++) expect(failureOf(() => p.check(options)).minimalArgs).toEqual([[50]]);
  });

  test("keeps an xfailExample failing at every check", () => {
    const p = property(gen.array(gen.int(0, 1)), body).xfailExample([[50]]);
    for (let i = 0; i < 2; i++) expect(p.check(options)).toMatchObject({ status: "passed" });
  });
});

describe("copyShared", () => {
  test("copies nested plain values, keeping cycles and property attributes", () => {
    const value: Record<PropertyKey, unknown> = {
      list: [1, { deep: true }],
      map: new Map([["k", [1]]]),
      set: new Set([1]),
      date: new Date(5),
      bytes: new Uint8Array([1, 2]),
      [Symbol.for("s")]: [1],
    };
    value["self"] = value;
    Object.defineProperty(value, "hidden", { value: [1], enumerable: false });
    const copy = copyShared(value);
    expect(copy).toEqual(value);
    expect(copy["self"]).toBe(copy);
    expect(Object.getOwnPropertyDescriptor(copy, "hidden")).toEqual({ value: [1], enumerable: false, writable: false, configurable: false });
    for (const key of ["list", "map", "set", "date", "bytes", "hidden", Symbol.for("s")]) expect(copy[key]).not.toBe(value[key]);
    expect((copy["map"] as Map<string, unknown>).get("k")).not.toBe((value["map"] as Map<string, unknown>).get("k"));
  });

  test("shares what it can't copy, and frozen objects", () => {
    class Account {
      #balance = 1;
      get balance() {
        return this.#balance;
      }
    }
    const shared = { account: new Account(), url: new URL("https://example.com/"), fn: () => 1, frozen: Object.freeze({ a: 1 }) };
    const copy = copyShared(shared);
    expect(copy).not.toBe(shared);
    for (const key of ["account", "url", "fn", "frozen"] as const) expect(copy[key]).toBe(shared[key]);
    expect(copy.account.balance).toBe(1);
  });
});
