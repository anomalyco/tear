const TYPED_ARRAY: unknown = Object.getPrototypeOf(Uint8Array.prototype);

/**
 * Node's `Buffer`, where the runtime has one. It is a `Uint8Array` subclass, so its prototype
 * sits one level below the typed array prototypes and the view check in `copyObject` misses it.
 */
const BufferCtor = (globalThis as { Buffer?: typeof Buffer }).Buffer;

/**
 * Plain objects and dense arrays inside a snapshot whose fields are all ordinary, so a spread or
 * `slice()` copies them whole. Checking every field costs far more than the copy. Nobody else holds
 * a snapshot, so what was checked stays true.
 */
const ordinary = new WeakSet<object>();

/**
 * A copy of a value that more than one trial receives, so a property that changes its argument
 * can't change what the next trial gets. Copies plain objects, arrays, `Map`, `Set`, `Date`,
 * `ArrayBuffer` and views over one, at any depth. Anything else is returned as it is: functions
 * and class instances would lose their identity or private state, and `Object.freeze` opts an
 * object out. Freezing is shallow, so what a frozen object holds stays shared too.
 *
 * Values copied with one `seen` keep the references between them.
 */
export function copyShared<T>(value: T, seen?: Map<object, unknown>): T;
export function copyShared(value: unknown, seen?: Map<object, unknown>): unknown {
  if (typeof value !== "object" || value === null || Object.isFrozen(value)) return value;
  seen ??= new Map();
  if (seen.has(value)) return seen.get(value);
  try {
    const out = copyObject(value, seen);
    if (out !== value && !Object.isExtensible(value)) Object.preventExtensions(out);
    return out;
  } catch {
    // Not what its prototype says (`Object.create(Map.prototype)`), or a detached buffer.
    seen.set(value, value);
    return value;
  }
}

/**
 * What a generator draws for `value`: a copy of it. Within a run, `snapshots` keeps the first copy,
 * and later draws copy that one instead, which is much faster.
 */
export function drawShared<T>(value: T, snapshots: WeakMap<object, unknown> | null): T {
  if (snapshots === null || typeof value !== "object" || value === null) return copyShared(value);
  if (!snapshots.has(value)) {
    const seen = new Map<object, unknown>();
    snapshots.set(value, copyShared(value, seen));
    for (const [from, to] of seen) if (to !== from && isOrdinary(to as object)) ordinary.add(to as object);
  }
  return copyShared(snapshots.get(value) as T);
}

function isOrdinary(value: object): boolean {
  const list = Array.isArray(value);
  if (Object.getPrototypeOf(value) !== (list ? Array.prototype : Object.prototype) || !Object.isExtensible(value)) return false;
  const keys = Reflect.ownKeys(value);
  // `length` follows the indices, so at this place there are no holes and nothing may come after it.
  if (list && (keys.length !== value.length + 1 || keys[value.length] !== "length")) return false;
  return keys.every((key) => {
    const field = Object.getOwnPropertyDescriptor(value, key)!;
    if (list && key === "length") return field.writable;
    return typeof key === "string" && key !== "__proto__" && field.writable && field.enumerable && field.configurable;
  });
}

function copyObject(value: object, seen: Map<object, unknown>): object {
  if (ordinary.has(value)) return copyOrdinary(value, seen);
  const keep = <T>(out: T): T => {
    seen.set(value, out);
    return out;
  };
  const proto = Object.getPrototypeOf(value) as object | null;
  if (proto === null || proto === Object.prototype || proto === Array.prototype) {
    return copyFields(value, keep(Array.isArray(value) ? [] : (Object.create(proto) as object)), seen);
  }
  if (proto === Map.prototype) {
    const entries = [...(value as Map<unknown, unknown>)];
    const out = keep(new Map<unknown, unknown>());
    for (const [k, v] of entries) out.set(copyShared(k, seen), copyShared(v, seen));
    return out;
  }
  if (proto === Set.prototype) {
    const items = [...(value as Set<unknown>)];
    const out = keep(new Set<unknown>());
    for (const v of items) out.add(copyShared(v, seen));
    return out;
  }
  if (proto === Date.prototype) return keep(new Date((value as Date).getTime()));
  if (proto === ArrayBuffer.prototype) {
    // A slice can't be resized, so a resizable buffer is shared.
    return keep((value as { resizable?: boolean }).resizable ? value : (value as ArrayBuffer).slice(0));
  }
  if (BufferCtor !== undefined && proto === BufferCtor.prototype) {
    const bytes = value as Buffer;
    const backing = bytes.buffer;
    if (bytes.byteLength !== backing.byteLength && seen.get(backing) === undefined) {
      // A view into a larger backing store, such as Node's pool: copy only this
      // Buffer's bytes, decided before the backing store is copied, so each draw
      // does not copy the whole pool. Sibling views over the pool are not kept
      // aliased, unlike the whole-buffer case below. Shared memory, detached and
      // resizable buffers stay shared, as in the ArrayBuffer branch above.
      const shared = typeof SharedArrayBuffer !== "undefined" && backing instanceof SharedArrayBuffer;
      if (shared || (backing as { detached?: boolean }).detached || (backing as { resizable?: boolean }).resizable) {
        return keep(value);
      }
      const out = new ArrayBuffer(bytes.byteLength);
      new Uint8Array(out).set(bytes);
      return keep(BufferCtor.from(out));
    }
    const buffer = copyShared(backing, seen);
    // The buffer is shared memory, or couldn't be copied.
    if (buffer === backing) return keep(value);
    return keep(BufferCtor.from(buffer, bytes.byteOffset, bytes.byteLength));
  }
  if (proto === DataView.prototype || Object.getPrototypeOf(proto) === TYPED_ARRAY) {
    const view = value as DataView | Uint8Array;
    const buffer = copyShared(view.buffer, seen);
    // The buffer is shared memory, or couldn't be copied.
    if (buffer === view.buffer) return keep(value);
    const View = proto.constructor as new (buffer: ArrayBufferLike, byteOffset: number, length: number) => object;
    return keep(new View(buffer, view.byteOffset, proto === DataView.prototype ? view.byteLength : (view as Uint8Array).length));
  }
  return keep(value);
}

function copyFields(value: object, out: object, seen: Map<object, unknown>): object {
  for (const key of Reflect.ownKeys(value)) {
    const field = Object.getOwnPropertyDescriptor(value, key)!;
    if ("value" in field) field.value = copyShared(field.value, seen);
    Object.defineProperty(out, key, field);
  }
  return out;
}

function copyOrdinary(value: object, seen: Map<object, unknown>): object {
  const out = (Array.isArray(value) ? value.slice() : { ...value }) as Record<PropertyKey, unknown>;
  seen.set(value, out);
  if (Array.isArray(out)) {
    for (let i = 0; i < out.length; i++) if (typeof out[i] === "object") out[i] = copyShared(out[i], seen);
  } else {
    for (const key of Object.keys(out)) if (typeof out[key] === "object") out[key] = copyShared(out[key], seen);
  }
  return out;
}
