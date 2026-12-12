/**
 * A Durable Object's live (non-hibernating) WebSocket: `new WebSocketPair()` and
 * `server.accept()` behind a Worker that forwards the upgrade. Frames reach the socket's
 * listeners and its sends come back; nothing is persisted, and eviction closes it with 1006.
 */
import { afterEach, beforeEach, expect, test } from "bun:test";
import { log } from "./fixtures/log.ts";
import { Rig, fixtureHost } from "./helpers.ts";

const NODE = "do:Echo/e";

let rig: Rig;
beforeEach(async () => {
  log.length = 0;
  rig = new Rig(fixtureHost());
  await rig.open();
});
afterEach(async () => {
  await rig.close();
});

const sockets = async () => {
  const c = rig.send("/echo/e/sockets", "GET");
  await rig.run();
  return JSON.parse(rig.response(c)!.text) as { all: number };
};

test("an echo object accepts with server.accept(): frames reach listeners, sends reach the client", async () => {
  const ws = rig.wsOpen("/ws/live?name=e");
  const replies = await rig.run();
  expect(replies.every((r) => r.ok)).toBe(true);
  expect(rig.frames(ws)).toEqual(["ws-accept"]);

  rig.wsSend(ws, "hi");
  await rig.run();
  expect(log).toEqual(["live:message:hi"]);
  expect(rig.frames(ws)).toEqual(["ws-accept", "echo:hi"]);
  // getWebSockets() lists the hibernation API's sockets only.
  expect(await sockets()).toEqual({ all: 0 });
  expect(rig.platform.storageFile(NODE).sql`select * from _tear_ws`).toEqual([]);

  rig.wsClose(ws, 1000, "bye");
  await rig.run();
  expect(log).toEqual(["live:message:hi", "live:close:1000:bye:true"]);
  expect(rig.frames(ws)).toEqual(["ws-accept", "echo:hi", "close:1000:bye"]);
  expect(rig.platform.inspect(NODE)!.sockets).toEqual([]);
});

test("eviction closes a live socket with 1006 and it is not persisted", async () => {
  const ws = rig.wsOpen("/ws/live?name=e");
  await rig.run();
  rig.wsSend(ws, "hi");
  await rig.run();
  expect(rig.frames(ws)).toEqual(["ws-accept", "echo:hi"]);

  expect((await rig.evict(NODE)).ok).toBe(true);
  await rig.run();
  expect(rig.frames(ws)).toEqual(["ws-accept", "echo:hi", "close:1006:Connection ended"]);
  expect(rig.platform.inspect(NODE)!.sockets).toEqual([]);
  expect(rig.platform.storageFile(NODE).sql`select * from _tear_ws`).toEqual([]);

  // A new instance takes a new socket; the old one is gone.
  const again = rig.wsOpen("/ws/live?name=e");
  await rig.run();
  expect(rig.frames(again)).toEqual(["ws-accept"]);
});

test("a live socket closes from its listener and the client's answer completes the handshake", async () => {
  const ws = rig.wsOpen("/ws/live?name=e");
  await rig.run();
  rig.wsSend(ws, "close");
  await rig.run();
  expect(rig.frames(ws)).toEqual(["ws-accept", "close:4000:bye"]);
  expect(log).toEqual(["live:message:close"]);

  rig.wsClose(ws, 4000, "bye");
  await rig.run();
  expect(log).toEqual(["live:message:close", "live:close:4000:bye:true"]);
  expect(rig.platform.inspect(NODE)!.sockets).toEqual([]);
});
