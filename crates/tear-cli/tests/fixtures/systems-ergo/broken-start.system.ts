// The counter's test over a host whose start() throws a TypeError.
import { choice, test, type Choice } from "@tear/mbt";
import { brokenStartHost } from "./hosts/counter.ts";

export type Act = { counter: { kind: "inc" | "dec" } };

export default test({
  hosts: { counter: brokenStartHost },
  links: {},
  id: "counter",
  maxSteps: 8,
  choices: (): Choice<Act>[] => [choice({ counter: { kind: "inc" } }), choice({ counter: { kind: "dec" } })],
  act(w, action) {
    w.hosts.counter.send(action.counter);
  },
});
