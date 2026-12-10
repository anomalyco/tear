/**
 * The mixed client beside the pure Effect server: its UI shell is plain code (a 10 ms
 * `setTimeout` render flush and the global `fetch`), patched onto the same clock, seed and switch
 * by `effect({ patchBuiltins: true })`.
 *
 * The same test as `chat.system.ts`, under a different id. Its render batching is what makes
 * `response-clobbers-sse` harmless here: the server's `session.busy` event is applied on the
 * flush, after the response has set the stale value.
 */
import { choice, expect, reply, test, type Choice, type OpenCall, type ReplyPart } from "@anomaly/tear/mbt";
import { type ClientView } from "./app/client.ts";
import { mixedClientHost } from "./hosts/client.ts";
import { serverHost } from "./hosts/server.ts";

export type Act =
  | { client: { kind: "submit"; text: string } }
  | { llm: { call: string; part: ReplyPart } };

interface ServerSnap {
  sessions: Record<string, { busy: boolean; transcript: readonly string[] }>;
}

const SESSION = "s1";
const PROMPT = "hi";
const ANSWER = "Hello";

interface ChatSnapshots {
  client: ClientView;
  server: ServerSnap;
}

const snapshotsOf = (w: { readonly snapshots: object }) => w.snapshots as unknown as ChatSnapshots;
const sessionOf = (w: { readonly snapshots: object }) => snapshotsOf(w).server.sessions[SESSION] ?? { busy: false, transcript: [] };
const llmCalls = (w: { readonly calls: readonly OpenCall[] }) => w.calls.filter((c) => c.service === "llm");

export default test<Act>({
  id: "chat-mixed-effect",
  description: "the mixed UI shell on the same clock as the pure Effect server",
  maxSteps: 6,
  bug: "response-clobbers-sse",
  hosts: { client: mixedClientHost, server: serverHost },
  links: { client: ["server"], server: ["llm"] },
  services: ["llm"],

  choices: (w): Choice<Act>[] => {
    const client = snapshotsOf(w).client;
    const waiting = llmCalls(w);
    return [
      ...(client.inFlight === 0 && waiting.length === 0 ? [choice({ client: { kind: "submit", text: PROMPT } })] : []),
      ...waiting.map((c) => choice({ llm: { call: c.id, part: reply.json(200, { text: ANSWER }) } })),
    ];
  },

  reply(w, sent, value) {
    if (sent.host !== "client") return;
    expect(value, "submit-reply").toEqual({ submitted: true });
    const action = sent.action as { kind: "submit"; text: string };
    expect(sessionOf(w).transcript.at(-1), "server-got-prompt").toEqual(`user: ${action.text}`);
  },

  check(w) {
    const client = snapshotsOf(w).client;
    const session = sessionOf(w);
    const waiting = llmCalls(w).length > 0;
    expect(session.busy, "busy-while-llm-call").toEqual(waiting);
    expect(client.busy, "busy-agrees").toEqual(session.busy);
    for (const line of session.transcript) {
      if (line.startsWith("assistant:")) expect(line, "server-answered").toEqual(`assistant: ${ANSWER}`);
    }
    if (client.inFlight === 0 && !waiting) {
      expect(client.transcript, "transcripts-agree").toEqual(session.transcript);
      expect(client.inFlight, "in-flight-agrees").toEqual(0);
    }
  },
});
