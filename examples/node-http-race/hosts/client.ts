/** The client node: the plain app in `app/client.ts` on Node.js, its `fetch` intercepted, on the default `builtins()` runtime. */
import { js } from "@anomaly/tear/host/js";
import type { OrderClient, Status } from "../app/client.ts";

/** The client's actions: place an order for `item`. */
export type ClientAction = { kind: "place"; item: string };

/** What the client shows at quiet. */
export interface ClientSnap {
  statuses: Status[];
  inFlight: number;
}

export const clientHost = js<OrderClient, ClientAction, ClientSnap>({
  engine: "node",
  start: async (ctx) => (await import("../app/client.ts")).createClient({ serverUrl: ctx.urls["server"]!, bug: ctx.bug }),
  act: (client, a) => client.place(a.item),
  observe: (client, ctx) => ({ statuses: client.orders.map((o) => o.status), inFlight: ctx.inFlight }),
});

export default clientHost;
