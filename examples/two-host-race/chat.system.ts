/**
 * The chat system: a plain Bun server and a plain TypeScript client (no tear imports in `app/`)
 * as two nodes of one test, with the LLM as a fake service. The test reads the real apps: a
 * choice is offered only if the client can take it, service replies answer the calls the server
 * actually opened, and the checks compare what both nodes show at quiet.
 *
 * The test keeps a little state for what the snapshots don't show: which LLM streams got their
 * head and whether the user cancelled the prompt they typed (the oracle for
 * `abort-before-prompt`). The client's snapshot carries the idle timing the temporal check needs:
 * when the `session.idle` frame arrived and when the busy indicator went off, both in virtual
 * milliseconds. The planted bugs live in `app/client.ts`: `response-clobbers-sse`,
 * `abort-before-prompt` and `slow-idle-flush`.
 */
import { assert, choice, expect, fail, reply, test, type Choice, type ReplyPart, type World } from "@anomaly/tear/mbt";
import { clientHost, type ClientAction, type ClientSnapshot } from "./hosts/client.ts";
import { serverHost, type ServerSnapshot } from "./hosts/server.ts";

export type { ClientAction };
/** One part of a reply for an open LLM call, addressed by the call id the engine assigned. */
export type LlmAction = { call: string; part: ReplyPart };
/** `hold` stops delivery on a link (`"client>server"`) until `release`. */
export type EnvAction =
  | { kind: "hold"; link: "client>server" }
  | { kind: "release"; link: "client>server" }
  | { kind: "advance"; by: { ms: number } }
  | { kind: "restart"; host: string };

export type Act = { client: ClientAction } | { llm: LlmAction } | { env: EnvAction };

interface State {
  /** LLM calls whose stream head the test sent, by call id. */
  streaming: string[];
  /** The user pressed Esc since the last prompt: nothing may run until they type again. */
  cancelled: boolean;
}

/** How long the client has to show the server's idle once its frame arrives. */
const IDLE_DEADLINE_MS = 100;
const IDLE_DEADLINE_NS = BigInt(IDLE_DEADLINE_MS) * 1_000_000n;

const dueNs = (ms: number): bigint => BigInt(Math.floor(ms)) * 1_000_000n;

interface Snapshots {
  client: ClientSnapshot;
  server: ServerSnapshot;
}

function snapshots(w: { readonly snapshots: unknown }): Snapshots {
  return w.snapshots as unknown as Snapshots;
}

const isHead = (part: ReplyPart): boolean =>
  part.kind === "send" && (part.text ?? "").startsWith("HTTP/1.1 ");

export default test<Act, State>({
  id: "two-host-chat",
  description: "a prompt streamed from the fake LLM, raced against the client's UI batch",
  maxSteps: 12,
  bug: "response-clobbers-sse",
  hosts: { client: clientHost, server: serverHost },
  services: ["llm"],
  links: { client: ["server"], server: ["llm"] },
  // Time advances at quiet, so the client's 10 ms UI batch and a late idle flush both run.
  horizonMs: 250,
  state: (): State => ({ streaming: [], cancelled: false }),

  choices(w) {
    const { client } = snapshots(w);
    const choices: Choice<Act>[] = [];
    if (!client.busy && !client.sending) {
      choices.push(choice({ client: { kind: "type", text: "hi" } }, 3));
      choices.push(choice({ env: { kind: "advance", by: { ms: 5_000 } } }));
    }
    // `abort()` accepts exactly when the app is busy or its prompt is still on its way.
    if (client.busy || client.sending) choices.push(choice({ client: { kind: "esc" } }));
    for (const call of w.calls) {
      if (call.service !== "llm") continue;
      if (!w.state.streaming.includes(call.id)) {
        choices.push(choice({ llm: { call: call.id, part: reply.sseHead() } }));
      } else {
        choices.push(choice({ llm: { call: call.id, part: reply.sseJson({ delta: "Hel" }) } }, 3));
        choices.push(choice({ llm: { call: call.id, part: reply.end() } }));
      }
      choices.push(choice({ llm: { call: call.id, part: reply.cut() } }));
    }
    choices.push(choice({ env: { kind: "hold", link: "client>server" } }));
    choices.push(choice({ env: { kind: "release", link: "client>server" } }));
    return choices;
  },

  act(w, action) {
    if ("client" in action) {
      w.hosts.client.send(action.client);
      return;
    }
    if ("llm" in action) {
      const { call, part } = action.llm;
      if (isHead(part)) w.state.streaming = [...w.state.streaming, call];
      if (part.kind === "end" || part.kind === "cut") {
        w.state.streaming = w.state.streaming.filter((id) => id !== call);
      }
      w.services.llm.reply(call, part);
      return;
    }
    switch (action.env.kind) {
      case "hold":
        w.env.hold(action.env.link);
        return;
      case "release":
        w.env.release(action.env.link);
        return;
      case "advance":
        w.env.advance(action.env.by.ms);
        return;
      case "restart":
        w.env.restart(action.env.host);
        return;
    }
  },

  reply(w, sent, reply) {
    const action = sent.action as ClientAction;
    if (action.kind === "type") {
      expect(reply, "submitted").toEqual({ submitted: true });
      w.state.cancelled = false;
      return;
    }
    expect(reply, "aborting").toEqual({ aborting: true });
    w.state.cancelled = true;
  },

  check(w) {
    const { client, server } = snapshots(w);
    // The temporal intent: when the server's session.idle frame arrives, the client has 100 ms
    // to show it. The client records both moments on its own virtual clock, so batching or
    // delaying the idle UI cannot escape the check.
    if (client.idle !== null) {
      const received = dueNs(client.idle.receivedAt);
      if (client.idle.shownAt === null) {
        if (w.nowNs > received + IDLE_DEADLINE_NS) {
          fail(
            "idle-reaches-client",
            `the client received the server's idle at ${client.idle.receivedAt} ms and hadn't shown it by ${w.nowNs} ns (limit ${IDLE_DEADLINE_MS} ms)`,
          );
        }
      } else {
        const shown = dueNs(client.idle.shownAt);
        assert(
          shown <= received + IDLE_DEADLINE_NS,
          "idle-reaches-client",
          `the client showed the server's idle at ${client.idle.shownAt} ms, ${client.idle.shownAt - client.idle.receivedAt} ms after it arrived (limit ${IDLE_DEADLINE_MS} ms)`,
        );
      }
    }
    const session = server.sessions.s1;
    const serverBusy = session?.busy ?? false;
    expect(client.busy, "busy-agrees").toEqual(serverBusy);
    // While the client still has the prompt or the abort in flight, the cancel is only queued.
    const settledAbort = w.state.cancelled && client.inFlight === 0;
    assert(!(settledAbort && serverBusy), "cancelled-prompt-runs", "the server is running a prompt the user cancelled");
    assert(!(settledAbort && w.calls.length > 0), "cancelled-prompt-calls", "a cancelled prompt left an LLM call open");
    if (!client.busy && !serverBusy && client.inFlight === 0) {
      expect(client.transcript, "transcripts-agree").toEqual(session?.transcript ?? []);
    }
    for (const call of w.calls) {
      expect(call.body, "llm-call").toMatch({ stream: true, messages: [{ role: "user", content: "hi" }] });
    }
  },
});
