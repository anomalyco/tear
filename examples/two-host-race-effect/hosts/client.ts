/**
 * The client hosts. `clientHost` is the pure Effect client on `effect()`; `mixedClientHost` is the
 * mixed UI shell (plain `setTimeout` and `fetch` next to Effect fibers) on
 * `effect({ patchBuiltins: true })`, so its plain timers and requests run on the same clock `T`,
 * seed and switch as its fibers.
 */
import { Effect, Layer } from "effect";
import { effect, effectHost } from "@anomaly/tear/host/effect";
import { ChatClient, Mixed } from "../app/client.ts";

export type ClientAction = { kind: "submit"; text: string };

const env = ({ urls, bug }: { urls: Readonly<Record<string, string>>; bug: string | null }) => ({
  SERVER_URL: urls["server"] ?? "",
  PLANTED_BUG: bug ?? "",
});

export const clientHost = effectHost({
  layer: (tear) => ChatClient.layer.pipe(Layer.provide(tear.httpClient), Layer.provideMerge(tear.runtime)),
  env,
  act: (a: ClientAction) => ChatClient.use((c) => c.submit(a.text)),
  observe: () => ChatClient.use((c) => c.view),
});

export const mixedClientHost = effectHost({
  runtime: effect({ patchBuiltins: true }),
  layer: (tear) => Mixed.layer.pipe(Layer.provide(tear.httpClient), Layer.provideMerge(tear.runtime)),
  env,
  act: (a: ClientAction) => Mixed.use((ui) => Effect.promise(() => ui.submit(a.text))),
  observe: () => Mixed.use((ui) => Effect.succeed(ui.view)),
});

if (import.meta.main) await (process.env["TEAR_MIXED_CLIENT"] === "1" ? mixedClientHost : clientHost).serve();
