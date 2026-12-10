// A fresh host process every two trials: what's under test is the host's process, not the app.
import { choice, expect, test, type Choice } from "@tear/mbt";
import { recycleHost } from "./hosts/recycle.ts";

type Act = { app: { kind: "ping" } };

export default test({
  hosts: { app: recycleHost(2) },
  links: {},
  id: "recycle",
  maxSteps: 1,
  choices: (): Choice<Act>[] => [choice({ app: { kind: "ping" } })],
  act(w, action) {
    w.hosts.app.send(action.app);
  },
  reply(_w, _sent, reply) {
    expect(reply, "pong").toEqual({ pong: true });
  },
  check(w) {
    expect(w.snapshots.app, "ok").toEqual({ ok: true });
  },
});
