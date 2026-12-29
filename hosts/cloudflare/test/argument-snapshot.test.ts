/**
 * A storage operation uses its arguments as they were when the app called it, as workerd does: it
 * completes on a later settle round, and what the app does to them meanwhile changes nothing.
 */
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { KvStore } from "../src/kv.ts";
import { type GatedObject, GatedStorage } from "../src/state.ts";
import { DoStore } from "../src/storage.ts";
import { T0 } from "./helpers.ts";

let dir: string;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "tear-put-"));
});
afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
});

describe("Durable Object storage", () => {
  let store: DoStore;
  let object: GatedObject;
  let storage: GatedStorage;
  let platform: ReturnType<typeof setInterval>;
  beforeEach(() => {
    store = new DoStore(join(dir, "do.sqlite"));
    object = {
      store,
      gate: { storage: 0, blocks: 0, transactions: 0 },
      writes: { issued: 0, confirmed: 0 },
      kick: () => {},
      unqueueAlarm: () => {},
      hasAlarm: () => false,
      ops: [],
      tx: { owner: null, waiters: [] },
      generation: 0,
    };
    storage = new GatedStorage(object, 0);
    // The platform completes operations later, one by one, never synchronously.
    platform = setInterval(() => object.ops.shift()?.(), 0);
  });
  afterEach(() => {
    clearInterval(platform);
    store.close();
  });

  test("put(key, value) stores the value as it was at the call", async () => {
    const value = { n: 1, tags: ["a"] };
    const done = storage.put("k", value);
    value.n = 2;
    value.tags.push("b");
    await done;
    expect(await storage.get<unknown>("k")).toEqual({ n: 1, tags: ["a"] });
  });

  test("put(entries) stores the keys and values as they were at the call", async () => {
    const entries: Record<string, { n: number }> = { a: { n: 1 } };
    const done = storage.put(entries);
    entries["a"]!.n = 2;
    entries["b"] = { n: 3 };
    await done;
    expect(await storage.list<unknown>()).toEqual(new Map([["a", { n: 1 }]]));
  });

  test("a transaction's put stores the value as it was at the call", async () => {
    await storage.transaction(async (txn) => {
      const value = { n: 1 };
      const done = txn.put("k", value);
      value.n = 2;
      await done;
    });
    expect(await storage.get<unknown>("k")).toEqual({ n: 1 });
  });

  test("delete(keys) deletes the keys the array held at the call", async () => {
    await storage.put({ a: 1, b: 2, c: 3 });
    const keys = ["a", "b"];
    const done = storage.delete(keys);
    keys.length = 0;
    expect(await done).toBe(2);
    expect([...(await storage.list()).keys()]).toEqual(["c"]);
  });

  test("get(keys) reads the keys the array held at the call", async () => {
    await storage.put({ a: 1, b: 2 });
    const keys = ["a"];
    const done = storage.get(keys);
    keys[0] = "b";
    expect(await done).toEqual(new Map([["a", 1]]));
  });

  test("get(keys) with keys that are not strings rejects, and doesn't throw at the call", async () => {
    const done = storage.get([5, 6] as unknown as string[]);
    await expect(done).rejects.toThrow(TypeError);
  });

  test("list(options) uses the options as they were at the call", async () => {
    await storage.put({ a: 1, b: 2 });
    const options = { prefix: "a" };
    const done = storage.list(options);
    options.prefix = "b";
    expect(await done).toEqual(new Map([["a", 1]]));
  });

  test("a value that can't be stored rejects, writes nothing and leaves the gate open", async () => {
    await expect(storage.put("k", () => 1)).rejects.toThrow("cannot be cloned");
    await expect(storage.put("k", undefined)).rejects.toThrow(TypeError);
    await expect(storage.put({ a: 1, b: () => 1 })).rejects.toThrow("cannot be cloned");
    expect(object.gate.storage).toBe(0);
    expect(object.writes.confirmed).toBe(object.writes.issued);
    expect((await storage.list()).size).toBe(0);
  });
});

describe("KV", () => {
  let store: KvStore;
  const namespace = () =>
    store.namespace({
      node: "worker",
      nowNs: () => T0,
      io: (_label, f) => Promise.resolve().then(f),
      choose: () => 0,
    });
  beforeEach(() => {
    store = new KvStore("KV", join(dir, "kv.sqlite"));
  });
  afterEach(() => {
    store.close();
  });

  test("put stores the metadata as it was at the call", async () => {
    const kv = namespace();
    const metadata = { n: 1 };
    const done = kv.put("k", "v", { metadata });
    metadata.n = 2;
    await done;
    expect((await kv.getWithMetadata("k")).metadata).toEqual({ n: 1 });
  });

  test("put of a stream stores the metadata as it was at the call", async () => {
    const kv = namespace();
    const metadata = { n: 1 };
    const done = kv.put("k", new Response("v").body!, { metadata });
    metadata.n = 2;
    await done;
    expect(await kv.getWithMetadata("k")).toEqual({ value: "v", metadata: { n: 1 }, cacheStatus: null });
  });
});
