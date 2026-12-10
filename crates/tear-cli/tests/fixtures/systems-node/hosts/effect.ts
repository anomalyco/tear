import { randomUUID } from "node:crypto";
import * as dns from "node:dns";
import { promisify } from "node:util";
import { Clock, Effect, Random } from "effect";
import { effect, effectHost } from "@tear/host/effect";

/** A raw call the app makes in its act, past Effect's services. */
export type Escape = "clock" | "dns";

const facts = () => ({ engine: typeof Bun === "undefined" && process.versions.node !== undefined ? "node" : "bun", bun: typeof Bun, node: process.versions.node !== undefined });

const swallow = async (f: () => unknown) => {
  try {
    await f();
  } catch {
    // The app swallows it.
  }
};

const raw: Record<Escape, () => unknown> = {
  clock: () => Date.now(),
  dns: () => promisify(dns.lookup)("example.com"),
};

const spin = (name: string, n: number, order: string[]) =>
  Effect.gen(function* () {
    for (let i = 0; i < n; i++) {
      order.push(`${name}${i}`);
      yield* Effect.yieldNow;
    }
  });

/** An Effect host on Node.js: pure `effect()` (the escape watch), or mixed (`patchBuiltins`). */
export const effectEngineHost = (opts: { readonly mixed: boolean; readonly escape?: Escape }) =>
  effectHost({
    engine: "node",
    ...(opts.mixed ? { runtime: effect({ patchBuiltins: true }) } : {}),
    layer: (tear) => tear.runtime,
    act: (_a: { kind: "facts" }) =>
      Effect.gen(function* () {
        const escape = opts.escape;
        if (escape !== undefined) yield* Effect.promise(() => swallow(raw[escape]));
        const order: string[] = [];
        yield* Effect.all([spin("a", 3, order), spin("b", 2, order)], { concurrency: "unbounded" });
        return {
          ...facts(),
          version: process.versions.node,
          order: order.join(" "),
          now: yield* Clock.currentTimeMillis,
          random: yield* Random.next,
          ...(opts.mixed ? { dateNow: Date.now(), mathRandom: Math.random(), uuid: randomUUID() } : {}),
        };
      }),
    observe: () => Effect.succeed(facts()),
  });
