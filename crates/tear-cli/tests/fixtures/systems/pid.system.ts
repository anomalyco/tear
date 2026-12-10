// Two js() hosts that put process.pid in what they send: --twice must see the same PIDs.
import { assert, choice, expect, test, type Choice, type World } from "@tear/mbt";
import { pidClientHost } from "./hosts/pid-client.ts";
import { pidServerHost } from "./hosts/pid-server.ts";

export type Act = { client: { kind: "ask" } };

interface ClientSnap {
  pid: number;
  answers: number[];
}
interface ServerSnap {
  pid: number;
}
interface State {
  asked: number;
}

export default test({
  hosts: { client: pidClientHost, server: pidServerHost },
  links: { client: ["server"] },
  id: "pids",
  maxSteps: 3,
  state: (): State => ({ asked: 0 }),
  choices: (): Choice<Act>[] => [choice({ client: { kind: "ask" } })],
  act(w, action) {
    w.hosts.client.send(action.client);
  },
  reply(w, sent, reply) {
    const answer = reply as { asked?: unknown; pid?: unknown };
    assert(answer.asked === true, "asked", "the client did not answer its own ask");
    assert(typeof answer.pid === "number" && answer.pid > 0, "asked", "the client read no pid");
    if (sent.host === "client") w.state.asked += 1;
  },
  check(w: World<State>) {
    const client = w.snapshots.client as ClientSnap;
    const server = w.snapshots.server as ServerSnap;
    assert(client.pid > 0 && server.pid > 0, "own-pids", "a host read no pid");
    assert(client.pid !== server.pid, "own-pids", `client and server read the same pid ${client.pid}`);
    // Answers may still be on their way; those that arrived are the server's pid.
    for (const pid of client.answers) {
      expect(pid, "answers").toEqual(server.pid);
    }
    expect(client.answers.length, "answers").toEqual(w.state.asked);
  },
});
