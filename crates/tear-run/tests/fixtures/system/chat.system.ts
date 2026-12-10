import { choice, expect, test } from "../../../../../mbt/typescript/src/index.ts";
import { serveNode } from "./node-host.ts";

interface Ref {
  sent: number;
}

type Action =
  | { a: { kind: "send"; text: string } }
  | { a: { kind: "note" } };

export default test<Action, Ref>({
  id: "chat-two-nodes",
  description: "messages sent from a reach b",
  maxSteps: 8,
  bug: "b-drops-second",
  hosts: { a: { serve: serveNode }, b: { serve: serveNode } },
  links: { a: ["b"], b: ["a"] },
  state: () => ({ sent: 0 }),
  choices: () => [
    choice({ a: { kind: "send", text: "hi" } }, 2),
    choice({ a: { kind: "note" } }, 8),
  ],
  act(w, action) {
    w.hosts.a.send(action.a);
    if (action.a.kind === "send") w.state.sent += 1;
  },
  check(w) {
    const b = w.snapshots["b"] as { received?: number } | undefined;
    expect(b?.received ?? 0, "b-received").toEqual(w.state.sent);
  },
});
