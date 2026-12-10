// Two js() hosts sharing the trial's directory: the same ctx.sharedDir, kept across env.restart.
import { assert, choice, expect, test, type Choice } from "@tear/mbt";
import { peerHost, type Seen } from "./hosts/peer.ts";

export type Act =
  | { alice: { kind: "write"; text: string } }
  | { bob: { kind: "read" } }
  | { env: { kind: "restart"; host: string } };

interface State {
  phase: number;
}

const norm = (p: string) => p.replace(/\\/g, "/");
const parent = (p: string) => {
  const n = norm(p);
  return n.slice(0, n.lastIndexOf("/"));
};

export default test({
  hosts: { alice: peerHost(), bob: peerHost() },
  links: {},
  id: "shared",
  maxSteps: 3,
  state: (): State => ({ phase: 0 }),
  choices: (w): Choice<Act>[] =>
    w.state.phase === 0
      ? [choice({ alice: { kind: "write", text: "from alice" } })]
      : w.state.phase === 1
        ? [choice({ env: { kind: "restart", host: "alice" } })]
        : w.state.phase === 2
          ? [choice({ bob: { kind: "read" } })]
          : [],
  act(w, action) {
    if ("alice" in action) w.hosts.alice.send(action.alice);
    else if ("bob" in action) w.hosts.bob.send(action.bob);
    else w.env.restart(action.env.host);
    w.state.phase += 1;
  },
  reply(_w, sent, reply) {
    if (sent.host === "alice") expect(reply, "written").toEqual("written");
    if (sent.host === "bob") expect(reply, "read").toEqual("from alice");
  },
  check(w) {
      const alice = w.snapshots.alice as Seen;
      const bob = w.snapshots.bob as Seen;
      assert(alice.sharedDir === bob.sharedDir, "one-shared-dir", `alice sees ${alice.sharedDir}, bob ${bob.sharedDir}`);
      assert(alice.dataDir !== bob.dataDir, "own-data-dirs", "both hosts keep their files in one dataDir");
      assert(
        norm(alice.sharedDir) === parent(alice.dataDir) + "/shared",
        "shared-beside-data",
        `alice sees ${alice.sharedDir} (data ${alice.dataDir})`,
      );
      assert(
        parent(alice.dataDir) === parent(bob.dataDir),
        "one-trial",
        "the hosts' dataDirs are not in one trial directory",
      );
      // Empty when the trial starts, then the note alice wrote stays across her restart. A node is
      // observed again only when a step touched it, so bob sees the note when he reads it.
      expect(alice.entries, "alice-entries").toEqual(w.state.phase === 0 ? [] : ["note"]);
      expect(bob.entries, "bob-entries").toEqual(w.state.phase < 3 ? [] : ["note"]);
  },
});
