/**
 * A caller restarted mid-call reuses its connection names. The caller opens an event stream to
 * the hub (`caller/0`) at boot and calls the LLM (`caller/1`); the LLM starts streaming, and the
 * caller is restarted. The new process opens `caller/0` and `caller/1` again at boot: the old
 * call must stay aborted although its wire name is in use again, the new call gets its own reply,
 * and the new event stream its own events.
 */
import { assert, choice, expect, reply, test, type Choice, type ReplyPart } from "@tear/mbt";
import { callerHost } from "./hosts/caller.ts";
import { hubHost } from "./hosts/hub.ts";

export type Act =
  | { caller: { kind: "call" } }
  | { llm: { call: string; part: ReplyPart } }
  | { env: { kind: "restart"; host: string } }
  | { hub: { kind: "ping" } };

interface State {
  phase: number;
}

const encoder = new TextEncoder();
function bytes(part: ReplyPart): ReplyPart {
  if (part.kind !== "respond" && part.kind !== "send") return part;
  return { kind: part.kind, bytes: part.bytes ?? [...encoder.encode(part.text ?? "")] };
}

const llmCall = (w: { calls: readonly { service: string; body: unknown }[] }, content: string) =>
  w.calls.find((c) => c.service === "llm" && (c.body as { content?: unknown } | undefined)?.content === content);

export default test({
  hosts: { caller: callerHost, hub: hubHost },
  links: { caller: ["hub", "llm"] },
  services: ["llm"],
  id: "reconnect",
    maxSteps: 5,
    state: (): State => ({ phase: 0 }),
    choices(w): Choice<Act>[] {
      const calls = w.calls.filter((c) => c.service === "llm");
      switch (w.state.phase) {
        case 0:
          return [choice({ caller: { kind: "call" } })];
        case 1:
          // The old process's call, the only one open.
          assert(llmCall(w, "act") !== undefined, "old-call", "the caller's call is not open");
          return calls.map((c) => choice({ llm: { call: c.id, part: bytes(reply.sseHead()) } }));
        case 2:
          return [choice({ env: { kind: "restart", host: "caller" } })];
        case 3:
          // The new process's boot call, opened on the wire name the old call had.
          assert(llmCall(w, "boot") !== undefined, "new-call", "the restarted caller opened no boot call");
          return calls.map((c) => choice({ llm: { call: c.id, part: bytes(reply.json(200, { text: "fresh" })) } }));
        case 4:
          return [choice({ hub: { kind: "ping" } })];
        default:
          return [];
      }
    },
  act(w, action) {
    if ("caller" in action) w.hosts.caller.send(action.caller);
    else if ("hub" in action) w.hosts.hub.send(action.hub);
    else if ("llm" in action) w.services.llm.reply(action.llm.call, action.llm.part);
    else w.env.restart(action.env.host);
    w.state.phase += 1;
  },
  reply(_w, sent, reply) {
    if (sent.host === "caller") expect(reply, "sent").toEqual({ sent: true });
    if (sent.host === "hub") expect(reply, "pinged").toEqual({ pinged: 1 });
  },
  check(w) {
      const caller = w.snapshots.caller as { got: string[]; events: string[] };
      const hub = w.snapshots.hub as { streams: number; resets: number };
      const phase = w.state.phase;
      const got = phase < 2 ? [] : phase < 3 ? ["head"] : phase < 4 ? [] : ["fresh"];
      const events = phase < 5 ? [] : ["ping"];
      expect(caller, "caller").toEqual({ got, events });
      expect(hub, "hub").toEqual(phase < 3 ? { streams: 1, resets: 0 } : { streams: 2, resets: 1 });
  },
});
