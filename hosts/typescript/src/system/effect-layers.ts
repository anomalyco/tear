/**
 * `tear.runtime` and `tear.httpClient` as real Effect 4.1.0 layers (plan §14.3). Exported from
 * `@tear/host/effect`, so `@tear/host/system` never loads `effect` for hosts that don't use it.
 */
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as Layer from "effect/Layer";
import * as Random from "effect/Random";
import * as Scheduler from "effect/Scheduler";
import * as Tracer from "effect/Tracer";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as WebCrypto from "effect/crypto/WebCrypto";
import * as FetchHttpClient from "effect/http/FetchHttpClient";
import type { TearHttpClientLayer, TearRuntimeLayer, TearRuntimeServices } from "./effect-surface.ts";

/**
 * `tear.runtime`: the node's scheduler, clock, randomness, secure randomness, WebCrypto and tracer
 * in one context. Provide it with `Layer.provideMerge` so the built context keeps them.
 */
export function tearRuntimeLayer(services: TearRuntimeServices): TearRuntimeLayer {
  return Layer.succeedContext(
    Context.make(SecureRandom.SecureRandom, services.secureRandom).pipe(
      Context.add(Scheduler.Scheduler, services.scheduler),
      Context.add(Scheduler.MaxOpsBeforeYield, services.maxOpsBeforeYield),
      Context.add(Clock.Clock, services.clock),
      Context.add(Random.Random, services.random),
      Context.add(WebCrypto.WebCrypto, services.webCrypto),
      Context.add(Tracer.Tracer, services.tracer),
    ),
  );
}

/**
 * `tear.httpClient`: Effect's own fetch client, with `FetchHttpClient.Fetch` set to the switch's
 * `fetch`, so every request becomes a switch message. `Fetch` stays in the built context
 * (`provideMerge`), so code that reads it, or provides `FetchHttpClient.layer` again itself, still
 * goes through the switch instead of the real `globalThis.fetch`.
 */
export function tearHttpClientLayer(fetch: typeof globalThis.fetch): TearHttpClientLayer {
  return FetchHttpClient.layer.pipe(Layer.provideMerge(Layer.succeed(FetchHttpClient.Fetch, fetch)));
}
