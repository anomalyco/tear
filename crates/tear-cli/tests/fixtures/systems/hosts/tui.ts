/**
 * The chat TUI: opens the server's event stream at boot; typing posts a message, escape posts an
 * abort. Planted bug `response-clobbers-sse`: the post's response handler sets `busy = false`,
 * so when the `session.busy` event overtakes the response the TUI ends up idle while the server
 * is busy.
 */
import { messageHost, payloads, text } from "./kit.ts";

export const tuiHost = messageHost("tui", (ctx) => {
  const s = { connected: false, busy: false, transcript: [] as string[], inFlight: 0, sent: 0 };
  const events = ctx.conn();
  ctx.send(events, "server", { kind: "request", method: "GET", url: `${ctx.urls["server"]}/event`, headers: {}, body: null });
  const post = (path: string, body: unknown) =>
    ctx.send(ctx.conn(), "server", {
      kind: "request",
      method: "POST",
      url: `${ctx.urls["server"]}${path}`,
      headers: { "content-type": "application/json" },
      body: { text: JSON.stringify(body) },
    });
  return {
    act(a: any) {
      if (a.kind === "type") {
        if (s.busy) return { submitted: false };
        s.transcript.push(`user: ${a.text}`);
        s.sent += 1;
        s.inFlight += 1;
        post("/session/s1/message", { text: a.text, n: s.sent });
        ctx.event("submitted");
        return { submitted: true };
      }
      if (a.kind === "esc") {
        s.inFlight += 1;
        post("/session/s1/abort", { upTo: s.sent });
        return {};
      }
      throw new Error(`unknown tui action ${JSON.stringify(a)}`);
    },
    deliver(m) {
      if (m === "timers") return;
      if (m.kind === "response" && m.conn === events) {
        s.connected = true;
      } else if (m.kind === "response") {
        s.inFlight -= 1;
        if (ctx.bug === "response-clobbers-sse") s.busy = false;
      } else if (m.kind === "chunk" && m.conn === events) {
        for (const e of payloads(text(m))) {
          if (e.type === "session.busy") s.busy = true;
          if (e.type === "session.idle") {
            s.busy = false;
            ctx.event("idle");
          }
          if (e.type === "message") s.transcript.push(e.line);
        }
      }
    },
    observe: () => ({ connected: s.connected, busy: s.busy, transcript: [...s.transcript], inFlight: s.inFlight }),
  };
});
