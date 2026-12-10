// Effect v4 fibers and plain timers, on Node.js.
import { assert, choice, expect, test, type Choice } from "@tear/mbt";
import { fibersHost } from "./hosts/fibers.ts";

type Act = { app: { kind: "race" } };

export default test({
  hosts: { app: fibersHost },
  links: {},
  id: "fibers",
  maxSteps: 2,
  choices: (): Choice<Act>[] => [choice({ app: { kind: "race" } })],
  act(w, action) {
    w.hosts.app.send(action.app);
  },
  reply(_w, _sent, value) {
    const reply = value as { order?: unknown; engine?: unknown };
    assert(typeof reply.order === "string" && reply.order.length > 0, "order", "the fibers ran nothing");
    expect(reply.engine, "engine").toEqual("node");
  },
  check(w) {
    const app = w.snapshots.app as { order?: unknown };
    assert(typeof app.order === "string", "order", "the host observed no fiber order");
  },
});
