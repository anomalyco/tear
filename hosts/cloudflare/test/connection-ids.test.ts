/**
 * An object that resets while its connections are open: what is still on its way to the old
 * instance is dropped, and a new instance's connections share no id with the old one's, here or at
 * a peer still closing one.
 */
import { afterAll, afterEach, beforeEach, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { cloudflare } from "../src/index.ts";
import { Rig } from "./helpers.ts";

const dir = mkdtempSync(join(tmpdir(), "tear-cf-conn-ids-"));
writeFileSync(
  join(dir, "worker.js"),
  `export class Room {
    log = [];
    constructor(ctx, env) { this.ctx = ctx; this.env = env; }
    async fetch(request) {
      const path = new URL(request.url).pathname;
      if (path === "/abort") this.ctx.abort("planned");
      if (path === "/throw") await this.ctx.blockConcurrencyWhile(async () => { throw new Error("planned"); });
      if (path === "/pay") return fetch(this.env.PAYMENTS_URL);
      if (path === "/log") return Response.json(this.log);
      const { webSocket } = await this.env.HUB.getByName("h").fetch(request.url, { headers: { Upgrade: "websocket" } });
      webSocket.accept();
      webSocket.addEventListener("message", (e) => this.log.push(e.data));
      webSocket.addEventListener("close", (e) => this.log.push("close:" + e.code));
      return new Response("joined");
    }
  }
  export class Hub {
    constructor(ctx, env) { this.ctx = ctx; this.env = env; }
    fetch() {
      const [client, server] = Object.values(new WebSocketPair());
      this.ctx.acceptWebSocket(server);
      server.send("hello");
      return new Response(null, { status: 101, webSocket: client });
    }
    async webSocketClose(ws) {
      await fetch(this.env.PAYMENTS_URL);
      ws.send("goodbye");
      ws.close(4000);
    }
  }
  export default { fetch: (request, env) => env.ROOM.getByName("a").fetch(request) };`,
);
writeFileSync(join(dir, "wrangler.json"), JSON.stringify({ main: "worker.js", durable_objects: { bindings: [{ name: "ROOM", class_name: "Room" }, { name: "HUB", class_name: "Hub" }] } }));
afterAll(() => rmSync(dir, { recursive: true, force: true }));

let rig: Rig;
beforeEach(async () => {
  rig = new Rig(cloudflare({ wrangler: join(dir, "wrangler.json"), env: ({ urls }) => ({ PAYMENTS_URL: urls["payments"] }) }));
  await rig.open();
});
afterEach(async () => {
  await rig.close();
});

/** Delivers everything queued: no turn fails. */
async function settled(): Promise<void> {
  expect((await rig.run()).filter((r) => !r.ok)).toEqual([]);
}

async function get(path: string): Promise<string> {
  const c = rig.send(path, "GET");
  await settled();
  return rig.response(c)!.text;
}

const resets = [
  ["ctx.abort", () => get("/abort")],
  ["a throwing blockConcurrencyWhile", () => get("/throw")],
  ["an isolate reset", () => rig.act("worker", { kind: "reset-isolate", isolate: "Room" })],
  // Under `tear test`, the switch also cuts an evicted object's connections.
  ["an eviction", () => rig.evict("do:Room/a")],
] as const;

test.each(resets)("a reply crossing %s is dropped", async (_how, reset) => {
  rig.send("/pay", "GET");
  await settled();
  await reset();
  rig.pay(rig.payments[0]!, 200, "late");
  await settled();
});

test.each(resets)("a socket opened after %s gets nothing a peer still sends on the old one", async (_how, reset) => {
  await get("/join");
  await reset();
  expect(await get("/join")).toBe("joined");
  // The Hub's close handler for the old socket was waiting for this.
  rig.pay(rig.payments[0]!);
  await settled();
  expect(await get("/log")).toBe('["hello"]');
  const opened = rig.replies.flatMap((r) => r.out).filter((m) => m.kind === "ws-open");
  expect(opened.map((m) => m.conn)).toEqual(["do:Room/a/1", "do:Room/a/2"]);
});
