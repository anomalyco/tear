/**
 * Codec parity fixes with unambiguous structured-clone semantics: an invalid `Date` stays
 * invalid instead of becoming the epoch, and `Float16Array` round-trips as itself instead of
 * the raw bytes of a `Uint8Array`. Values that already round-trip are pinned as regressions.
 */
import { describe, expect, test } from "bun:test";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { deserializeStructured, serializeStructured } from "../src/codec.ts";
import { DoStore } from "../src/index.ts";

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

describe("parity: codec identity of dates, patterns and buffers", () => {
  // What structuredClone gives is what workerd's storage gives.
  const values: [string, () => object][] = [
    ["Date", () => new Date(1700000000000)],
    ["RegExp", () => /a+/gi],
    ["ArrayBuffer", () => new Uint8Array([1, 2, 3, 4]).buffer],
    ["Uint8Array", () => new Uint8Array([1, 2, 3, 4])],
    ["subarray", () => new Uint16Array([1, 2, 3, 4]).subarray(1, 3)],
    ["DataView", () => new DataView(new ArrayBuffer(8), 2, 4)],
    ["Buffer", () => Buffer.from("tear")],
  ];

  test("through Durable Object storage, one that appears twice comes back as one object", () => {
    const store = new DoStore(join(mkdtempSync(join(tmpdir(), "tear-cf-")), "identity.sqlite"));
    for (const [name, make] of values) {
      const value = make();
      store.put(name, { list: [value, value], map: new Map([["k", value]]), other: make() });
      const out = store.get(name) as { list: object[]; map: Map<string, object>; other: object };
      expect(out.list[0], name).toBe(out.list[1]!);
      expect(out.map.get("k"), name).toBe(out.list[0]!);
      expect(out.other, name).not.toBe(out.list[0]!);
      expect(out.list[0], name).toEqual(structuredClone(name === "Buffer" ? new Uint8Array(value as Buffer) : value));
      expect(out.other, name).toEqual(out.list[0]!);
    }
    store.close();
  });

  test("a change to one shows in the other", () => {
    const when = new Date(5);
    const bytes = new Uint8Array([1, 2]);
    const out = roundTrip({ a: when, b: when, c: bytes, d: bytes });
    out.a.setTime(7);
    out.c[0] = 9;
    expect(out.b.getTime()).toBe(7);
    expect(out.d[0]).toBe(9);
  });

  test("views over one buffer, and the buffer itself, decode over one buffer", () => {
    const buffer = new ArrayBuffer(8);
    const value = { head: new Uint8Array(buffer, 0, 4), tail: new Uint8Array(buffer, 4), words: new Uint16Array(buffer), view: new DataView(buffer, 2, 2), buffer };
    for (const out of [roundTrip(value), structuredClone(value)]) {
      expect(new Set([out.head.buffer, out.tail.buffer, out.words.buffer, out.view.buffer, out.buffer]).size).toBe(1);
      expect([out.head, out.tail, out.words, out.view].map((v) => [v.constructor.name, v.byteOffset, v.byteLength])).toEqual([
        ["Uint8Array", 0, 4],
        ["Uint8Array", 4, 4],
        ["Uint16Array", 0, 8],
        ["DataView", 2, 2],
      ]);
      out.words[2] = 0x0101;
      expect([...out.tail]).toEqual([1, 1, 0, 0]);
    }
  });

  test("Buffers from one pool are stored without the bytes around them", () => {
    expect(serializeStructured([Buffer.from("one"), Buffer.from("two")])).toBe(
      '[{"$tear_sc":"view","t":"Uint8Array","v":"b25l"},{"$tear_sc":"view","t":"Uint8Array","v":"dHdv"}]',
    );
  });

  test("a value without repeats is written as before, and lastIndex is 0 as structuredClone gives it", () => {
    expect(serializeStructured([new Date(1), /a/g, new ArrayBuffer(1)])).toBe(
      '[{"$tear_sc":"date","v":1},{"$tear_sc":"regexp","s":"a","f":"g"},{"$tear_sc":"ab","v":"AA=="}]',
    );
    const pattern = /a+/g;
    pattern.lastIndex = 3;
    const [first, second] = roundTrip([pattern, pattern]);
    expect(first).toBe(second!);
    expect(first!.lastIndex).toBe(structuredClone(pattern).lastIndex);
  });
});
