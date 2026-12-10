/**
 * The chat system's test: a TUI, its server (two hosts) and a fake LLM. The choices read the real
 * apps and the calls the server opened; the checks hold the TUI and the server to the same
 * session at quiet. Holding the TUI's link to the server lets an abort arrive before its prompt.
 *
 * Planted bugs live in hosts/tui.ts and hosts/server.ts: response-clobbers-sse,
 * abort-before-prompt and server-crashes.
 */
import { assert, choice, expect, reply, test, type Choice, type ReplyPart, type World } from "@tear/mbt";
import { serverHost } from "./hosts/server.ts";
import { tuiHost } from "./hosts/tui.ts";

type TuiAct = { kind: "type"; text: string } | { kind: "esc" };
export type Act =
  | { tui: TuiAct }
  | { llm: { call: string; part: ReplyPart } }
  | { env: { kind: "hold" | "release"; link: string } };

interface TuiSnap {
  connected: boolean;
  busy: boolean;
  transcript: string[];
  inFlight: number;
}

interface ServerSnap {
  busy: boolean;
  transcript: string[];
}

interface State {
  /** LLM calls whose stream head the test sent, by call id. */
  streaming: string[];
  /** The user pressed Esc since the last prompt: nothing may run until they type again. */
  cancelled: boolean;
}

const LINK = "tui>server";
const encoder = new TextEncoder();

/** The engine reads a reply part as bytes; reply.* builds text. */
function bytes(part: ReplyPart): ReplyPart {
  if (part.kind !== "respond" && part.kind !== "send") return part;
  return { kind: part.kind, bytes: part.bytes ?? [...encoder.encode(part.text ?? "")] };
}

const tui = (w: World<State>): TuiSnap => w.snapshots.tui as TuiSnap;
const server = (w: World<State>): ServerSnap => w.snapshots.server as ServerSnap;

export default test({
  hosts: { tui: tuiHost, server: serverHost() },
  links: { tui: ["server"], server: ["llm"] },
  services: ["llm"],
  // "chat" would be read as the chat/ directory on a printed replay command line.
  id: "chat-race",
  maxSteps: 8,
  bug: "response-clobbers-sse",
  state: (): State => ({ streaming: [], cancelled: false }),

  choices(w) {
      const view = tui(w);
      const out: Choice<Act>[] = [];
      if (view.connected && !view.busy && view.inFlight === 0) {
        out.push(choice({ tui: { kind: "type", text: "hi" } }, 3));
      }
      if (view.busy || view.inFlight > 0) out.push(choice({ tui: { kind: "esc" } }));
      for (const call of w.calls) {
        if (call.service !== "llm") continue;
        if (!w.state.streaming.includes(call.id)) {
          out.push(choice({ llm: { call: call.id, part: bytes(reply.sseHead()) } }));
        } else {
          out.push(choice({ llm: { call: call.id, part: bytes(reply.sseJson({ delta: "Hel" })) } }, 3));
          out.push(choice({ llm: { call: call.id, part: reply.end() } }));
        }
        out.push(choice({ llm: { call: call.id, part: reply.cut() } }));
      }
      out.push(choice({ env: { kind: "hold", link: LINK } }));
      out.push(choice({ env: { kind: "release", link: LINK } }));
      return out;
    },

  act(w, action) {
    if ("tui" in action) {
      w.hosts.tui.send(action.tui);
      if (action.tui.kind === "type") w.state.cancelled = false;
      else w.state.cancelled = true;
    } else if ("llm" in action) {
      w.services.llm.reply(action.llm.call, action.llm.part);
      const { call, part } = action.llm;
      const head =
        part.kind === "send" &&
        new TextDecoder().decode(Uint8Array.from(part.bytes ?? [])).startsWith("HTTP/1.1 ");
      if (head) w.state.streaming = [...w.state.streaming, call];
      if (part.kind === "end" || part.kind === "cut") {
        w.state.streaming = w.state.streaming.filter((id) => id !== call);
      }
    } else {
      if (action.env.kind === "hold") w.env.hold(action.env.link);
      else w.env.release(action.env.link);
    }
  },

  reply(w, sent, reply) {
    if (sent.host !== "tui") return;
    if (sent.action.kind === "type") expect(reply, "submitted").toEqual({ submitted: true });
    else expect(reply, "aborting").toEqual({});
  },

  check(w) {
      const view = tui(w);
      expect(view.busy, "busy-agrees").toEqual(server(w).busy);
      // While the abort is still on its way, the cancel is only queued.
      if (w.state.cancelled && view.inFlight === 0) {
        assert(
          !server(w).busy,
          "cancelled-prompt-runs",
          "the server is running a prompt the user cancelled",
        );
        assert(
          !w.calls.some((c) => c.service === "llm"),
          "cancelled-prompt-calls",
          "a cancelled prompt left an LLM call open",
        );
      }
      if (!view.busy && view.inFlight === 0) {
        expect(view.transcript, "transcripts-agree").toEqual(server(w).transcript);
      }
    for (const call of w.calls) {
      if (call.service === "llm") {
        expect(call.body, "llm-call").toMatch({ messages: [{ role: "user" }] });
      }
    }
  },
});
