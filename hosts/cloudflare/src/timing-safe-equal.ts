/** `crypto.subtle.timingSafeEqual()`, which workerd adds to WebCrypto and Bun and Node lack. */
import { timingSafeEqual as sameBytes, webcrypto } from "node:crypto";
import { types } from "node:util";
import { bufferBytes } from "./buffers.ts";

const NAME = "timingSafeEqual";
const subtle = webcrypto.subtle;
const proto = Object.getPrototypeOf(subtle) as object;
const byteLength = Object.getOwnPropertyDescriptor(Object.getPrototypeOf(Uint8Array.prototype) as object, "byteLength")!.get!;

function argumentBytes(args: readonly unknown[], index: number): Uint8Array {
  const value = index < args.length ? args[index] : undefined;
  // workerd takes a view of shared memory, but not a `SharedArrayBuffer` itself.
  const bytes = types.isSharedArrayBuffer(value) ? null : bufferBytes(value);
  if (bytes === null) throw new TypeError(`Failed to execute '${NAME}' on 'SubtleCrypto': parameter ${index + 1} is not of type 'BufferSource'.`);
  return bytes;
}

/** Puts a fresh method on `SubtleCrypto.prototype`, clears any shadowing own property, and returns a restore callback. */
export function installTimingSafeEqual(): () => void {
  const beforeProto = Object.getOwnPropertyDescriptor(proto, NAME);
  const beforeOwn = Object.getOwnPropertyDescriptor(subtle, NAME);
  // A method with rest parameters, so its `length` is 0 and it can't be constructed, as on workerd.
  const { timingSafeEqual } = {
    timingSafeEqual(this: unknown, ...args: unknown[]): boolean {
      if (this !== subtle) {
        throw new TypeError(
          "Illegal invocation: function called with incorrect `this` reference. See https://developers.cloudflare.com/workers/observability/errors/#illegal-invocation-errors for details.",
        );
      }
      const a = argumentBytes(args, 0);
      const b = argumentBytes(args, 1);
      if (byteLength.call(a) !== byteLength.call(b)) throw new TypeError("Input buffers must have the same byte length.");
      return sameBytes(a, b);
    },
  };
  if (!Reflect.defineProperty(proto, NAME, { value: timingSafeEqual, writable: true, enumerable: true, configurable: true })) {
    throw new TypeError(`Failed to install '${NAME}' on 'SubtleCrypto.prototype'.`);
  }
  if (beforeOwn !== undefined && !Reflect.deleteProperty(subtle, NAME)) {
    if (beforeProto === undefined) Reflect.deleteProperty(proto, NAME);
    else Reflect.defineProperty(proto, NAME, beforeProto);
    throw new TypeError(`Failed to clear pre-existing own '${NAME}' on 'crypto.subtle'.`);
  }
  return () => {
    if (beforeOwn === undefined) Reflect.deleteProperty(subtle, NAME);
    else Reflect.defineProperty(subtle, NAME, beforeOwn);
    if (beforeProto === undefined) Reflect.deleteProperty(proto, NAME);
    else Reflect.defineProperty(proto, NAME, beforeProto);
  };
}
