/**
 * The order test: one client and the server, both plain Node.js apps.
 *
 * The test composes the two process hosts, drives the client and checks the real apps at global
 * quiet: every order the server took is `confirmed` on the client, and nothing is still in
 * flight. The response and the event stream between them aren't modelled; the switch explores
 * their orderings, and the race is an ordering that settles somewhere else. Time keeps its
 * default 250 ms horizon, so the client's 5 ms UI batch flushes at quiet.
 */
import { type Choice, assert, choice, expect, test } from "@anomaly/tear/mbt";
import { type ClientAction, type ClientSnap, clientHost } from "./hosts/client.ts";
import { type ServerSnap, serverHost } from "./hosts/server.ts";

export type Act = { client: ClientAction };

export default test({
  id: "node-orders",
  description: "orders placed on a Node.js client and confirmed over its server's SSE stream",
  bug: "response-clobbers-confirm",
  maxSteps: 3,
  hosts: { client: clientHost, server: serverHost },
  links: { client: ["server"] },
  choices: (w): Choice<Act>[] => {
    const server = w.snapshots.server as ServerSnap;
    return server.orders < 2 ? [choice({ client: { kind: "place", item: "tea" } }, 3)] : [];
  },
  reply(_w, sent, reply) {
    if (sent.host === "client") expect(reply, "place-reply").toEqual({ placing: true });
  },
  check(w) {
    const client = w.snapshots.client as ClientSnap;
    const server = w.snapshots.server as ServerSnap;
    assert(client.statuses.length === server.orders, "orders-agree", "the client shows every order the server took");
    expect(client.statuses, "statuses").toEqual(Array.from({ length: server.orders }, () => "confirmed" as const));
    expect(client.inFlight, "in-flight").toEqual(0);
  },
});
