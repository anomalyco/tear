/** The engine test: the client asks the server which engine it runs on. */
import { choice, expect, test, type Choice } from "@tear/mbt";
import { clientHost } from "./hosts/client.ts";
import { serverHost } from "./hosts/server.ts";

export type Act = { client: { kind: "ask" } };

interface ClientSnap {
  engine: string;
  answers: string[];
  inFlight: number;
}
interface ServerSnap {
  engine: string;
  asked: number;
}
interface State {
  asked: number;
}

/** A Node client and a server on `server`, with the checks each engine's answers must pass. */
export function enginesSystem(id: string, server: "bun" | "node") {
  return test<Act, State>({
    id,
    maxSteps: 3,
    hosts: { client: clientHost, server: serverHost(server) },
    links: { client: ["server"] },
    state: (): State => ({ asked: 0 }),
    choices: (): Choice<Act>[] => [choice({ client: { kind: "ask" } })],
    act(w, action) {
      w.hosts.client.send(action.client);
    },
    reply(w, _sent, reply) {
      expect(reply, "asked").toEqual({ asked: true });
      w.state.asked += 1;
    },
    check(w) {
      const client = w.snapshots.client as ClientSnap;
      const snap = w.snapshots.server as ServerSnap;
      expect(client.engine, "client-engine").toEqual("node");
      expect(snap.engine, "server-engine").toEqual(server);
      expect(client.answers, "answers").toEqual(Array.from({ length: w.state.asked }, () => server));
      expect(client.inFlight, "in-flight").toEqual(0);
      expect(snap.asked, "server-asked").toEqual(w.state.asked);
    },
  });
}
