/**
 * A Durable Object's live (non-hibernating) WebSocket: `new WebSocketPair()` and
 * `server.accept()` behind a Worker that forwards the upgrade. Frames reach the socket's
 * listeners and its sends come back; nothing is persisted, and eviction closes it with 1006.
 */
import { afterEach, beforeEach, expect, test } from "bun:test";
import { addressed } from "@tear/host/effect";
import type { Schedule, ScheduleLog } from "@tear/host/system";
import { SocketEnd, TearWebSocket, WebSocketPair, validateCloseCode } from "../src/websocket.ts";
import { bufferCases } from "./fixtures/buffers.ts";
import { log } from "./fixtures/log.ts";
import { MS, Rig, T0, fixtureHost } from "./helpers.ts";

const NODE = "do:Echo/e";
const GATED_NODE = "do:Echo/b";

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
  // The closed pair and its listeners aren't kept until eviction.
  expect(rig.platform.inspect(NODE)!.wrappers).toEqual([]);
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
  expect(rig.platform.inspect(NODE)!.wrappers).toEqual([]);
});

test("a timer a live listener sets belongs to the object: its timers turn fires it, eviction drops it", async () => {
  const ws = rig.wsOpen("/ws/live?name=e");
  await rig.run();
  rig.wsSend(ws, "timer");
  await rig.run();
  const armed = ["live:message:timer", "live:timer:set"];
  expect(log).toEqual(armed);

  // Not the Worker's timer: the Worker's turn leaves it alone.
  await rig.timers("worker", T0 + 2000n * MS);
  expect(log).toEqual(armed);

  // It is the object's: its own timers turn fires it.
  await rig.timers(NODE, T0 + 2000n * MS);
  const fired = [...armed, "live:timer"];
  expect(log).toEqual(fired);

  // Another one, then eviction before it is due: it dies with the instance.
  rig.wsSend(ws, "timer");
  await rig.run();
  const both = [...fired, ...armed];
  expect(log).toEqual(both);
  expect((await rig.evict(NODE)).ok).toBe(true);
  await rig.timers(NODE, T0 + 4000n * MS);
  await rig.timers("worker", T0 + 4000n * MS);
  expect(log).toEqual(both);
});

test("a frame and the client's close answer crossing an eviction are dropped, not a protocol failure", async () => {
  const ws = rig.wsOpen("/ws/live?name=e");
  await rig.run();
  rig.wsSend(ws, "hi");
  await rig.run();
  expect(rig.frames(ws)).toEqual(["ws-accept", "echo:hi"]);

  // The frame is still queued when the object is evicted; the close answer comes after.
  rig.wsSend(ws, "late");
  expect((await rig.evict(NODE)).ok).toBe(true);
  rig.wsClose(ws, 1006, "gone");
  const replies = await rig.run();
  expect(replies.every((r) => r.ok)).toBe(true);
  expect(rig.frames(ws)).toEqual(["ws-accept", "echo:hi", "close:1006:Connection ended"]);
});

test("eviction sends no second close when the object's own close already left", async () => {
  const ws = rig.wsOpen("/ws/live?name=e");
  await rig.run();
  rig.wsSend(ws, "close");
  await rig.run();
  expect(rig.frames(ws)).toEqual(["ws-accept", "close:4000:bye"]);

  expect((await rig.evict(NODE)).ok).toBe(true);
  await rig.run();
  expect(rig.frames(ws)).toEqual(["ws-accept", "close:4000:bye"]);

  // The client's answer on the retired connection is dropped.
  rig.wsClose(ws, 4000, "bye");
  const replies = await rig.run();
  expect(replies.every((r) => r.ok)).toBe(true);
});

test("a reset reaches the live listener as an abnormal close, gets no reply, and drops the pair", async () => {
  const ws = rig.wsOpen("/ws/live?name=e");
  await rig.run();
  expect(rig.platform.inspect(NODE)!.wrappers).toHaveLength(1);

  rig.wsReset(ws, "gone");
  await rig.next(); // the Worker forwards the reset to the object
  const answered = await rig.next(); // the object delivers it to the live socket
  // Nothing answers a dead connection.
  expect(answered.out.filter((m) => m.from === NODE && m.kind === "ws-close")).toEqual([]);
  await rig.run();
  expect(log).toEqual(["live:close:1006::false"]);
  expect(rig.frames(ws)).toEqual(["ws-accept"]);
  expect(rig.platform.inspect(NODE)!.wrappers).toEqual([]);
});

/**
 * A live socket, then a `/block` request holding the gate in `blockConcurrencyWhile` across an
 * outstanding fetch; a frame and another request arrive while it's held, then the fetch answers.
 */
async function duringBlock(platform?: Schedule): Promise<{ log: string[]; frames: string[]; decisions: ScheduleLog }> {
  log.length = 0;
  const r = new Rig(fixtureHost());
  await r.open();
  const ws = r.wsOpen("/ws/live?name=b");
  await r.run();
  r.send("/echo/b/block");
  await r.run();
  expect(r.payments).toHaveLength(1);
  r.wsSend(ws, "hi");
  await r.run();
  r.send("/echo/b/enter");
  await r.run();
  expect(log).toEqual(["live:block:enter"]);
  expect(r.frames(ws)).toEqual(["ws-accept"]);
  expect(r.platform.inspect(GATED_NODE)!.queued).toEqual(["live do:Echo/*: message", "gate do:Echo/*: POST /enter"]);
  r.pay(r.payments[0]!);
  const turn = await r.next(platform);
  await r.run();
  const result = { log: [...log], frames: r.frames(ws), decisions: turn.decisions.platform };
  await r.close();
  return result;
}

/**
 * A live socket whose object is held in `blockConcurrencyWhile` across an outstanding fetch;
 * `events` queue behind the block, then the fetch answers with `platform` deciding which of the
 * queued events runs first.
 */
async function behindBlock(events: ("one" | "two" | "close")[], platform?: Schedule) {
  log.length = 0;
  const r = new Rig(fixtureHost());
  await r.open();
  const ws = r.wsOpen("/ws/live?name=b");
  await r.run();
  r.send("/echo/b/block");
  await r.run();
  expect(r.payments).toHaveLength(1);
  for (const e of events) {
    if (e === "close") r.wsClose(ws, 1000, "bye");
    else r.wsSend(ws, e);
    await r.run();
  }
  const queued = r.platform.inspect(GATED_NODE)!.queued;
  r.pay(r.payments[0]!);
  await r.run(platform);
  const result = { queued, log: [...log], frames: r.frames(ws) };
  await r.close();
  return result;
}

test("one connection's queued events keep their order under random and pct schedules", async () => {
  for (const seed of [1n, 2n, 3n, 4n, 5n, 6n, 7n, 8n]) {
    for (const strategy of ["random", "pct"] as const) {
      const out = await behindBlock(["one", "two"], { strategy, seed });
      expect(out.queued).toEqual(["live do:Echo/*: message", "live do:Echo/*: message"]);
      expect(out.log).toEqual(["live:block:enter", "live:block:exit", "live:message:one", "live:message:two"]);
      expect(out.frames).toEqual(["ws-accept", "echo:one", "echo:two"]);
    }
  }
});

test("a close queued behind a frame never drops the frame", async () => {
  for (const seed of [1n, 2n, 3n, 4n]) {
    for (const strategy of ["random", "pct"] as const) {
      const out = await behindBlock(["one", "close"], { strategy, seed });
      expect(out.log).toEqual(["live:block:enter", "live:block:exit", "live:message:one", "live:close:1000:bye:true"]);
      expect(out.frames).toEqual(["ws-accept", "echo:one", "close:1000:bye"]);
    }
  }
});

test("a retired live connection stays closed across later evictions", async () => {
  const ws = rig.wsOpen("/ws/live?name=e");
  await rig.run();
  rig.wsSend(ws, "hi");
  await rig.run();
  expect(rig.frames(ws)).toEqual(["ws-accept", "echo:hi"]);

  expect((await rig.evict(NODE)).ok).toBe(true);
  // The object wakes again with a new instance, then is evicted a second time before the client's
  // close answer arrives: the connection is still retired on the second replacement wire.
  const c = rig.send("/echo/e/enter");
  await rig.run();
  expect(rig.response(c)).toEqual({ status: 200, text: "ok" });
  expect((await rig.evict(NODE)).ok).toBe(true);

  rig.wsClose(ws, 1006, "gone");
  const replies = await rig.run();
  expect(replies.every((r) => r.ok)).toBe(true);
  expect(rig.frames(ws)).toEqual(["ws-accept", "echo:hi", "close:1006:Connection ended"]);
});

test("eviction sends no close for a connection whose reset waits at the gate", async () => {
  const ws = rig.wsOpen("/ws/live?name=b");
  await rig.run();
  rig.send("/echo/b/block");
  await rig.run();
  expect(rig.payments).toHaveLength(1);
  rig.wsReset(ws, "gone");
  await rig.run();
  // The reset waits behind blockConcurrencyWhile; the connection is already gone.
  expect(rig.platform.inspect(GATED_NODE)!.queued).toEqual(["live do:Echo/*: close"]);
  expect(rig.platform.inspect(GATED_NODE)!.sockets).toHaveLength(1);

  const evicted = await rig.evict(GATED_NODE);
  expect(evicted.ok).toBe(true);
  expect(evicted.out.filter((m) => m.from === GATED_NODE && m.kind === "ws-close")).toEqual([]);
  expect(rig.frames(ws)).toEqual(["ws-accept"]);
});

test("getWebSockets() lists no live socket, and a pair end can't be accepted through both APIs", async () => {
  const ws = rig.wsOpen("/ws/live?name=e");
  await rig.run();
  rig.wsSend(ws, "hi");
  await rig.run();
  expect(await sockets()).toEqual({ all: 0 });

  const acceptFirst = rig.send("/echo/e/ws/apis", "POST");
  await rig.run();
  expect(JSON.parse(rig.response(acceptFirst)!.text).results).toEqual({
    accept: "ok",
    acceptWebSocket: "TypeError: this WebSocket was already accepted",
  });
  const hibernateFirst = rig.send("/echo/e/ws/apis?order=hibernate-first", "POST");
  await rig.run();
  expect(JSON.parse(rig.response(hibernateFirst)!.text).results).toEqual({
    acceptWebSocket: "ok",
    accept: "TypeError: this WebSocket was already accepted",
  });
});

test("a frame arriving during blockConcurrencyWhile waits at the gate, and the order it opens in replays", async () => {
  const first = await duringBlock();
  expect(first.log).toEqual(["live:block:enter", "live:block:exit", "live:message:hi", "live:enter"]);
  expect(first.frames).toEqual(["ws-accept", "echo:hi"]);
  const [decision] = first.decisions.decisions;
  expect(decision!.runnable.map((id) => first.decisions.labels![id])).toEqual(["live do:Echo/*: message", "gate do:Echo/*: POST /enter"]);

  const replay: Schedule = { replay: addressed(first.decisions) };
  expect(await duringBlock(replay)).toEqual(first);
});

test("a listener that throws on a queued frame is recorded as a failure, not an uncaught exception", async () => {
  const r = new Rig(fixtureHost());
  await r.open();
  const ws = r.wsOpen("/ws/live?name=e");
  await r.run();
  r.send("/echo/e/block");
  await r.run();
  expect(r.payments).toHaveLength(1);
  // The first queued frame closes the socket; the second's listener then sends on a closed one.
  r.wsSend(ws, "close");
  await r.run();
  r.wsSend(ws, "late");
  await r.run();
  expect(r.platform.inspect(NODE)!.queued).toEqual(["live do:Echo/*: message", "live do:Echo/*: message"]);
  r.pay(r.payments[0]!);
  const replies = await r.run();
  await r.close();
  expect(replies.every((x) => x.ok)).toBe(true);
  expect(r.frames(ws)).toEqual(["ws-accept", "close:4000:bye"]);
  // Both listeners ran: the throw is the socket's failure, recorded like a live handler's.
  expect(log).toEqual(["live:block:enter", "live:block:exit", "live:message:close", "live:message:late"]);
  const failed = replies.flatMap((x) => x.events).filter((e) => e.name === "webSocketMessage.failed");
  expect(failed).toHaveLength(1);
  expect(String(failed[0]!.data)).toContain("send() after close()");
});

test("an async listener's rejection is the event's failure, recorded even after its dispatch ended", async () => {
  const r = new Rig(fixtureHost());
  await r.open();
  const ws = r.wsOpen("/ws/live?name=e&async=both");
  await r.run();

  r.wsSend(ws, "hi");
  const sent = await r.run();
  expect(sent.every((x) => x.ok)).toBe(true);
  expect(r.frames(ws)).toEqual(["ws-accept", "echo:hi"]);
  const messageFailed = sent.flatMap((x) => x.events).filter((e) => e.name === "webSocketMessage.failed");
  expect(messageFailed).toHaveLength(1);
  expect(String(messageFailed[0]!.data)).toContain("async message boom");

  r.wsClose(ws, 1000, "bye");
  const closed = await r.run();
  expect(closed.every((x) => x.ok)).toBe(true);
  expect(r.frames(ws)).toEqual(["ws-accept", "echo:hi", "close:1000:bye"]);
  // The close listener's rejection comes from its timer, once the close dispatch has ended.
  const timer = await r.timers(NODE, T0 + 2000n * MS);
  expect(timer.ok).toBe(true);
  const closeFailed = [...closed, timer].flatMap((x) => x.events).filter((e) => e.name === "webSocketClose.failed");
  expect(closeFailed).toHaveLength(1);
  expect(String(closeFailed[0]!.data)).toContain("async close boom");
  await r.close();
});

test("a message listener's late rejection keeps the message's name after the close's own failure", async () => {
  const r = new Rig(fixtureHost());
  await r.open();
  const ws = r.wsOpen("/ws/live?name=e&async=late");
  await r.run();

  r.wsSend(ws, "hi");
  const sent = await r.run();
  expect(sent.every((x) => x.ok)).toBe(true);
  expect(r.frames(ws)).toEqual(["ws-accept", "echo:hi"]);

  r.wsClose(ws, 1000, "bye");
  const closed = await r.run();
  expect(closed.every((x) => x.ok)).toBe(true);
  expect(r.frames(ws)).toEqual(["ws-accept", "echo:hi", "close:1000:bye"]);
  // The close listener's own throw is the close's failure, and only that.
  const failedByClose = closed.flatMap((x) => x.events).filter((e) => e.name.endsWith(".failed"));
  expect(failedByClose.map((e) => e.name)).toEqual(["webSocketClose.failed"]);
  expect(String(failedByClose[0]!.data)).toContain("close boom");

  // The message listener's timer fires now, long after both dispatches: its failure is the
  // message's, even though the close's reporter replaced the socket's in between.
  const timer = await r.timers(NODE, T0 + 2000n * MS);
  expect(timer.ok).toBe(true);
  const failedLate = [...closed, timer].flatMap((x) => x.events).filter((e) => e.name.endsWith(".failed"));
  expect(failedLate.map((e) => e.name)).toEqual(["webSocketClose.failed", "webSocketMessage.failed"]);
  expect(String(failedLate[1]!.data)).toContain("late message boom");
  await r.close();
});


test("a live socket accepts the agents SDK's enriched shape and static Workers methods", async () => {
  const ws = rig.wsOpen("/ws/workers?name=e");
  await rig.run();
  expect(rig.frames(ws)).toEqual(["ws-accept"]);

  rig.wsSend(ws, "hi");
  await rig.run();
  expect(JSON.parse(rig.frames(ws).at(-1)!)).toEqual({ echo: "hi", attachment: { probe: "ok" }, tags: ["room", "added"], sameTags: true });
});

test("a live socket closes once with 1011 through an SDK-style close override", async () => {
  const ws = rig.wsOpen("/ws/workers?name=e");
  await rig.run();
  rig.wsSend(ws, "close-1011");
  await rig.run();
  expect(rig.frames(ws)).toEqual(["ws-accept", "close:1011:internal"]);
});

test("a buffer over shared memory is sent as its bytes, as on workerd", () => {
  const shared = new SharedArrayBuffer(2);
  new Uint8Array(shared).set([255, 1]);
  const sent: unknown[] = [];
  const ws = new SocketEnd("pair");
  ws.bind("c", { send: (body) => sent.push(body), close: () => {} });
  ws.send(shared as unknown as ArrayBuffer);
  expect(sent).toEqual([{ bytes: Buffer.from([255, 1]).toString("base64") }]);
});

test("a pair end sends the bytes workerd reads from a detached, resized, overridden or shared buffer", () => {
  const { values, bytes, overwrite } = bufferCases();
  const sent: unknown[] = [];
  const server = TearWebSocket.end(new WebSocketPair()[1])!;
  // Sent before the 101, so the frames wait for the connection.
  for (const value of Object.values(values)) server.send(value);
  overwrite();
  server.bind("c", { send: (body) => sent.push(body), close: () => {} });
  expect(sent).toEqual(Object.values(bytes).map((b) => ({ bytes: Buffer.from(b).toString("base64") })));
});

test("close codes match workerd's range", () => {
  for (const code of [1000, 1001, 1003, 1007, 1011, 1014, 1016, 2999, 3000, 4999]) {
    expect(() => validateCloseCode(code)).not.toThrow();
  }
  for (const code of [999, 1004, 1005, 1006, 1015, 5000, 1000.5]) {
    expect(() => validateCloseCode(code)).toThrow(RangeError);
  }
});

test("handler properties hold what workerd's do", () => {
  const end = new SocketEnd("pair");
  const ws = end.app;
  expect([ws.onopen, ws.onmessage, ws.onclose, ws.onerror]).toEqual([null, null, null, null]);
  const ran: string[] = [];
  const handler = function (this: unknown) {
    ran.push(this === globalThis ? "handler" : "handler with another this");
  };
  ws.onmessage = handler;
  expect(ws.onmessage).toBe(handler);
  ws.addEventListener("message", function (this: unknown) {
    ran.push(this === ws ? "listener" : "listener with another this");
  } as EventListener);
  // Cleared and set again, it goes after the listener.
  ws.onmessage = "not an object" as never;
  expect(ws.onmessage).toBeNull();
  ws.onmessage = handler;
  end.receive({ text: "hi" });
  expect(ran.splice(0)).toEqual(["listener", "handler"]);
  // An object is kept, and never called.
  const object = { handleEvent: handler };
  ws.onmessage = object as never;
  expect(ws.onmessage as unknown).toBe(object);
  end.receive({ text: "hi" });
  expect(ran).toEqual(["listener"]);
});

test("close() without a code is 1005, also before the 101; a reason without a code, or 1005 itself, is refused", () => {
  const closes: unknown[] = [];
  const ws = new SocketEnd("pair");
  expect(() => ws.close(undefined, "why")).toThrow(expect.objectContaining({ name: "InvalidAccessError", message: "If you specify a WebSocket close reason, you must also specify a code." }));
  expect(() => ws.close(1005)).toThrow(RangeError);
  ws.close();
  ws.bind("c", { send: () => {}, close: (...args) => closes.push(args) });
  expect(closes).toEqual([[1005, ""]]);
});
