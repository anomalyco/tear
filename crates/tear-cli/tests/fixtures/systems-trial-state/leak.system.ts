import { choice, expect, test, type Choice } from "@tear/mbt";
import { leakHost } from "./hosts/hosts.ts";

export default test({
  hosts: { app: leakHost },
  links: {},
  id: "leak",
  maxSteps: 1,
  choices: (): Choice<{ app: { kind: "go" } }>[] => [choice({ app: { kind: "go" } })],
  act(w, action) {
    w.hosts.app.send(action.app);
  },
  check(w) {
    const snap = w.snapshots.app as { rows: number; mode: string | null; term: number };
    expect(snap.rows, "rows").toEqual(1);
    expect(snap.mode, "mode").toEqual("started");
    expect(snap.term, "term").toEqual(1);
  },
});
