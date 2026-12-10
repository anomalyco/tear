/**
 * A two-node system for the live explorer and system export: two counters that raise `Boom`
 * once a trial is three steps in, and a planted bug in the right counter's first increment.
 */
import { assert, choice, test, type Choice } from "@tear/mbt";
import { js } from "@tear/host/js";

interface Counter {
  count: number;
  skip: boolean;
}
type Action = { op: "Inc" } | { op: "Boom" };
type Act = { left: Action } | { right: Action };
interface State {
  left: number;
  right: number;
}

const counter = (skips: boolean) =>
  js<Counter, Action, { count: number }>({
    start: async (ctx) => ({ count: 0, skip: skips && ctx.bug === "skip-right" }),
    act: (app, action) => {
      if (action.op === "Boom") throw new Error("boom");
      if (!(app.skip && app.count === 0)) app.count += 1;
      return { count: app.count };
    },
    observe: (app) => ({ count: app.count }),
  });

export default test<Act, State>({
  id: "explore-system",
  description: "two counters with a raising action",
  maxSteps: 6,
  bug: "skip-right",
  hosts: { left: counter(false), right: counter(true) },
  links: { left: [], right: [] },
  state: () => ({ left: 0, right: 0 }),
  choices(w) {
    const out: Choice<Act>[] = [
      choice({ left: { op: "Inc" } }),
      choice({ right: { op: "Inc" } }),
    ];
    if (w.step >= 3) out.push(choice({ left: { op: "Boom" } }));
    return out;
  },
  act(w, action) {
    if ("left" in action) {
      w.hosts.left.send(action.left);
      w.state.left += 1;
    } else {
      w.hosts.right.send(action.right);
      w.state.right += 1;
    }
  },
  check(w) {
    assert((w.snapshots.left as { count: number }).count === w.state.left, "left-agrees");
    assert((w.snapshots.right as { count: number }).count === w.state.right, "right-agrees");
  },
});
