/**
 * Stage 3 hardening of effect() (review-sys-s2*.md SF3, SF4, SF5): finalizers never fire under a
 * deterministic runtime, the escape watch covers every clock and randomness source of plan §8,
 * WebCrypto's subtle refuses unseeded entropy, TestClock.withLive is refused, Effect's
 * Hash.random gets a fixed value, NodeNet takes a request on a self-link, and ctx.inFlight.
 */
import { afterEach, describe, expect, test } from "bun:test";
import { createRequire } from "node:module";
import { Clock, Effect, Hash, Layer, Ref } from "effect";
import { HttpClient } from "effect/http";
import * as WebCrypto from "effect/crypto/WebCrypto";
import { createEffectVirtualClock } from "../../src/effect/clock.ts";
import { effect, effectHost } from "../../src/effect/index.ts";
import { NodeNet } from "../../src/effect/system/net.ts";
import { unseededSubtle } from "../../src/effect/system/seeded.ts";
import { deterministicRuntimeActive } from "../../src/system/preload.ts";
import { type Message, createVirtualClock } from "../../src/system/index.ts";
import { Driver, T0, URLS, closeDrivers, errorOf, expectOk, request, resultOf } from "./helpers.ts";

afterEach(closeDrivers);

const nodeCrypto = createRequire(import.meta.url)("node:crypto") as typeof import("node:crypto");

describe("SF3: FinalizationRegistry.register is a no-op while a deterministic runtime is active", () => {
  const gcRounds = async () => {
    for (let i = 0; i < 3; i++) {
      Bun.gc(true);
      await new Promise((r) => setTimeout(r, 5));
    }
  };

  test("objects registered during a trial are never finalized; outside a trial they are", async () => {
    let fired = 0;
    const fr = new FinalizationRegistry(() => {
      fired++;
    });
    const rt = effect();
    rt.install(1n, createVirtualClock(T0));
    expect(deterministicRuntimeActive()).toBe(true);
    (() => {
      for (let i = 0; i < 50; i++) fr.register({ junk: new Uint8Array(1024) }, i);
    })();
    await gcRounds();
    expect(fired).toBe(0);
    rt.uninstall();
    expect(deterministicRuntimeActive()).toBe(false);
    (() => {
      for (let i = 0; i < 50; i++) fr.register({ junk: new Uint8Array(1024) }, i);
    })();
    await gcRounds();
    expect(fired).toBeGreaterThan(0);
  });

  test("an unconsumed streaming HttpClient response, garbage-collected, never sends a reset", async () => {
    const d = new Driver(
      effectHost({
        layer: (tear) => tear.httpClient.pipe(Layer.provideMerge(tear.runtime)),
        act: () =>
          Effect.gen(function* () {
            const client = yield* HttpClient.HttpClient;
            const res = yield* client.get(`${URLS.server}/events`);
            return res.status; // the body is never read
          }),
        observe: () => Effect.succeed(null),
      }),
      "client",
    );
    expectOk(await d.open());
    const sent = expectOk(await d.act({}));
    const conn = (sent.ok ? sent.out : [])[0]!.conn;
    const head: Message = { conn, from: "server", to: "client", kind: "response", status: 200, headers: { "content-type": "text/event-stream" }, stream: true };
    const done = expectOk(await d.deliver(head));
    expect(done.ok && done.done.map((x) => ("result" in x ? x.result : x.error))).toEqual([200]);
    await gcRounds();
    const later = expectOk(await d.timers(T0));
    expect(later.ok && later.out).toEqual([]);
  });
});

describe("SF4: the escape watch covers every clock and randomness source of plan §8", () => {
  const calls: Record<string, () => unknown> = {
    "process.hrtime()": () => process.hrtime(),
    "process.hrtime.bigint()": () => process.hrtime.bigint(),
    "performance.timeOrigin": () => performance.timeOrigin,
    "Bun.nanoseconds()": () => Bun.nanoseconds(),
    "Bun.randomUUIDv7()": () => Bun.randomUUIDv7(),
    "node:crypto randomBytes()": () => nodeCrypto.randomBytes(8),
    "node:crypto randomInt()": () => nodeCrypto.randomInt(10),
    "node:crypto randomUUID()": () => nodeCrypto.randomUUID(),
    "node:crypto randomFill()": () => nodeCrypto.randomFill(new Uint8Array(4), () => {}),
    "node:crypto randomFillSync()": () => nodeCrypto.randomFillSync(new Uint8Array(4)),
    "new MessageChannel()": () => new MessageChannel(),
  };
  for (const [api, call] of Object.entries(calls)) {
    test(api, async () => {
      const d = new Driver(
        effectHost({
          layer: (tear) => tear.runtime,
          act: () => Effect.sync(call).pipe(Effect.as("swallowed"), Effect.catchDefect(() => Effect.succeed("swallowed"))),
          observe: () => Effect.succeed(null),
        }),
        "client",
      );
      expectOk(await d.open());
      const err = errorOf(await d.act({}));
      expect(err.kind).toBe("unhooked-time");
      expect(err.message).toContain(`${api} called directly`);
    });
  }

  test("outside a run they are the real ones", async () => {
    const d = new Driver(effectHost({ layer: (tear) => tear.runtime, observe: () => Effect.succeed(null) }), "client");
    expectOk(await d.open());
    expect(typeof process.hrtime.bigint()).toBe("bigint");
    expect(nodeCrypto.randomBytes(4).length).toBe(4);
    expect(performance.timeOrigin).toBeGreaterThan(0);
  });
});

describe("SF4: WebCrypto.subtle refuses unseeded entropy, and keeps deterministic operations", () => {
  const subtleHost = (op: "generateKey" | "digest" | "hmac") =>
    effectHost({
      layer: (tear) => tear.runtime,
      act: () =>
        Effect.gen(function* () {
          const crypto = yield* WebCrypto.WebCrypto;
          if (op === "generateKey") {
            return yield* Effect.tryPromise(() => crypto.subtle.generateKey({ name: "ECDSA", namedCurve: "P-256" }, true, ["sign"])).pipe(
              Effect.as("generated"),
              Effect.orElseSucceed(() => "caught"),
            );
          }
          if (op === "digest") {
            const d = yield* Effect.promise(() => crypto.subtle.digest("SHA-256", new TextEncoder().encode("tear")));
            return Buffer.from(d).toString("hex").slice(0, 16);
          }
          const key = yield* Effect.promise(() =>
            crypto.subtle.importKey("raw", new TextEncoder().encode("secret"), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]),
          );
          const mac = yield* Effect.promise(() => crypto.subtle.sign("HMAC", key, new TextEncoder().encode("msg")));
          return Buffer.from(mac).toString("hex").slice(0, 16);
        }),
      observe: () => Effect.succeed(null),
    });

  test("generateKey fails the request as unhooked-time, even when the app catches it", async () => {
    const d = new Driver(subtleHost("generateKey"), "client");
    expectOk(await d.open());
    const err = errorOf(await d.act({}));
    expect(err.kind).toBe("unhooked-time");
    expect(err.message).toContain("subtle.generateKey(ECDSA) called directly");
  });

  test("digest and HMAC stay, and are deterministic", async () => {
    const d = new Driver(subtleHost("digest"), "client");
    expectOk(await d.open());
    expect(resultOf(expectOk(await d.act({})))).toBe("4f8ac0b8c10df0c4");
    const h = new Driver(subtleHost("hmac"), "client");
    expectOk(await h.open());
    expect(typeof resultOf(expectOk(await h.act({})))).toBe("string");
  });

  test("which calls are refused", () => {
    expect(unseededSubtle("generateKey", [{ name: "AES-GCM", length: 256 }])).toBe("subtle.generateKey(AES-GCM)");
    expect(unseededSubtle("sign", [{ name: "ECDSA", hash: "SHA-256" }])).toBe("subtle.sign(ECDSA)");
    expect(unseededSubtle("sign", [{ name: "RSA-PSS", saltLength: 32 }])).toBe("subtle.sign(RSA-PSS)");
    expect(unseededSubtle("sign", [{ name: "RSA-PSS", saltLength: 0 }])).toBeNull();
    expect(unseededSubtle("sign", ["HMAC"])).toBeNull();
    expect(unseededSubtle("sign", ["Ed25519"])).toBeNull();
    expect(unseededSubtle("encrypt", [{ name: "RSA-OAEP" }])).toBe("subtle.encrypt(RSA-OAEP)");
    expect(unseededSubtle("encrypt", [{ name: "AES-GCM", iv: new Uint8Array(12) }])).toBeNull();
    expect(unseededSubtle("wrapKey", ["raw", {}, {}, { name: "RSA-OAEP" }])).toBe("subtle.wrapKey(RSA-OAEP)");
    expect(unseededSubtle("digest", ["SHA-256"])).toBeNull();
  });
});

describe("SF4: TestClock.withLive is refused under a system", () => {
  const driver = { getNowNs: () => T0, advanceToNs: () => {}, registerSleep: () => () => {}, yieldAfterAdjust: () => Effect.void };

  test("with refuseAdjust, withLive dies instead of reading the OS clock", () => {
    const clock = createEffectVirtualClock(driver, { absoluteNs: true, refuseAdjust: true });
    const exit = Effect.runSyncExit(clock.withLive(Effect.succeed("live")));
    expect(exit._tag).toBe("Failure");
    expect(String(exit)).toContain("TestClock.withLive is refused");
  });

  test("a node's own Clock (the scheduler's TestClock) refuses it", async () => {
    const d = new Driver(
      effectHost({
        layer: (tear) => tear.runtime,
        act: () =>
          Effect.gen(function* () {
            const clock = (yield* Clock.Clock) as unknown as { withLive<A>(e: Effect.Effect<A>): Effect.Effect<A> };
            return yield* clock.withLive(Effect.succeed("live")).pipe(Effect.catchDefect((e) => Effect.succeed((e as Error).message)));
          }),
        observe: () => Effect.succeed(null),
      }),
      "client",
    );
    expectOk(await d.open());
    expect(resultOf(expectOk(await d.act({})))).toBe("TestClock.withLive is refused: under a system only tear moves the clock (env.advance)");
  });

  test("without it, withLive still provides the live clock", () => {
    const clock = createEffectVirtualClock(driver, { absoluteNs: true });
    expect(Effect.runSync(clock.withLive(Effect.succeed("live")))).toBe("live");
  });
});

/** Hashed by reference, and cached by Effect for the life of the process. */
const sharedFn = () => 2;
/** Hashing an instance hashes `get` by reference, as hashing a `Ref` hashes its methods (effect 4.1.6+). */
class Box {
  get(): number {
    return 1;
  }
}

describe("SF5: Effect's Hash.random gets a fixed value", () => {
  const twice = async (host: () => ReturnType<typeof effectHost>): Promise<unknown[]> => {
    const runs: unknown[] = [];
    for (let i = 0; i < 2; i++) {
      const d = new Driver(host(), "client");
      expectOk(await d.open({ seed: 5n }));
      runs.push(resultOf(expectOk(await d.act({}))));
      await d.close();
    }
    return runs;
  };

  test("hashing a Ref or a function doesn't escape, and hashes the same every trial", async () => {
    const [first, second] = (await twice(() =>
      effectHost({
        layer: (tear) => tear.runtime,
        act: () =>
          Effect.gen(function* () {
            const ref = yield* Ref.make(0);
            const fn = () => 1;
            return [Hash.hash(ref), Hash.hash(fn), Hash.hash(fn)];
          }),
        observe: () => Effect.succeed(null),
      }),
    )) as [number[], number[]];
    expect(second).toEqual(first);
    expect(first[1]).toBe(first[2]!);
  });

  test("an object an earlier trial hashed doesn't shift the hashes after it", async () => {
    const [first, second] = await twice(() =>
      effectHost({
        layer: (tear) => tear.runtime,
        act: () => Effect.sync(() => [Hash.hash(sharedFn), Hash.hash(() => 1)]),
        observe: () => Effect.succeed(null),
      }),
    );
    expect(second).toEqual(first);
  });

  test("under patchBuiltins, hashing an object with methods doesn't move the app's Math.random", async () => {
    const [first, second] = await twice(() =>
      effectHost({
        runtime: effect({ patchBuiltins: true }),
        layer: (tear) => tear.runtime,
        act: () => Effect.sync(() => [Hash.hash(new Box()), Math.random()]),
        observe: () => Effect.succeed(null),
      }),
    );
    expect(second).toEqual(first);
  });

  test("a plain Math.random() still escapes", async () => {
    const d = new Driver(
      effectHost({ layer: (tear) => tear.runtime, act: () => Effect.sync(() => Math.random()), observe: () => Effect.succeed(null) }),
      "client",
    );
    expectOk(await d.open());
    expect(errorOf(await d.act({})).kind).toBe("unhooked-time");
  });

  test("an app's custom hash method still has to use Effect's random service", async () => {
    const d = new Driver(
      effectHost({
        layer: (tear) => tear.runtime,
        act: () => Effect.sync(() => Hash.hash({ [Hash.symbol]: () => Math.floor(Math.random() * 100) })),
        observe: () => Effect.succeed(null),
      }),
      "client",
    );
    expectOk(await d.open());
    expect(errorOf(await d.act({})).kind).toBe("unhooked-time");
  });
});

describe("SF5: NodeNet takes a request on a self-link", () => {
  test("a node calling itself: the request reaches its server, the response its fetch", async () => {
    const out: Message[] = [];
    const net = new NodeNet({ node: "server", urls: { server: "http://server.tear.test" }, send: (m) => out.push(m) });
    net.register(async (req) => new Response(`hi from ${new URL(req.url).pathname}`));
    const res = net.fetch("http://server.tear.test/self");
    await Promise.resolve();
    expect(out.map((m) => `${m.kind} ${m.from}>${m.to}`)).toEqual(["request server>server"]);
    expect(net.inFlight()).toBe(1);
    net.deliver({ ...out[0]!, seq: 1n } as never);
    await new Promise((r) => setTimeout(r, 0));
    await net.settleLocal();
    expect(out.map((m) => m.kind)).toEqual(["request", "response"]);
    net.deliver({ ...out[1]!, seq: 2n } as never);
    expect(await (await res).text()).toBe("hi from /self");
    expect(net.inFlight()).toBe(0);
  });
});

describe("SF5: ctx.inFlight on an effectHost", () => {
  test("counts the node's requests without a response yet", async () => {
    let seen = -1;
    const d = new Driver(
      effectHost({
        layer: (tear) => tear.httpClient.pipe(Layer.provideMerge(tear.runtime)),
        act: (_a: unknown, ctx) =>
          Effect.gen(function* () {
            const client = yield* HttpClient.HttpClient;
            yield* Effect.forkDetach(client.get(`${URLS.server}/x`));
            return "sent";
          }).pipe(Effect.tap(() => Effect.sync(() => void (seen = ctx.inFlight)))),
        observe: (ctx) => Effect.succeed({ inFlight: ctx.inFlight }),
      }),
      "client",
    );
    expectOk(await d.open());
    expectOk(await d.act({}));
    expect(resultOf(expectOk(await d.settle()))).toEqual({ inFlight: 1 });
    void seen;
    void request;
  });
});
