/** Buffers an app can hand to `KV.put()` or `WebSocket.send()`, with the bytes workerd reads from each. */
import { runInNewContext } from "node:vm";

type Value = ArrayBuffer | ArrayBufferView;

/** Another realm's classes, made as the module loads: a running host refuses `node:vm`. */
const realm = runInNewContext("({ ArrayBuffer, SharedArrayBuffer, Uint8Array, DataView })") as Pick<typeof globalThis, "ArrayBuffer" | "SharedArrayBuffer" | "Uint8Array" | "DataView">;

export interface BufferCases {
  readonly values: Record<string, Value>;
  readonly bytes: Record<string, number[]>;
  /** Writes over every buffer that still has bytes: what was stored or sent before must not change. */
  overwrite(): void;
}

export function bufferCases(): BufferCases {
  const values: Record<string, Value> = {};
  const bytes: Record<string, number[]> = {};
  const buffers: ArrayBufferLike[] = [];
  const add = (name: string, value: Value, expected: number[]) => {
    values[name] = value;
    bytes[name] = expected;
  };
  const filled = <B extends ArrayBufferLike>(buffer: B): B => {
    new Uint8Array(buffer).forEach((_, i, all) => (all[i] = 97 + i));
    buffers.push(buffer);
    return buffer;
  };

  const detached = (name: string, view: (buffer: ArrayBuffer) => Value, buffer = new ArrayBuffer(8)) => {
    const value = view(filled(buffer));
    structuredClone(buffer, { transfer: [buffer] });
    add(`detached ${name}`, value, []);
  };
  detached("ArrayBuffer", (b) => b);
  detached("Uint8Array", (b) => new Uint8Array(b));
  detached("Uint8Array slice", (b) => new Uint8Array(b, 2, 4));
  detached("Buffer", (b) => Buffer.from(b));
  detached("Int32Array", (b) => new Int32Array(b));
  detached("BigInt64Array", (b) => new BigInt64Array(b));
  detached("DataView", (b) => new DataView(b));
  detached("ArrayBuffer of another realm", (b) => b, new realm.ArrayBuffer(8));
  detached("Uint8Array of another realm", (b) => new realm.Uint8Array(b), new realm.ArrayBuffer(8));
  detached("DataView of another realm", (b) => new realm.DataView(b), new realm.ArrayBuffer(8));

  const shrunk = (name: string, view: (buffer: ArrayBuffer) => Value, expected: number[]) => {
    const buffer = filled(new ArrayBuffer(8, { maxByteLength: 8 }));
    const value = view(buffer);
    buffer.resize(2);
    add(`shrunk ${name}`, value, expected);
  };
  shrunk("ArrayBuffer", (b) => b, [97, 98]);
  shrunk("Uint8Array out of bounds", (b) => new Uint8Array(b, 4, 4), []);
  shrunk("Int32Array out of bounds", (b) => new Int32Array(b, 4, 1), []);
  shrunk("DataView out of bounds", (b) => new DataView(b, 4, 4), []);
  shrunk("auto-length DataView out of bounds", (b) => new DataView(b, 4), []);
  shrunk("auto-length Uint8Array", (b) => new Uint8Array(b, 0), [97, 98]);
  shrunk("auto-length DataView", (b) => new DataView(b, 0), [97, 98]);

  const overridden = (name: string, properties: PropertyDescriptorMap) => {
    add(`Uint8Array with ${name}`, Object.defineProperties(new Uint8Array(filled(new ArrayBuffer(4)), 0, 2), properties), [97, 98]);
    add(`DataView with ${name}`, Object.defineProperties(new DataView(filled(new ArrayBuffer(4)), 0, 2), properties), [97, 98]);
  };
  overridden("its own byteOffset", { byteOffset: { value: 1 } });
  overridden("its own byteLength", { byteLength: { value: 1 } });
  overridden("a byteLength that throws", { byteLength: { get: () => { throw new Error("byteLength was read"); } } });
  overridden("its own buffer", { buffer: { value: new ArrayBuffer(4) } });
  overridden("its own toStringTag", { [Symbol.toStringTag]: { value: "Object" } });

  add("ArrayBuffer with its own slice", Object.defineProperty(filled(new ArrayBuffer(2)), "slice", { value: () => new ArrayBuffer(0) }), [97, 98]);
  add("Uint8Array slice", new Uint8Array(filled(new ArrayBuffer(4)), 1, 2), [98, 99]);
  add("DataView of another realm", new realm.DataView(filled(new realm.ArrayBuffer(4)), 1, 2), [98, 99]);
  add("SharedArrayBuffer", filled(new SharedArrayBuffer(2)) as unknown as ArrayBuffer, [97, 98]);
  add("SharedArrayBuffer of another realm", filled(new realm.SharedArrayBuffer(2)) as unknown as ArrayBuffer, [97, 98]);
  add("DataView of a SharedArrayBuffer", new DataView(filled(new SharedArrayBuffer(4)), 1, 2), [98, 99]);
  const growable = filled(Reflect.construct(SharedArrayBuffer, [2, { maxByteLength: 4 }]) as SharedArrayBuffer);
  add("auto-length Uint8Array of a grown SharedArrayBuffer", new Uint8Array(growable), [97, 98, 0]);
  growable.grow(3);
  add("grown SharedArrayBuffer", growable as unknown as ArrayBuffer, [97, 98, 0]);

  return {
    values,
    bytes,
    overwrite: () => {
      for (const buffer of buffers) if (buffer.byteLength > 0) new Uint8Array(buffer).fill(1);
    },
  };
}
