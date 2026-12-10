import { choice, expect, test, type Choice } from "@tear/mbt";
import { countHost } from "./hosts/count.ts";

type Act = { app: { kind: "bump" } };
interface AppSnap {
  count: number;
  loads: number;
}
interface State {
  count: number;
}

/** The same app with keepModules: its modules, and their state, outlive the trial. */
export default test({
  hosts: { app: countHost(true) },
  links: {},
  id: "count",
  maxSteps: 2,
  state: (): State => ({ count: 0 }),
  choices: (): Choice<Act>[] => [choice({ app: { kind: "bump" } })],
  act(w, action) {
    w.hosts.app.send(action.app);
    w.state.count += 1;
  },
  reply(w, _sent, reply) {
    expect(reply, "bump").toEqual(w.state.count);
  },
  check(w) {
    const app = w.snapshots.app as AppSnap;
    expect(app.count, "count").toEqual(w.state.count);
    expect(app.loads, "loads").toEqual(1);
  },
});
