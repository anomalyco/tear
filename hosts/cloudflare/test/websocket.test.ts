/**
 * Hibernating WebSockets: a client's `ws-open` through the Worker to an object that accepts it
 * with `ctx.acceptWebSocket`; frames proxied by the Worker reach `webSocketMessage`; the socket,
 * its tags and its attachment (kept in the object's file) survive eviction while memory doesn't;
 * a client close reaches `webSocketClose`; `ctx.abort` disconnects with 1006.
 */
import { afterEach, beforeEach, expect, test } from "bun:test";
import { bufferCases } from "./fixtures/buffers.ts";
import { log, socketJob } from "./fixtures/log.ts";
import { Rig, fixtureHost } from "./helpers.ts";

let rig: Rig;
const NODE = "do:Probe/w";
beforeEach(async () => {
  log.length = 0;
  rig = new Rig(fixtureHost());
  await rig.open();
});
afterEach(async () => {
  await rig.close();
});

const sockets = async () => {
  const c = rig.send("/probe/w/sockets?tag=room", "GET");
  await rig.run();
  return JSON.parse(rig.response(c)!.text);
};

test("accept, message, evict (hibernation): the socket and its attachment survive, memory doesn't", async () => {
  const ws = rig.wsOpen("/ws/counter?name=w&tag=room");
  const replies = await rig.run();
  expect(replies.every((r) => r.ok)).toBe(true);
  expect(rig.frames(ws)).toEqual(["ws-accept"]);
  rig.wsSend(ws, "hi");
  await rig.run();
  expect(rig.frames(ws).at(-1)).toBe(JSON.stringify({ echo: "hi", n: 1, mem: 1, tags: ["room"] }));
  expect(await sockets()).toMatchObject({ all: 1, tagged: 1, attachments: [{ n: 1 }] });
  expect(rig.platform.storageFile(NODE).sql`select attachment from _tear_ws`).toEqual([{ attachment: '{"n":1}' }]);

  await rig.evict(NODE);
  expect(rig.platform.inspect(NODE)).toMatchObject({ instantiated: false, sockets: [expect.stringContaining("worker/")] });
  rig.wsSend(ws, "again");
  await rig.run();
  // A new instance (mem from 1), the same socket and attachment (n from 1 to 2).
  expect(rig.frames(ws).at(-1)).toBe(JSON.stringify({ echo: "again", n: 2, mem: 1, tags: ["room"] }));
});

test("a hibernatable socket sends the bytes workerd reads from a detached, resized, overridden or shared buffer", async () => {
  const { values, bytes, overwrite } = bufferCases();
  socketJob.run = (socket) => {
    for (const value of Object.values(values)) socket.send(value);
    overwrite();
  };
  const ws = rig.wsOpen("/ws/counter?name=w&tag=room");
  await rig.run();
  rig.wsSend(ws, "run");
  const replies = await rig.run();
  expect(replies.every((r) => r.ok)).toBe(true);
  const sent = rig.client.flatMap((m) => (m.conn === ws && m.kind === "ws-message" ? [m.body] : []));
  expect(sent).toEqual(Object.values(bytes).map((b) => ({ bytes: Buffer.from(b).toString("base64") })));
});

test("the handshake's headers reach the Worker, and the object it forwards them to", async () => {
  rig.wsOpen("/ws/counter?name=w&tag=room", { authorization: "Bearer t" });
  await rig.run();
  expect(await sockets()).toMatchObject({ all: 1, attachments: [{ n: 0, token: "Bearer t" }] });
});

test("the server closes; a client close reaches webSocketClose and drops the socket", async () => {
  const a = rig.wsOpen("/ws/counter?name=w&tag=room");
  await rig.run();
  rig.wsSend(a, "close");
  await rig.run();
  expect(rig.frames(a).at(-1)).toBe("close:4000:bye");
  // Closing: no longer listed; the client's answering close completes the handshake.
  expect((await sockets()).all).toBe(0);
  rig.wsClose(a, 4000, "bye");
  await rig.run();
  expect(log).toEqual(["ws-close:4000:bye:true"]);
  log.length = 0;
  const b = rig.wsOpen("/ws/counter?name=w&tag=room");
  await rig.run();
  rig.wsClose(b, 1000, "done");
  await rig.run();
  expect(log).toEqual(["ws-close:1000:done:true"]);
  expect(await sockets()).toMatchObject({ all: 0, closed: { code: 1000, reason: "done", wasClean: true } });
});

test("a frame waking a hibernated object waits for its constructor's blockConcurrencyWhile (as workerd)", async () => {
  for (const coalesce of [true, false]) {
    await rig.close();
    rig = new Rig(fixtureHost({ coalesce }));
    await rig.open();
    const ws = rig.wsOpen("/ws/gated?name=g");
    await rig.run();
    rig.pay(rig.payments[0]!, 200, JSON.stringify({ n: 77 }));
    await rig.run();
    expect(rig.frames(ws)).toEqual(["ws-accept"]);
    await rig.evict("do:Gated/g");
    rig.wsSend(ws, "hi");
    await rig.run();
    // The constructor's load is out; the frame waits at the closed gate.
    expect(rig.frames(ws)).toEqual(["ws-accept"]);
    expect(rig.payments).toHaveLength(1);
    rig.pay(rig.payments[0]!, 200, JSON.stringify({ n: 78 }));
    await rig.run();
    expect(rig.frames(ws).at(-1)).toBe(JSON.stringify({ echo: "hi", loaded: 78 }));
  }
});

test("evicting an object with a frame waiting behind its closed gate leaves it quiet; settle observes", async () => {
  const NODE_W = "do:Probe/w";
  const ws = rig.wsOpen("/ws/counter?name=w&tag=room");
  await rig.run();
  rig.send("/probe/w/bcw-fetch?tag=A");
  await rig.run();
  expect(rig.payments).toHaveLength(1);
  rig.wsSend(ws, "hi");
  rig.wsClose(ws, 1000, "bye");
  await rig.run();
  expect(rig.platform.inspect(NODE_W)!.queued).toEqual(["ws do:Probe/*: message", "ws do:Probe/*: close"]);
  const evicted = await rig.evict(NODE_W);
  expect(evicted.ok).toBe(true);
  expect(rig.platform.quiet(NODE_W)).toBe(true);
  const seen = await rig.settle(NODE_W);
  expect(seen.ok).toBe(true);
  // The client's close was in the queue: the socket is gone with it.
  expect(rig.platform.inspect(NODE_W)!.sockets).toEqual([]);
});

test("ctx.abort disconnects the object's sockets with 1006", async () => {
  const ws = rig.wsOpen("/ws/counter?name=w&tag=room");
  await rig.run();
  rig.send(`/probe/w/abort?at=${Date.UTC(2027, 0, 1)}`);
  await rig.run();
  expect(rig.frames(ws).at(-1)).toBe("close:1006:Connection ended");
  expect((await sockets()).all).toBe(0);
});

test("a peer ping gets pong while the socket is up, without waking a hibernated object", async () => {
  const ws = rig.wsOpen("/ws/counter?name=w&tag=room");
  await rig.run();
  expect(rig.frames(ws)).toEqual(["ws-accept"]);
  rig.sendFrom({ conn: ws, from: "client", to: "worker", kind: "ws-ping", body: { text: "nonce" } });
  rig.sendFrom({ conn: ws, from: "client", to: "worker", kind: "ws-pong", body: { text: "nonce" } });
  await rig.run();
  expect(rig.frames(ws)).toEqual(["ws-accept", "ws-pong"]);
  expect(rig.client.at(-1)).toMatchObject({ conn: ws, kind: "ws-pong", body: { text: "nonce" } });

  await rig.evict(NODE);
  expect(rig.platform.inspect(NODE)).toMatchObject({ instantiated: false });
  rig.sendFrom({ conn: ws, from: "client", to: "worker", kind: "ws-ping" });
  await rig.run();
  expect(rig.frames(ws)).toEqual(["ws-accept", "ws-pong", "ws-pong"]);
  expect(rig.platform.inspect(NODE)).toMatchObject({ instantiated: false });
});
