/**
 * Opens an event stream to the hub at boot; `call` calls the LLM. A restarted process calls the
 * LLM at boot too, so its call gets the wire name its predecessor's call had.
 */
import { messageHost, payloads, text } from "./kit.ts";

export const callerHost = messageHost("caller", (ctx) => {
  const s = { got: [] as string[], events: [] as string[] };
  const stream = ctx.conn();
  ctx.send(stream, "hub", { kind: "request", method: "GET", url: `${ctx.urls["hub"]}/event`, headers: {}, body: null });
  let llm: string | null = null;
  const call = (content: string) => {
    llm = ctx.conn();
    ctx.send(llm, "llm", {
      kind: "request",
      method: "POST",
      url: `${ctx.urls["llm"]}/v1/chat`,
      headers: { "content-type": "application/json" },
      body: { text: JSON.stringify({ content }) },
    });
  };
  if (ctx.restart) call("boot");
  return {
    act(a: any) {
      if (a.kind !== "call") throw new Error("unknown action");
      call("act");
      return { sent: true };
    },
    deliver(m) {
      if (m === "timers") return;
      if (m.conn === stream && m.kind === "chunk") s.events.push(...payloads(text(m)).map((e) => e.type));
      else if (m.conn === llm && m.kind === "response") s.got.push(m.stream ? "head" : JSON.parse(text(m)).text);
      else if (m.conn === llm) s.got.push(m.kind);
    },
    observe: () => ({ got: [...s.got], events: [...s.events] }),
  };
});
