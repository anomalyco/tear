// The chat system with a server that reads an outside counter file on every response:
// even with Ring 1 default-on, this intentionally escapes trial isolation so --twice must catch it.
import { readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { choice, expect, test, type Choice } from "@tear/mbt";
import { messageHost, sse, text, payloads } from "./hosts/kit.ts";
import { tuiHost } from "./hosts/tui.ts";
import type { WireMessage } from "@tear/host/system";

function nextOutsideNoise(): string {
  const tag = Buffer.from(process.cwd()).toString("hex").slice(-16);
  const p = join(tmpdir(), `tear-noisy-counter-${tag}`);
  let n = 0;
  try {
    n = Number(readFileSync(p, "utf8").trim()) || 0;
  } catch {
    // First pass creates the file.
  }
  n += 1;
  writeFileSync(p, String(n));
  return String(n);
}

const noisyServer = messageHost("server", (ctx) => {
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
      headers: { "x-request-noise": nextOutsideNoise() },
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
        } else if (v.upTo > received) {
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

type Act = { tui: { kind: "type"; text: string } };

export default test({
  hosts: { tui: tuiHost, server: noisyServer },
  links: { tui: ["server"], server: ["llm"] },
  services: ["llm"],
  id: "noisy",
  maxSteps: 1,
  choices: (w): Choice<Act>[] => (w.step === 1 ? [choice({ tui: { kind: "type", text: "hi" } })] : []),
  act(w, action) {
    w.hosts.tui.send(action.tui);
  },
  reply(_w, _sent, reply) {
    expect(reply, "submitted").toEqual({ submitted: true });
  },
  check(w) {
    expect((w.snapshots.tui as { connected: boolean }).connected, "connected").toEqual(true);
  },
});
