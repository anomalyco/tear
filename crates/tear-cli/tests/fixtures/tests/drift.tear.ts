/**
 * A host that changes on every open: the first open answers n = 1, the rest n = 2, so a replay's
 * two runs disagree and only the first reproduces the failure.
 */

import { assert, choice, host, test } from "@tear/mbt";

type Act = { op: "Go" };
interface App {
  n: number;
}
interface State {
  stepped: boolean;
}

let opened = false;

const driftHost = host<App, Act, { n: number }, { n: number }>({
  open() {
    const first = !opened;
    opened = true;
    return { n: first ? 1 : 2 };
  },
  act: (app) => ({ n: app.n }),
  observe: (app) => ({ n: app.n }),
});

export default test<Act, State>({
  id: "drift-ts",
  description: "a host that changes on every open",
  maxSteps: 1,
  hosts: { drift: driftHost },
  state: () => ({ stepped: false }),
  choices: () => [choice({ op: "Go" })],
  act(w, action) {
    w.hosts.drift.send(action);
    w.state.stepped = true;
  },
  check(w) {
    if (w.state.stepped) assert(w.apps.drift.n === 2, "second-open", `${w.apps.drift.n} != 2`);
  },
});
