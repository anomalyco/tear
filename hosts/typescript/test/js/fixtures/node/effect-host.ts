/** `js({ engine: "node", runtime: effect({ patchBuiltins: true }) })`: Effect fibers and plain timers on Node. */
import { Effect } from "effect";
import { js } from "../../../../src/js/index.ts";
import { effect } from "../../../../src/effect/index.ts";

const rt = effect({ patchBuiltins: true });

const spin = (name: string, n: number, order: string[]) =>
  Effect.gen(function* () {
    for (let i = 0; i < n; i++) {
      order.push(`${name}${i}`);
      yield* Effect.yieldNow;
    }
  });

await js<{ order: string[] }, unknown>({
  engine: "node",
  runtime: rt,
  start: () => ({ order: [] }),
  act: async (app) => {
    await new Promise((resolve) => setTimeout(resolve, 5));
    await Effect.runPromiseWith(rt.attach("solo").context as never)(
      Effect.all([spin("a", 3, app.order), spin("b", 3, app.order), spin("c", 2, app.order)], { concurrency: "unbounded" }) as Effect.Effect<unknown, never, never>,
    );
    return { order: app.order.join(" "), now: Date.now(), engine: typeof Bun === "undefined" ? process.release.name : "bun" };
  },
}).serve();
