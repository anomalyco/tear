/**
 * A known bug masked in the test: `bad` breaks the node and is marked `known`. `real` breaks it
 * the same way under the planted bug, and needs `prep` first: in the state before it, the same
 * choice is `bad`, so a shrink that drops `prep` lands on the masked step.
 */
import { choice, expect, knownBug, test, type Choice } from "@tear/mbt";
import { flagHost } from "./hosts/flag.ts";

type Act = { flag: { kind: "prep" | "bad" | "noop" | "real" } };
interface State {
  prepped: boolean;
}

const act = (kind: Act["flag"]["kind"]) => choice<Act>({ flag: { kind } });

export default test({
  hosts: { flag: flagHost },
  links: {},
  id: "masked",
  maxSteps: 4,
  bug: "real-breaks",
  state: (): State => ({ prepped: false }),
  choices: (w): Choice<Act>[] => (w.state.prepped ? [act("noop"), act("real")] : [act("prep"), act("bad")]),
  act(w, action) {
    if (action.flag.kind === "bad") knownBug("known", { issue: "SYSTEM-1" });
    if (action.flag.kind === "prep") w.state.prepped = true;
    w.hosts.flag.send(action.flag);
  },
  check(w) {
    expect(w.snapshots.flag, "broken").toEqual({ broken: false });
  },
});
