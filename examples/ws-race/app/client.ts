/**
 * A chat room client, written as plain TypeScript: no tear imports. It follows the room over a
 * WebSocket and joins, leaves and speaks the way a browser app would: `fetch` for joining and
 * leaving, the socket for chat. Presence arrives two ways, in the join or leave response and as
 * the room's WebSocket updates, and both carry the room's revision `rev`.
 *
 * The planted bug `ws-stale-presence`: the client applies every presence it gets, whatever its
 * revision. Usually the response arrives before the update that follows it and nothing shows;
 * when the lobby bot's update wins the race, the older response lands last and the client shows a
 * room without the bot (or with it, after it left) while the server's room has moved on. The fix
 * applies a presence only if it's newer than the one shown.
 */
import type { Presence } from "./server.ts";

export interface ClientOptions {
  serverUrl: string;
  name: string;
  bug?: string | null;
}

export interface RoomView {
  connected: boolean;
  members: string[];
  transcript: string[];
}

export interface RoomClient {
  readonly view: RoomView;
  join(): { sent: boolean };
  leave(): { sent: boolean };
  say(text: string): { sent: boolean };
}

type Frame = Presence | { type: "chat"; line: string };

export function createClient(opts: ClientOptions): RoomClient {
  const view: RoomView = { connected: false, members: [], transcript: [] };
  const stale = opts.bug === "ws-stale-presence";
  let rev = -1;

  const apply = (p: Presence) => {
    if (!stale && p.rev <= rev) return;
    rev = p.rev;
    view.members = p.members;
  };

  const socket = new WebSocket(`${opts.serverUrl.replace(/^http/, "ws")}/ws?name=${encodeURIComponent(opts.name)}`);
  socket.onopen = () => {
    view.connected = true;
  };
  socket.onclose = () => {
    view.connected = false;
  };
  socket.onmessage = (ev) => {
    const frame = JSON.parse(String(ev.data)) as Frame;
    if (frame.type === "presence") apply(frame);
    else view.transcript.push(frame.line);
  };

  const post = (path: string) => {
    void fetch(`${opts.serverUrl}${path}`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ name: opts.name }),
    })
      .then((res) => res.json() as Promise<Presence>)
      .then(apply, () => {});
    return { sent: true };
  };

  return {
    view,
    join: () => post("/join"),
    leave: () => post("/leave"),
    say(text) {
      if (socket.readyState !== WebSocket.OPEN) return { sent: false };
      socket.send(JSON.stringify({ type: "say", text }));
      return { sent: true };
    },
  };
}
