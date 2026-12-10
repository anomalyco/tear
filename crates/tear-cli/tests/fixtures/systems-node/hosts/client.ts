import { js } from "@tear/host/js";

type Client = ReturnType<typeof import("../app/client.ts").createClient>;

export const clientHost = js<Client, { kind: "ask" }>({
  engine: "node",
  start: async (ctx) => (await import("../app/client.ts")).createClient(ctx.urls["server"]!),
  act: (c) => c.ask(),
  observe: (c, ctx) => ({ engine: c.engine(), answers: [...c.answers], inFlight: ctx.inFlight }),
});
