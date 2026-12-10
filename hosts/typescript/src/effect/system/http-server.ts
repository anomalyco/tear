/**
 * `tear.httpServer` (plan §14.3): an Effect 4.1.0 `HttpServer` whose `serve(app)` registers the
 * app as the node's inbound handler, binding no port. Requests run through
 * `HttpEffect.toWebHandlerWith` with the serving fiber's context, which carries `tear.runtime`
 * (tear's `Scheduler`, `Clock`, `Random`, …), so every request's fiber runs on the node's
 * scheduler. The layer also provides the support services `BunHttpServer.layer` and
 * `NodeHttpServer.layer` do (`HttpServer.layerServices`: `HttpPlatform`, `Path`, a weak
 * `Etag.Generator`, and a no-op `FileSystem`), so it replaces either as is.
 */
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as HttpEffect from "effect/http/HttpEffect";
import * as HttpServer from "effect/http/HttpServer";
import type { HttpServerRequest } from "effect/http/HttpServerRequest";
import * as NetAddress from "effect/net/NetAddress";
import type * as Scope from "effect/Scope";
import type { TearHttpServerLayer } from "../../system/effect-surface.ts";
import type { NodeNet, WebHandler } from "./net.ts";

/** `tear.httpServer` for a node, serving into `net`; `hostname` is the node's address host. */
export function tearHttpServerLayer(net: NodeNet, hostname: string): TearHttpServerLayer {
  const server = HttpServer.make({
    serve: (httpEffect, middleware) =>
      Effect.gen(function* () {
        const context = yield* Effect.context<never>();
        const handler: WebHandler = HttpEffect.toWebHandlerWith<never, HttpServerRequest | Scope.Scope>(context)(httpEffect, middleware);
        net.register(handler);
        yield* Effect.addFinalizer(() => Effect.sync(() => net.unregister(handler)));
      }),
    // No port is bound: the address names the node's in-band handler.
    address: NetAddress.unixPathAddress(`tear/${hostname}`),
  });
  return Layer.merge(Layer.succeed(HttpServer.HttpServer, server), HttpServer.layerServices);
}
