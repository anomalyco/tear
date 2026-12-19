/**
 * Codec parity with structured-clone semantics: invalid `Date` values stay invalid,
 * `Float16Array` round-trips as itself, `Error` values keep their standard fields, custom
 * properties, causes, aggregate errors and reference identity, and views over one `ArrayBuffer`
 * round-trip over one decoded buffer. Values that already round-trip are pinned as regressions.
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

describe("codec error values", () => {
  test("Error keeps name, message, stack, cause and constructor", () => {
    const cause = { code: "E_ROOT", detail: [1, 2] };
    const original = new TypeError("bad value", { cause });
    original.stack = "TypeError: bad value\n    at probe";
    const rt = roundTrip(original);
    expect(rt).toBeInstanceOf(TypeError);
    expect(rt.name).toBe("TypeError");
    expect(rt.message).toBe("bad value");
    expect(rt.stack).toBe(original.stack);
    expect(rt.cause).toEqual(cause);
    expect(Object.prototype.propertyIsEnumerable.call(rt, "message")).toBe(false);
    expect(Object.prototype.propertyIsEnumerable.call(rt, "stack")).toBe(false);
    expect(Object.prototype.propertyIsEnumerable.call(rt, "cause")).toBe(false);

    const errors = [
      new Error("plain"),
      new EvalError("eval"),
      new RangeError("range"),
      new ReferenceError("reference"),
      new SyntaxError("syntax"),
      new URIError("uri"),
    ];
    for (const err of errors) {
      const decoded = roundTrip(err);
      expect(decoded.constructor).toBe(err.constructor);
      expect(decoded.name).toBe(err.name);
      expect(decoded.message).toBe(err.message);
      expect(decoded.stack).toBe(err.stack);
    }
  });

  test("subclasses, custom enumerable properties and AggregateError.errors round-trip", () => {
    class DomainError extends Error {
      code: string;
      constructor(message: string) {
        super(message);
        this.name = "DomainError";
        this.code = "E_DOMAIN";
      }
    }
    const domain = new DomainError("nope");
    const meta = { retriable: true };
    (domain as unknown as Record<string, unknown>).meta = meta;
    Object.defineProperty(domain, "__proto__", {
      value: { polluted: true },
      enumerable: true,
      writable: true,
      configurable: true,
    });
    const rtDomain = roundTrip(domain);
    expect(rtDomain).toBeInstanceOf(Error);
    expect(rtDomain.name).toBe("DomainError");
    expect(rtDomain.message).toBe("nope");
    const domainRecord = rtDomain as unknown as Record<string, unknown>;
    expect(domainRecord.code).toBe("E_DOMAIN");
    expect(domainRecord.meta).toEqual(meta);
    expect(domainRecord["__proto__"]).toEqual({ polluted: true });
    expect((domainRecord as { polluted?: unknown }).polluted).toBeUndefined();

    class SubTypeError extends TypeError {}
    const subType = roundTrip(new SubTypeError("sub"));
    expect(subType).toBeInstanceOf(TypeError);
    expect(subType.name).toBe("TypeError");
    expect(subType.message).toBe("sub");

    const agg = new AggregateError([new RangeError("first"), "second"], "many", { cause: "why" });
    const rtAgg = roundTrip(agg);
    expect(rtAgg).toBeInstanceOf(AggregateError);
    expect(rtAgg.name).toBe("AggregateError");
    expect(rtAgg.message).toBe("many");
    expect(rtAgg.cause).toBe("why");
    expect(rtAgg.errors).toHaveLength(2);
    expect(rtAgg.errors[0]).toBeInstanceOf(RangeError);
    expect((rtAgg.errors[0] as Error).message).toBe("first");
    expect(rtAgg.errors[1]).toBe("second");
  });

  test("errors participate in shared references and cycles through cause and properties", () => {
    const sharedCause = { tag: "shared" };
    const sharedError = new Error("shared", { cause: sharedCause });
    const dag = roundTrip({ error: sharedError, again: sharedError, cause: sharedCause });
    expect(dag.error).toBe(dag.again);
    expect(dag.error.cause).toBe(dag.cause);

    const causeLoop = new Error("loop");
    causeLoop.cause = causeLoop;
    const rtCauseLoop = roundTrip(causeLoop);
    expect(rtCauseLoop.cause).toBe(rtCauseLoop);

    const propLoop = new Error("prop loop");
    (propLoop as unknown as Record<string, unknown>).self = propLoop;
    const rtPropLoop = roundTrip(propLoop);
    expect((rtPropLoop as unknown as Record<string, unknown>).self).toBe(rtPropLoop);

    const root: Record<string, unknown> = { error: new Error("root loop") };
    (root.error as Error).cause = root;
    const rtRoot = roundTrip(root);
    expect((rtRoot.error as Error).cause).toBe(rtRoot);
  });

  test("old tagged payloads and plain JSON values still decode", () => {
    const legacyAb = deserializeStructured('{"$tear_sc":"ab","v":"AQID"}') as ArrayBuffer;
    expect(legacyAb).toBeInstanceOf(ArrayBuffer);
    expect([...new Uint8Array(legacyAb)]).toEqual([1, 2, 3]);

    const legacyWhole = deserializeStructured('{"$tear_sc":"view","t":"Uint8Array","v":"AQID"}') as Uint8Array;
    expect(legacyWhole).toBeInstanceOf(Uint8Array);
    expect([...legacyWhole]).toEqual([1, 2, 3]);

    const legacySlice = deserializeStructured(
      '{"$tear_sc":"view","t":"Uint16Array","b":"AQIDBA==","o":2,"l":2}',
    ) as Uint16Array;
    expect(legacySlice).toBeInstanceOf(Uint16Array);
    expect(legacySlice.byteOffset).toBe(2);
    expect(legacySlice.byteLength).toBe(2);
    expect(legacySlice.buffer.byteLength).toBe(4);

    const plain = deserializeStructured('{"name":"Error","message":"plain","nested":[1,2]}');
    expect(plain).toEqual({ name: "Error", message: "plain", nested: [1, 2] });
    expect(plain).not.toBeInstanceOf(Error);
  });
});

describe("codec shared ArrayBuffer identity", () => {
  test("views over one ArrayBuffer share the decoded buffer, offsets and mutations", () => {
    const ab = new ArrayBuffer(16);
    const bytes = new Uint8Array(ab, 0, 16);
    for (let i = 0; i < 16; i++) bytes[i] = i + 1;
    const head = new Uint8Array(ab, 0, 8);
    const dv = new DataView(ab, 4, 8);
    const u16 = new Uint16Array(ab, 8, 2);
    const tail = new Uint8Array(ab, 10, 4);
    const bufView = Buffer.from(ab, 2, 3);

    const rt = roundTrip({ ab, bytes, head, dv, u16, tail, bufView });
    expect(rt.ab).toBeInstanceOf(ArrayBuffer);
    expect(rt.bytes.buffer).toBe(rt.ab);
    expect(rt.head.buffer).toBe(rt.ab);
    expect(rt.dv.buffer).toBe(rt.ab);
    expect(rt.u16.buffer).toBe(rt.ab);
    expect(rt.tail.buffer).toBe(rt.ab);
    expect(rt.bufView.buffer).toBe(rt.ab);
    expect(rt.bufView).toBeInstanceOf(Uint8Array);
    expect(rt.bytes.byteOffset).toBe(0);
    expect(rt.bytes.byteLength).toBe(16);
    expect(rt.head.byteOffset).toBe(0);
    expect(rt.head.byteLength).toBe(8);
    expect(rt.dv.byteOffset).toBe(4);
    expect(rt.dv.byteLength).toBe(8);
    expect(rt.u16.byteOffset).toBe(8);
    expect(rt.u16.byteLength).toBe(4);
    expect(rt.u16.length).toBe(2);
    expect(rt.tail.byteOffset).toBe(10);
    expect(rt.tail.byteLength).toBe(4);
    expect(rt.bufView.byteOffset).toBe(2);
    expect(rt.bufView.byteLength).toBe(3);
    expect([...rt.head]).toEqual([1, 2, 3, 4, 5, 6, 7, 8]);
    expect([...rt.tail]).toEqual([11, 12, 13, 14]);
    expect([...rt.bufView]).toEqual([3, 4, 5]);

    rt.dv.setUint8(2, 0xab);
    expect(rt.head[6]).toBe(0xab);
    expect(rt.bytes[6]).toBe(0xab);
    rt.bytes[10] = 0xcd;
    expect(rt.tail[0]).toBe(0xcd);
    expect(rt.dv.getUint8(6)).toBe(0xcd);
    const u16Bytes = new Uint8Array(rt.u16.buffer, rt.u16.byteOffset, rt.u16.byteLength);
    u16Bytes[2] = 0xef;
    expect(rt.bytes[10]).toBe(0xef);
    rt.bufView[1] = 0x77;
    expect(rt.head[3]).toBe(0x77);
    expect(rt.bytes[3]).toBe(0x77);
  });

  test("repeated views and buffers decode as one object", () => {
    const ab = new ArrayBuffer(4);
    const view = new Uint8Array(ab);
    view.set([1, 2, 3, 4]);
    const rt = roundTrip({ ab, bufferAgain: ab, view, viewAgain: view });
    expect(rt.bufferAgain).toBe(rt.ab);
    expect(rt.view).toBe(rt.viewAgain);
    expect(rt.view.buffer).toBe(rt.ab);
    expect([...rt.view]).toEqual([1, 2, 3, 4]);
  });

  test("independent buffers stay independent", () => {
    const a = new Uint8Array([1, 2, 3]);
    const b = new Uint8Array([4, 5, 6]);
    const rt = roundTrip({ a, b });
    expect(rt.a.buffer).not.toBe(rt.b.buffer);
    rt.a[0] = 99;
    expect(rt.b[0]).toBe(4);
    expect([...rt.a]).toEqual([99, 2, 3]);
    expect([...rt.b]).toEqual([4, 5, 6]);

    const x = new ArrayBuffer(4);
    const y = x.slice(0);
    const rt2 = roundTrip({ x, y });
    expect(rt2.x).not.toBe(rt2.y);
  });
});
