const TYPED_ARRAY: unknown = Object.getPrototypeOf(Uint8Array.prototype);

/**
 * Plain objects and dense arrays seen to have only ordinary fields, so a spread copies them whole.
 * Checking every field costs far more than the copy, and a constant is copied once per trial.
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
    return copyObject(value, seen);
  } catch {
    // Not what its prototype says (`Object.create(Map.prototype)`), or a detached buffer.
    seen.set(value, value);
    return value;
  }
}

function copyObject(value: object, seen: Map<object, unknown>): unknown {
  const keep = <T>(out: T): T => {
    seen.set(value, out);
    return out;
  };
  if (ordinary.has(value) && Object.isExtensible(value)) return copyOrdinary(value, seen);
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
  if (proto === DataView.prototype || Object.getPrototypeOf(proto) === TYPED_ARRAY) {
    const view = value as DataView | Uint8Array;
    const buffer = copyShared(view.buffer, seen);
    // The buffer is shared memory, or couldn't be copied.
    if (buffer === view.buffer) return keep(value);
    const View = proto.constructor as new (buffer: ArrayBufferLike, byteOffset: number, length: number) => object;
    return keep(new View(buffer, view.byteOffset, "length" in view ? view.length : view.byteLength));
  }
  return keep(value);
}

function copyFields(value: object, out: object, seen: Map<object, unknown>): object {
  const keys = Reflect.ownKeys(value);
  // `length` follows the indices, so at this place there are no holes and no other fields.
  let simple = Array.isArray(value)
    ? keys.length === value.length + 1 && keys[value.length] === "length"
    : Object.getPrototypeOf(value) !== null;
  for (const key of keys) {
    const field = Object.getOwnPropertyDescriptor(value, key)!;
    if ("value" in field) field.value = copyShared(field.value, seen);
    Object.defineProperty(out, key, field);
    const plain = field.writable && field.enumerable && field.configurable && typeof key === "string" && key !== "__proto__";
    if (!plain && !(key === "length" && Array.isArray(value) && field.writable)) simple = false;
  }
  if (!Object.isExtensible(value)) Object.preventExtensions(out);
  else if (simple) ordinary.add(value);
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
