/**
 * The Effect layer surface of the `effect()` runtime and the platforms that host it (plan §14.3),
 * as types: what an `effectHost`'s `layer` function receives, and what its options are called
 * with. Checked against effect 4.1.1 and 4.2.1. Under `effect()` an app reads time, randomness, fiber order and HTTP through these
 * services, so tear provides its own versions as layers and patches nothing.
 */
import type * as Clock from "effect/Clock";
import type * as Effect from "effect/Effect";
import type * as FileSystem from "effect/FileSystem";
import type * as Layer from "effect/Layer";
import type * as Path from "effect/Path";
import type * as Random from "effect/Random";
import type * as Scheduler from "effect/Scheduler";
import type * as Tracer from "effect/Tracer";
import type * as SecureRandom from "effect/crypto/SecureRandom";
import type * as Etag from "effect/http/Etag";
import type * as HttpClient from "effect/http/HttpClient";
import type * as HttpPlatform from "effect/http/HttpPlatform";
import type * as HttpServer from "effect/http/HttpServer";

/**
 * The services `tear.runtime` holds, by their Effect 4 keys: `Scheduler.Scheduler`,
 * `Scheduler.MaxOpsBeforeYield`, `Clock.Clock`, `Random.Random`, `WebCrypto.WebCrypto` and
 * `Tracer.Tracer` are `Context.Reference`s (they have defaults, so they never show in a layer's
 * requirements); `SecureRandom.SecureRandom` is a `Context.Service`.
 */
export interface TearRuntimeServices {
  /** Fiber order: the node's runtime stream. */
  readonly scheduler: Scheduler.Scheduler;
  readonly maxOpsBeforeYield: number;
  /** Reads tear's `T`; sleeps become `nextTimerNs`. */
  readonly clock: Clock.Clock;
  readonly random: Random.Random;
  /** UUIDv4/v7, ULIDs and secure bytes, seeded per node. */
  readonly secureRandom: SecureRandom.SecureRandom["Service"];
  /** `effect/crypto/WebCrypto`'s reference: a `Crypto`, seeded per node. */
  readonly webCrypto: Crypto;
  /** Span and trace IDs, seeded per node (the native tracer draws them from `Math.random`). */
  readonly tracer: Tracer.Tracer;
}

/**
 * `tear.runtime`: `Scheduler` (fiber order, the runtime stream), `MaxOpsBeforeYield`, `Clock`
 * (reads `T`; sleeps become `nextTimerNs`), `Random`, `WebCrypto` and `Tracer` (seeded span and
 * trace IDs) are context references, so only `SecureRandom` shows in the layer's output type.
 * Provide it with `Layer.provideMerge` so the built context keeps it.
 */
export type TearRuntimeLayer = Layer.Layer<SecureRandom.SecureRandom>;

/**
 * `tear.httpClient`: an `HttpClient` whose requests become switch messages. It also sets
 * `FetchHttpClient.Fetch`, so an app that provides `FetchHttpClient.layer` itself still goes
 * through the switch.
 */
export type TearHttpClientLayer = Layer.Layer<HttpClient.HttpClient>;

/** The services `BunHttpServer.layer` and `NodeHttpServer.layer` provide alongside `HttpServer`. */
export type TearHttpServerServices =
  | HttpServer.HttpServer
  | HttpPlatform.HttpPlatform
  | Etag.Generator
  | Path.Path
  | FileSystem.FileSystem;

/**
 * `tear.httpServer`: an `HttpServer` whose `serve(app)` registers the app as this node's inbound
 * handler (no port), plus the support services, so it replaces `BunHttpServer.layer` as is.
 */
export type TearHttpServerLayer = Layer.Layer<TearHttpServerServices>;

/** What a node's `layer` function gets: tear's layers, and the trial's addresses and paths. */
export interface TearEffectLayers {
  readonly runtime: TearRuntimeLayer;
  readonly httpClient: TearHttpClientLayer;
  readonly httpServer: TearHttpServerLayer;
  /** The trial's data directory: real file I/O stays inside it. */
  readonly dataDir: string;
  /** The directory every host of the system trial shares (see `EffectHostContext.sharedDir`). */
  readonly sharedDir: string;
  /** Where the host may write a recording of the trial (see `EffectHostContext.recordDir`). */
  readonly recordDir?: string;
  /** Every peer's and fake service's address, as the switch knows it. */
  readonly urls: Readonly<Record<string, string>>;
  /** The environment the node's `env` option produced. */
  readonly env: Readonly<Record<string, string>>;
}

/** What a node's options are called with. */
export interface EffectHostContext {
  readonly node: string;
  readonly seed: bigint;
  readonly urls: Readonly<Record<string, string>>;
  readonly dataDir: string;
  /**
   * The directory every host of the system trial shares (`<trial>/shared`): empty when the trial
   * starts, kept across `env.restart`. Opened without one (outside a system), it's `dataDir`.
   */
  readonly sharedDir: string;
  /**
   * Where the host may write a recording of the trial (`tear test --record <DIR>`: `<DIR>/<host>`),
   * kept across `env.restart`; `undefined` when tear isn't recording.
   */
  readonly recordDir?: string;
  readonly bug: string | null;
  /** Requests this node sent that have no response (or stream head) yet, like `js()`'s. */
  readonly inFlight: number;
}

/** Options of the `effect()` runtime adapter. */
export interface EffectRuntimeAdapterOptions {
  /**
   * Also patch the globals (`Date`, timers, `Math.random`, `crypto`, `fetch`) onto the same clock,
   * seed and switch, for a mixed host whose plain code calls them directly. Without it, a direct
   * call during a turn fails the step as `unhooked-time` or `unhooked-traffic` (the escape watch).
   */
  readonly patchBuiltins?: boolean;
  /** Fiber operation budget before an automatic yield (default 16). */
  readonly maxOpsBeforeYield?: number;
  /**
   * How long, in real milliseconds, a node's scheduler waits for open I/O: local OS work (a file
   * read, a WebCrypto digest) before a choice between fibers, or any I/O when no fiber can run
   * (default 2000). Raise it for a host whose local I/O is slow under load.
   */
  readonly ioDeadlineMs?: number;
}
