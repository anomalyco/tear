/**
 * The room test: one client and the server, and everything the test does with them. The client
 * follows the room's presence over its WebSocket and by the join and leave responses; `choices`
 * reads the client's real view, `reply` holds each send's acknowledgement, and `check` holds
 * the client and the room to the same presence and chat once quiet.
 */
import { type Choice, assert, choice, expect, test } from "@anomaly/tear/mbt";
import { USER, clientHost, type ClientAction, type ClientSnap } from "./hosts/client.ts";
import { serverHost, type ServerSnap } from "./hosts/server.ts";

/** What the test may do: the client's next move. */
export type Act = { client: ClientAction };

export default test<Act>({
  id: "ws-room",
  description: "a chat room over a WebSocket: presence arrives in the join response and the room's updates",
  maxSteps: 6,
  bug: "ws-stale-presence",
  hosts: { client: clientHost, server: serverHost },
  links: { client: ["server"] },

  choices: (w): Choice<Act>[] => {
    const client = w.snapshots["client"] as ClientSnap;
    return [
      client.members.includes(USER) ? choice({ client: { kind: "leave" } }) : choice({ client: { kind: "join" } }),
      ...(client.connected ? [choice({ client: { kind: "say", text: "hi" } })] : []),
    ];
  },

  reply: (_w, _sent, reply) => {
    // join, leave and say are sent, never awaited: the client's act returns at once.
    expect(reply, "sent").toEqual({ sent: true });
  },

  check: (w) => {
    const client = w.snapshots["client"] as ClientSnap;
    const server = w.snapshots["server"] as ServerSnap;
    assert(client.connected, "connected", "the client's socket closed");
    expect(client.members, "presence-agrees").toEqual(server.members);
    expect(client.transcript, "transcript-agrees").toEqual(server.transcript);
  },
});
