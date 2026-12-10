/** A counter whose `Boom` action raises, for the live explorer. */

import { assert, choice, host, test } from "@tear/mbt";

type Act = { op: "Inc" } | { op: "Boom" };
interface App {
  count: number;
}
interface State {
  count: number;
}

export const exploreHost = host<App, Act, { count: number }, { count: number }>({
  open: () => ({ count: 0 }),
  act(app, action) {
    if (action.op === "Boom") throw new Error("boom");
    app.count += 1;
    return { count: app.count };
  },
  observe: (app) => ({ count: app.count }),
});

export default test<Act, State>({
  id: "explore-ts",
  description: "a counter that can raise",
  maxSteps: 6,
  hosts: { counter: exploreHost },
  state: () => ({ count: 0 }),
  choices: () => [choice({ op: "Inc" }), choice({ op: "Boom" })],
  act(w, action) {
    w.hosts.counter.send(action);
    if (action.op === "Inc") w.state.count += 1;
  },
  check(w) {
    assert(w.apps.counter.count === w.state.count, "count-agrees");
  },
});
