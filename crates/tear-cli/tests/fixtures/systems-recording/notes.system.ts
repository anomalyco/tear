/**
 * Two terminal UIs, each keeping the text typed into it in its dataDir. The environment moves the
 * clock 2 s at a time and restarts `tui1`, whose text survives in its file. With the planted bug
 * `drop-x`, `tui2` drops an "x" typed after another. The hosts record their screens with
 * `@tear/host/record` when tear records the trial (`tear test --record <DIR>`).
 */
import { choice, expect, test, type Choice } from "@tear/mbt";
import { tuiHost } from "./hosts/tui.ts";

export type Act =
  | { tui1: { kind: "type"; text: string } }
  | { tui2: { kind: "type"; text: string } }
  | { env: { kind: "advance"; by: { ms: number } } }
  | { env: { kind: "restart"; host: string } };

interface TuiSnap {
  text: string;
}
interface State {
  tui1: string;
  tui2: string;
}

/** The text a node shows, checked against what this test typed into it. */
function note(w: { snapshots: Record<string, unknown> }, node: "tui1" | "tui2"): string {
  return (w.snapshots[node] as TuiSnap).text;
}

export default test({
  hosts: { tui1: tuiHost(), tui2: tuiHost({ stop: false }) },
  links: {},
  id: "notes",
  maxSteps: 5,
  bug: "drop-x",
  state: (): State => ({ tui1: "", tui2: "" }),
  choices: (): Choice<Act>[] => [
    choice({ tui1: { kind: "type", text: "hi" } }),
    choice({ tui2: { kind: "type", text: "x" } }),
    choice({ env: { kind: "advance", by: { ms: 2000 } } }),
    choice({ env: { kind: "restart", host: "tui1" } }),
  ],
  act(w, action) {
    if ("tui1" in action) {
      w.hosts.tui1.send(action.tui1);
      w.state.tui1 += action.tui1.text;
    } else if ("tui2" in action) {
      w.hosts.tui2.send(action.tui2);
      w.state.tui2 += action.tui2.text;
    } else if (action.env.kind === "advance") {
      w.env.advance(action.env.by.ms);
    } else {
      w.env.restart(action.env.host);
    }
  },
  reply(w, sent, reply) {
    if (sent.host === "tui1") expect(reply, "tui1-text").toEqual(w.state.tui1);
    if (sent.host === "tui2") expect(reply, "tui2-text").toEqual(w.state.tui2);
  },
  check(w) {
    expect(note(w, "tui1"), "tui1-text").toEqual(w.state.tui1);
    expect(note(w, "tui2"), "tui2-text").toEqual(w.state.tui2);
  },
});
