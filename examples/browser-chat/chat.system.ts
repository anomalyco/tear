/**
 * The browser chat's test: one page and the server. Every message said must show once, in order,
 * on both nodes. The traffic between them (the POST, its response, the room's server-sent events)
 * is the switch's to order.
 */
import { assert, choice, expect, test, type Choice } from "@anomaly/tear/mbt";
import { serverHost } from "./hosts/server.ts";
import { type WebAction, type WebSnapshot, webHost } from "./hosts/web.ts";

type Action = { web: WebAction };

interface Ref {
  said: string[];
}

export default test({
  hosts: { web: webHost, server: serverHost },
  links: { web: ["server"] },
  id: "browser-chat",
  description: "a message said in the page shows once, on the page and the server",
  maxSteps: 3,
  bug: "sse-duplicate",
  state: (): Ref => ({ said: [] }),

  choices: (w): Choice<Action>[] => {
    const web = w.snapshots["web"] as WebSnapshot;
    return web.connected
      ? [choice({ web: { kind: "say", text: "hi" } }, 3), choice({ web: { kind: "say", text: "yo" } }, 3)]
      : [];
  },

  reply(w, sent, reply) {
    // The page's say answers once the click is done; the post's outcome is checked at quiet.
    expect(reply, "say-reply").toEqual({ sent: true });
    w.state.said.push((sent.action as WebAction).text);
  },

  check(w) {
    const web = w.snapshots["web"] as WebSnapshot;
    const server = w.snapshots["server"] as { messages: string[] };
    assert(web.connected, "web-connected", "the page is not connected to the room");
    expect(web.messages, "web-messages").toEqual([...w.state.said]);
    expect(web.pending, "web-pending").toEqual(0);
    expect(server.messages, "server-messages").toEqual([...w.state.said]);
  },
});
