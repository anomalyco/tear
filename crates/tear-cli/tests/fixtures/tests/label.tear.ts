/**
 * An app that keeps a label to 6 UTF-16 code units, as `label.slice(0, 6)` does: "hello👋" loses
 * the emoji's low half, and the reply carries a lone high surrogate.
 */

import { choice, expect, host, test } from "@tear/mbt";

type Act = { op: "Rename"; to: string };

class Profile {
  label = "";
}

const app = host<Profile, Act, { label: string }, { label: string }>({
  open: () => new Profile(),
  act(p, a) {
    p.label = a.to.slice(0, 6);
    return { label: p.label };
  },
  observe: (p) => ({ label: p.label }),
});

export default test<Act, { label: string }, { app: typeof app }>({
  id: "label-ts",
  maxSteps: 1,
  hosts: { app },
  state: () => ({ label: "" }),
  choices: () => [choice({ op: "Rename" as const, to: "hello👋" })],
  act(w, a) {
    w.state.label = a.to;
    w.hosts.app.send(a);
  },
  reply(w, _sent, reply) {
    expect(reply.label, "label kept").toEqual(w.state.label);
  },
});
