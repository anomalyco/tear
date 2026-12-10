/**
 * A seat-like test whose payment is a pending send: the host answers it on its next timer, and
 * the test's reply hook records the charge before check reads it.
 */
import { assert, choice, expect, test, type Choice } from "@tear/mbt";
import { seatHost } from "./hosts/seat.ts";

type Act = { seat: { kind: "pay" | "status" } };
interface Snap {
  paid: boolean;
}
interface State {
  phase: number;
  paid: boolean;
}

export default test<Act, State>({
  id: "seat-pending",
  description: "a pending payment settles on a timer and is handled in reply",
  maxSteps: 4,
  hosts: { seat: seatHost },
  links: {},
  state: (): State => ({ phase: 0, paid: false }),
  choices: (w): Choice<Act>[] =>
    w.state.phase === 0 ? [choice({ seat: { kind: "pay" } })] : w.state.phase < 3 ? [choice({ seat: { kind: "status" } })] : [],
  act(w, action) {
    w.hosts.seat.send(action.seat);
    w.state.phase += 1;
  },
  reply(w, sent, reply) {
    if (sent.action.kind !== "pay") return;
    expect(reply, "paid").toMatch({ paid: true });
    w.state.paid = true;
  },
  check(w) {
    if (w.state.phase >= 1) {
      assert((w.snapshots.seat as Snap).paid === w.state.paid, "paid-agrees", "the charge and the state disagree");
    }
  },
});
