// A client putting its data directory, URL-encoded, in what it sends and replies.
import { assert, choice, expect, test, type Choice } from "@tear/mbt";
import { dirClientHost } from "./hosts/dir-client.ts";
import { echoServerHost } from "./hosts/echo-server.ts";

export type Act = { client: { kind: "ask" } };

interface ClientSnap {
  answers: string[];
}
interface State {
  asked: number;
}

export default test({
  hosts: { client: dirClientHost, server: echoServerHost },
  links: { client: ["server"] },
  id: "dirs",
  maxSteps: 2,
  state: (): State => ({ asked: 0 }),
  choices: (): Choice<Act>[] => [choice({ client: { kind: "ask" } })],
  act(w, action) {
    w.hosts.client.send(action.client);
  },
  reply(w, _sent, value) {
    const answer = value as { dir?: unknown; low?: unknown; id?: unknown };
    assert(typeof answer.dir === "string" && answer.dir.length > 0, "ask-reply", "no data directory in the reply");
    assert(typeof answer.low === "string", "ask-reply", "no lowercase encoding in the reply");
    assert(
      String(answer.low) === String(answer.dir).replace(/%[0-9A-F]{2}/g, (m) => m.toLowerCase()),
      "ask-reply",
      "the reply's two encodings of the data directory differ",
    );
    assert(typeof answer.id === "string", "ask-reply", "no hash of the data directory in the reply");
    w.state.asked += 1;
  },
  check(w) {
    const client = w.snapshots.client as ClientSnap;
    expect(client.answers.length, "answers").toEqual(w.state.asked);
  },
});
