/**
 * The chat server: marks the session busy, calls the LLM, answers the post and publishes
 * `session.busy` on the event stream; the LLM's reply streams back, and at its end the server
 * publishes the message and `session.idle`. Every turn makes two runtime choices (log and metrics
 * tasks) that never matter, so shrinking has deviations to drop.
 *
 * Planted bug `abort-before-prompt`: an abort that arrives before its prompt is dropped, so the
 * prompt runs anyway. Planted bug `server-crashes`: the server process exits on a prompt. `noisy`
 * puts a real `crypto.randomUUID()` in every response (a determinism leak across Ring-2 `--twice`).
 */
import { messageHost, sse, text, payloads } from "./kit.ts";
import type { WireMessage } from "@tear/host/system";

export function serverHost(opts: { noisy?: boolean } = {}) {
  return messageHost("server", (ctx) => {
    const s = { busy: false, transcript: [] as string[], sse: null as string | null, llm: null as string | null };
    let partial = "";
    let received = 0;
    let abortedUpTo = 0;
    const toTui = (events: unknown[]) => {
      if (s.sse !== null) ctx.send(s.sse, "tui", { kind: "chunk", body: { text: sse(events) } });
    };
    const respond = (m: WireMessage, body: string) =>
      ctx.send(m.conn, m.from, {
        kind: "response",
        status: 200,
        headers: opts.noisy ? { "x-request-noise": crypto.randomUUID() } : {},
        body: { text: body },
      });
    const finish = (line: string) => {
      s.llm = null;
      s.busy = false;
      s.transcript.push(line);
      toTui([{ type: "message", line }, { type: "session.idle" }]);
    };
    return {
      deliver(m) {
        ctx.pick(["log", "metrics"]);
        ctx.pick(["log", "metrics"]);
        if (m === "timers") return;
        const path = m.kind === "request" ? new URL(m.url).pathname : "";
        if (m.kind === "request" && path === "/event") {
          s.sse = m.conn;
          ctx.send(m.conn, m.from, { kind: "response", status: 200, headers: { "content-type": "text/event-stream" }, stream: true });
        } else if (m.kind === "request" && path.endsWith("/message")) {
          if (ctx.bug === "server-crashes") {
            console.error("server: going down");
            process.exit(7);
          }
          const v = JSON.parse(text(m) || "{}");
          received = v.n;
          s.transcript.push(`user: ${v.text}`);
          const aborted = v.n <= abortedUpTo;
          ctx.event("prompt.started", { aborted });
          if (!aborted) {
            s.busy = true;
            partial = "";
            s.llm = ctx.conn();
            ctx.send(s.llm, "llm", {
              kind: "request",
              method: "POST",
              url: `${ctx.urls["llm"]}/v1/chat`,
              headers: { "content-type": "application/json" },
              body: { text: JSON.stringify({ messages: [{ role: "user", content: v.text }] }) },
            });
          }
          respond(m, '{"ok":true}');
          if (!aborted) toTui([{ type: "session.busy" }]);
        } else if (m.kind === "request" && path.endsWith("/abort")) {
          const v = JSON.parse(text(m) || "{}");
          if (s.llm !== null) {
            ctx.send(s.llm, "llm", { kind: "reset", reason: "aborted" });
            s.llm = null;
            s.busy = false;
            toTui([{ type: "session.idle" }]);
          } else if (v.upTo > received && ctx.bug !== "abort-before-prompt") {
            abortedUpTo = v.upTo;
          }
          respond(m, "{}");
        } else if (m.kind === "chunk") {
          for (const e of payloads(text(m))) partial += e.delta ?? "";
        } else if (m.kind === "end") {
          finish(`assistant: ${partial}`);
        } else if (m.kind === "reset" && m.conn === s.llm) {
          finish("error: llm failed");
        }
      },
      observe: () => ({ busy: s.busy, transcript: [...s.transcript] }),
    };
  });
}
