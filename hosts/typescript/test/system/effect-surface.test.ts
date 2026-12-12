import { describe, expect, test } from "bun:test";
import { Context, Effect, Layer } from "effect";
import * as SecureRandom from "effect/crypto/SecureRandom";
import { HttpClient, HttpServer } from "effect/http";
import { Clock, Random, Tracer } from "effect";
import * as Scheduler from "effect/Scheduler";
import * as WebCrypto from "effect/crypto/WebCrypto";
import { FetchHttpClient } from "effect/http";
import {
  type EffectHost,
  type EffectHostOptions,
  effectHost,
  inMemoryFetch,
  tearHttpClientLayer,
  tearRuntimeLayer,
} from "../../src/effect/index.ts";
import type { TearEffectLayers, TearRuntimeServices } from "../../src/system/index.ts";

// An app shaped like plan §14.3: its layers need an HttpClient and an HttpServer.
class Sessions extends Context.Service<Sessions, { readonly count: Effect.Effect<number> }>()("test/Sessions") {}

const AppLive: Layer.Layer<Sessions, never, HttpClient.HttpClient> = Layer.effect(
  Sessions,
  Effect.gen(function* () {
    yield* HttpClient.HttpClient;
    return { count: Effect.succeed(1) };
  }),
);

const ServerLive: Layer.Layer<never, never, HttpServer.HttpServer | Sessions> = Layer.effectDiscard(
  Effect.gen(function* () {
    yield* HttpServer.HttpServer;
    yield* Sessions;
  }),
);

type Snap = { readonly sessions: number; readonly id: string };

/** The tear host for that app: the same layers, with tear's versions. */
const serverNode: EffectHostOptions<Sessions | SecureRandom.SecureRandom, never, Snap, { kind: "count" }, number> = {
  layer: (tear) =>
    ServerLive.pipe(
      Layer.provideMerge(AppLive),
      Layer.provide(tear.httpServer),
      Layer.provide(tear.httpClient),
      Layer.provideMerge(tear.runtime),
    ),
  env: ({ urls }) => ({ LLM_URL: urls["llm"] ?? "" }),
  act: (_action) =>
    Effect.gen(function* () {
      const sessions = yield* Sessions;
      return yield* sessions.count;
    }),
  observe: () =>
    Effect.gen(function* () {
      const sessions = yield* Sessions;
      const id = yield* SecureRandom.SecureRandom;
      void id;
      return { sessions: yield* sessions.count, id: "seeded" };
    }),
};

// `Layer.provide` discards tear.runtime's services, so observe can't use SecureRandom (B1).
const dropsRuntime: EffectHostOptions<Sessions | SecureRandom.SecureRandom, never, Snap> = {
  // @ts-expect-error SecureRandom isn't in the built context
  layer: (tear) => ServerLive.pipe(Layer.provideMerge(AppLive), Layer.provide(tear.httpServer), Layer.provide(tear.httpClient), Layer.provide(tear.runtime)),
  observe: () => Effect.succeed({ sessions: 0, id: "" }),
};

// A layer that still needs something tear doesn't provide is refused.
const missingClient: EffectHostOptions<Sessions, never, number> = {
  // @ts-expect-error HttpClient is never provided
  layer: (tear) => ServerLive.pipe(Layer.provideMerge(AppLive), Layer.provide(tear.httpServer)),
  observe: () => Effect.succeed(0),
};

// Annotations written before the node's name was in the type keep compiling: the Name parameter
// defaults to the broad `string`, and only inference captures a literal.
const namedOptions: EffectHostOptions<never> = {
  name: "edge",
  layer: () => Layer.empty,
  observe: () => Effect.succeed(0),
};

// A literal name is captured by inference, and the host assigns to the broad `EffectHost<Snap>`.
const namedHost = effectHost({
  name: "edge",
  layer: () => Layer.empty,
  observe: () => Effect.succeed({ sessions: 1, id: "edge" }),
});
const namedAsBroad: EffectHost<Snap> = namedHost;

describe("the Effect layer surface", () => {
  test("an app's layers compose with tear's as in production (checked by tsc)", () => {
    const keys: (keyof TearEffectLayers)[] = ["runtime", "httpClient", "httpServer", "dataDir", "sharedDir", "recordDir", "urls", "env"];
    expect(keys).toHaveLength(8);
    expect(typeof serverNode.layer).toBe("function");
    expect(typeof dropsRuntime.observe).toBe("function");
    expect(typeof missingClient.observe).toBe("function");
    expect(typeof namedOptions.layer).toBe("function");
    expect(namedAsBroad.nodes).toEqual(["edge"]);
  });
});

describe("tear.runtime and tear.httpClient as real Effect 4.1.0 layers (review SF2)", () => {
  test("tear.runtime provides Scheduler, Clock, Random, SecureRandom, WebCrypto and Tracer", async () => {
    const services: TearRuntimeServices = {
      scheduler: new Scheduler.MixedScheduler(),
      maxOpsBeforeYield: 16,
      clock: Clock.Clock.defaultValue(),
      random: Random.Random.defaultValue(),
      secureRandom: SecureRandom.make((n) => new Uint8Array(n).fill(7)),
      webCrypto: globalThis.crypto,
      tracer: Tracer.nativeTracer,
    };
    const layer = tearRuntimeLayer(services);
    const read = Effect.gen(function* () {
      return {
        scheduler: yield* Scheduler.Scheduler,
        ops: yield* Scheduler.MaxOpsBeforeYield,
        clock: yield* Clock.Clock,
        random: yield* Random.Random,
        webCrypto: yield* WebCrypto.WebCrypto,
        tracer: yield* Tracer.Tracer,
        bytes: yield* (yield* SecureRandom.SecureRandom).randomBytes(3),
      };
    });
    const got = await Effect.runPromise(Effect.provide(read, layer));
    expect(got.scheduler).toBe(services.scheduler);
    expect(got.ops).toBe(16);
    expect(got.clock).toBe(services.clock);
    expect(got.random).toBe(services.random);
    expect(got.webCrypto).toBe(globalThis.crypto);
    expect(got.tracer).toBe(Tracer.nativeTracer);
    expect([...got.bytes]).toEqual([7, 7, 7]);
  });

  test("tear.httpClient sends every request through the switch's fetch (FetchHttpClient.Fetch)", async () => {
    const seen: string[] = [];
    const layer = tearHttpClientLayer(
      inMemoryFetch((req) => {
        seen.push(`${req.method} ${req.url}`);
        return new Response("from the switch");
      }),
    );
    const body = await Effect.runPromise(
      Effect.provide(
        Effect.gen(function* () {
          const client = yield* HttpClient.HttpClient;
          const res = yield* client.get("http://server.tear.test/x");
          return yield* res.text;
        }),
        layer,
      ),
    );
    expect(body).toBe("from the switch");
    expect(seen).toEqual(["GET http://server.tear.test/x"]);
    const fetchRef: typeof globalThis.fetch = FetchHttpClient.Fetch.defaultValue();
    expect(fetchRef).toBe(globalThis.fetch);
  });

  test("FetchHttpClient.Fetch stays the switch's fetch, even under the app's own FetchHttpClient.layer (review v2 B2)", async () => {
    const seen: string[] = [];
    const switchFetch = inMemoryFetch((req) => {
      seen.push(req.url);
      return new Response("switched");
    });
    const realFetch = globalThis.fetch;
    const escaped: string[] = [];
    globalThis.fetch = ((input: string | URL | Request) => {
      escaped.push(String(input instanceof Request ? input.url : input));
      return Promise.reject(new Error("escaped to globalThis.fetch"));
    }) as typeof globalThis.fetch;
    try {
      const program = Effect.gen(function* () {
        const fetchRef = yield* FetchHttpClient.Fetch;
        const body = yield* Effect.provide(
          Effect.gen(function* () {
            const client = yield* HttpClient.HttpClient;
            const res = yield* client.get("http://server.tear.test/own-layer");
            return yield* res.text;
          }),
          FetchHttpClient.layer,
        );
        return { same: fetchRef === switchFetch, body };
      });
      const out = await Effect.runPromise(Effect.provide(program, tearHttpClientLayer(switchFetch)));
      expect(out).toEqual({ same: true, body: "switched" });
      expect(seen).toEqual(["http://server.tear.test/own-layer"]);
      expect(escaped).toEqual([]);
    } finally {
      globalThis.fetch = realFetch;
    }
  });
});
