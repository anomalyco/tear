/** The bytes of a buffer an app hands to a binding, read as workerd reads them. */
import { types } from "node:util";

/** A view class's own getters: a property set over one on a view doesn't change what they return. */
function slots(proto: object) {
  const getter = (key: string) => Object.getOwnPropertyDescriptor(proto, key)!.get!;
  return { buffer: getter("buffer"), byteOffset: getter("byteOffset"), byteLength: getter("byteLength") };
}

const RawUint8Array = Uint8Array;
const { isView } = ArrayBuffer;
const typedArray = slots(Object.getPrototypeOf(RawUint8Array.prototype) as object);
const dataView = slots(DataView.prototype);

/**
 * The bytes `value` covers, uncopied, if it's an `ArrayBuffer`, a `SharedArrayBuffer` or a view, of
 * any realm; otherwise null. As on workerd, a detached buffer has none, nor has a view of one or a
 * view that a resize left out of bounds.
 */
export function bufferBytes(value: unknown): Uint8Array | null {
  if (!types.isAnyArrayBuffer(value) && !isView(value)) return null;
  try {
    if (types.isAnyArrayBuffer(value)) return new RawUint8Array(value);
    const view = types.isDataView(value) ? dataView : typedArray;
    return new RawUint8Array(view.buffer.call(value), view.byteOffset.call(value), view.byteLength.call(value));
  } catch {
    // Nothing is copied here, so only a detached buffer or a view out of bounds throws.
    return new RawUint8Array(0);
  }
}

/**
 * An independent copy of the bytes `value` covers, without invoking overridable `Uint8Array`
 * methods such as `.slice()` or `.constructor`, or `null` if `value` is not a buffer or view.
 */
export function copyBufferBytes(value: unknown): Uint8Array | null {
  const view = bufferBytes(value);
  return view === null ? null : new RawUint8Array(view);
}
