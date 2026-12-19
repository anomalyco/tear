/**
 * Deterministic structured-clone JSON codec for Durable Object storage (`T70`) and Queue `v8`
 * message bodies (`T69`). Preserves `Date`, `Map`, `Set`, `RegExp`, `BigInt`, `ArrayBuffer`,
 * `SharedArrayBuffer`, all TypedArrays/DataView (including views that share one buffer),
 * `Error` values, `undefined`, `NaN`, `Infinity`, `-Infinity`, `-0`, shared DAG references,
 * and object/array cycles, while remaining backwards-compatible with plain JSON values and
 * older tagged payloads.
 *
 * Errors decode to the matching standard constructor (`Error`, `EvalError`, `RangeError`,
 * `ReferenceError`, `SyntaxError`, `TypeError`, `URIError`, `AggregateError`). Subclass prototypes
 * are not recreated. Present core fields match workerd's own property order: `stack` is an
 * enumerable own property, `message` stays non-enumerable, then a custom `name`, `cause`,
 * AggregateError `errors` and own enumerable custom properties are enumerable own properties in
 * that order. Own `message` and `stack` presence and values survive encoding: an absent own
 * message or stack stays absent instead of gaining an empty message or a fresh stack. Own
 * enumerable properties other than those standard fields are preserved. DOMException is not
 * treated as an Error and keeps the plain-object path.
 *
 * Views share decoded buffers by reference, and `SharedArrayBuffer` values and views over them
 * stay `SharedArrayBuffer`. A Node `Buffer` is treated as a possible pool slab only when its
 * backing buffer is `Buffer.poolSize` bytes and longer than the Buffer. If that backing buffer is
 * not referenced directly or by any other view in the value, the Buffer snapshots its own bytes
 * into a compact buffer, and repeated references to that Buffer share the snapshot. If the backing
 * buffer is observable elsewhere in the value, the Buffer is encoded as a normal shared view so
 * sharing, byteOffset and byteLength survive. A real pooled Buffer whose slab is shared with
 * another view therefore still exposes that slab, which is the limit of this heuristic.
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

const ERROR_CTORS: Record<string, ErrorConstructor | undefined> = {
  Error,
  EvalError,
  RangeError,
  ReferenceError,
  SyntaxError,
  TypeError,
  URIError,
};

const ERROR_CORE_KEYS = new Set(["name", "message", "stack", "cause"]);

function setOwnProp(obj: Record<string, unknown>, key: string, value: unknown): void {
  if (key === "__proto__") {
    Object.defineProperty(obj, key, { value, writable: true, enumerable: true, configurable: true });
  } else {
    obj[key] = value;
  }
}

function setHiddenProp(obj: object, key: string, value: unknown): void {
  Object.defineProperty(obj, key, { value, writable: true, enumerable: false, configurable: true });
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

function isSharedArrayBuffer(obj: object): obj is SharedArrayBuffer {
  return typeof SharedArrayBuffer !== "undefined" && obj instanceof SharedArrayBuffer;
}

function isArrayBufferLike(obj: object): obj is ArrayBufferLike {
  return obj instanceof ArrayBuffer || isSharedArrayBuffer(obj);
}

// Bun's DOMException inherits from Error, but it is not an Error value for this codec.
function isErrorObject(obj: object): obj is Error {
  return obj instanceof Error && Object.prototype.toString.call(obj) !== "[object DOMException]";
}

function errorKind(obj: Error): string {
  if (typeof AggregateError !== "undefined" && obj instanceof AggregateError) return "AggregateError";
  if (obj instanceof EvalError) return "EvalError";
  if (obj instanceof RangeError) return "RangeError";
  if (obj instanceof ReferenceError) return "ReferenceError";
  if (obj instanceof SyntaxError) return "SyntaxError";
  if (obj instanceof TypeError) return "TypeError";
  if (obj instanceof URIError) return "URIError";
  return "Error";
}

function errorString(obj: object, key: string, fallback: string): string {
  const value = (obj as Record<string, unknown>)[key];
  if (typeof value === "string") return value;
  return value === undefined ? fallback : String(value);
}

function errorEnumerableProps(obj: object, kind: string): [string, unknown][] {
  const out: [string, unknown][] = [];
  for (const [key, value] of Object.entries(obj)) {
    if (ERROR_CORE_KEYS.has(key)) continue;
    if (kind === "AggregateError" && key === "errors") continue;
    out.push([key, value]);
  }
  return out;
}

// Node Buffer.from/allocUnsafe may draw a small Buffer from a shared pool slab. A pool-sized
// Buffer is snapshotted only when its backing buffer is not observable elsewhere in the value.
function isPoolSizedBuffer(obj: Uint8Array): boolean {
  const poolSize = (Buffer as unknown as { poolSize?: number }).poolSize;
  return (
    typeof poolSize === "number" &&
    obj.buffer.byteLength === poolSize &&
    obj.buffer.byteLength > obj.byteLength
  );
}

interface GraphScan {
  readonly shared: Set<object>;
  readonly bufferRefs: Map<ArrayBufferLike, Set<object>>;
}

/** First pass: collects shared/cyclic objects and which objects reference each buffer. */
function scanGraph(root: unknown): GraphScan {
  const visited = new Set<object>();
  const shared = new Set<object>();
  const bufferRefs = new Map<ArrayBufferLike, Set<object>>();

  function noteBuffer(buffer: ArrayBufferLike, referencer: object): void {
    let refs = bufferRefs.get(buffer);
    if (refs === undefined) {
      refs = new Set<object>();
      bufferRefs.set(buffer, refs);
    }
    refs.add(referencer);
  }

  function scan(v: unknown): void {
    if (v === null || typeof v !== "object") return;
    if (isNonCloneableObject(v)) return;
    if (isArrayBufferLike(v)) {
      noteBuffer(v, v);
      return;
    }
    if (ArrayBuffer.isView(v)) {
      if (isArrayBufferLike(v.buffer)) noteBuffer(v.buffer, v);
      return;
    }
    if (v instanceof Date || v instanceof RegExp) return;
    if (visited.has(v)) {
      shared.add(v);
      return;
    }
    visited.add(v);
    if (isErrorObject(v)) {
      const kind = errorKind(v);
      if (Object.hasOwn(v, "message")) scan((v as { message?: unknown }).message);
      if (Object.hasOwn(v, "stack")) scan((v as { stack?: unknown }).stack);
      if (Object.hasOwn(v, "cause")) scan((v as { cause?: unknown }).cause);
      if (kind === "AggregateError" && Object.hasOwn(v, "errors")) {
        scan((v as { errors?: unknown }).errors);
      }
      for (const [, val] of errorEnumerableProps(v, kind)) scan(val);
      return;
    }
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
  return { shared, bufferRefs };
}

/** Encodes a JS value into a JSON-safe tagged representation that preserves structured-clone types, DAGs, and cycles. */
export function encodeStructured(value: unknown): unknown {
  const { shared, bufferRefs } = scanGraph(value);
  const seen = new Map<object, number>();
  let nextId = 1;

  function bufferReferencedElsewhere(buffer: ArrayBufferLike, view: object): boolean {
    const refs = bufferRefs.get(buffer);
    if (refs === undefined) return false;
    for (const ref of refs) {
      if (ref !== view) return true;
    }
    return false;
  }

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
      const t = obj.getTime();
      return { [TAG]: "date", v: Number.isNaN(t) ? "NaN" : t };
    }
    if (obj instanceof RegExp) return { [TAG]: "regexp", s: obj.source, f: obj.flags };

    if (isErrorObject(obj)) {
      const id = nextId++;
      seen.set(obj, id);
      const kind = errorKind(obj);
      const rec: Record<string, unknown> = {
        [TAG]: "error",
        id,
        k: kind,
        n: errorString(obj, "name", "Error"),
      };
      if (Object.hasOwn(obj, "message")) rec["m"] = visit((obj as { message?: unknown }).message);
      if (Object.hasOwn(obj, "stack")) rec["s"] = visit((obj as { stack?: unknown }).stack);
      if (Object.hasOwn(obj, "cause")) rec["c"] = visit((obj as { cause?: unknown }).cause);
      if (kind === "AggregateError" && Object.hasOwn(obj, "errors")) {
        rec["e"] = visit((obj as { errors?: unknown }).errors);
      }
      const props = errorEnumerableProps(obj, kind);
      if (props.length > 0) rec["p"] = props.map(([key, val]) => [key, visit(val)]);
      return rec;
    }

    if (isArrayBufferLike(obj)) {
      const id = nextId++;
      seen.set(obj, id);
      return {
        [TAG]: isSharedArrayBuffer(obj) ? "sab" : "ab",
        id,
        v: toBase64(new Uint8Array(obj)),
      };
    }
    if (
      Buffer.isBuffer(obj) &&
      isPoolSizedBuffer(obj) &&
      !bufferReferencedElsewhere(obj.buffer, obj)
    ) {
      const id = nextId++;
      seen.set(obj, id);
      const bytes = new Uint8Array(obj.buffer, obj.byteOffset, obj.byteLength);
      return { [TAG]: "view", id, t: "Uint8Array", v: toBase64(bytes) };
    }
    if (ArrayBuffer.isView(obj)) {
      const id = nextId++;
      seen.set(obj, id);
      const name = Buffer.isBuffer(obj) ? "Uint8Array" : obj.constructor.name;
      return {
        [TAG]: "view",
        id,
        t: name,
        buf: visit(obj.buffer),
        o: obj.byteOffset,
        l: obj.byteLength,
      };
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

  function makeView(name: string, buffer: ArrayBufferLike, byteOffset: number, byteLength: number): ArrayBufferView {
    if (name === "DataView") return new DataView(buffer, byteOffset, byteLength);
    const Ctor = Object.hasOwn(TYPED_ARRAYS, name) ? TYPED_ARRAYS[name]! : Uint8Array;
    // Typed array constructors accept ArrayBufferLike at runtime, including SharedArrayBuffer.
    return new Ctor(buffer as ArrayBuffer, byteOffset, byteLength / Ctor.BYTES_PER_ELEMENT);
  }

  function makeError(kind: string): Error {
    if (kind === "AggregateError" && typeof AggregateError !== "undefined") {
      return new AggregateError([]);
    }
    const Ctor = Object.hasOwn(ERROR_CTORS, kind) ? ERROR_CTORS[kind]! : Error;
    return new Ctor();
  }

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
      case "ab": {
        const buffer = fromBase64(rec["v"] as string).buffer as ArrayBuffer;
        if (typeof rec["id"] === "number") byId.set(rec["id"] as number, buffer);
        return buffer;
      }
      case "sab": {
        const bytes = fromBase64(rec["v"] as string);
        const buffer = new SharedArrayBuffer(bytes.byteLength);
        new Uint8Array(buffer).set(bytes);
        if (typeof rec["id"] === "number") byId.set(rec["id"] as number, buffer);
        return buffer;
      }
      case "view": {
        const name = rec["t"] as string;
        let view: ArrayBufferView;
        if (Object.hasOwn(rec, "buf")) {
          const buffer = visit(rec["buf"]) as ArrayBufferLike;
          view = makeView(name, buffer, rec["o"] as number, rec["l"] as number);
        } else if (typeof rec["b"] === "string") {
          const full = fromBase64(rec["b"] as string);
          view = makeView(name, full.buffer as ArrayBuffer, rec["o"] as number, rec["l"] as number);
        } else {
          const bytes = fromBase64(rec["v"] as string);
          const buffer = bytes.buffer as ArrayBuffer;
          if (name === "DataView") {
            view = new DataView(buffer);
          } else {
            const Ctor = Object.hasOwn(TYPED_ARRAYS, name) ? TYPED_ARRAYS[name]! : Uint8Array;
            view = new Ctor(buffer);
          }
        }
        if (typeof rec["id"] === "number") byId.set(rec["id"] as number, view);
        return view;
      }
      case "error": {
        const errorKindName = typeof rec["k"] === "string" ? rec["k"] : "Error";
        const err = makeError(errorKindName);
        if (typeof rec["id"] === "number") byId.set(rec["id"] as number, err);
        // Drop constructor-created fields so own property insertion order matches workerd:
        // stack, message (hidden), custom name, cause, AggregateError errors, custom properties.
        for (const key of ["stack", "message", "originalLine", "originalColumn", "line", "column", "sourceURL"]) {
          Reflect.deleteProperty(err, key);
        }
        if (errorKindName === "AggregateError") Reflect.deleteProperty(err, "errors");
        const errRecord = err as unknown as Record<string, unknown>;
        if (Object.hasOwn(rec, "s")) setOwnProp(errRecord, "stack", visit(rec["s"]));
        if (Object.hasOwn(rec, "m")) setHiddenProp(err, "message", visit(rec["m"]));
        const name = rec["n"];
        if (typeof name === "string" && name !== err.name) setOwnProp(errRecord, "name", name);
        if (Object.hasOwn(rec, "c")) setOwnProp(errRecord, "cause", visit(rec["c"]));
        if (errorKindName === "AggregateError" && Object.hasOwn(rec, "e")) {
          setOwnProp(errRecord, "errors", visit(rec["e"]));
        }
        if (Array.isArray(rec["p"])) {
          for (const entry of rec["p"] as unknown[]) {
            if (!Array.isArray(entry)) continue;
            const [key, val] = entry as [unknown, unknown];
            if (typeof key !== "string") continue;
            setOwnProp(errRecord, key, visit(val));
          }
        }
        return err;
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
