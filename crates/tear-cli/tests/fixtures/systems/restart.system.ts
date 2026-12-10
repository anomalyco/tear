/**
 * env.restart respawns the host process: a module-level counter starts over, while the file the
 * host wrote into its dataDir survives, written by another process.
 */
import { choice, expect, test, type Choice } from "@tear/mbt";
import { storeHost } from "./hosts/store.ts";

type Act = { store: { kind: "write" } } | { env: { kind: "restart"; host: string } };
interface StoreSnap {
  writes: number;
  marker: boolean;
  samePid: boolean;
  restarted: boolean;
}
interface State {
  phase: number;
}

export default test({
  hosts: { store: storeHost },
  links: {},
  id: "restart",
  maxSteps: 3,
  state: (): State => ({ phase: 0 }),
  choices: (w): Choice<Act>[] =>
    w.state.phase === 1
      ? [choice({ env: { kind: "restart", host: "store" } })]
      : w.state.phase < 3
        ? [choice({ store: { kind: "write" } })]
        : [],
  act(w, action) {
    if ("store" in action) w.hosts.store.send(action.store);
    else w.env.restart(action.env.host);
    w.state.phase += 1;
  },
  reply(_w, sent, reply) {
    if (sent.host === "store") expect(reply, "writes").toEqual({ writes: 1 });
  },
  check(w) {
    const store = w.snapshots.store as StoreSnap;
    const phase = w.state.phase;
    if (phase === 0) {
      expect(store, "fresh").toMatch({ writes: 0, marker: false });
    } else if (phase === 2) {
      expect(store, "restarted").toMatch({ writes: 0, marker: true, samePid: false, restarted: true });
    } else {
      expect(store, "kept").toMatch({ writes: 1, marker: true, samePid: true });
    }
  },
});
