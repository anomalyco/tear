/** A counter test with a planted bug: `dec_twice` takes two off, which `check` sees go negative. */

import { assert, choice, host, test } from "../../src/index.ts";

type Act = { counter: { op: "Inc" } | { op: "Dec" } | { op: "Read" } };

interface App {
  count: number;
  bug?: string;
}

interface State {
  count: number;
}

/** The counter app, in this test's own process. */
export const counterHost = host<App, { op: "Inc" } | { op: "Dec" } | { op: "Read" }, { count: number }, { count: number }>({
  open: (ctx) => ({ count: 0, ...(ctx.bug === undefined ? {} : { bug: ctx.bug }) }),
  act(app, action) {
    if (action.op === "Inc") app.count += 1;
    if (action.op === "Dec") app.count -= app.bug === "dec_twice" ? 2 : 1;
    return { count: Math.max(app.count, 0) };
  },
  observe: (app) => ({ count: app.count }),
});

export default test<Act, State, { counter: typeof counterHost }>({
  id: "counter-ts",
  description: "a counter with a planted bug",
  maxSteps: 8,
  bug: "dec_twice",
  hosts: { counter: counterHost },
  state: () => ({ count: 0 }),
  choices: (w) => [
    choice({ counter: { op: "Inc" } }),
    ...(w.apps.counter.count > 0 ? [choice({ counter: { op: "Dec" } })] : []),
    choice({ counter: { op: "Read" } }),
  ],
  reply: (w, sent, reply) => {
    const { count } = reply as { count: number };
    assert(count === Math.max(w.apps.counter.count, 0), "read", `${sent.action.op} answered ${count}`);
    w.state.count = count;
  },
  check: (w) => {
    assert(w.apps.counter.count >= 0, "never-negative", `count is ${w.apps.counter.count}`);
    assert(w.snapshots.counter.count === w.apps.counter.count, "snapshot-agrees");
  },
});
