/** Answers event-stream requests; `ping` sends an event on the latest stream. */
import { messageHost, sse } from "./kit.ts";

export const hubHost = messageHost("hub", (ctx) => {
  const s = { stream: null as string | null, peer: "", streams: 0, resets: 0 };
  return {
    act(a: any) {
      if (a.kind !== "ping" || s.stream === null) throw new Error("nothing to ping");
      ctx.send(s.stream, s.peer, { kind: "chunk", body: { text: sse([{ type: "ping" }]) } });
      return { pinged: 1 };
    },
    deliver(m) {
      if (m === "timers") return;
      if (m.kind === "request") {
        s.stream = m.conn;
        s.peer = m.from;
        s.streams += 1;
        ctx.send(m.conn, m.from, { kind: "response", status: 200, headers: { "content-type": "text/event-stream" }, stream: true });
      } else if (m.kind === "reset") {
        s.resets += 1;
        if (m.conn === s.stream) s.stream = null;
      }
    },
    observe: () => ({ streams: s.streams, resets: s.resets }),
  };
});
