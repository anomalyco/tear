/** The effect host's test: one action, and the engine report it must give. */
import { choice, expect, test, type Choice } from "@tear/mbt";
import { effectEngineHost } from "./hosts/effect.ts";

export type Act = { app: { kind: "facts" } };

const facts = { engine: "node", bun: "undefined", node: true };

/** An `effectHost({ engine: "node" })` host, pure or mixed, with nothing else to check. */
export function effectEngineSystem(opts: { mixed: boolean; escape?: "clock" | "dns" }) {
  return test<Act, number>({
    id: "effect-engine",
    maxSteps: 3,
    hosts: { app: effectEngineHost(opts) },
    links: {},
    state: () => 0,
    choices: (): Choice<Act>[] => [choice({ app: { kind: "facts" } })],
    act(w, action) {
      w.hosts.app.send(action.app);
      w.state += 1;
    },
    reply(_w, _sent, reply) {
      expect(reply, "facts").toMatch(facts);
    },
    check(w) {
      expect(w.snapshots.app, "app-facts").toMatch(facts);
    },
  });
}
