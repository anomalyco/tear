/** The client node: the plain app in `app/client.ts`, its `WebSocket` and `fetch` intercepted, on the default `builtins()` runtime. */
import { js } from "@anomaly/tear/host/js";
import type { RoomClient } from "../app/client.ts";

/** The client's user: the name it joins, leaves and speaks under. */
export const USER = "ann";

/** What the test may do to the client. */
export type ClientAction = { kind: "join" } | { kind: "leave" } | { kind: "say"; text: string };

/** The client's view, as the test reads it at quiet. */
export interface ClientSnap {
  connected: boolean;
  members: string[];
  transcript: string[];
  inFlight: number;
}

export const clientHost = js<RoomClient, ClientAction, ClientSnap>({
  start: async (ctx) => (await import("../app/client.ts")).createClient({ serverUrl: ctx.urls["server"]!, name: USER, bug: ctx.bug }),
  act: (client, a) => (a.kind === "join" ? client.join() : a.kind === "leave" ? client.leave() : client.say(a.text)),
  observe: (client, ctx) => ({ ...client.view, members: [...client.view.members], transcript: [...client.view.transcript], inFlight: ctx.inFlight }),
});

export default clientHost;
