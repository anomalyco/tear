/**
 * The globals a trial installs, when an install or an `open()` fails: everything is back as it was,
 * and another open trial keeps its own.
 */
import { afterEach, expect, spyOn, test } from "bun:test";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { builtins } from "@tear/host/builtins";
import { createVirtualClock } from "@tear/host/system";
import { cloudflare } from "../src/index.ts";
import { ShmSlots } from "../src/shm.ts";
import { installPlatformGlobals, uninstallPlatformGlobals } from "../src/websocket.ts";
import { Rig, T0, URLS } from "./helpers.ts";

const main = new URL("./fixtures/cache.ts", import.meta.url);
const NAMES = ["Response", "WebSocket", "WebSocketPair", "WebSocketRequestResponsePair", "caches"];

const undo: (() => unknown)[] = [];
afterEach(async () => {
  for (const step of undo.splice(0).reverse()) await step();
});

/** Every property a trial can change, by name. */
function globals(): Map<string, PropertyDescriptor> {
  const all = new Map<string, PropertyDescriptor>();
  const add = (where: string, target: object, keys = Reflect.ownKeys(target)) => {
    for (const key of keys) {
      const own = Object.getOwnPropertyDescriptor(target, key);
      if (own !== undefined) all.set(`${where}.${String(key)}`, own);
    }
  };
  add("globalThis", globalThis, NAMES);
  add("WebSocket", WebSocket);
  add("WebSocket.prototype", WebSocket.prototype);
  add("SubtleCrypto.prototype", SubtleCrypto.prototype);
  add("crypto.subtle", crypto.subtle);
  return all;
}

/** The properties that aren't as they were: added, gone, or with another value or attribute. */
function changed(before: Map<string, PropertyDescriptor>): string[] {
  const now = globals();
  const same = (a?: PropertyDescriptor, b?: PropertyDescriptor) =>
    a !== undefined && b !== undefined && (["value", "get", "set", "writable", "enumerable", "configurable"] as const).every((k) => Object.is(a[k], b[k]));
  return [...new Set([...before.keys(), ...now.keys()])].filter((name) => !same(before.get(name), now.get(name)));
}

/** Replaces `target`'s own `key` for the test. */
function define(target: object, key: string, descriptor: PropertyDescriptor): () => void {
  const before = Object.getOwnPropertyDescriptor(target, key);
  Object.defineProperty(target, key, descriptor);
  const restore = () => {
    if (before === undefined) Reflect.deleteProperty(target, key);
    else Object.defineProperty(target, key, before);
  };
  undo.push(restore);
  return restore;
}

const readOnly = (value: unknown): PropertyDescriptor => ({ value, writable: false, enumerable: false, configurable: true });

const locks: [string, () => () => void][] = [
  ...["Response", "WebSocketPair", "WebSocketRequestResponsePair", "caches"].map((name): [string, () => () => void] => [
    name,
    () => define(globalThis, name, readOnly((globalThis as Record<string, unknown>)[name])),
  ]),
  ["WebSocket.prototype.serializeAttachment", () => define(WebSocket.prototype, "serializeAttachment", readOnly("locked"))],
  ["WebSocket.prototype.deserializeAttachment", () => define(WebSocket.prototype, "deserializeAttachment", readOnly("locked"))],
  ["WebSocket.prototype.close", () => define(WebSocket.prototype, "close", readOnly(WebSocket.prototype.close))],
  // A constant that can't be redefined can't be put back either, so these lock a `WebSocket` of their own.
  ...["static", "prototype"].map((where): [string, () => () => void] => [
    `a ${where} WebSocket constant`,
    () => {
      class Locked {
        close(): void {}
      }
      Object.defineProperty(where === "static" ? Locked : Locked.prototype, "READY_STATE_CLOSING", { value: "locked" });
      return define(globalThis, "WebSocket", { value: Locked, writable: true, enumerable: true, configurable: true });
    },
  ]),
];

for (const [name, lock] of locks) {
  test(`an install that fails on ${name} leaves nothing behind, and the next one works`, () => {
    const untouched = globals();
    const unlock = lock();
    const before = globals();
    for (let attempt = 0; attempt < 2; attempt++) {
      expect(() => installPlatformGlobals()).toThrow(TypeError);
      expect(changed(before)).toEqual([]);
      uninstallPlatformGlobals(); // nothing is installed, so nothing happens
      expect(changed(before)).toEqual([]);
    }
    unlock();
    installPlatformGlobals();
    undo.push(uninstallPlatformGlobals);
    expect(changed(untouched)).toContain("WebSocket.prototype.close");
    undo.pop()!();
    expect(changed(untouched)).toEqual([]);
  });
}

test("an uninstall puts back a constant and an attachment method that were there before, attributes included", () => {
  define(WebSocket, "READY_STATE_OPEN", { value: 1, writable: true, enumerable: false, configurable: true });
  define(WebSocket.prototype, "serializeAttachment", { value: () => "the polyfill's", writable: true, enumerable: false, configurable: true });
  const before = globals();
  installPlatformGlobals();
  undo.push(uninstallPlatformGlobals);
  (WebSocket.prototype as unknown as Record<string, unknown>)["serializeAttachment"] = () => "the app's";
  undo.pop()!();
  expect(changed(before)).toEqual([]);
});

function rig(bindings: { name: string; className: string }[] = []): Rig {
  const r = new Rig(cloudflare({ main, bindings, runtime: builtins() }));
  undo.push(() => r.close());
  return r;
}

async function get(r: Rig, path: string): Promise<string> {
  const conn = r.send(path, "GET");
  for (const reply of await r.run()) if (!reply.ok) throw new Error(reply.error.message);
  return r.response(conn)!.text;
}

for (const installs of [false, true]) {
  test(`an open() that fails ${installs ? "once the globals are installed" : "while it installs the globals"} leaves another open trial its own`, async () => {
    const before = globals();
    const first = rig();
    await first.open();
    await get(first, "/put?cache-control=max-age=60");
    const firstCaches = Object.getOwnPropertyDescriptor(globalThis, "caches")!;
    const during = globals();

    const second = rig(installs ? [{ name: "MISSING", className: "Missing" }] : []);
    const unlock = !installs ? define(globalThis, "caches", { ...firstCaches, writable: false }) : undefined;
    for (let attempt = 0; attempt < 2; attempt++) {
      await expect(second.open()).rejects.toThrow(installs ? "exports no class Missing" : "readonly");
      await second.close();
    }
    unlock?.();
    expect(changed(during)).toEqual([]);
    expect(await get(first, "/match")).toBe("hit");

    await first.close();
    undo.length = 0;
    expect(changed(before)).toEqual([]);
  });
}

test("accessor-backed globals are shadowed without invoking their setter and restored on uninstall or rollback", async () => {
  const original = { sentinel: true };
  let slot: unknown = original;
  const getSlot = () => slot;
  define(globalThis, "caches", { get: getSlot, set: (v) => { slot = v; }, configurable: true, enumerable: true });

  // Normal open + put + close must never mutate the accessor's backing store.
  const first = rig();
  await first.open();
  await get(first, "/put?cache-control=max-age=60");
  expect(slot).toBe(original);
  await first.close();
  expect(Object.getOwnPropertyDescriptor(globalThis, "caches")?.get).toBe(getSlot);
  expect((globalThis as Record<string, unknown>)["caches"]).toBe(original);
  expect(slot).toBe(original);

  // Mid-install failure during WebSocket constant installation must also leave the backing store untouched.
  class Locked {
    close(): void {}
  }
  Object.defineProperty(Locked.prototype, "READY_STATE_CLOSING", { value: "locked" });
  const unlockWs = define(globalThis, "WebSocket", { value: Locked, writable: true, enumerable: true, configurable: true });
  expect(() => installPlatformGlobals()).toThrow(TypeError);
  unlockWs();
  expect(Object.getOwnPropertyDescriptor(globalThis, "caches")?.get).toBe(getSlot);
  expect((globalThis as Record<string, unknown>)["caches"]).toBe(original);
  expect(slot).toBe(original);
});

test("overlapping re-opens reject without leaking globals, and a failed runtime re-install cleans up", async () => {
  const before = globals();
  const runtime = builtins();
  const { adapter } = cloudflare({ main, runtime });
  undo.push(() => adapter.close());
  const open = async (seed: bigint) => {
    const clock = createVirtualClock(T0);
    runtime.install(seed, clock);
    const dataDir = mkdtempSync(join(tmpdir(), "tear-cf-"));
    await adapter.open({ op: "open", seed, nowNs: T0, nodes: ["worker"], urls: URLS, dataDir, bug: null, restart: false }, runtime, clock);
  };

  await open(1n);
  const settled = await Promise.allSettled([open(2n), open(3n)]);
  expect(settled.map((r) => r.status).sort()).toEqual(["fulfilled", "rejected"]);
  await adapter.close();
  expect(changed(before)).toEqual([]);
  expect(runtime.isInstalled).toBe(false);

  // Failure during runtime.install() inside warm re-open must uninstall the runtime cleanly.
  await open(4n);
  const origOn = process.on;
  process.on = function (this: NodeJS.Process, ev: string, ...args: unknown[]) {
    if (ev === "unhandledRejection") throw new Error("registration failed");
    return (origOn as (...a: unknown[]) => NodeJS.Process).apply(this, [ev, ...args]);
  } as typeof process.on;
  try {
    await expect(open(5n)).rejects.toThrow("registration failed");
  } finally {
    process.on = origOn;
  }
  await adapter.close();
  expect(changed(before)).toEqual([]);
  expect(runtime.isInstalled).toBe(false);
});

/** A platform opened with no dispatcher, which would close the trial before it opens another. */
function platform(env: () => Record<string, unknown> = () => ({})) {
  const runtime = builtins();
  const { adapter } = cloudflare({ main, runtime, env });
  undo.push(() => adapter.close());
  const open = async () => {
    const clock = createVirtualClock(T0);
    runtime.install(1n, clock);
    const dataDir = mkdtempSync(join(tmpdir(), "tear-cf-"));
    await adapter.open({ op: "open", seed: 1n, nowNs: T0, nodes: ["worker"], urls: URLS, dataDir, bug: null, restart: false }, runtime, clock);
  };
  return { adapter, open };
}

for (const fails of [false, true]) {
  test(`opening a platform again without a close ends its first trial${fails ? ", even if the new one fails" : ""}`, async () => {
    const before = globals();
    let opens = 0;
    const { adapter, open } = platform(() => {
      if (++opens === 2 && fails) throw new Error("no env");
      return {};
    });
    await open();
    if (fails) await expect(open()).rejects.toThrow("no env");
    else await open();
    await adapter.close();
    expect(changed(before)).toEqual([]);
  });
}

test("an open() that fails while it installs the globals closes its TEAR_SHM file", async () => {
  const closed = spyOn(ShmSlots.prototype, "close");
  undo.push(() => closed.mockRestore());
  const opened = spyOn(ShmSlots, "open").mockImplementation(() => Object.create(ShmSlots.prototype, { closed: { value: true } }) as ShmSlots);
  undo.push(() => opened.mockRestore());
  const unlock = define(globalThis, "WebSocketPair", readOnly(undefined));
  const { open } = platform();
  await expect(open()).rejects.toThrow(TypeError);
  unlock();
  expect(opened).toHaveBeenCalledTimes(1);
  expect(closed).toHaveBeenCalledTimes(1);
});

test("inherited accessors on globalThis's prototype are shadowed without invoking setters on install or rollback", () => {
  const proto = Object.getPrototypeOf(globalThis) as object;
  const original = { sentinel: true };
  let slot: unknown = original;
  let writes = 0;
  define(proto, "caches", {
    configurable: true,
    get: () => slot,
    set: (v: unknown) => {
      slot = v;
      writes++;
    },
  });

  const token = installPlatformGlobals();
  expect(writes).toBe(0);
  expect(slot).toBe(original);
  expect(Object.hasOwn(globalThis, "caches")).toBe(true);
  uninstallPlatformGlobals(token);
  expect(writes).toBe(0);
  expect(slot).toBe(original);
  expect(Object.hasOwn(globalThis, "caches")).toBe(false);

  const unlock = define(WebSocket.prototype, "close", readOnly(WebSocket.prototype.close));
  expect(() => installPlatformGlobals()).toThrow(TypeError);
  unlock();
  expect(writes).toBe(0);
  expect(slot).toBe(original);
  expect(Object.hasOwn(globalThis, "caches")).toBe(false);
});

test("closing an earlier trial leaves a newer open trial's caches active", async () => {
  const before = globals();
  const a = rig();
  await a.open();
  await get(a, "/put?cache-control=max-age=60");
  const b = rig();
  await b.open();
  expect(await get(b, "/match")).toBe("miss");
  await a.close();
  expect(await get(b, "/match")).toBe("miss");
  await b.close();
  expect(changed(before)).toEqual([]);
});

test("closing an earlier trial while caches is read-only still uninstalls its runtime without failing", async () => {
  const before = globals();
  const a = rig();
  await a.open();
  const b = rig();
  await b.open();
  const active = (globalThis as Record<string, unknown>)["caches"];
  Object.defineProperty(globalThis, "caches", { writable: false });
  try {
    await a.close();
    expect(a.replies.at(-1)?.ok).toBe(true);
    expect((globalThis as Record<string, unknown>)["caches"]).toBe(active);
  } finally {
    Object.defineProperty(globalThis, "caches", { writable: true });
  }
  await b.close();
  expect(changed(before)).toEqual([]);
});

test("closing the top trial restores the outer trial's caches even when globalThis.caches is non-configurable", () => {
  const wsUrl = new URL("../src/websocket.ts", import.meta.url).href;
  const script = `
    const { installPlatformGlobals, uninstallPlatformGlobals } = await import(${JSON.stringify(wsUrl)});
    const original = { host: true };
    Object.defineProperty(globalThis, "caches", { value: original, writable: true, configurable: false });
    const a = installPlatformGlobals();
    const outer = globalThis.caches;
    const b = installPlatformGlobals();
    await globalThis.caches.default.put("https://cache.test/k", new Response("b", { headers: { "cache-control": "max-age=60" } }));
    uninstallPlatformGlobals(b);
    if (globalThis.caches !== outer) throw new Error("outer caches not restored");
    if ((await globalThis.caches.default.match("https://cache.test/k")) !== undefined) throw new Error("inner cache leaked to outer");
    uninstallPlatformGlobals(a);
    if (globalThis.caches !== original) throw new Error("original caches not restored");
  `;
  const proc = Bun.spawnSync([process.execPath, "-e", script]);
  expect(proc.exitCode).toBe(0);
});
