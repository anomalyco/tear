/**
 * A WebSocket the Worker serves itself: `new WebSocketPair()` and `server.accept()` in its own
 * `fetch`. What the client and the listeners see is compared with workerd by the
 * `worker-websockets` probe (examples/cloudflare-probes); here: what the Worker's work does as
 * sockets end, resets, and what fails the trial. "As workerd" was recorded from workerd
 * 1.20261216.1.
 */
import { afterAll, afterEach, beforeEach, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { effect } from "@tear/host/effect";
import { cloudflare } from "../src/index.ts";
import { MS, Rig, T0 } from "./helpers.ts";

const dir = mkdtempSync(join(tmpdir(), "tear-cf-worker-ws-"));
writeFileSync(
  join(dir, "worker.js"),
  `const log = [];
  async function upgrade(path, env, ctx) {
    const [client, server] = Object.values(new WebSocketPair());
    if (path !== "/unaccepted") server.accept();
    if (path === "/accepted-twice") client.accept();
    server.addEventListener("message", ({ data }) => {
      if (data === "fetch") void fetch(env.PAYMENTS_URL).then((r) => r.text()).then((text) => (log.push(text), server.send(text)));
      else if (data === "heartbeat") setInterval(() => server.send("beat"), 1000);
      else server.send(data);
    });
    server.addEventListener("close", (e) => {
      log.push("close:" + e.code + ":" + e.wasClean);
      if (path === "/wait-until") ctx.waitUntil(fetch(env.PAYMENTS_URL).then(() => log.push("waited")));
    });
    return new Response(null, { status: 101, webSocket: client });
  }
  function properties() {
    const [client, server] = Object.values(new WebSocketPair());
    server.accept();
    server.onmessage = () => log.push("replaced");
    server.addEventListener("message", ({ data }) => {
      log.push("listener:" + data);
      if (data === "close") server.close();
    });
    server.onmessage = ({ data }) => {
      log.push("onmessage:" + data);
      if (data === "throw") throw new Error("planned");
    };
    server.onclose = (e) => log.push("onclose:" + e.code + ":" + e.reason + ":" + e.wasClean);
    server.onerror = (e) => log.push("onerror:" + e.message);
    return new Response(null, { status: 101, webSocket: client });
  }
  export class Room {
    fetch(request) {
      const path = new URL(request.url).pathname;
      if (path === "/object-log") return Response.json(log);
      if (path === "/object-properties") return properties();
      if (path === "/room") return new Response("room");
      return upgrade(path === "/object" ? "/unaccepted" : "/");
    }
  }
  async function relay(request, env) {
    const upstream = (await env.ROOM.getByName("a").fetch(request)).webSocket;
    upstream.accept();
    const [client, server] = Object.values(new WebSocketPair());
    server.accept();
    server.addEventListener("message", ({ data }) => upstream.send(data));
    upstream.addEventListener("message", ({ data }) => server.send("relayed " + data));
    return new Response(null, { status: 101, webSocket: client });
  }
  export default {
    fetch(request, env, ctx) {
      const path = new URL(request.url).pathname;
      if (path === "/log") return Response.json(log);
      if (path === "/properties") return properties();
      if (path === "/refused") return new Response("no", { status: 403 });
      if (path === "/relay") return relay(request, env);
      if (path === "/pay") return fetch(env.PAYMENTS_URL);
      if (path === "/stream") return new Response(new ReadableStream());
      if (path === "/left") return void fetch(env.PAYMENTS_URL), new Response("left");
      if (path.startsWith("/object") || path === "/proxied" || path === "/room") return env.ROOM.getByName("a").fetch(request);
      return upgrade(path, env, ctx);
    },
  };`,
);
writeFileSync(join(dir, "wrangler.json"), JSON.stringify({ main: "worker.js", durable_objects: { bindings: [{ name: "ROOM", class_name: "Room" }] } }));
afterAll(() => rmSync(dir, { recursive: true, force: true }));

let rig: Rig;
beforeEach(async () => {
  rig = new Rig(cloudflare({ wrangler: join(dir, "wrangler.json"), runtime: effect({ patchBuiltins: true }), env: ({ urls }) => ({ PAYMENTS_URL: urls["payments"] }) }));
  await rig.open();
});
afterEach(async () => {
  await rig.close();
});

async function open(path = "/"): Promise<string> {
  const ws = rig.wsOpen(path);
  await settled();
  expect(rig.frames(ws)).toEqual(["ws-accept"]);
  return ws;
}

/** Delivers everything queued: no turn fails, and none had a choice to make. */
async function settled(): Promise<void> {
  const replies = await rig.run();
  expect(replies.filter((r) => !r.ok)).toEqual([]);
  expect(replies.flatMap((r) => r.decisions.platform?.decisions ?? [])).toEqual([]);
}

async function log(path = "/log"): Promise<string[]> {
  const c = rig.send(path, "GET");
  await settled();
  return JSON.parse(rig.response(c)!.text) as string[];
}

test("a listener calls a service while its socket is open, without waitUntil", async () => {
  const ws = await open();
  rig.wsSend(ws, "fetch");
  await settled();
  rig.pay(rig.payments[0]!, 200, "paid");
  await settled();
  expect(rig.frames(ws)).toEqual(["ws-accept", "paid"]);
});

test("once the Worker's last socket closes, what its listeners left is cut, and a late answer to it is dropped", async () => {
  const [a, b] = [await open(), await open()];
  rig.wsSend(a, "fetch");
  rig.wsSend(a, "heartbeat");
  await settled();
  expect(rig.platform.nextTimerNs("worker")).toBeNull();
  const fetched = rig.payments[0]!;
  expect((await rig.timers("worker", T0 + 1000n * MS)).ok).toBe(true);
  rig.wsSend(b, "hi");
  await settled();
  expect(rig.frames(a)).toEqual(["ws-accept", "beat"]);

  rig.wsClose(b, 1000, "b");
  await settled();
  expect((await rig.timers("worker", T0 + 2000n * MS)).ok).toBe(true);
  expect(rig.frames(a)).toEqual(["ws-accept", "beat", "beat"]);

  rig.wsClose(a, 4002, "a");
  await settled();
  expect(rig.payments.filter((m) => m.conn === fetched.conn).map((m) => m.kind)).toEqual(["request", "reset"]);
  rig.pay(fetched, 200, "late");
  await settled();
  expect((await rig.timers("worker", T0 + 9000n * MS)).ok).toBe(true);
  expect(rig.frames(a)).toEqual(["ws-accept", "beat", "beat", "close:4002:a"]);
  expect(rig.frames(b)).toEqual(["ws-accept", "hi", "close:1000:b"]);
  expect(await log()).toEqual(["close:1000:true", "close:4002:true"]);
});

test("a close listener's waitUntil work completes, as on workerd", async () => {
  const ws = await open("/wait-until");
  rig.wsClose(ws);
  await settled();
  rig.pay(rig.payments[0]!);
  await settled();
  expect(await log()).toEqual(["close:1000:true", "waited"]);
});

test.each(["", "object-"])("onmessage and onclose run in their place among the listeners, and close() gives both ends 1005, as on workerd (/%sproperties)", async (owner) => {
  const ws = await open(`/${owner}properties`);
  rig.wsSend(ws, "close");
  await settled();
  expect(rig.frames(ws)).toEqual(["ws-accept", "close:1005:"]);
  rig.wsClose(ws, 1005);
  await settled();
  expect(await log(`/${owner}log`)).toEqual(["onmessage:close", "listener:close", "onclose:1005::true"]);
});

test("an onmessage that throws fails its event, runs onerror and ends the connection, as a listener does", async () => {
  const ws = await open("/properties");
  rig.wsSend(ws, "throw");
  const replies = await rig.run();
  expect(replies.flatMap((r) => r.events).map((e) => [e.name, e.data])).toEqual([["webSocketMessage.failed", "Error: planned"]]);
  expect(rig.frames(ws)).toEqual(["ws-accept", "reset"]);
  expect(await log()).toContain("onerror:Uncaught Error: planned");
});

test("a connection the client lost closes with 1006, and nothing answers it", async () => {
  const ws = await open();
  rig.wsReset(ws);
  await settled();
  expect(rig.frames(ws)).toEqual(["ws-accept"]);
  expect(await log()).toEqual(["close:1006:false"]);
});

test("resetting the Worker's isolate closes its sockets with 1006, and frames crossing it are dropped", async () => {
  const ws = await open();
  rig.wsSend(ws, "late");
  const late = rig.queue.shift()!;
  expect((await rig.act("worker", { kind: "reset-isolate", isolate: "worker" })).ok).toBe(true);
  rig.queue.push(late);
  rig.wsClose(ws, 1006);
  await settled();
  expect(rig.frames(ws)).toEqual(["ws-accept", "close:1006:Connection ended"]);
  expect(await log()).toEqual([]);
});

test.each(["client closes", "isolate resets"])("a relay's upstream socket closes with the Worker's work, and the answer to that is dropped (%s)", async (how) => {
  const ws = await open("/relay");
  rig.wsSend(ws, "hi");
  await settled();
  if (how === "client closes") rig.wsClose(ws);
  else expect((await rig.act("worker", { kind: "reset-isolate", isolate: "worker" })).ok).toBe(true);
  await settled();
  expect(rig.frames(ws)).toEqual(["ws-accept", "relayed hi", how === "client closes" ? "close:1000:" : "close:1006:Connection ended"]);
});

test("a relay opened as another closes has an upstream connection of its own", async () => {
  const a = await open("/relay");
  rig.wsClose(a);
  const b = rig.wsOpen("/relay");
  await settled();
  rig.wsSend(b, "hi");
  await settled();
  expect(rig.frames(a)).toEqual(["ws-accept", "close:1000:"]);
  expect(rig.frames(b)).toEqual(["ws-accept", "relayed hi"]);
});

test("a late reply to a cut socket's fetch doesn't answer the next request's", async () => {
  const ws = await open();
  rig.wsSend(ws, "fetch");
  rig.wsClose(ws);
  const c = rig.send("/pay", "GET");
  await settled();
  const [cut, next] = rig.payments.filter((m) => m.kind === "request");
  rig.pay(cut!, 200, "stale");
  await settled();
  expect(rig.response(c)).toBeNull();
  rig.pay(next!, 200, "fresh");
  await settled();
  expect(rig.response(c)).toEqual({ status: 200, text: "fresh" });
});

test("after a cut, an object's reply reaches its request while the Worker proxies another socket", async () => {
  const proxied = await open("/proxied");
  const ws = await open();
  rig.wsSend(ws, "heartbeat");
  rig.wsClose(ws);
  const c = rig.send("/room", "GET");
  await settled();
  expect(rig.response(c)).toEqual({ status: 200, text: "room" });
  rig.wsSend(proxied, "hi");
  await settled();
  expect(rig.frames(proxied)).toEqual(["ws-accept", "hi"]);
});

test("evicting the Worker forgets a socket that ended: work left later is still a choice", async () => {
  const ws = await open();
  rig.send("/stream", "GET");
  rig.wsClose(ws);
  await settled();
  expect((await rig.evict("worker")).ok).toBe(true);
  rig.send("/left", "GET");
  const turn = await rig.next();
  expect(Object.values(turn.decisions.platform!.labels!)).toEqual(["keep worker: background work", "cut worker: background work"]);
});

test.each(["/unaccepted", "/accepted-twice", "/object"])("a 101 tear can't serve fails the trial with the reason (%s)", async (path) => {
  rig.wsOpen(path);
  const failed = (await rig.run()).find((r) => !r.ok);
  expect(failed !== undefined && !failed.ok && failed.error.message).toContain("a 101 response needs a WebSocket the platform accepted");
});

test("an upgrade the app refuses doesn't fail the trial", async () => {
  const ws = rig.wsOpen("/refused");
  await settled();
  expect(rig.response(ws)).toEqual({ status: 403, text: "no" });
});

test("a WebSocket in answer to a plain request is a 500, as on workerd", async () => {
  const c = rig.send("/", "GET");
  await settled();
  expect(rig.response(c)).toEqual({ status: 500, text: 'Worker tried to return a WebSocket in a response to a request which did not contain the header "Upgrade: websocket".' });
});
