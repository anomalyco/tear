/**
 * `crypto.subtle.timingSafeEqual()`, which workerd adds to WebCrypto: it does what workerd's does
 * (`fixtures/timing-safe-equal.ts` has the calls), and is gone once the trial is.
 */
import { afterEach, expect, test } from "bun:test";
import { installHooks, uninstallHooks } from "@tear/host";
import { builtins } from "@tear/host/builtins";
import { effect } from "@tear/host/effect";
import { cloudflare } from "../src/index.ts";
import { installPlatformGlobals, uninstallPlatformGlobals } from "../src/websocket.ts";
import { Rig } from "./helpers.ts";

const proto = SubtleCrypto.prototype as unknown as Record<string, unknown>;
const members = () => Object.getOwnPropertyDescriptors(proto);
const equal = (a: number, b: number) => Reflect.apply(proto["timingSafeEqual"] as () => boolean, crypto.subtle, [new Uint8Array([a]), new Uint8Array([b])]);

const undo: (() => unknown)[] = [];
afterEach(async () => {
  for (const step of undo.splice(0).reverse()) await step();
});

for (const [name, runtime] of [
  ["builtins()", () => builtins()],
  ["effect()", () => effect()],
  ["effect({ patchBuiltins: true })", () => effect({ patchBuiltins: true })],
] as const) {
  test(`a Worker and a Durable Object get workerd's timingSafeEqual on ${name}`, async () => {
    const before = members();
    const main = new URL("./fixtures/timing-safe-equal.ts", import.meta.url);
    const rig = new Rig(cloudflare({ main, bindings: [{ name: "ROOM", className: "Room" }], runtime: runtime() }));
    undo.push(() => rig.close());
    await rig.open();
    for (const path of ["/", "/room"]) {
      const conn = rig.send(path, "GET");
      for (const reply of await rig.run()) if (!reply.ok) throw new Error(reply.error.message);
      expect(JSON.parse(rig.response(conn)!.text)).toEqual({ atTop: true, wrong: [] });
    }
    await rig.close();
    expect(members()).toEqual(before);
  });
}

test("timingSafeEqual lasts until the last uninstall, every time, whatever the app put in its place", () => {
  const before = members();
  undo.push(uninstallPlatformGlobals, uninstallPlatformGlobals); // for a failure: otherwise none are left
  for (let round = 0; round < 2; round++) {
    installPlatformGlobals();
    installPlatformGlobals();
    uninstallPlatformGlobals();
    expect([equal(1, 1), equal(1, 2)]).toEqual([true, false]);
    proto["timingSafeEqual"] = () => "the app's";
    uninstallPlatformGlobals();
    expect(members()).toEqual(before);
  }
});

test("a timingSafeEqual that was there before is back after the uninstall", () => {
  const polyfill = { value: () => "the polyfill's", writable: false, enumerable: false, configurable: true };
  Object.defineProperty(proto, "timingSafeEqual", polyfill);
  undo.push(() => delete proto["timingSafeEqual"]);
  installPlatformGlobals();
  undo.push(uninstallPlatformGlobals);
  expect([equal(1, 1), equal(1, 2)]).toEqual([true, false]);
  undo.pop()!();
  expect(Object.getOwnPropertyDescriptor(proto, "timingSafeEqual")).toEqual(polyfill);
});

for (const first of ["the platform", "the hooks"]) {
  test(`timingSafeEqual works beside the WebCrypto hooks and is undone when ${first} came first and went first`, () => {
    const holder = {};
    const before = members();
    const platform = [installPlatformGlobals, uninstallPlatformGlobals] as const;
    const hooks = [() => installHooks(holder), () => uninstallHooks(holder)] as const;
    const [a, b] = first === "the platform" ? [platform, hooks] : [hooks, platform];
    a[0]();
    b[0]();
    try {
      expect([equal(1, 1), equal(1, 2)]).toEqual([true, false]);
    } finally {
      a[1]();
      b[1]();
    }
    expect(members()).toEqual(before);
  });
}

test("trial teardown clears own overrides on crypto.subtle, restores own polyfills, and allocates a fresh function", () => {
  const subtleObj = crypto.subtle as unknown as Record<string, unknown>;
  const beforeProto = members();
  const beforeOwn = Object.getOwnPropertyDescriptor(subtleObj, "timingSafeEqual");
  undo.push(() => {
    if (beforeOwn === undefined) delete subtleObj["timingSafeEqual"];
    else Object.defineProperty(subtleObj, "timingSafeEqual", beforeOwn);
  });

  // 1. Own override and expando property from trial 1 do not leak into trial 2.
  installPlatformGlobals();
  undo.push(uninstallPlatformGlobals);
  const firstFn = subtleObj["timingSafeEqual"] as Record<string, unknown>;
  firstFn["leaked"] = true;
  subtleObj["timingSafeEqual"] = () => true;
  undo.pop()!();
  expect(Object.getOwnPropertyDescriptor(subtleObj, "timingSafeEqual")).toBeUndefined();
  expect(members()).toEqual(beforeProto);

  installPlatformGlobals();
  undo.push(uninstallPlatformGlobals);
  const secondFn = subtleObj["timingSafeEqual"] as Record<string, unknown>;
  expect(secondFn).not.toBe(firstFn);
  expect(secondFn["leaked"]).toBeUndefined();
  expect((subtleObj["timingSafeEqual"] as (a: Uint8Array, b: Uint8Array) => boolean).call(crypto.subtle, new Uint8Array([1]), new Uint8Array([2]))).toBe(false);
  undo.pop()!();

  // 2. A pre-existing own polyfill on crypto.subtle is temporarily cleared during the trial and restored afterward.
  const ownPolyfill = { value: () => "own-polyfill", writable: true, enumerable: false, configurable: true };
  Object.defineProperty(subtleObj, "timingSafeEqual", ownPolyfill);
  installPlatformGlobals();
  undo.push(uninstallPlatformGlobals);
  expect(Object.getOwnPropertyDescriptor(subtleObj, "timingSafeEqual")).toBeUndefined();
  expect((subtleObj["timingSafeEqual"] as (a: Uint8Array, b: Uint8Array) => boolean).call(crypto.subtle, new Uint8Array([1]), new Uint8Array([2]))).toBe(false);
  undo.pop()!();
  expect(Object.getOwnPropertyDescriptor(subtleObj, "timingSafeEqual")).toEqual(ownPolyfill);
  delete subtleObj["timingSafeEqual"];

  // 3. Failed installation leaves installed count at 0 and restores state cleanly.
  const lockedProto = { value: () => "locked-proto", writable: false, enumerable: false, configurable: true };
  Object.defineProperty(proto, "timingSafeEqual", lockedProto);
  undo.push(() => delete proto["timingSafeEqual"]);
  const origDelete = Reflect.deleteProperty;
  Reflect.deleteProperty = ((target: object, key: PropertyKey) => (target === subtleObj && key === "timingSafeEqual" ? false : origDelete(target, key))) as typeof Reflect.deleteProperty;
  undo.push(() => { Reflect.deleteProperty = origDelete; });
  Object.defineProperty(subtleObj, "timingSafeEqual", { value: () => "stub", writable: true, enumerable: false, configurable: true });
  expect(() => installPlatformGlobals()).toThrow(TypeError);
  expect(Object.getOwnPropertyDescriptor(proto, "timingSafeEqual")).toEqual(lockedProto);
  Reflect.deleteProperty = origDelete;
  // uninstallPlatformGlobals must be a safe no-op after a failed install.
  uninstallPlatformGlobals();
  delete subtleObj["timingSafeEqual"];
  delete proto["timingSafeEqual"];

  // 4. Failure mid-install (e.g. read-only WebSocketPair) rolls back timingSafeEqual, own polyfill, and Response.
  const origResponse = globalThis.Response;
  const g = globalThis as unknown as Record<string, unknown>;
  const origWsPairDesc = Object.getOwnPropertyDescriptor(g, "WebSocketPair");
  Object.defineProperty(subtleObj, "timingSafeEqual", ownPolyfill);
  Object.defineProperty(g, "WebSocketPair", { value: "locked", writable: false, enumerable: false, configurable: true });
  undo.push(() => {
    if (origWsPairDesc === undefined) delete g["WebSocketPair"];
    else Object.defineProperty(g, "WebSocketPair", origWsPairDesc);
  });
  expect(() => installPlatformGlobals()).toThrow(TypeError);
  expect(globalThis.Response).toBe(origResponse);
  expect(Object.getOwnPropertyDescriptor(proto, "timingSafeEqual")).toBeUndefined();
  expect(Object.getOwnPropertyDescriptor(subtleObj, "timingSafeEqual")).toEqual(ownPolyfill);
  if (origWsPairDesc === undefined) delete g["WebSocketPair"];
  else Object.defineProperty(g, "WebSocketPair", origWsPairDesc);
  undo.pop();
  delete subtleObj["timingSafeEqual"];
});

test("a Worker that mutates crypto.subtle.timingSafeEqual does not affect the next trial", async () => {
  const before = members();
  const subtleObj = crypto.subtle as unknown as Record<string, unknown>;
  const main = new URL("./fixtures/timing-safe-equal.ts", import.meta.url);
  const rig1 = new Rig(cloudflare({ main, bindings: [{ name: "ROOM", className: "Room" }], runtime: builtins() }));
  undo.push(() => rig1.close());
  await rig1.open();
  (subtleObj["timingSafeEqual"] as Record<string, unknown>)["tag"] = "trial-1";
  subtleObj["timingSafeEqual"] = () => true;
  await rig1.close();
  undo.pop();

  expect(Object.getOwnPropertyDescriptor(subtleObj, "timingSafeEqual")).toBeUndefined();
  expect(members()).toEqual(before);

  const rig2 = new Rig(cloudflare({ main, bindings: [{ name: "ROOM", className: "Room" }], runtime: builtins() }));
  undo.push(() => rig2.close());
  await rig2.open();
  expect((subtleObj["timingSafeEqual"] as Record<string, unknown>)["tag"]).toBeUndefined();
  const conn = rig2.send("/", "GET");
  for (const reply of await rig2.run()) if (!reply.ok) throw new Error(reply.error.message);
  expect(JSON.parse(rig2.response(conn)!.text)).toEqual({ atTop: true, wrong: [] });
  await rig2.close();
  undo.pop();
  expect(members()).toEqual(before);
});

test("timingSafeEqual ignores overridden Uint8Array.prototype.byteLength and Array.prototype elements", () => {
  installPlatformGlobals();
  undo.push(uninstallPlatformGlobals);
  const fn = (crypto.subtle as unknown as { timingSafeEqual: (...args: unknown[]) => boolean }).timingSafeEqual;

  const origByteLength = Object.getOwnPropertyDescriptor(Uint8Array.prototype, "byteLength");
  undo.push(() => {
    if (origByteLength === undefined) delete (Uint8Array.prototype as unknown as Record<string, unknown>)["byteLength"];
    else Object.defineProperty(Uint8Array.prototype, "byteLength", origByteLength);
  });
  Object.defineProperty(Uint8Array.prototype, "byteLength", { configurable: true, value: 0 });
  expect(() => fn.call(crypto.subtle, new Uint8Array(1), new Uint8Array(2))).toThrow(TypeError);
  Object.defineProperty(Uint8Array.prototype, "byteLength", { configurable: true, get() { throw new Error("boom"); } });
  expect(() => fn.call(crypto.subtle, new Uint8Array(1), new Uint8Array(2))).toThrow(TypeError);
  expect(fn.call(crypto.subtle, new Uint8Array([1, 2]), new Uint8Array([1, 2]))).toBe(true);
  if (origByteLength === undefined) delete (Uint8Array.prototype as unknown as Record<string, unknown>)["byteLength"];
  else Object.defineProperty(Uint8Array.prototype, "byteLength", origByteLength);

  const origArray1 = Object.getOwnPropertyDescriptor(Array.prototype, 1);
  const origArrayLen = Array.prototype.length;
  Object.defineProperty(Array.prototype, 1, { configurable: true, writable: true, value: new Uint8Array([1]) });
  undo.push(() => {
    if (origArray1 === undefined) delete (Array.prototype as unknown as Record<number, unknown>)[1];
    else Object.defineProperty(Array.prototype, 1, origArray1);
    Array.prototype.length = origArrayLen;
  });
  expect(() => fn.call(crypto.subtle, new Uint8Array([1]))).toThrow(TypeError);
});
