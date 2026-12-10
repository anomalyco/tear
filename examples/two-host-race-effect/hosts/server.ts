/**
 * The server host: the app's own `ServerLive`, with tear's `HttpServer`, `HttpClient` and runtime
 * in place of `BunHttpServer`, `FetchHttpClient` and Effect's defaults. Nothing in the app changes.
 */
import { Effect, Layer, Ref } from "effect";
import { effectHost } from "@anomaly/tear/host/effect";
import { ServerLive, Sessions } from "../app/server.ts";

export const serverHost = effectHost({
  layer: (tear) => ServerLive.pipe(Layer.provide(tear.httpServer), Layer.provide(tear.httpClient), Layer.provideMerge(tear.runtime)),
  env: ({ urls, bug }) => ({ LLM_URL: urls["llm"] ?? "", PLANTED_BUG: bug ?? "" }),
  observe: () =>
    Effect.gen(function* () {
      const sessions = yield* Sessions;
      const all = yield* Ref.get(sessions.state);
      return {
        sessions: Object.fromEntries(Object.entries(all).map(([id, s]) => [id, { busy: s.busy, transcript: [...s.transcript] }])),
      };
    }),
});

if (import.meta.main) await serverHost.serve();
