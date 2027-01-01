import { describe, expect, test } from "bun:test";
import { copyShared, drawShared } from "../src/engine/copy.ts";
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

  test("keeps the references between the arguments of an example", () => {
    const key = { id: 1 };
    let seen: unknown[] = [];
    property(gen.constant(key), gen.constant(new Map([[key, 42]])), gen.constant(key), (k, m, again) => {
      seen = [k, m.get(k), again];
    })
      .example([key, new Map([[key, 42]]), key])
      .check({ ...options, maxRuns: 0 });
    expect(seen[0]).toEqual(key);
    expect(seen[0]).not.toBe(key);
    expect(seen[1]).toBe(42);
    expect(seen[2]).toBe(seen[0]);
  });

  test("draws a constant as it is when each run starts", () => {
    const nested = Symbol("nested");
    const fixture: Record<PropertyKey, unknown> = { a: 1 };
    const list: number[] & { note?: string } = [1];
    let got: Record<PropertyKey, unknown> = {};
    let gotList: typeof list = [];
    const p = property(gen.constant(fixture), gen.constantFrom(list), (f, l) => {
      got = f;
      gotList = l;
    });
    p.check(options);
    expect(got).toEqual({ a: 1 });

    Object.defineProperty(fixture, "hidden", { value: 2, enumerable: false });
    Object.defineProperty(fixture, "getter", { get: () => 3, enumerable: true });
    fixture[nested] = { deep: true };
    list.note = "kept";
    p.check(options);
    expect(got["hidden"]).toBe(2);
    expect(Object.getOwnPropertyDescriptor(got, "getter")!.get).toBeFunction();
    expect(got[nested]).toEqual({ deep: true });
    expect(got[nested]).not.toBe(fixture[nested]);
    expect(gotList.note).toBe("kept");
  });

  test("keeps the failing arguments when the generator draws other choices the second time", () => {
    let draws = 0;
    const g = gen.int(0, 9).flatMap(() => (draws++ === 0 ? gen.constant("failed") : gen.int(0, 9).map(String)));
    const p = property(g, (v) => {
      if (v === "failed") throw new Error("boom");
    });
    expect(() => p.check(options)).toThrow('Minimal counterexample:\n    "failed"');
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

  test("copies buffers once, with every view over them", () => {
    const buffer = new ArrayBuffer(8);
    const value = { buffer, bytes: new Uint8Array(buffer, 2, 4), view: new DataView(buffer, 1, 3), words: new Uint16Array(buffer) };
    const copy = copyShared(value);
    copy.bytes[0] = 7;
    expect(copy.view.getUint8(1)).toBe(7);
    expect(copy.words.buffer).toBe(copy.buffer);
    expect([copy.bytes.byteOffset, copy.bytes.length, copy.view.byteOffset, copy.view.byteLength]).toEqual([2, 4, 1, 3]);
    expect(new Uint8Array(buffer)).toEqual(new Uint8Array(8));
    const named = Object.assign(new DataView(buffer), { length: 1 });
    expect(copyShared(named).byteLength).toBe(8);
  });

  test("copies a Node Buffer as a Buffer, not shared with the original", () => {
    const value = { bytes: Buffer.from([1, 2, 3]) };
    const copy = copyShared(value);
    expect(Buffer.isBuffer(copy.bytes)).toBe(true);
    expect(copy.bytes).not.toBe(value.bytes);
    copy.bytes[0] = 7;
    expect(value.bytes[0]).toBe(1);
    expect(copy.bytes.toString("hex")).toBe("070203");

    // A Buffer covering its whole backing buffer keeps aliasing with sibling views.
    const buffer = new ArrayBuffer(2);
    const over = { buffer, bytes: Buffer.from(buffer), view: new Uint8Array(buffer) };
    const overCopy = copyShared(over);
    expect(overCopy.bytes.buffer).toBe(overCopy.buffer);
    overCopy.bytes[0] = 9;
    expect(overCopy.view[0]).toBe(9);
    expect(new Uint8Array(buffer)).toEqual(new Uint8Array(2));

    // A Buffer inside a larger backing store, such as Node's pool, is byte-copied
    // on its own, so a draw does not copy the whole pool.
    const pooled = Buffer.from(new ArrayBuffer(64), 10, 3);
    pooled.set([4, 5, 6]);
    const seen = new Map<object, unknown>();
    const pooledCopy = copyShared(pooled, seen);
    // The backing store itself is never copied or cached for a pooled Buffer.
    expect(seen.has(pooled.buffer)).toBe(false);
    expect(Buffer.isBuffer(pooledCopy)).toBe(true);
    expect(pooledCopy).not.toBe(pooled);
    expect(pooledCopy.buffer.byteLength).toBe(3);
    pooledCopy[0] = 7;
    expect(pooled[0]).toBe(4);
    expect(pooledCopy.toString("hex")).toBe("070506");

    // A Buffer subclass keeps its class: like other subclasses, it is shared as is.
    class Tagged extends Buffer {
      tag(): string {
        return "tagged";
      }
    }
    const tagged = Buffer.from([1, 2, 3]);
    Object.setPrototypeOf(tagged, Tagged.prototype);
    const taggedCopy = copyShared(tagged);
    expect(taggedCopy).toBe(tagged);
    expect((taggedCopy as Tagged).tag()).toBe("tagged");
  });

  test("shares detached buffers, shared memory and objects with another type's prototype", () => {
    const detached = new Uint8Array(4);
    structuredClone(detached.buffer, { transfer: [detached.buffer] });
    const memory = new Uint8Array(new SharedArrayBuffer(4));
    const fake = Object.create(Map.prototype) as object;
    const resizable = new Uint8Array(new ArrayBuffer(4, { maxByteLength: 8 }));
    const copy = copyShared([detached, detached.buffer, memory, fake, resizable]);
    expect(copy[0]).toBe(detached);
    expect(copy[1]).toBe(detached.buffer);
    expect(copy[2]).toBe(memory);
    expect(copy[3]).toBe(fake);
    expect(copy[4]).toBe(resizable);
  });

  test("copies the same way on every draw of a run", () => {
    const holes = [1, , { a: 1 }];
    const match = /b/.exec("abc")!;
    const proto = JSON.parse('{"__proto__":{"a":1}}') as object;
    const getter = { n: 1, get next() { return this.n + 1; } };
    const sealed = Object.seal({ a: [1] });
    const arrayLike = Object.create(Array.prototype) as object;
    const value = { rows: [{ id: 1, tags: ["x"] }], holes, match, proto, getter, sealed, arrayLike };
    const snapshots = new WeakMap<object, unknown>();
    for (let i = 0; i < 3; i++) {
      const copy = drawShared(value, snapshots);
      expect(copy).toStrictEqual(value);
      expect(copy.rows[0]!.tags).not.toBe(value.rows[0]!.tags);
      expect(1 in copy.holes).toBe(false);
      expect(copy.match.index).toBe(1);
      expect(Object.getPrototypeOf(copy.proto)).toBe(Object.prototype);
      expect(Object.keys(copy.proto)).toEqual(["__proto__"]);
      expect(Object.getPrototypeOf(copy.arrayLike)).toBe(Array.prototype);
      copy.getter.n = 5;
      expect(copy.getter.next).toBe(6);
      expect(Object.isSealed(copy.sealed)).toBe(true);
      copy.sealed.a.push(2);
      copy.rows[0]!.tags.push("y");
      copy.rows.pop();
    }
    expect(value.rows).toEqual([{ id: 1, tags: ["x"] }]);
    expect(sealed.a).toEqual([1]);
    for (const fixed of [{ a: 1 }, [1], new Uint8Array(2), new Map([[1, 2]])]) {
      expect(Object.isExtensible(copyShared(Object.preventExtensions(fixed)))).toBe(false);
    }
  });
});
