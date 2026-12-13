/**
 * Deterministic structured-clone JSON codec for Durable Object storage (`T70`) and Queue `v8`
 * message bodies (`T69`). Preserves `Date`, `Map`, `Set`, `RegExp`, `BigInt`, `ArrayBuffer`,
 * all TypedArrays, `undefined`, `NaN`, `Infinity`, `-Infinity`, `-0`, shared DAG references,
 * and object/array cycles, while remaining backwards-compatible with plain JSON values.
 *
 * Known gaps, deliberately not encoded here: an `Error` value falls through to a plain object of
 * its enumerable properties, and two views over one buffer decode over separate buffers. Both
 * need the shared-reference scan to traverse non-enumerable Error fields and buffer identity
 * through views, which that scan currently exempts; that is a format change of its own, not a
 * tag addition, so it stays split out rather than half-encoded here.
 */

const TAG = "$tear_sc";

type TypedArrayCtor =
  | Int8ArrayConstructor
  | Uint8ArrayConstructor
  | Uint8ClampedArrayConstructor
  | Int16ArrayConstructor
  | Uint16ArrayConstructor
  | Int32ArrayConstructor
  | Uint32ArrayConstructor
  | Float32ArrayConstructor
  | Float64ArrayConstructor
  | BigInt64ArrayConstructor
  | BigUint64ArrayConstructor;

const TYPED_ARRAYS: Record<string, TypedArrayCtor> = {
  Int8Array,
  Uint8Array,
  Uint8ClampedArray,
  Int16Array,
  Uint16Array,
  Int32Array,
  Uint32Array,
  Float32Array,
  Float64Array,
  BigInt64Array,
  BigUint64Array,
};

// Float16Array is newer than this package's ES2023 lib types: add it where the runtime has it, so
// its views decode as themselves instead of falling back to a Uint8Array of the raw bytes.
const float16Ctor = (globalThis as unknown as { Float16Array?: TypedArrayCtor }).Float16Array;
if (float16Ctor !== undefined) TYPED_ARRAYS["Float16Array"] = float16Ctor;

function setOwnProp(obj: Record<string, unknown>, key: string, value: unknown): void {
  if (key === "__proto__") {
    Object.defineProperty(obj, key, { value, writable: true, enumerable: true, configurable: true });
  } else {
    obj[key] = value;
  }
}

function toBase64(bytes: Uint8Array): string {
  return Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength).toString("base64");
}

function fromBase64(b64: string): Uint8Array {
  const buf = Buffer.from(b64, "base64");
  const out = new Uint8Array(buf.byteLength);
  out.set(buf);
  return out;
}

function isNonCloneableObject(obj: object): boolean {
  return obj instanceof WeakMap || obj instanceof WeakSet || obj instanceof Promise;
}

/** First pass: collects every object/array/Map/Set visited >= 2 times (DAGs and cycles). */
function findSharedOrCyclic(root: unknown): Set<object> {
  const visited = new Set<object>();
  const shared = new Set<object>();

  function scan(v: unknown): void {
    if (v === null || typeof v !== "object") return;
    if (isNonCloneableObject(v)) return;
    if (v instanceof Date || v instanceof RegExp || v instanceof ArrayBuffer || ArrayBuffer.isView(v)) return;
    if (visited.has(v)) {
      shared.add(v);
      return;
    }
    visited.add(v);
    if (v instanceof Map) {
      for (const [k, val] of v.entries()) {
        scan(k);
        scan(val);
      }
      return;
    }
    if (v instanceof Set) {
      for (const item of v.values()) scan(item);
      return;
    }
    if (Array.isArray(v)) {
      for (let i = 0; i < v.length; i++) scan(v[i]);
      return;
    }
    for (const val of Object.values(v as Record<string, unknown>)) scan(val);
  }

  scan(root);
  return shared;
}

/** Encodes a JS value into a JSON-safe tagged representation that preserves structured-clone types, DAGs, and cycles. */
export function encodeStructured(value: unknown): unknown {
  const shared = findSharedOrCyclic(value);
  const seen = new Map<object, number>();
  let nextId = 1;

  function visit(v: unknown): unknown {
    if (v === null || typeof v === "string" || typeof v === "boolean") return v;
    if (v === undefined) return { [TAG]: "undef" };
    if (typeof v === "number") {
      if (Number.isNaN(v)) return { [TAG]: "num", v: "NaN" };
      if (v === Infinity) return { [TAG]: "num", v: "Inf" };
      if (v === -Infinity) return { [TAG]: "num", v: "-Inf" };
      if (Object.is(v, -0)) return { [TAG]: "num", v: "-0" };
      return v;
    }
    if (typeof v === "bigint") return { [TAG]: "bigint", v: v.toString() };
    if (typeof v === "function" || typeof v === "symbol") {
      throw new DOMException(`Value of type ${typeof v} cannot be cloned.`, "DataCloneError");
    }
    const obj = v as object;
    if (isNonCloneableObject(obj)) {
      throw new DOMException(`Value of type ${obj.constructor.name} cannot be cloned.`, "DataCloneError");
    }
    const ref = seen.get(obj);
    if (ref !== undefined) return { [TAG]: "ref", id: ref };

    if (obj instanceof Date) {
      const time = obj.getTime();
      // An invalid date's time is NaN, which JSON turns to null (and then the epoch on decode):
      // tag it as a string instead, like the number tags above, and keep numeric times numeric.
      return { [TAG]: "date", v: Number.isNaN(time) ? "NaN" : time };
    }
    if (obj instanceof RegExp) return { [TAG]: "regexp", s: obj.source, f: obj.flags };
    if (obj instanceof ArrayBuffer) return { [TAG]: "ab", v: toBase64(new Uint8Array(obj)) };
    if (Buffer.isBuffer(obj)) {
      const bytes = new Uint8Array(obj.buffer, obj.byteOffset, obj.byteLength);
      return { [TAG]: "view", t: "Uint8Array", v: toBase64(bytes) };
    }
    if (ArrayBuffer.isView(obj)) {
      const name = obj.constructor.name;
      if (obj.byteOffset === 0 && obj.byteLength === obj.buffer.byteLength) {
        const bytes = new Uint8Array(obj.buffer, obj.byteOffset, obj.byteLength);
        return { [TAG]: "view", t: name, v: toBase64(bytes) };
      }
      const full = new Uint8Array(obj.buffer);
      return { [TAG]: "view", t: name, b: toBase64(full), o: obj.byteOffset, l: obj.byteLength };
    }

    const id = nextId++;
    seen.set(obj, id);

    if (obj instanceof Map) {
      const entries: [unknown, unknown][] = [];
      for (const [k, val] of obj.entries()) entries.push([visit(k), visit(val)]);
      return { [TAG]: "map", id, v: entries };
    }
    if (obj instanceof Set) {
      const items: unknown[] = [];
      for (const item of obj.values()) items.push(visit(item));
      return { [TAG]: "set", id, v: items };
    }
    if (Array.isArray(obj)) {
      // Array.from preserves sparse array holes as `undefined` (tagged as { [TAG]: "undef" }).
      const items = Array.from(obj, (x) => visit(x));
      if (shared.has(obj)) return { [TAG]: "arr", id, v: items };
      return items;
    }
    // Protocol frames forbid raw "__proto__" object keys (T76): encode objects with an own
    // "__proto__" property as a tagged entry list so both storage and default observe() stay valid.
    if (Object.hasOwn(obj, "__proto__")) {
      const pairs: [string, unknown][] = [];
      for (const [k, val] of Object.entries(obj)) pairs.push([k, visit(val)]);
      return { [TAG]: "obj-entries", id, v: pairs };
    }
    const entries: Record<string, unknown> = {};
    for (const [k, val] of Object.entries(obj)) setOwnProp(entries, k, visit(val));
    if (Object.hasOwn(entries, TAG) || shared.has(obj)) return { [TAG]: "obj", id, v: entries };
    return entries;
  }

  return visit(value);
}

/** Decodes a value produced by `encodeStructured` (or any plain JSON value). */
export function decodeStructured(raw: unknown): unknown {
  const byId = new Map<number, unknown>();

  function visit(v: unknown): unknown {
    if (v === null || typeof v !== "object") return v;
    if (Array.isArray(v)) return v.map((x) => visit(x));
    const rec = v as Record<string, unknown>;
    const kind = Object.hasOwn(rec, TAG) ? rec[TAG] : undefined;
    if (typeof kind !== "string") {
      const out: Record<string, unknown> = {};
      for (const [k, val] of Object.entries(rec)) setOwnProp(out, k, visit(val));
      return out;
    }
    switch (kind) {
      case "undef":
        return undefined;
      case "num":
        if (rec["v"] === "NaN") return NaN;
        if (rec["v"] === "Inf") return Infinity;
        if (rec["v"] === "-Inf") return -Infinity;
        return -0;
      case "bigint":
        return BigInt(rec["v"] as string);
      case "date":
        return new Date(rec["v"] === "NaN" || rec["v"] === null ? NaN : (rec["v"] as number));
      case "regexp":
        return new RegExp(rec["s"] as string, rec["f"] as string);
      case "ab":
        return fromBase64(rec["v"] as string).buffer;
      case "view": {
        const name = rec["t"] as string;
        if (typeof rec["b"] === "string") {
          const full = fromBase64(rec["b"] as string);
          const buf = full.buffer as ArrayBuffer;
          const byteOffset = rec["o"] as number;
          const byteLength = rec["l"] as number;
          if (name === "DataView") return new DataView(buf, byteOffset, byteLength);
          const Ctor = Object.hasOwn(TYPED_ARRAYS, name) ? TYPED_ARRAYS[name]! : Uint8Array;
          return new Ctor(buf, byteOffset, byteLength / Ctor.BYTES_PER_ELEMENT);
        }
        const bytes = fromBase64(rec["v"] as string);
        const buf = bytes.buffer as ArrayBuffer;
        if (name === "DataView") return new DataView(buf);
        const Ctor = Object.hasOwn(TYPED_ARRAYS, name) ? TYPED_ARRAYS[name]! : Uint8Array;
        return new Ctor(buf);
      }
      case "ref":
        return byId.get(rec["id"] as number);
      case "map": {
        const m = new Map<unknown, unknown>();
        byId.set(rec["id"] as number, m);
        for (const [k, val] of rec["v"] as [unknown, unknown][]) m.set(visit(k), visit(val));
        return m;
      }
      case "set": {
        const s = new Set<unknown>();
        byId.set(rec["id"] as number, s);
        for (const item of rec["v"] as unknown[]) s.add(visit(item));
        return s;
      }
      case "arr": {
        const a: unknown[] = [];
        byId.set(rec["id"] as number, a);
        for (const item of rec["v"] as unknown[]) a.push(visit(item));
        return a;
      }
      case "obj": {
        const o: Record<string, unknown> = {};
        byId.set(rec["id"] as number, o);
        for (const [k, val] of Object.entries(rec["v"] as Record<string, unknown>)) setOwnProp(o, k, visit(val));
        return o;
      }
      case "obj-entries": {
        const o: Record<string, unknown> = {};
        byId.set(rec["id"] as number, o);
        for (const [k, val] of rec["v"] as [string, unknown][]) setOwnProp(o, k, visit(val));
        return o;
      }
      default:
        return rec;
    }
  }

  return visit(raw);
}

export function serializeStructured(value: unknown): string {
  return JSON.stringify(encodeStructured(value));
}

export function deserializeStructured(json: string): unknown {
  return decodeStructured(JSON.parse(json));
}
