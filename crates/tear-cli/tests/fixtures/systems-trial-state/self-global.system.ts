import { choice, expect, test, type Choice } from "@tear/mbt";
import { selfHost } from "./hosts/hosts.ts";

export default test({
  hosts: { app: selfHost },
  links: {},
  id: "self-global",
  maxSteps: 1,
  choices: (): Choice<{ app: { kind: "go" } }>[] => [choice({ app: { kind: "go" } })],
  act(w, action) {
    w.hosts.app.send(action.app);
  },
  check(w) {
    const snap = w.snapshots.app as { armed: boolean };
    expect(snap.armed, "armed").toEqual(false);
  },
});
