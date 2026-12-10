// The counter with two bugs: --keep-going finds both in one batch.
import { choice, expect, test, type Choice } from "@tear/mbt";
import { counterHost } from "./hosts/counter.ts";

export type Act = { counter: { kind: "inc" | "dec" } };
interface State {
  n: number;
}

/**
 * One counter node: `inc` and `dec` reply with the new count. The host has two independent
 * bugs, each a distinct failure identity: its third `inc` and its third `dec` of a trial count
 * twice.
 */
export default test({
  hosts: { counter: counterHost },
  links: {},
  id: "counter",
  maxSteps: 8,
  state: (): State => ({ n: 0 }),
  choices: (): Choice<Act>[] => [choice({ counter: { kind: "inc" } }), choice({ counter: { kind: "dec" } })],
  act(w, action) {
    w.hosts.counter.send(action.counter);
    w.state.n += action.counter.kind === "inc" ? 1 : -1;
  },
  reply(w, sent, reply) {
    const next = sent.action.kind === "inc" ? w.state.n : w.state.n;
    expect(reply, sent.action.kind === "inc" ? "inc-count" : "dec-count").toEqual({ n: next });
  },
});
