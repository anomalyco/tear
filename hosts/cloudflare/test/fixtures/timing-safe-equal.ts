/**
 * A Worker that calls `crypto.subtle.timingSafeEqual()` in every way the table below lists, and
 * answers with the calls that didn't go as listed. The table was recorded from workerd
 * 1.20261216.1: there, with `nodejs_compat` for `Buffer`, this same file answers `wrong: []`.
 */
import { Buffer } from "node:buffer";

type Compare = (...args: unknown[]) => unknown;
const subtle = crypto.subtle as unknown as { timingSafeEqual: Compare };
const compare: Compare = (...args) => subtle.timingSafeEqual(...args);

const LENGTHS = "TypeError: Input buffers must have the same byte length.";
const RECEIVER =
  "TypeError: Illegal invocation: function called with incorrect `this` reference. See https://developers.cloudflare.com/workers/observability/errors/#illegal-invocation-errors for details.";
const notBuffer = (parameter: number) => `TypeError: Failed to execute 'timingSafeEqual' on 'SubtleCrypto': parameter ${parameter} is not of type 'BufferSource'.`;

const u8 = (...bytes: number[]) => new Uint8Array(bytes);
const ab = (...bytes: number[]) => u8(...bytes).buffer;
const view = (...bytes: number[]) => new DataView(ab(...bytes));
const shared = (...bytes: number[]) => {
  const buffer = new SharedArrayBuffer(bytes.length);
  new Uint8Array(buffer).set(bytes);
  return buffer;
};
/** What `make` returns for a buffer of 1 to 8, which is then detached. */
const detached = <T>(make: (buffer: ArrayBuffer) => T): T => {
  const buffer = ab(1, 2, 3, 4, 5, 6, 7, 8);
  const value = make(buffer);
  structuredClone(buffer, { transfer: [buffer] });
  return value;
};
/** What `make` returns for a buffer of 1 to 4, which is then resized to `size`. */
const resized = <T>(size: number, make: (buffer: ArrayBuffer) => T): T => {
  const buffer = new ArrayBuffer(4, { maxByteLength: 8 });
  new Uint8Array(buffer).set([1, 2, 3, 4]);
  const value = make(buffer);
  buffer.resize(size);
  return value;
};
const own = (key: string, property: PropertyDescriptor) => Object.defineProperty(u8(1, 2, 3), key, property);

type Case = readonly [name: string, call: () => unknown, outcome: unknown];
const cases: Case[] = [
  ["equal ArrayBuffers", () => compare(ab(1, 2), ab(1, 2)), true],
  ["unequal ArrayBuffers", () => compare(ab(1, 2), ab(1, 3)), false],
  ["equal Uint8Arrays", () => compare(u8(1, 2, 3), u8(1, 2, 3)), true],
  ["a different first byte", () => compare(u8(9, 2, 3), u8(1, 2, 3)), false],
  ["a different last byte", () => compare(u8(1, 2, 3), u8(1, 2, 9)), false],
  ["equal Int32Arrays", () => compare(new Int32Array([1, -2]), new Int32Array([1, -2])), true],
  ["unequal Int32Arrays", () => compare(new Int32Array([1, -2]), new Int32Array([1, -3])), false],
  ["equal DataViews", () => compare(view(1, 2), view(1, 2)), true],
  ["unequal DataViews", () => compare(view(1, 2), view(1, 3)), false],
  ["equal Buffers", () => compare(Buffer.from("token"), Buffer.from("token")), true],
  ["unequal Buffers", () => compare(Buffer.from("token"), Buffer.from("tokem")), false],
  ["0 and -0", () => compare(new Float64Array([0]), new Float64Array([-0])), false],
  ["NaN and NaN", () => compare(new Float64Array([NaN]), new Float64Array([NaN])), true],

  ["slices whose surroundings differ", () => compare(u8(7, 1, 2, 7).subarray(1, 3), u8(8, 8, 1, 2).subarray(2)), true],
  ["slices that differ", () => compare(u8(7, 1, 2, 7).subarray(1, 3), u8(8, 8, 1, 3).subarray(2)), false],
  ["a DataView slice", () => compare(new DataView(ab(9, 1, 2, 9), 1, 2), u8(1, 2)), true],
  ["an ArrayBuffer and a Uint8Array", () => compare(ab(1, 2), u8(1, 2)), true],
  ["an ArrayBuffer and a DataView", () => compare(ab(1, 2), view(1, 2)), true],
  ["a DataView and an Int32Array", () => compare(view(1, 0, 0, 0), new Int32Array([1])), true],
  ["a Uint16Array and as many bytes", () => compare(new Uint16Array([1, 2]), u8(1, 0, 2, 0)), true],
  ["a Uint16Array and as many elements", () => compare(new Uint16Array([1, 2]), u8(1, 2)), LENGTHS],

  ["empty Uint8Arrays", () => compare(u8(), u8()), true],
  ["empty ArrayBuffers", () => compare(ab(), ab()), true],
  ["an empty buffer, then one byte", () => compare(u8(), u8(0)), LENGTHS],
  ["one byte, then an empty buffer", () => compare(u8(0), u8()), LENGTHS],
  ["a prefix", () => compare(u8(1, 2), u8(1, 2, 3)), LENGTHS],

  ["a detached ArrayBuffer and no bytes", () => compare(detached((b) => b), u8()), true],
  ["a detached ArrayBuffer and its old bytes", () => compare(detached((b) => b), u8(1, 2, 3, 4, 5, 6, 7, 8)), LENGTHS],
  ["a detached Uint8Array and no bytes", () => compare(detached((b) => new Uint8Array(b)), u8()), true],
  ["no bytes and a detached DataView", () => compare(u8(), detached((b) => new DataView(b))), true],
  ["a Uint8Array out of bounds and no bytes", () => compare(resized(1, (b) => new Uint8Array(b, 2, 2)), u8()), true],
  ["a DataView out of bounds and no bytes", () => compare(resized(1, (b) => new DataView(b, 2, 2)), u8()), true],
  ["a DataView out of bounds and its old bytes", () => compare(resized(1, (b) => new DataView(b, 2, 2)), u8(3, 4)), LENGTHS],
  ["a shrunk ArrayBuffer", () => compare(resized(2, (b) => b), u8(1, 2)), true],
  ["a shrunk DataView", () => compare(resized(3, (b) => new DataView(b, 1)), u8(2, 3)), true],
  ["a grown Uint8Array", () => compare(resized(5, (b) => new Uint8Array(b)), u8(1, 2, 3, 4, 0)), true],

  ["a SharedArrayBuffer first", () => compare(shared(1, 2), u8(1, 2)), notBuffer(1)],
  ["a SharedArrayBuffer second", () => compare(u8(1, 2), shared(1, 2)), notBuffer(2)],
  ["an equal view of shared memory", () => compare(new Uint8Array(shared(1, 2)), u8(1, 2)), true],
  ["an unequal view of shared memory", () => compare(new DataView(shared(1, 2)), u8(1, 3)), false],

  ["its own byteLength", () => compare(own("byteLength", { value: 1 }), u8(1, 2, 3)), true],
  ["its own byteOffset", () => compare(own("byteOffset", { value: 1 }), u8(1, 2, 3)), true],
  ["its own buffer", () => compare(own("buffer", { value: ab(9, 9, 9) }), u8(1, 2, 3)), true],
  ["no prototype", () => compare(Object.setPrototypeOf(u8(1, 2, 3), null), u8(1, 2, 3)), true],
  ["another ArrayBuffer.isView", () => {
    const { isView } = ArrayBuffer;
    ArrayBuffer.isView = (() => false) as unknown as typeof isView;
    try {
      return compare(u8(1), u8(1));
    } finally {
      ArrayBuffer.isView = isView;
    }
  }, true],

  ...Object.entries({
    null: null,
    undefined: undefined,
    "a string": "abc",
    "a number": 3,
    "an object": {},
    "an array": [1, 2, 3],
    "an object shaped like a view": { buffer: ab(1, 2, 3), byteOffset: 0, byteLength: 3 },
    "an object with Uint8Array's prototype": Object.create(Uint8Array.prototype),
    "a proxy of a Uint8Array": new Proxy(u8(1, 2, 3), {}),
  }).flatMap(([name, value]): Case[] => [
    [`${name} first`, () => compare(value, u8(1, 2, 3)), notBuffer(1)],
    [`${name} second`, () => compare(u8(1, 2, 3), value), notBuffer(2)],
    [`${name} twice`, () => compare(value, value), notBuffer(1)],
  ]),
  ["no arguments", () => compare(), notBuffer(1)],
  ["one argument", () => compare(u8(1)), notBuffer(2)],
  ["a third argument", () => compare(u8(1), u8(1), "ignored"), true],

  ["called on its own", () => (0, subtle.timingSafeEqual)(u8(1), u8(1)), RECEIVER],
  ["called on its own with no buffers", () => (0, subtle.timingSafeEqual)(), RECEIVER],
  ["called on crypto", () => subtle.timingSafeEqual.call(crypto, u8(1), u8(1)), RECEIVER],
  ["called on the prototype", () => Object.getPrototypeOf(subtle).timingSafeEqual(u8(1), u8(1)), RECEIVER],
  ["called on an object that inherits from crypto.subtle", () => Object.create(subtle).timingSafeEqual(u8(1), u8(1)), RECEIVER],
  ["bound to crypto.subtle", () => subtle.timingSafeEqual.bind(subtle)(u8(1), u8(1)), true],

  ["its property", () => {
    const { value, ...flags } = Object.getOwnPropertyDescriptor(SubtleCrypto.prototype, "timingSafeEqual")!;
    return JSON.stringify([Object.hasOwn(subtle, "timingSafeEqual"), flags, value.name, value.length, "prototype" in value]);
  }, '[false,{"writable":true,"enumerable":true,"configurable":true},"timingSafeEqual",0,false]'],
];

/** What a call returned, or what it threw. */
function outcomeOf(call: () => unknown): unknown {
  try {
    return call();
  } catch (err) {
    return String(err);
  }
}

// Unlike I/O, workerd allows this at the top of a Worker's file.
const atTop = outcomeOf(() => compare(u8(1), u8(1)));

export function check() {
  const wrong = cases.flatMap(([name, call, expected]) => {
    const outcome = outcomeOf(call);
    return outcome === expected ? [] : [{ name, expected, outcome }];
  });
  return { atTop, wrong };
}

export class Room {
  async fetch() {
    return Response.json(check());
  }
}

interface Env {
  ROOM: { idFromName(name: string): unknown; get(id: unknown): { fetch(request: Request): Promise<Response> } };
}

export default {
  async fetch(request: Request, env: Env) {
    if (new URL(request.url).pathname === "/room") return env.ROOM.get(env.ROOM.idFromName("a")).fetch(request);
    return Response.json(check());
  },
};
