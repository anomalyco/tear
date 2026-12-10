/**
 * A small chat room, written as a plain Bun server: no tear imports. Clients follow the room over
 * a WebSocket (`GET /ws?name=…`): presence updates and chat lines arrive as JSON frames, and a
 * client says something by sending `{ "type": "say", "text": … }`. Joining and leaving are REST
 * calls (`POST /join`, `POST /leave`) whose responses carry the room's presence too.
 *
 * Every presence update carries the room's revision `rev`, which grows with every change. The
 * lobby bot joins right after the first person arrives and leaves right after the last one goes,
 * each a change of its own (a new revision, published to the room).
 */

export interface Presence {
  type: "presence";
  rev: number;
  members: string[];
}

export const BOT = "lobby-bot";

const humans = new Set<string>();
let bot = false;
let rev = 0;
const transcript: string[] = [];

function presence(): Presence {
  return { type: "presence", rev, members: [...humans, ...(bot ? [BOT] : [])].sort() };
}

function changed(): Presence {
  rev += 1;
  const p = presence();
  server.publish("room", JSON.stringify(p));
  return p;
}

async function join(req: Request): Promise<Response> {
  const { name } = (await req.json()) as { name: string };
  if (humans.has(name)) return Response.json(presence());
  humans.add(name);
  const p = changed();
  // The lobby bot follows the first person in, right after.
  if (!bot) {
    setTimeout(() => {
      if (bot || humans.size === 0) return;
      bot = true;
      changed();
    }, 0);
  }
  return Response.json(p);
}

async function leave(req: Request): Promise<Response> {
  const { name } = (await req.json()) as { name: string };
  if (!humans.delete(name)) return Response.json(presence());
  const p = changed();
  // ...and leaves right after the last one.
  if (humans.size === 0 && bot) {
    setTimeout(() => {
      if (!bot || humans.size > 0) return;
      bot = false;
      changed();
    }, 0);
  }
  return Response.json(p);
}

const server = Bun.serve<{ name: string }, never>({
  port: Number(process.env["PORT"] ?? 3000),
  fetch(req, srv) {
    const url = new URL(req.url);
    if (url.pathname === "/ws") {
      const name = url.searchParams.get("name") ?? "anon";
      return srv.upgrade(req, { data: { name } }) ? undefined : new Response("expected a WebSocket upgrade", { status: 400 });
    }
    if (req.method === "POST" && url.pathname === "/join") return join(req);
    if (req.method === "POST" && url.pathname === "/leave") return leave(req);
    if (url.pathname === "/room") return Response.json(presence());
    return new Response("not found", { status: 404 });
  },
  websocket: {
    open(ws) {
      ws.subscribe("room");
      ws.send(JSON.stringify(presence()));
    },
    message(ws, raw) {
      const m = JSON.parse(String(raw)) as { type: string; text?: string };
      if (m.type !== "say") return;
      const line = `${ws.data.name}: ${m.text}`;
      transcript.push(line);
      server.publish("room", JSON.stringify({ type: "chat", line }));
    },
    close(ws) {
      ws.unsubscribe("room");
    },
  },
});

/** What the room holds, for tests and the tear host's observe. */
export function snapshot(): { members: string[]; transcript: string[] } {
  return { members: presence().members, transcript: [...transcript] };
}
