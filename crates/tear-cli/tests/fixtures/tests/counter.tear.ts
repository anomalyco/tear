/** A counter with a planted bug: `Dec` takes two off, which `check` sees. */

import { assert, choice, host, test } from "@tear/mbt";

type Act = { op: "Inc" } | { op: "Dec" };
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

export const counterHost = host<App, Act, Snap, Snap>({
  open: (ctx) => ({ count: 0, bug: ctx.bug === "dec_twice" }),
  act(app, action) {
    app.count += action.op === "Inc" ? 1 : -(app.bug ? 2 : 1);
    return { count: app.count };
  },
  observe: (app) => ({ count: app.count }),
});

export default test<Act, State>({
  id: "counter-ts",
  description: "a counter with a planted bug",
  maxSteps: 6,
  bug: "dec_twice",
  hosts: { counter: counterHost },
  state: () => ({ count: 0 }),
  choices: (w) => [
    choice({ op: "Inc" }),
    ...(w.apps.counter.count > 0 ? [choice<Act>({ op: "Dec" })] : []),
  ],
  act(w, action) {
    w.hosts.counter.send(action);
    w.state.count += action.op === "Inc" ? 1 : -1;
  },
  check(w) {
    assert(w.apps.counter.count === w.state.count, "count-agrees", `${w.apps.counter.count} != ${w.state.count}`);
  },
});
