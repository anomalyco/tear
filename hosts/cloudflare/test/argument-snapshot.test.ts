/**
 * A storage operation uses its arguments as they were when the app called it, as workerd does: it
 * completes on a later settle round, and what the app does to them meanwhile changes nothing.
 */
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { KvStore } from "../src/kv.ts";
import { type GatedObject, GatedStorage, newTurn } from "../src/state.ts";
import { DoStore, type ListOptions } from "../src/storage.ts";
import { T0 } from "./helpers.ts";

let dir: string;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "tear-put-"));
});
afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
});

function throwingKeys(): string[] {
  return Object.defineProperty(["a"], 0, {
    get() {
      throw new Error("key getter");
    },
  });
}

function throwingOptions(): ListOptions {
  return {
    get prefix(): string {
      throw new Error("option getter");
    },
  };
}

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
      stored: () => {},
      letOut: () => {},
      hasAlarm: () => false,
      alarmQueued: () => false,
      ops: [],
      tx: { owner: null, waiters: [], alarmChanged: false }, turn: newTurn(), failed: null,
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

  test("get(keys) rejects when reading a key throws, and doesn't throw at the call", async () => {
    const done = storage.get(throwingKeys());
    await expect(done).rejects.toThrow("key getter");
    expect(object.gate.storage).toBe(0);
  });

  test("list(options) uses the options as they were at the call", async () => {
    await storage.put({ a: 1, b: 2 });
    const options = { prefix: "a" };
    const done = storage.list(options);
    options.prefix = "b";
    expect(await done).toEqual(new Map([["a", 1]]));
  });

  test("list(options) reads options from a prototype and from class getters", async () => {
    await storage.put({ a1: 1, b1: 2 });
    class Options {
      get prefix() {
        return "a";
      }
    }
    expect([...(await storage.list(Object.create({ prefix: "a" }))).keys()]).toEqual(["a1"]);
    expect([...(await storage.list(new Options())).keys()]).toEqual(["a1"]);
  });

  test("list(options) passes on every option", async () => {
    await storage.put({ a: 1, b: 2, c: 3, d: 4 });
    const keys = async (options: ListOptions) => [...(await storage.list(options)).keys()];
    expect(await keys({ start: "b" })).toEqual(["b", "c", "d"]);
    expect(await keys({ startKey: "b" })).toEqual(["b", "c", "d"]);
    expect(await keys({ startAfter: "b" })).toEqual(["c", "d"]);
    expect(await keys({ end: "c" })).toEqual(["a", "b"]);
    expect(await keys({ endKey: "c" })).toEqual(["a", "b"]);
    expect(await keys({ reverse: true, limit: 2 })).toEqual(["d", "c"]);
  });

  test("list(options) reads only its own options, and rejects when reading one throws", async () => {
    await storage.put({ a: 1, b: 2 });
    const unrelated = {
      prefix: "a",
      get other(): never {
        throw new Error("not a list option");
      },
    };
    expect([...(await storage.list(unrelated)).keys()]).toEqual(["a"]);
    const done = storage.list(throwingOptions());
    await expect(done).rejects.toThrow("option getter");
    expect(object.gate.storage).toBe(0);
  });

  test("list(options) doesn't read startKey next to start, or endKey next to end", async () => {
    await storage.put({ a: 1, b: 2, c: 3 });
    const options = {
      start: "b",
      get startKey(): never {
        throw new Error("startKey read");
      },
      end: "c",
      get endKey(): never {
        throw new Error("endKey read");
      },
    };
    expect([...(await storage.list(options)).keys()]).toEqual(["b"]);
  });

  test("an evicted object's operations report the eviction before reading their arguments", () => {
    const evicted = new GatedStorage(object, -1);
    expect(() => evicted.get(throwingKeys())).toThrow("evicted");
    expect(() => evicted.delete(throwingKeys())).toThrow("evicted");
    expect(() => evicted.list(throwingOptions())).toThrow("evicted");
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

  test("put reads each option once", async () => {
    const kv = namespace();
    const nowS = Number(T0 / 1_000_000_000n);
    const reads: string[] = [];
    const options = {
      get expiration() {
        reads.push("expiration");
        return nowS + 200;
      },
      get metadata() {
        reads.push("metadata");
        return reads.filter((r) => r === "metadata").length;
      },
    };
    await kv.put("k", "v", options);
    expect((await kv.getWithMetadata("k")).metadata).toBe(1);
    expect(reads).toEqual(["expiration", "metadata"]);
  });

  test("put of a stream stores the metadata as it was at the call", async () => {
    const kv = namespace();
    const metadata = { n: 1 };
    const done = kv.put("k", new Response("v").body!, { metadata });
    metadata.n = 2;
    await done;
    expect(await kv.getWithMetadata("k")).toEqual({ value: "v", metadata: { n: 1 }, cacheStatus: null });
  });

  test("put of a stream expires as the options said at the call", async () => {
    const kv = namespace();
    const nowS = Number(T0 / 1_000_000_000n);
    const ttl = { expirationTtl: 100 };
    const at = { expiration: nowS + 200 };
    const done = [kv.put("ttl", new Response("v").body!, ttl), kv.put("at", new Response("v").body!, at)];
    ttl.expirationTtl = 9000;
    at.expiration = nowS + 9000;
    await Promise.all(done);
    expect((await kv.list()).keys).toEqual([
      { name: "at", expiration: nowS + 200 },
      { name: "ttl", expiration: nowS + 100 },
    ]);
  });
});
