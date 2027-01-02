/**
 * Codec parity with structured-clone semantics: invalid `Date` values stay invalid,
 * `Float16Array` round-trips as itself, `Error` values keep their standard fields, custom
 * properties, causes, aggregate errors and reference identity, views over one `ArrayBuffer`
 * round-trip over one decoded buffer, `SharedArrayBuffer` keeps its type, and pool-sized
 * `Buffer` views preserve sharing or compact snapshots as documented. Values that already
 * round-trip are pinned as regressions.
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
    expect(Object.prototype.propertyIsEnumerable.call(rt, "stack")).toBe(true);
    expect(Object.prototype.propertyIsEnumerable.call(rt, "cause")).toBe(true);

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

  test("decoded error fields are enumerable in workerd order", () => {
    const typeErr = new TypeError("bad", { cause: "why" });
    (typeErr as unknown as Record<string, unknown>).code = "E";
    const rtType = roundTrip(typeErr);
    expect(Object.keys(rtType)).toEqual(["stack", "cause", "code"]);
    expect(Object.getOwnPropertyNames(rtType)).toEqual(["stack", "message", "cause", "code"]);
    expect(Object.keys({ ...rtType })).toEqual(["stack", "cause", "code"]);
    expect(Object.keys(JSON.parse(JSON.stringify(rtType)))).toEqual(["stack", "cause", "code"]);
    expect(Object.prototype.propertyIsEnumerable.call(rtType, "message")).toBe(false);
    expect(Object.prototype.propertyIsEnumerable.call(rtType, "stack")).toBe(true);
    expect(Object.prototype.propertyIsEnumerable.call(rtType, "cause")).toBe(true);
    expect(Object.prototype.propertyIsEnumerable.call(rtType, "code")).toBe(true);

    const named = new TypeError("bad", { cause: "why" });
    named.name = "Custom";
    (named as unknown as Record<string, unknown>).code = "E";
    const rtNamed = roundTrip(named);
    expect(Object.keys(rtNamed)).toEqual(["stack", "name", "cause", "code"]);
    expect(Object.getOwnPropertyNames(rtNamed)).toEqual(["stack", "message", "name", "cause", "code"]);
    expect(Object.keys({ ...rtNamed })).toEqual(["stack", "name", "cause", "code"]);
    expect(Object.keys(JSON.parse(JSON.stringify(rtNamed)))).toEqual(["stack", "name", "cause", "code"]);
    expect(Object.prototype.propertyIsEnumerable.call(rtNamed, "name")).toBe(true);
    expect(Object.prototype.propertyIsEnumerable.call(rtNamed, "message")).toBe(false);

    const agg = new AggregateError(["x"], "many", { cause: "why" });
    const rtAgg = roundTrip(agg);
    expect(Object.keys(rtAgg)).toEqual(["stack", "cause", "errors"]);
    expect(Object.getOwnPropertyNames(rtAgg)).toEqual(["stack", "message", "cause", "errors"]);
    expect(Object.keys({ ...rtAgg })).toEqual(["stack", "cause", "errors"]);
    expect(Object.keys(JSON.parse(JSON.stringify(rtAgg)))).toEqual(["stack", "cause", "errors"]);
    expect(Object.prototype.propertyIsEnumerable.call(rtAgg, "errors")).toBe(true);

    const aggCode = new AggregateError(["x"], "many", { cause: "why" });
    (aggCode as unknown as Record<string, unknown>).code = "E";
    const rtAggCode = roundTrip(aggCode);
    expect(Object.keys(rtAggCode)).toEqual(["stack", "cause", "errors", "code"]);
    expect(Object.getOwnPropertyNames(rtAggCode)).toEqual(["stack", "message", "cause", "errors", "code"]);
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

  test("deleted or undefined stack stays missing and absent own message stays absent", () => {
    const deleted = new Error("deleted stack");
    delete deleted.stack;
    const rtDeleted = roundTrip(deleted);
    expect(Object.hasOwn(rtDeleted, "stack")).toBe(false);
    expect(rtDeleted.stack).toBeUndefined();
    expect(rtDeleted.message).toBe("deleted stack");

    const undefinedStack = new Error("undefined stack");
    undefinedStack.stack = undefined;
    const rtUndefinedStack = roundTrip(undefinedStack);
    expect(Object.hasOwn(rtUndefinedStack, "stack")).toBe(true);
    expect(rtUndefinedStack.stack).toBeUndefined();

    expect(Object.hasOwn(new Error(), "message")).toBe(false);
    const rtBare = roundTrip(new Error());
    expect(Object.hasOwn(rtBare, "message")).toBe(false);
    expect(rtBare.message).toBe("");
    expect(typeof rtBare.stack).toBe("string");

    const empty = new Error("");
    expect(Object.hasOwn(empty, "message")).toBe(true);
    const rtEmpty = roundTrip(empty);
    expect(Object.hasOwn(rtEmpty, "message")).toBe(true);
    expect(rtEmpty.message).toBe("");
    expect(Object.prototype.propertyIsEnumerable.call(rtEmpty, "message")).toBe(false);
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

  test("SharedArrayBuffer and views over it keep their type and shared identity", () => {
    const sab = new SharedArrayBuffer(8);
    const bytes = new Uint8Array(sab);
    bytes.set([1, 2, 3, 4, 5, 6, 7, 8]);
    const u16 = new Uint16Array(sab, 2, 2);
    const dv = new DataView(sab, 4, 4);

    const rt = roundTrip({ sab, bytes, u16, dv });
    expect(rt.sab).toBeInstanceOf(SharedArrayBuffer);
    expect(rt.bytes).toBeInstanceOf(Uint8Array);
    expect(rt.bytes.buffer).toBeInstanceOf(SharedArrayBuffer);
    expect(rt.bytes.buffer).toBe(rt.sab);
    expect(rt.u16.buffer).toBe(rt.sab);
    expect(rt.dv.buffer).toBe(rt.sab);
    expect(rt.u16.byteOffset).toBe(2);
    expect(rt.u16.byteLength).toBe(4);
    expect(rt.u16.length).toBe(2);
    expect(rt.dv.byteOffset).toBe(4);
    expect(rt.dv.byteLength).toBe(4);
    expect([...rt.bytes]).toEqual([1, 2, 3, 4, 5, 6, 7, 8]);
    rt.bytes[0] = 0xaa;
    expect(new Uint8Array(rt.sab)[0]).toBe(0xaa);
    rt.dv.setUint8(0, 0xbb);
    expect(rt.bytes[4]).toBe(0xbb);

    const standalone = roundTrip(sab) as SharedArrayBuffer;
    expect(standalone).toBeInstanceOf(SharedArrayBuffer);
    expect([...new Uint8Array(standalone)]).toEqual([1, 2, 3, 4, 5, 6, 7, 8]);

    const view = roundTrip(new Uint8Array(sab, 0, 4)) as Uint8Array;
    expect(view.buffer).toBeInstanceOf(SharedArrayBuffer);
    expect(view.byteOffset).toBe(0);
    expect(view.byteLength).toBe(4);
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

describe("codec Buffer pooling and identity", () => {
  const poolSize = (Buffer as unknown as { poolSize: number }).poolSize;

  test("a standalone pool-sized Buffer snapshots its own bytes and keeps repeated identity", () => {
    const ab = new ArrayBuffer(poolSize);
    const b = Buffer.from(ab, 3, 4);
    b.set([9, 8, 7, 6]);
    const encoded = serializeStructured(b);
    expect(encoded.length).toBeLessThan(256);
    const rt = deserializeStructured(encoded) as Uint8Array;
    expect(rt).toBeInstanceOf(Uint8Array);
    expect(rt.byteOffset).toBe(0);
    expect(rt.byteLength).toBe(4);
    expect(rt.buffer.byteLength).toBe(4);
    expect([...rt]).toEqual([9, 8, 7, 6]);

    const repeated = roundTrip({ a: b, b });
    expect(repeated.a).toBe(repeated.b);
    expect(repeated.a.buffer.byteLength).toBe(4);
    expect([...repeated.b]).toEqual([9, 8, 7, 6]);
  });

  test("a pool-sized user ArrayBuffer stays shared with its Buffer view", () => {
    const ab = new ArrayBuffer(poolSize);
    const b = Buffer.from(ab, 2, 4);
    b.set([1, 2, 3, 4]);
    const rt = roundTrip({ ab, b });
    expect(rt.ab).toBeInstanceOf(ArrayBuffer);
    expect(rt.ab.byteLength).toBe(poolSize);
    expect(rt.b).toBeInstanceOf(Uint8Array);
    expect(rt.b.buffer).toBe(rt.ab);
    expect(rt.b.byteOffset).toBe(2);
    expect(rt.b.byteLength).toBe(4);
    expect([...rt.b]).toEqual([1, 2, 3, 4]);
    rt.b[0] = 0xaa;
    expect(new Uint8Array(rt.ab)[2]).toBe(0xaa);
    new Uint8Array(rt.ab)[3] = 0xbb;
    expect(rt.b[1]).toBe(0xbb);
  });

  test("a pool-sized Buffer shared with another view keeps the shared buffer", () => {
    const ab = new ArrayBuffer(poolSize);
    const b = Buffer.from(ab, 4, 4);
    const u = new Uint8Array(ab, 0, 8);
    b.set([1, 2, 3, 4]);
    const rt = roundTrip({ b, u });
    expect(rt.b).toBeInstanceOf(Uint8Array);
    expect(rt.u).toBeInstanceOf(Uint8Array);
    expect(rt.b.buffer).toBe(rt.u.buffer);
    expect(rt.b.buffer.byteLength).toBe(poolSize);
    expect(rt.b.byteOffset).toBe(4);
    expect(rt.b.byteLength).toBe(4);
    expect(rt.u.byteOffset).toBe(0);
    expect(rt.u.byteLength).toBe(8);
    rt.b[0] = 0xcc;
    expect(rt.u[4]).toBe(0xcc);
    rt.u[0] = 0xdd;
    expect(new Uint8Array(rt.b.buffer)[0]).toBe(0xdd);
  });

  test("repeated references to a user Buffer over a pool-sized ArrayBuffer keep identity", () => {
    const ab = new ArrayBuffer(poolSize);
    const same = Buffer.from(ab, 0, 4);
    same.set([5, 6, 7, 8]);
    const rt = roundTrip({ a: same, b: same });
    expect(rt.a).toBe(rt.b);
    expect(rt.a).toBeInstanceOf(Uint8Array);
    expect([...rt.a]).toEqual([5, 6, 7, 8]);
  });
});
