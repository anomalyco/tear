/**
 * KV: workerd's API and results, kept across a restart, and eventual consistency as a platform
 * choice: another node reading within a minute of a write may see the value before it.
 */
import { afterEach, describe, expect, test } from "bun:test";
import { addressed } from "@tear/host/effect";
import type { Schedule } from "@tear/host/system";
import { KV_STALE_MS, KvStore } from "../src/kv.ts";
import { bufferCases } from "./fixtures/buffers.ts";
import { MS, Rig, fixtureHost } from "./helpers.ts";

let rig: Rig | null = null;
afterEach(async () => {
  await rig?.close();
  rig = null;
});

async function open(): Promise<Rig> {
  rig = new Rig(fixtureHost());
  await rig.open();
  return rig;
}

const text = (r: Rig, c: string) => JSON.parse(r.response(c)!.text);

/** A store of its own, called directly: its namespace takes values a request can't carry. */
function openStore(r: Rig) {
  const store = new KvStore("T", `${r.dataDir}/kv-test.sqlite`);
  const kv = store.namespace({
    node: "worker",
    nowNs: () => r.T,
    io: (_label, fn) => Promise.resolve().then(fn),
    choose: () => 0,
  });
  return { store, kv };
}

describe("the API", () => {
  test("put, get, delete; the writer reads its own write", async () => {
    const r = await open();
    r.send("/kv/put?key=a&value=1", "GET");
    await r.run();
    const c = r.send("/kv/get?key=a", "GET");
    await r.run();
    expect(text(r, c)).toEqual({ value: "1" });
    expect(r.replies.every((x) => x.decisions.platform.decisions.length === 0)).toBe(true);
  });

  test("getWithMetadata, list with prefix, limit and cursor, json and arrayBuffer reads, validation", async () => {
    const r = await open();
    const { store, kv } = openStore(r);
    await kv.put("a", "1", { metadata: { m: 1 } });
    await kv.put("b", "{\"x\":2}");
    await kv.put("c", new Uint8Array([1, 2]));
    expect(await kv.getWithMetadata("a")).toEqual({ value: "1", metadata: { m: 1 }, cacheStatus: null });
    expect(await kv.getWithMetadata("zz")).toEqual({ value: null, metadata: null, cacheStatus: null });
    expect(await kv.get("b", "json")).toEqual({ x: 2 });
    expect(new Uint8Array((await kv.get("c", "arrayBuffer")) as ArrayBuffer)).toEqual(new Uint8Array([1, 2]));
    // workerd takes shared memory too.
    const shared = new SharedArrayBuffer(2);
    new Uint8Array(shared).set([3, 4]);
    await kv.put("c", shared as unknown as ArrayBuffer);
    expect(new Uint8Array((await kv.get("c", "arrayBuffer")) as ArrayBuffer)).toEqual(new Uint8Array([3, 4]));
    expect(await kv.list()).toEqual({ keys: [{ name: "a", metadata: { m: 1 } }, { name: "b" }, { name: "c" }], list_complete: true, cacheStatus: null });
    const page = await kv.list({ limit: 2 });
    expect(page).toEqual({ keys: [{ name: "a", metadata: { m: 1 } }, { name: "b" }], list_complete: false, cursor: "Yg==", cacheStatus: null });
    expect((await kv.list({ cursor: page.cursor })).keys).toEqual([{ name: "c" }]);
    expect((await kv.list({ prefix: "b" })).keys).toEqual([{ name: "b" }]);
    // SQLite counts a prefix in characters: a non-BMP one (an emoji, two UTF-16 units) still matches.
    await kv.put("🎉:x", "1");
    await kv.put("🎉:y", "2");
    await kv.put("🎉z", "3");
    expect((await kv.list({ prefix: "🎉:" })).keys).toEqual([{ name: "🎉:x" }, { name: "🎉:y" }]);
    expect((await kv.list({ prefix: "🎉" })).keys).toEqual([{ name: "🎉:x" }, { name: "🎉:y" }, { name: "🎉z" }]);
    expect((await kv.list({ prefix: "🎉:", limit: 1 })).keys).toEqual([{ name: "🎉:x" }]);
    for (const key of ["🎉:x", "🎉:y", "🎉z"]) await kv.delete(key);
    // As workerd: a leading byte order mark stays in text and keys, and isn't JSON.
    await kv.put("\uFEFFa", "\uFEFFhi");
    await kv.put("\uFEFFb", "\uFEFF{}");
    expect(await kv.get("\uFEFFa")).toBe("\uFEFFhi");
    await expect(kv.get("\uFEFFb", "json")).rejects.toThrow(SyntaxError);
    expect(store.entries(r.T)["\uFEFFa"]).toBe("\uFEFFhi");
    const marked = await kv.list({ prefix: "\uFEFF", limit: 1 });
    expect(marked.keys).toEqual([{ name: "\uFEFFa" }]);
    expect((await kv.list({ prefix: "\uFEFF", cursor: marked.cursor })).keys).toEqual([{ name: "\uFEFFb" }]);
    for (const key of ["\uFEFFa", "\uFEFFb"]) await kv.delete(key);
    await kv.delete("a");
    expect(await kv.get("a")).toBeNull();
    await expect(kv.put("", "x")).rejects.toThrow("Key name cannot be empty.");
    await expect(kv.put("t", "x", { expirationTtl: 10 })).rejects.toThrow("Invalid expiration_ttl of 10. Expiration TTL must be at least 60.");
    await kv.put("t", "x", { expirationTtl: 60 });
    r.T += 61_000n * MS;
    expect(await kv.get("t")).toBeNull();
    store.close();
  });

  test("put() stores the bytes workerd reads from a detached, resized, overridden or shared buffer", async () => {
    const { store, kv } = openStore(await open());
    const { values, bytes, overwrite } = bufferCases();
    const puts = Object.entries(values).map(([name, value]) => kv.put(name, value));
    overwrite();
    await Promise.all(puts);
    const stored: Record<string, number[]> = {};
    for (const name of Object.keys(values)) {
      const got = await kv.get(name, "arrayBuffer");
      expect(got).toBeInstanceOf(ArrayBuffer);
      stored[name] = [...new Uint8Array(got as ArrayBuffer)];
    }
    expect(stored).toEqual(bytes);
    // Overridden Uint8Array.prototype.slice / constructor and a Proxy prototype on a genuine buffer
    // must not leak post-put mutations or trigger prototype walks during stream detection.
    const origSlice = Uint8Array.prototype.slice;
    const origCtorDesc = Object.getOwnPropertyDescriptor(Uint8Array.prototype, "constructor")!;
    try {
      const mut = new Uint8Array([1, 2]);
      Uint8Array.prototype.slice = function (this: Uint8Array<ArrayBuffer>) { return this; };
      const pending = kv.put("slice-override", mut.buffer);
      Uint8Array.prototype.slice = origSlice;
      mut[0] = 9;
      await pending;
      const sliceGot = await kv.get("slice-override", "arrayBuffer");
      expect(sliceGot).toBeInstanceOf(ArrayBuffer);
      expect([...new Uint8Array(sliceGot as ArrayBuffer)]).toEqual([1, 2]);

      Object.defineProperty(Uint8Array.prototype, "constructor", {
        configurable: true,
        get() { throw new Error("ctor-getter"); },
      });
      await kv.put("ctor-override", new Uint8Array([3, 4]));
      Object.defineProperty(Uint8Array.prototype, "constructor", origCtorDesc);
      const ctorGot = await kv.get("ctor-override", "arrayBuffer");
      expect(ctorGot).toBeInstanceOf(ArrayBuffer);
      expect([...new Uint8Array(ctorGot as ArrayBuffer)]).toEqual([3, 4]);
    } finally {
      Uint8Array.prototype.slice = origSlice;
      Object.defineProperty(Uint8Array.prototype, "constructor", origCtorDesc);
    }
    const proxied = new Uint8Array([5, 6]);
    Object.setPrototypeOf(
      proxied,
      new Proxy(Uint8Array.prototype, {
        getPrototypeOf() { throw new Error("unexpected walk"); },
      }),
    );
    await kv.put("proxy-proto", proxied);
    const proxyGot = await kv.get("proxy-proto", "arrayBuffer");
    expect(proxyGot).toBeInstanceOf(ArrayBuffer);
    expect([...new Uint8Array(proxyGot as ArrayBuffer)]).toEqual([5, 6]);
    for (const value of [null, undefined, 1, {}, [1]]) {
      let err: unknown;
      try {
        await kv.put("k", value as never);
      } catch (e) {
        err = e;
      }
      expect(err).toBeInstanceOf(TypeError);
      expect((err as Error).message).toBe("KV put() accepts only strings, ArrayBuffers, ArrayBufferViews, and ReadableStreams as values.");
    }
    store.close();
  });

  test("cacheTtl allows 30s and rejects values below 30s with workerd's error", async () => {
    const { store, kv } = openStore(await open());
    try {
      await kv.put("k", "v", { metadata: { ok: true } });
      expect(await kv.get("k", { cacheTtl: 30 })).toBe("v");
      expect(await kv.getWithMetadata("k", { cacheTtl: 30 })).toEqual({ value: "v", metadata: { ok: true }, cacheStatus: null });
      const badCacheTtlGet = kv.get("k", { cacheTtl: 29 });
      await expect(badCacheTtlGet).rejects.toThrow("KV GET failed: 400 Invalid cache_ttl of 29. Cache TTL must be at least 30.");
      const badCacheTtlMeta = kv.getWithMetadata("k", { cacheTtl: 29 });
      await expect(badCacheTtlMeta).rejects.toThrow("KV GET failed: 400 Invalid cache_ttl of 29. Cache TTL must be at least 30.");
      await expect(kv.get("k", { cacheTtl: 30.5 })).rejects.toThrow("KV GET failed: 400 Invalid cache_ttl of 30.5. Cache TTL must be at least 30.");
    } finally {
      store.close();
    }
  });

  test("key validation uses workerd's exact dot messages and method-specific 414 prefixes", async () => {
    const { store, kv } = openStore(await open());
    try {
      for (const [badKey, expected] of [
        [".", '"." is not allowed as a key name.'],
        ["..", '".." is not allowed as a key name.'],
      ] as const) {
        for (const op of [
          () => kv.get(badKey),
          () => kv.getWithMetadata(badKey),
          () => kv.put(badKey, "v"),
          () => kv.delete(badKey),
        ]) {
          let err: unknown;
          try {
            await op();
          } catch (e) {
            err = e;
          }
          expect(err).toBeInstanceOf(TypeError);
          expect((err as Error).message).toBe(expected);
        }
      }

      const key512 = "x".repeat(512);
      const key513 = "x".repeat(513);
      const emojiKey512 = "🎉".repeat(128);
      const emojiKey516 = "🎉".repeat(129);
      await kv.put(key512, "ok");
      expect(await kv.get(key512)).toBe("ok");
      await kv.delete(key512);
      await kv.put(emojiKey512, "ok");
      expect(await kv.get(emojiKey512)).toBe("ok");
      await kv.delete(emojiKey512);

      await expect(kv.get(key513)).rejects.toThrow("KV GET failed: 414 UTF-8 encoded length of 513 exceeds key length limit of 512.");
      await expect(kv.getWithMetadata(key513)).rejects.toThrow("KV GET failed: 414 UTF-8 encoded length of 513 exceeds key length limit of 512.");
      await expect(kv.put(key513, "v")).rejects.toThrow("KV PUT failed: 414 UTF-8 encoded length of 513 exceeds key length limit of 512.");
      await expect(kv.delete(key513)).rejects.toThrow("KV DELETE failed: 414 UTF-8 encoded length of 513 exceeds key length limit of 512.");
      await expect(kv.put(emojiKey516, "v")).rejects.toThrow("KV PUT failed: 414 UTF-8 encoded length of 516 exceeds key length limit of 512.");
    } finally {
      store.close();
    }
  });

  test("list({ prefix }) rejects prefixes over 512 UTF-8 bytes as a rejected Promise while allowing dots and 512-byte prefixes", async () => {
    const { store, kv } = openStore(await open());
    try {
      await kv.put(".dot", "1");
      await kv.put("..dotdot", "2");
      await kv.put("123:a", "3");
      await kv.put("k", "4");
      expect((await kv.list({ prefix: "." })).keys).toEqual([{ name: "..dotdot" }, { name: ".dot" }]);
      expect((await kv.list({ prefix: ".." })).keys).toEqual([{ name: "..dotdot" }]);
      expect((await kv.list({ prefix: "" })).keys.map((entry) => entry.name)).toEqual(["..dotdot", ".dot", "123:a", "k"]);
      expect((await kv.list({ prefix: "x".repeat(512) })).keys).toEqual([]);
      expect((await kv.list({ prefix: "🎉".repeat(128) })).keys).toEqual([]);

      // WebIDL ToString coercion for non-string prefix; null/undefined mean no prefix; Symbol and getter throws reject asynchronously.
      expect((await kv.list({ prefix: 123 as unknown as string })).keys).toEqual([{ name: "123:a" }]);
      expect((await kv.list({ prefix: { toString: () => "12" } as unknown as string })).keys).toEqual([{ name: "123:a" }]);
      expect((await kv.list({ prefix: null as unknown as string })).keys.map((entry) => entry.name)).toEqual(["..dotdot", ".dot", "123:a", "k"]);
      let prefixReads = 0;
      const countedPrefix = {
        get prefix() {
          prefixReads += 1;
          return "123";
        },
      };
      expect((await kv.list(countedPrefix)).keys).toEqual([{ name: "123:a" }]);
      expect(prefixReads).toBe(1);

      const symbolPrefixList = kv.list({ prefix: Symbol("bad") as unknown as string });
      await expect(symbolPrefixList).rejects.toThrow(TypeError);
      const throwingPrefixList = kv.list({
        get prefix(): string {
          throw new Error("prefix getter failed");
        },
      });
      await expect(throwingPrefixList).rejects.toThrow("prefix getter failed");

      const longAsciiList = kv.list({ prefix: "x".repeat(513) });
      await expect(longAsciiList).rejects.toThrow("KV GET failed: 414 UTF-8 encoded length of 513 exceeds key length limit of 512.");
      const longCjkList = kv.list({ prefix: "中".repeat(171) });
      await expect(longCjkList).rejects.toThrow("KV GET failed: 414 UTF-8 encoded length of 513 exceeds key length limit of 512.");
      const longEmojiList = kv.list({ prefix: "🎉".repeat(129) });
      await expect(longEmojiList).rejects.toThrow("KV GET failed: 414 UTF-8 encoded length of 516 exceeds key length limit of 512.");
    } finally {
      store.close();
    }
  });
});

describe("eventual consistency", () => {
  /** The Worker writes v1 then v2; a Durable Object reads soon after (another location). */
  async function staleRead(platform?: Schedule, waitMs = 1000): Promise<{ value: unknown; decisions: number; log: unknown }> {
    const r = await open();
    r.send("/kv/put?key=k&value=v1", "GET");
    await r.run();
    r.T += 120_000n * MS;
    r.send("/kv/put?key=k&value=v2", "GET");
    await r.run();
    r.T += BigInt(waitMs) * MS;
    const c = r.send("/probe/reader/kv-get?key=k", "GET");
    await r.next(); // the Worker forwards it
    const turn = await r.next(platform);
    await r.run();
    const value = text(r, c).value;
    await r.close();
    rig = null;
    return { value, decisions: turn.decisions.platform.decisions.length, log: turn.decisions.platform };
  }

  test("by default another node reads the latest value; the read is a recorded choice point", async () => {
    const r = await staleRead();
    expect(r.value).toBe("v2");
    expect(r.decisions).toBe(1);
  });

  test("a random platform schedule can read the previous value, and replays it", async () => {
    let found: Awaited<ReturnType<typeof staleRead>> | null = null;
    for (let seed = 1n; seed <= 20n && found === null; seed++) {
      const r = await staleRead({ strategy: "random", seed });
      if (r.value === "v1") found = r;
    }
    expect(found).not.toBeNull();
    const replay = { replay: addressed(found!.log as never) };
    expect(replay.replay[0]).toMatchObject({ pick: 1, among: ["kv KV/k: fresh", "kv KV/k: stale"] });
    expect((await staleRead(replay)).value).toBe("v1");
  });

  test("past the window there's no choice", async () => {
    const r = await staleRead({ strategy: "random", seed: 1n }, KV_STALE_MS + 1);
    expect(r).toMatchObject({ value: "v2", decisions: 0 });
  });
});
