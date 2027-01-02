/** A Worker whose `Room` object echoes on hibernatable WebSockets, and does the work a message names. */
import { WebSocketPair } from "../../../src/websocket.ts";
import type { DurableObjectNamespace, DurableObjectState, HibernatableWebSocket } from "../../../src/state.ts";

interface Env {
  readonly ROOM: DurableObjectNamespace;
  readonly PAYMENTS_URL: string;
}

const never = () => new Promise<never>(() => {});

export class Room {
  private readonly ctx: DurableObjectState;
  private readonly env: Env;
  private kept: unknown;
  constructor(ctx: DurableObjectState, env: Env) {
    this.ctx = ctx;
    this.env = env;
  }

  async fetch(request: Request): Promise<Response> {
    const { pathname } = new URL(request.url);
    if (pathname === "/request") return never();
    const [client, server] = Object.values(new WebSocketPair());
    if (pathname === "/live") server!.accept();
    else this.ctx.acceptWebSocket(server!);
    return new Response(null, { status: 101, webSocket: client } as ResponseInit);
  }

  async webSocketMessage(ws: HibernatableWebSocket, message: string | ArrayBuffer): Promise<void> {
    const { ctx, env } = this;
    const late = () => ws.send("late");
    const pay = () => fetch(env.PAYMENTS_URL);
    switch (message) {
      case "timer": return void setTimeout(late, 3_600_000);
      case "interval": return void setInterval(late, 1000);
      case "signal": return void AbortSignal.timeout(1000).addEventListener("abort", late);
      case "waitUntil": return ctx.waitUntil(never());
      case "handler": return never();
      case "fetch": return void pay().then(late);
      case "reading": return void pay().then((res) => res.text()).then(late);
      case "blocked": return void ctx.blockConcurrencyWhile(never);
      case "alarm never done": return ctx.storage.setAlarm(Date.now());
      case "stub socket": {
        const res = await env.ROOM.getByName("b").fetch("http://room/", { headers: { upgrade: "websocket" } });
        return (res as unknown as { webSocket: WebSocket & { accept(): void } }).webSocket.accept();
      }
      case "abort": {
        try { ctx.abort("planned"); } catch {}
        ctx.waitUntil(Promise.reject(new Error("planned")));
        return never();
      }
      case "cleared timer": return clearTimeout(setTimeout(late, 1000));
      case "done waitUntil": return ctx.waitUntil(Promise.reject(new Error("planned")));
      case "own promise": return void never().then(late);
      case "partly read": return void pay().then((res) => (this.kept = res.body!.getReader()).read());
      case "unread, nothing sent":
      case "unread": return void pay().then((res) => (this.kept = res));
      case "later alarm": return ctx.storage.setAlarm(Date.now() + 1000);
    }
    ws.send(`${String(message)} ${(this.kept = Number(this.kept ?? 0) + 1)}`);
  }

  alarm(): Promise<void> {
    return never();
  }
}

export default {
  fetch: (request: Request, env: Env) => env.ROOM.getByName("a").fetch(request),
};
