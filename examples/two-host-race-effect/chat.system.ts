/**
 * The chat system's test: a pure Effect client and server, and a fake LLM. The choices read the
 * real apps: a prompt only while the client has nothing in flight and no model call is open, and
 * an answer to each call the server actually opened. The reply hook checks the client's answer to
 * a submit; the checks are the rules that hold at quiet, over the real snapshots: a session is
 * busy exactly while its prompt waits on the model, the client agrees with the server about that,
 * and once nothing is in flight both transcripts are the same.
 */
import { choice, expect, reply, test, type Choice, type OpenCall, type ReplyPart } from "@anomaly/tear/mbt";
import { type ClientView } from "./app/client.ts";
import { clientHost } from "./hosts/client.ts";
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
  id: "chat-effect",
  description: "a client prompts the chat server and the fake model answers",
  maxSteps: 6,
  bug: "response-clobbers-sse",
  hosts: { client: clientHost, server: serverHost },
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
