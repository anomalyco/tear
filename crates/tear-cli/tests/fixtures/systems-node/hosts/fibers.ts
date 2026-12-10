import { Effect } from "effect";
import { effect } from "@tear/host/effect";
import { js } from "@tear/host/js";

const rt = effect({ patchBuiltins: true });

const spin = (name: string, n: number, order: string[]) =>
  Effect.gen(function* () {
    for (let i = 0; i < n; i++) {
      order.push(`${name}${i}`);
      yield* Effect.yieldNow;
    }
  });

export const fibersHost = js<{ order: string[] }, unknown>({
  engine: "node",
  runtime: rt,
  start: () => ({ order: [] }),
  act: async (app) => {
    await new Promise((resolve) => setTimeout(resolve, 3));
    await Effect.runPromiseWith(rt.attach("app").context as never)(
      Effect.all([spin("a", 3, app.order), spin("b", 2, app.order)], { concurrency: "unbounded" }) as Effect.Effect<unknown, never, never>,
    );
    return { order: app.order.join(" "), now: Date.now(), random: Math.random(), engine: typeof Bun === "undefined" ? "node" : "bun" };
  },
  observe: (app) => ({ order: app.order.join(" ") }),
});
