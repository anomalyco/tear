/**
 * A small chat server, written as a plain Bun server: no tear imports. Clients follow the room over
 * server-sent events (`GET /events`): every message posted is published to every open stream as
 * one `data:` event. A client posts with `POST /messages` (`{ "text", "nonce" }`), and the
 * response carries the message as stored, with the id the server gave it.
 */

export interface ChatMessage {
  id: number;
  text: string;
  nonce: string;
}

const encoder = new TextEncoder();
const messages: ChatMessage[] = [];
const streams = new Set<ReadableStreamDefaultController<Uint8Array>>();

const CORS = { "access-control-allow-origin": "*", "access-control-allow-headers": "content-type" };

function publish(m: ChatMessage): void {
  const event = encoder.encode(`id: ${m.id}\ndata: ${JSON.stringify(m)}\n\n`);
  for (const c of streams) c.enqueue(event);
}

function events(): Response {
  let mine: ReadableStreamDefaultController<Uint8Array> | null = null;
  const body = new ReadableStream<Uint8Array>({
    start(c) {
      mine = c;
      streams.add(c);
      c.enqueue(encoder.encode(": connected\n\n"));
    },
    cancel() {
      if (mine !== null) streams.delete(mine);
    },
  });
  return new Response(body, { headers: { "content-type": "text/event-stream", "cache-control": "no-cache", ...CORS } });
}

async function post(req: Request): Promise<Response> {
  const { text, nonce } = (await req.json()) as { text: string; nonce: string };
  const m: ChatMessage = { id: messages.length + 1, text, nonce };
  messages.push(m);
  publish(m);
  return Response.json(m, { status: 201, headers: CORS });
}

Bun.serve({
  port: Number(process.env["PORT"] ?? 3000),
  fetch(req) {
    const url = new URL(req.url);
    if (req.method === "OPTIONS") return new Response(null, { status: 204, headers: CORS });
    if (req.method === "GET" && url.pathname === "/events") return events();
    if (req.method === "POST" && url.pathname === "/messages") return post(req);
    if (req.method === "GET" && url.pathname === "/messages") return Response.json(messages, { headers: CORS });
    return new Response("not found", { status: 404 });
  },
});

/** What the room holds, for tests and the tear host's observe. */
export function snapshot(): { messages: string[] } {
  return { messages: messages.map((m) => m.text) };
}
