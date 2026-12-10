/**
 * The same two terminal UIs under a scripted test: the steps the fixture's recordings use (a
 * keystroke, a 2 s clock jump, a restart, then keystrokes on both), so a recording is the same
 * every run without start prefixes.
 */
import { choice, expect, test, type Choice } from "@tear/mbt";
import { tuiHost } from "./hosts/tui.ts";

export type Act =
  | { tui1: { kind: "type"; text: string } }
  | { tui2: { kind: "type"; text: string } }
  | { env: { kind: "advance"; by: { ms: number } } }
  | { env: { kind: "restart"; host: string } };

interface State {
  phase: number;
  tui1: string;
  tui2: string;
}

const script: Act[] = [
  { tui1: { kind: "type", text: "hi" } },
  { env: { kind: "advance", by: { ms: 2000 } } },
  { env: { kind: "restart", host: "tui1" } },
  { tui2: { kind: "type", text: "x" } },
  { tui1: { kind: "type", text: "hi" } },
];

export default test({
  hosts: { tui1: tuiHost(), tui2: tuiHost({ stop: false }) },
  links: {},
  id: "notes-script",
  maxSteps: script.length,
  state: (): State => ({ phase: 0, tui1: "", tui2: "" }),
  choices: (w): Choice<Act>[] => (w.state.phase < script.length ? [choice(script[w.state.phase]!)] : []),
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
    w.state.phase += 1;
  },
  reply(w, sent, reply) {
    if (sent.host === "tui1") expect(reply, "tui1-text").toEqual(w.state.tui1);
    if (sent.host === "tui2") expect(reply, "tui2-text").toEqual(w.state.tui2);
  },
  check(w) {
    expect((w.snapshots.tui1 as { text: string }).text, "tui1-text").toEqual(w.state.tui1);
    expect((w.snapshots.tui2 as { text: string }).text, "tui2-text").toEqual(w.state.tui2);
  },
});
