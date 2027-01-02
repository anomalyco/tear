/** `caches.default` and `caches.open(name)`: each expectation is what workerd and Miniflare's cache do. */
import { describe, expect, test } from "bun:test";
import { builtins } from "@tear/host/builtins";
import { cloudflare } from "../src/index.ts";
import { TearCacheStorage, type TearCache } from "../src/websocket.ts";
import { MS, Rig, T0 } from "./helpers.ts";

const SECOND = 1_000_000_000n;
const URL_A = "https://cache.test/a";

function setup() {
  const clock = { now: 0n };
  return { clock, caches: new TearCacheStorage(() => clock.now) };
}

const response = (headers: Record<string, string> = { "cache-control": "max-age=60" }, status = 200, body: string | null = "body") =>
  new Response(body, { status, headers });

const text = async (cache: TearCache, request: Request | string | URL, options?: { ignoreMethod?: boolean }) =>
  (await cache.match(request, options))?.text();

async function used(res: Response): Promise<Response> {
  await res.text();
  return res;
}

describe("Cache API keys", () => {
  const inputs = { string: (url: string) => url, URL: (url: string) => new URL(url), Request: (url: string) => new Request(url) };

  for (const which of ["default", "open(name)"] as const) {
    for (const [kind, input] of Object.entries(inputs)) {
      test(`caches.${which}: a fragment in a ${kind} isn't part of the key`, async () => {
        const { caches } = setup();
        const cache = which === "default" ? caches.default : await caches.open("v1");
        await cache.put(input(`${URL_A}#one`), response());
        for (const other of Object.values(inputs)) {
          expect(await text(cache, other(URL_A))).toBe("body");
          expect(await text(cache, other(`${URL_A}#two`))).toBe("body");
        }
        expect(await cache.delete(input(`${URL_A}#three`))).toBe(true);
        expect(await cache.match(URL_A)).toBeUndefined();
      });
    }
  }

  test("an encoded %23 and the query stay in the key", async () => {
    const cache = setup().caches.default;
    await cache.put(`${URL_A}%23b?q=%23#fragment`, response());
    expect(await text(cache, `${URL_A}%23b?q=%23`)).toBe("body");
    for (const other of [URL_A, `${URL_A}#b?q=%23`, `${URL_A}%23b`, `${URL_A}%23b?q=#`]) expect(await cache.match(other)).toBeUndefined();
  });

  test("ignoreMethod finds the same key; without it only GET does", async () => {
    const cache = setup().caches.default;
    const post = () => new Request(`${URL_A}#post`, { method: "POST" });
    await cache.put(URL_A, response());
    expect(await cache.match(post())).toBeUndefined();
    expect(await cache.delete(post())).toBe(false);
    expect(await text(cache, post(), { ignoreMethod: true })).toBe("body");
    expect(await cache.delete(post(), { ignoreMethod: true })).toBe(true);
    expect(await cache.match(URL_A)).toBeUndefined();
  });

  test("match, put and delete reject a URL that is relative or malformed", async () => {
    const cache = setup().caches.default;
    for (const url of ["relative", "/a", "", "//cache.test/a", "http://", "https://[::1"]) {
      const res = response();
      await expect(cache.put(url, res)).rejects.toThrow(new TypeError(`Invalid URL: ${url}`));
      expect(res.bodyUsed).toBe(false);
      await expect(cache.match(url)).rejects.toThrow(TypeError);
      await expect(cache.delete(url)).rejects.toThrow(TypeError);
    }
  });
});

describe("Cache.put()", () => {
  const PARTIAL = "Cannot cache response to a range request (206 Partial Content).";
  const VARY = "Cannot cache response with 'Vary: *' header.";

  test("rejects a 206 and any Vary with *, leaving the response unread and the old entry in place", async () => {
    const cache = setup().caches.default;
    await cache.put(URL_A, response(undefined, 200, "old"));
    const refused: [Response, string][] = [[response(undefined, 206), PARTIAL]];
    for (const vary of ["*", " * ", "Accept-Encoding, *", "accept-encoding,*", "*, Origin"]) refused.push([response({ vary }), VARY]);
    for (const [res, message] of refused) {
      await expect(cache.put(URL_A, res)).rejects.toThrow(new TypeError(message));
      expect(res.bodyUsed).toBe(false);
    }
    expect(await text(cache, URL_A)).toBe("old");
  });

  test("checks the method, then 206, then Vary, then the body", async () => {
    const cache = setup().caches.default;
    const bad = () => used(response({ vary: "*", "cache-control": "no-store" }, 206));
    await expect(cache.put(new Request(URL_A, { method: "POST" }), await bad())).rejects.toThrow("Cannot cache response to non-GET request.");
    await expect(cache.put(URL_A, await bad())).rejects.toThrow(PARTIAL);
    await expect(cache.put(URL_A, await used(response({ vary: "*" })))).rejects.toThrow(VARY);
    await expect(cache.put(URL_A, await used(response({ "cache-control": "no-store" })))).rejects.toThrow(TypeError);
  });

  test("uses up the body, whether or not the response is stored", async () => {
    const cache = setup().caches.default;
    for (const cacheControl of ["max-age=60", "s-maxage=0", "no-store", "private", "no-cache"]) {
      const res = response({ "cache-control": cacheControl });
      const put = cache.put(URL_A, res);
      expect(res.bodyUsed).toBe(true);
      await put;
      await expect(cache.put(URL_A, res)).rejects.toThrow(TypeError);
    }
    const kept = response();
    await cache.put(URL_A, kept.clone());
    expect(await kept.text()).toBe("body");
    const empty = response(undefined, 200, null);
    await cache.put(URL_A, empty);
    await cache.put(URL_A, empty);
  });

  test("s-maxage overrides max-age in either order", async () => {
    for (const [cacheControl, seconds] of [
      ["max-age=60, s-maxage=3600", 3600n],
      ["s-maxage=3600, max-age=60", 3600n],
      ["max-age=60, s-maxage=0", 0n],
      ["s-maxage=0, max-age=60", 0n],
      ['max-age=60, s-maxage="5"', 5n],
      ["max-age=60", 60n],
    ] as const) {
      const { clock, caches } = setup();
      await caches.default.put(URL_A, response({ "cache-control": cacheControl }));
      if (seconds > 0n) {
        clock.now = seconds * SECOND - 1n;
        expect(await text(caches.default, URL_A)).toBe("body");
      }
      clock.now = seconds * SECOND;
      expect(await caches.default.match(URL_A)).toBeUndefined();
    }
  });

  test("private, no-cache and Set-Cookie keep a response out, as no-store does", async () => {
    const refused: Record<string, string>[] = [
      { "cache-control": "no-store, max-age=60" },
      { "cache-control": "private, max-age=60" },
      { "cache-control": "no-cache, max-age=60" },
      { "cache-control": "max-age=60", "set-cookie": "a=b" },
    ];
    for (const headers of refused) {
      const cache = setup().caches.default;
      await cache.put(URL_A, response(headers));
      expect(await cache.match(URL_A)).toBeUndefined();
    }
  });

  test("private=Set-Cookie stores the response without its cookies", async () => {
    const cache = setup().caches.default;
    await cache.put(URL_A, response({ "cache-control": "private=Set-Cookie, max-age=60", "set-cookie": "a=b", "x-kept": "1" }));
    const hit = await cache.match(URL_A);
    expect(hit?.headers.get("set-cookie")).toBeNull();
    expect(hit?.headers.get("x-kept")).toBe("1");
  });

  test("Age reduces remaining lifetime for s-maxage and max-age", async () => {
    const { clock, caches } = setup();
    await caches.default.put(URL_A, response({ "cache-control": "max-age=0, s-maxage=60", age: "60" }));
    expect(await caches.default.match(URL_A)).toBeUndefined();
    expect(await caches.default.delete(URL_A)).toBe(false);

    await caches.default.put(URL_A, response({ "cache-control": "max-age=0, s-maxage=60", age: "30" }));
    clock.now = 30n * SECOND - 1n;
    expect(await text(caches.default, URL_A)).toBe("body");
    clock.now = 30n * SECOND;
    expect(await caches.default.match(URL_A)).toBeUndefined();
  });

  // Each row is what Miniflare 5.20261216.0 does: the seconds a response is kept, 0 for a miss.
  for (const [cacheControl, seconds, secondsWithExpires = seconds] of [
    ["s-maxage", 0],
    ["s-maxage=", 0, 30],
    ['s-maxage=""', 0, 30],
    ["s-maxage=abc", 0],
    ["s-maxage=-1", 0],
    ["s-maxage=+60", 60],
    ["s-maxage=1.5", 1],
    ['s-maxage=" 60"', 60],
    ["public, s-maxage", 0],
    ["max-age", 0],
    ["max-age=", 0, 30],
    ["max-age=abc", 0],
    ["max-age=-1", 0],
    ["max-age=+60", 60],
    ["s-maxage, max-age=60", 0],
    ["max-age=60, s-maxage", 0],
    ["s-maxage=, max-age=60", 60],
    ["max-age=60, s-maxage=", 60],
    ['s-maxage="", max-age=60', 60],
    ["s-maxage=abc, max-age=60", 0],
    ["s-maxage=-1, max-age=60", 0],
    ["s-maxage=60, max-age", 60],
    ["s-maxage=, max-age", 0],
    ["s-maxage=, max-age=", 0, 30],
    ["s-maxage=60, s-maxage", 0],
    ["s-maxage, s-maxage=60", 60],
  ] as [string, number, number?][]) {
    test(`Cache-Control: ${cacheControl} keeps a response ${seconds}s, or ${secondsWithExpires}s with an Expires 30s away`, async () => {
      for (const [expires, kept] of [[null, seconds], [new Date(30_000).toUTCString(), secondsWithExpires]] as const) {
        const { clock, caches } = setup();
        const cache = caches.default;
        await cache.put(URL_A, response({ "cache-control": cacheControl, ...(expires === null ? {} : { expires }) }));
        if (kept > 0) {
          clock.now = BigInt(kept) * SECOND - 1n;
          expect(await text(cache, URL_A)).toBe("body");
        }
        clock.now = BigInt(kept) * SECOND;
        expect(await cache.match(URL_A)).toBeUndefined();
        expect(await cache.delete(URL_A)).toBe(false);
      }
    });
  }

  test('private="Set-Cookie" and a repeated private=Set-Cookie are misses, with or without a cookie, as on Miniflare', async () => {
    for (const cacheControl of ['private="Set-Cookie", max-age=60', "private=Set-Cookie, private=Set-Cookie, max-age=60"]) {
      for (const cookie of [{}, { "set-cookie": "a=b" }] as Record<string, string>[]) {
        const cache = setup().caches.default;
        await cache.put(URL_A, response({ "cache-control": cacheControl, ...cookie }));
        expect(await cache.match(URL_A)).toBeUndefined();
      }
    }
  });

  test("combined bare private and private=Set-Cookie directives stay uncacheable in either order", async () => {
    for (const headers of [
      [["cache-control", "private"], ["cache-control", "private=Set-Cookie, max-age=60"], ["set-cookie", "sid=1"]],
      [["cache-control", "private=Set-Cookie, max-age=60"], ["cache-control", "private"], ["set-cookie", "sid=1"]],
      [["cache-control", "private=Set-Cookie"], ["cache-control", "private=Set-Cookie, max-age=60"], ["set-cookie", "sid=1"]],
      [["cache-control", "private=Set-Cookie, private=Authorization, max-age=60"], ["set-cookie", "sid=1"]],
    ] as [string, string][][]) {
      const cache = setup().caches.default;
      await cache.put(URL_A, new Response("body", { headers }));
      expect(await cache.match(URL_A)).toBeUndefined();
      expect(await cache.delete(URL_A)).toBe(false);
    }
  });

  test("headers are snapshotted before awaiting body consumption", async () => {
    const cache = setup().caches.default;
    const res = response({ "cache-control": "max-age=60", "x-before": "1" });
    const pending = cache.put(URL_A, res);
    res.headers.set("set-cookie", "sid=123");
    res.headers.set("x-after", "1");
    await pending;
    const hit = await cache.match(URL_A);
    expect(hit?.headers.get("set-cookie")).toBeNull();
    expect(hit?.headers.get("x-after")).toBeNull();
    expect(hit?.headers.get("x-before")).toBe("1");
  });

  test("immediately expired puts are not retained and evict prior entries", async () => {
    for (const headers of [
      { "cache-control": "no-cache" },
      { "cache-control": "max-age=60, s-maxage=0" },
      { "cache-control": "max-age=0, s-maxage=60", age: "60" },
      { "cache-control": "s-maxage=+60", age: "+60" },
      { "cache-control": "s-maxage=+60", age: "60.5" },
      { "cache-control": "s-maxage=+60, proxy-revalidate" },
      { "cache-control": "max-age=+60, proxy-revalidate" },
      { "cache-control": "max-age=", expires: new Date(60_000).toUTCString(), age: "120" },
      { "cache-control": "max-age=", expires: new Date(60_000).toUTCString(), date: new Date(120_000).toUTCString() },
      { "cache-control": "s-maxage=, max-age=", expires: new Date(60_000).toUTCString(), age: "61" },
    ] as Record<string, string>[]) {
      const cache = setup().caches.default;
      await cache.put(URL_A, response(headers));
      expect(await cache.match(URL_A)).toBeUndefined();
      expect(await cache.delete(URL_A)).toBe(false);

      await cache.put(URL_A, response({ "cache-control": "max-age=60" }, 200, "old"));
      await cache.put(URL_A, response(headers, 200, "new"));
      expect(await cache.match(URL_A)).toBeUndefined();
      expect(await cache.delete(URL_A)).toBe(false);
    }
  });

  test("empty s-maxage= or max-age= preserves heuristic freshness directives and Last-Modified", async () => {
    for (const headers of [
      { "cache-control": "s-maxage=, immutable" },
      { "cache-control": "s-maxage=, stale-while-revalidate=60" },
      { "cache-control": "s-maxage=, stale-if-error=60" },
      { "cache-control": "s-maxage=,", "last-modified": "Thu, 01 Jan 1970 00:00:00 GMT" },
      { "cache-control": "max-age=, immutable" },
      { "cache-control": "max-age=", expires: new Date(-60_000).toUTCString(), date: new Date(-200_000).toUTCString() },
    ] as Record<string, string>[]) {
      const { clock, caches } = setup();
      clock.now = 1_000n * SECOND;
      await caches.default.put(URL_A, response(headers));
      expect(await text(caches.default, URL_A)).toBe("body");
    }

    // Last-Modified heuristic (10% of age since Last-Modified) expires instead of persisting forever.
    const { clock, caches } = setup();
    clock.now = 1_000n * SECOND;
    await caches.default.put(URL_A, response({ "cache-control": "s-maxage=,", "last-modified": "Thu, 01 Jan 1970 00:00:00 GMT" }));
    clock.now = 1_099n * SECOND;
    expect(await text(caches.default, URL_A)).toBe("body");
    clock.now = 1_100n * SECOND;
    expect(await caches.default.match(URL_A)).toBeUndefined();
  });

  test("unparseable Expires expires immediately instead of falling through to Last-Modified or immutable", async () => {
    for (const headers of [
      { expires: "not-a-date" },
      { "cache-control": "max-age=, immutable", expires: "not-a-date" },
      { "cache-control": "s-maxage=, immutable", expires: "not-a-date" },
      { "cache-control": "max-age=", expires: "not-a-date", "last-modified": "Thu, 01 Jan 1970 00:00:00 GMT" },
      { "cache-control": "s-maxage=", expires: "not-a-date", "last-modified": "Thu, 01 Jan 1970 00:00:00 GMT" },
      { "cache-control": "immutable", expires: "not-a-date" },
      { expires: "not-a-date", "last-modified": "Thu, 01 Jan 1970 00:00:00 GMT" },
    ] as Record<string, string>[]) {
      const { clock, caches } = setup();
      clock.now = 1_000n * SECOND;
      for (const cache of [caches.default, await caches.open("named")]) {
        await cache.put(URL_A, response(headers));
        expect(await cache.match(URL_A)).toBeUndefined();
      }
    }

    // Empty Expires is ignored (allows immutable), and stale-while-revalidate still extends past 0.
    for (const headers of [
      { "cache-control": "immutable", expires: "" },
      { "cache-control": "stale-while-revalidate=60", expires: "not-a-date" },
    ] as Record<string, string>[]) {
      const { clock, caches } = setup();
      clock.now = 1_000n * SECOND;
      await caches.default.put(URL_A, response(headers));
      expect(await text(caches.default, URL_A)).toBe("body");
    }
  });

  test("empty proxy-revalidate= and no-cache= do not zero max-age, while non-empty values do", async () => {
    for (const cacheControl of [
      "max-age=60, proxy-revalidate=",
      'max-age=60, proxy-revalidate=""',
      "max-age=60, no-cache=",
      'max-age=60, no-cache=""',
    ]) {
      const { clock, caches } = setup();
      for (const cache of [caches.default, await caches.open("named")]) {
        await cache.put(URL_A, response({ "cache-control": cacheControl }));
        expect(await text(cache, URL_A)).toBe("body");
      }
      clock.now = 60n * SECOND;
      expect(await caches.default.match(URL_A)).toBeUndefined();
    }

    for (const cacheControl of ["max-age=60, proxy-revalidate=1", "max-age=60, no-cache=field"]) {
      const cache = setup().caches.default;
      await cache.put(URL_A, response({ "cache-control": cacheControl }));
      expect(await cache.match(URL_A)).toBeUndefined();
    }
  });
});

describe("Cache.delete()", () => {
  const as = (method: string) => new Request(URL_A, { method });
  const calls: [string, (cache: TearCache) => Promise<boolean>][] = [
    ["a URL", (cache) => cache.delete(URL_A)],
    ["a GET", (cache) => cache.delete(as("GET"))],
    ["a HEAD with ignoreMethod", (cache) => cache.delete(as("HEAD"), { ignoreMethod: true })],
    ["a POST with ignoreMethod", (cache) => cache.delete(as("POST"), { ignoreMethod: true })],
  ];

  for (const [name, del] of calls) {
    test(`${name}: true up to an entry's last nanosecond, false and dropped once it has expired`, async () => {
      for (const which of ["default", "open(name)"]) {
        const { clock, caches } = setup();
        const cache = which === "default" ? caches.default : await caches.open("v1");
        await cache.put(URL_A, response());
        clock.now = 60n * SECOND - 1n;
        expect(await del(cache)).toBe(true);
        expect(await del(cache)).toBe(false);

        clock.now = 0n;
        await cache.put(URL_A, response());
        clock.now = 60n * SECOND; // no match() in between
        expect(await del(cache)).toBe(false);
        clock.now = 0n; // an entry that was still there would be fresh again
        expect(await cache.match(URL_A)).toBeUndefined();
        expect(await del(cache)).toBe(false);
      }
    });
  }

  test("a HEAD or POST without ignoreMethod deletes nothing, fresh or expired", async () => {
    const { clock, caches } = setup();
    await caches.default.put(URL_A, response());
    for (const method of ["HEAD", "POST"]) expect(await caches.default.delete(as(method))).toBe(false);
    expect(await text(caches.default, URL_A)).toBe("body");
    clock.now = 60n * SECOND;
    for (const method of ["HEAD", "POST"]) expect(await caches.default.delete(as(method))).toBe(false);
    expect(await caches.default.delete(URL_A)).toBe(false);
  });

  test("an entry without a lifetime is deleted whenever it is", async () => {
    const { clock, caches } = setup();
    await caches.default.put(URL_A, response({}));
    clock.now = 1_000_000n * SECOND;
    expect(await caches.default.delete(URL_A)).toBe(true);
  });

  test("stale-while-revalidate and stale-if-error extend TTL past maxAge - Age and expire on schedule", async () => {
    const clock = { now: 1_700_000_000_000_000_000n };
    const caches = new TearCacheStorage(() => clock.now);
    for (const cache of [caches.default, await caches.open("named")]) {
      await cache.put(URL_A, response({ "cache-control": "max-age=60, proxy-revalidate, stale-while-revalidate=60" }));
      expect(await cache.match(URL_A)).toBeDefined();

      await cache.put(URL_A, response({ "cache-control": "max-age=, stale-if-error=1", age: "2" }));
      expect(await cache.match(URL_A)).toBeUndefined();

      await cache.put(URL_A, response({ "cache-control": "max-age=, stale-while-revalidate=1" }));
      expect(await cache.match(URL_A)).toBeDefined();
      clock.now += 1_300_000_000n;
      expect(await cache.delete(URL_A)).toBe(false);
    }
  });

  test("a Worker's delete() follows the trial's clock, the same in two trials", async () => {
    const trial = async () => {
      const rig = new Rig(cloudflare({ main: new URL("./fixtures/cache.ts", import.meta.url), runtime: builtins() }));
      try {
        await rig.open();
        const seen: string[] = [];
        for (const [path, ms] of [
          ["/put?cache-control=max-age=10", 0n],
          ["/delete", 9_999n],
          ["/put?cache-control=max-age=10", 10_000n],
          ["/delete", 20_000n],
          ["/match", 20_000n],
          ["/put?cache-control=s-maxage", 20_000n],
          ["/match", 20_000n],
        ] as const) {
          rig.T = T0 + ms * MS;
          const conn = rig.send(path, "GET");
          await rig.run();
          seen.push(rig.response(conn)!.text);
        }
        return { seen, replies: rig.replies };
      } finally {
        await rig.close();
      }
    };
    const first = await trial();
    expect(first.seen).toEqual(["put", "true", "put", "false", "miss", "put", "miss"]);
    expect(await trial()).toEqual(first);
  });
});
