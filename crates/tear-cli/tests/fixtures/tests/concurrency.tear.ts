/** Two deposits in one tick: the planted bug loses one of them. */

import { assert, choice, host, test } from "@tear/mbt";

type Act = { op: "Deposit" } | { op: "Status" };
interface App {
  count: number;
  bug: boolean;
}
interface State {
  count: number;
}
interface Snap {
  count: number;
}

const depositsHost = host<App, Act, Snap, Snap>({
  open: (ctx) => ({ count: 0, bug: ctx.bug === "lost-update" }),
  act(app, action) {
    if (action.op === "Deposit") app.count += 1;
    return { count: app.count };
  },
  round(app, actions) {
    if (!app.bug) {
      for (const action of actions) {
        if (action.op === "Deposit") app.count += 1;
      }
    } else {
      const read = app.count;
      let deposits = 0;
      for (const action of actions) {
        if (action.op === "Deposit") deposits += 1;
      }
      app.count = read + Math.min(deposits, 1);
    }
    return actions.map(() => ({ count: app.count }));
  },
  observe: (app) => ({ count: app.count }),
});

export default test<Act, State>({
  id: "concurrency-ts",
  description: "deposits that race in a concurrent step",
  maxSteps: 4,
  bug: "lost-update",
  concurrency: 2,
  hosts: { deposits: depositsHost },
  state: () => ({ count: 0 }),
  choices: () => [choice({ op: "Deposit" }, 3), choice({ op: "Status" })],
  act(w, action) {
    w.hosts.deposits.send(action);
    if (action.op === "Deposit") w.state.count += 1;
  },
  check(w) {
    assert(w.apps.deposits.count === w.state.count, "count-agrees", `${w.apps.deposits.count} != ${w.state.count}`);
  },
});
