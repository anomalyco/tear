/**
 * A small chat server, written as a plain Bun app: no tear imports. Clients follow every session
 * over one Server-Sent Events stream (`GET /event`); a prompt (`POST /session/:id/message`) marks
 * the session busy, streams the reply from the LLM at `LLM_URL` and publishes it as it arrives;
 * `POST /session/:id/abort` cancels a running prompt.
 */

interface Session {
  readonly id: string;
  busy: boolean;
  transcript: string[];
  abort: AbortController | null;
}

export const sessions = new Map<string, Session>();
const subscribers = new Set<ReadableStreamDefaultController<string>>();

function publish(event: Record<string, unknown>): void {
  const frame = `data: ${JSON.stringify(event)}\n\n`;
  for (const c of subscribers) c.enqueue(frame);
}

function session(id: string): Session {
  let s = sessions.get(id);
  if (s === undefined) {
    s = { id, busy: false, transcript: [], abort: null };
    sessions.set(id, s);
  }
  return s;
}

/** Each `data:` payload of the Server-Sent Events in `text`, and what's left of a partial event. */
function sseEvents(text: string): { events: string[]; rest: string } {
  const parts = text.split("\n\n");
  const rest = parts.pop() ?? "";
  const events = parts
    .map((p) => p.split("\n").filter((l) => l.startsWith("data:")).map((l) => l.slice(5).trimStart()).join("\n"))
    .filter((d) => d !== "");
  return { events, rest };
}

async function prompt(s: Session, text: string): Promise<void> {
  const abort = new AbortController();
  s.abort = abort;
  let reply = "";
  try {
    const res = await fetch(`${process.env.LLM_URL}/v1/chat`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ stream: true, messages: [{ role: "user", content: text }] }),
      signal: abort.signal,
    });
    if (!res.ok || res.body === null) throw new Error(`LLM answered ${res.status}`);
    const reader = res.body.getReader();
    const decoder = new TextDecoder();
    let buffered = "";
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      const { events, rest } = sseEvents(buffered + decoder.decode(value, { stream: true }));
      buffered = rest;
      for (const data of events) {
        const { delta } = JSON.parse(data) as { delta: string };
        reply += delta;
        publish({ type: "message.delta", sessionID: s.id, delta });
      }
    }
    if (s.abort !== abort) return;
    s.transcript.push(`assistant: ${reply}`);
    publish({ type: "message.done", sessionID: s.id, text: reply });
  } catch {
    // Aborted by /abort (which already published idle), or the LLM connection broke.
    if (s.abort !== abort) return;
  }
  s.abort = null;
  s.busy = false;
  publish({ type: "session.idle", sessionID: s.id });
}

const route = (path: string) => path.match(/^\/session\/([^/]+)\/(message|abort)$/);

export const server = Bun.serve({
  port: Number(process.env.PORT ?? 4096),
  async fetch(req) {
    const url = new URL(req.url);
    if (req.method === "GET" && url.pathname === "/event") {
      let mine: ReadableStreamDefaultController<string>;
      return new Response(
        new ReadableStream<string>({
          start(c) {
            mine = c;
            subscribers.add(c);
            c.enqueue(`data: ${JSON.stringify({ type: "server.connected" })}\n\n`);
          },
          cancel() {
            subscribers.delete(mine);
          },
        }),
        { headers: { "content-type": "text/event-stream", "cache-control": "no-cache" } },
      );
    }
    const m = route(url.pathname);
    if (req.method === "POST" && m?.[2] === "message") {
      const s = session(m[1]!);
      if (s.busy) return Response.json({ error: "busy" }, { status: 409 });
      const { text } = (await req.json()) as { text: string };
      s.busy = true;
      s.transcript.push(`user: ${text}`);
      publish({ type: "session.busy", sessionID: s.id });
      void prompt(s, text);
      return Response.json({ ok: true });
    }
    if (req.method === "POST" && m?.[2] === "abort") {
      const s = sessions.get(m[1]!);
      if (s === undefined || !s.busy) return Response.json({ aborted: false });
      s.abort?.abort();
      s.abort = null;
      s.busy = false;
      publish({ type: "session.idle", sessionID: s.id });
      return Response.json({ aborted: true });
    }
    if (req.method === "GET" && url.pathname.startsWith("/session/")) {
      const s = sessions.get(url.pathname.slice("/session/".length));
      return s === undefined ? new Response("no such session", { status: 404 }) : Response.json({ busy: s.busy, transcript: s.transcript });
    }
    return new Response("not found", { status: 404 });
  },
});

/** Every session's state, as plain data. */
export function snapshot(): { sessions: Record<string, { busy: boolean; transcript: string[] }> } {
  const out: Record<string, { busy: boolean; transcript: string[] }> = {};
  for (const [id, s] of sessions) out[id] = { busy: s.busy, transcript: [...s.transcript] };
  return { sessions: out };
}
