/** Two tests in one file: the default first, then a named one. */

import { choice, host, test } from "@tear/mbt";

const numberHost = host<number, { op: "Inc" } | { op: "Reset" }, number, number>({
  open: () => 0,
  act(n, action) {
    return action.op === "Inc" ? n + 1 : 0;
  },
  observe: (n) => n,
});

export default test<{ op: "Inc" }, undefined>({
  id: "a-test",
  description: "the default test",
  maxSteps: 2,
  hosts: { number: numberHost },
  choices: () => [choice({ op: "Inc" })],
  act(w, action) {
    w.hosts.number.send(action);
  },
});

export const second = test<{ op: "Reset" }, undefined>({
  id: "b-test",
  hosts: { number: numberHost },
  choices: () => [choice({ op: "Reset" })],
  act(w, action) {
    w.hosts.number.send(action);
  },
});
