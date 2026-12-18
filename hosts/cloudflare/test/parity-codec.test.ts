/**
 * Codec parity fixes with unambiguous structured-clone semantics: an invalid `Date` stays
 * invalid instead of becoming the epoch, and `Float16Array` round-trips as itself instead of
 * the raw bytes of a `Uint8Array`. Values that already round-trip are pinned as regressions.
 */
import { describe, expect, test } from "bun:test";
import { deserializeStructured, serializeStructured } from "../src/codec.ts";

const roundTrip = <T>(value: T): T => deserializeStructured(serializeStructured(value)) as T;

describe("parity: codec invalid dates and Float16Array", () => {
  test("an invalid Date round-trips as an invalid Date, and a valid Date keeps its time", () => {
    const invalid = roundTrip(new Date(NaN));
    expect(invalid).toBeInstanceOf(Date);
    expect(Number.isNaN(invalid.getTime())).toBe(true);

    const valid = roundTrip(new Date(1234567890));
    expect(valid).toBeInstanceOf(Date);
    expect(valid.getTime()).toBe(1234567890);

    // The legacy numeric encoding still decodes.
    expect((deserializeStructured('{"$tear_sc":"date","v":42}') as Date).getTime()).toBe(42);
  });

  test("Float16Array round-trips as a Float16Array, whole-buffer and as a subarray view", () => {
    // Float16Array is not in this package's ES2023 lib types, so reach it through globalThis.
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const F16: any = (globalThis as any).Float16Array;
    if (F16 === undefined) return;

    const whole = roundTrip(new F16([1.5, -2.25, 0, Infinity]));
    expect(whole).toBeInstanceOf(F16);
    expect([...whole]).toEqual([1.5, -2.25, 0, Infinity]);
    expect(Number.isNaN(roundTrip(new F16([NaN]))[0])).toBe(true);

    const full = new F16([1, 2, 3, 4]);
    const sub = new F16(full.buffer, 2, 2);
    const rtSub = roundTrip(sub);
    expect(rtSub).toBeInstanceOf(F16);
    expect(rtSub.byteOffset).toBe(2);
    expect(rtSub.byteLength).toBe(4);
    expect(rtSub.buffer.byteLength).toBe(8);
    expect([...rtSub]).toEqual([2, 3]);
  });

  test("regressions: Map, Set, BigInt, NaN, Infinity, -0, cycles and shared references still round-trip", () => {
    const shared = { tag: "shared" };
    const cyclic: Record<string, unknown> = { name: "root" };
    cyclic["self"] = cyclic;
    const rt = roundTrip({
      map: new Map([["k", new Set([1, 2])]]),
      big: 12345678901234567890n,
      nan: NaN,
      inf: Infinity,
      negInf: -Infinity,
      negZero: -0,
      sharedA: shared,
      sharedB: shared,
      cyclic,
      when: new Date(99),
    });
    expect(rt.map).toBeInstanceOf(Map);
    expect(rt.map.get("k")).toBeInstanceOf(Set);
    expect([...(rt.map.get("k") as Set<number>)]).toEqual([1, 2]);
    expect(rt.big).toBe(12345678901234567890n);
    expect(Number.isNaN(rt.nan)).toBe(true);
    expect(rt.inf).toBe(Infinity);
    expect(rt.negInf).toBe(-Infinity);
    expect(Object.is(rt.negZero, -0)).toBe(true);
    expect(rt.sharedA).toBe(rt.sharedB);
    expect(rt.cyclic.self).toBe(rt.cyclic);
    expect(rt.when).toBeInstanceOf(Date);
    expect(rt.when.getTime()).toBe(99);
  });
});
