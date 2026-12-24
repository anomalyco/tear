const TYPED_ARRAY: unknown = Object.getPrototypeOf(Uint8Array.prototype);

/**
 * A copy of a value that more than one trial receives, so a property that changes its argument
 * can't change what the next trial gets. Copies plain objects, arrays, `Map`, `Set`, `Date` and
 * typed arrays, at any depth. Anything else is returned as it is: functions and class instances
 * would lose their identity or private state, and a frozen object is already safe to share.
 */
export function copyShared<T>(value: T, seen?: Map<object, unknown>): T;
export function copyShared(value: unknown, seen = new Map<object, unknown>()): unknown {
  if (typeof value !== "object" || value === null || Object.isFrozen(value)) return value;
  if (seen.has(value)) return seen.get(value);
  const proto: unknown = Object.getPrototypeOf(value);
  if (proto === Date.prototype || (proto !== null && Object.getPrototypeOf(proto) === TYPED_ARRAY)) {
    const out = structuredClone(value);
    seen.set(value, out);
    return out;
  }
  if (proto === Map.prototype) {
    const out = new Map<unknown, unknown>();
    seen.set(value, out);
    for (const [k, v] of value as Map<unknown, unknown>) out.set(copyShared(k, seen), copyShared(v, seen));
    return out;
  }
  if (proto === Set.prototype) {
    const out = new Set<unknown>();
    seen.set(value, out);
    for (const v of value as Set<unknown>) out.add(copyShared(v, seen));
    return out;
  }
  if (proto !== null && proto !== Object.prototype && proto !== Array.prototype) return value;
  const out: object = Array.isArray(value) ? [] : (Object.create(proto as object | null) as object);
  seen.set(value, out);
  const fields: Record<PropertyKey, PropertyDescriptor> = Object.getOwnPropertyDescriptors(value);
  for (const key of Reflect.ownKeys(fields)) {
    const field = fields[key]!;
    if ("value" in field) field.value = copyShared(field.value, seen);
  }
  return Object.defineProperties(out, fields);
}
