/**
 * A Durable Object's live (non-hibernating) WebSocket: `new WebSocketPair()` and
 * `server.accept()` behind a Worker that forwards the upgrade. Frames reach the socket's
 * listeners and its sends come back; nothing is persisted, and eviction closes it with 1006.
 */
import { afterEach, beforeEach, expect, test } from "bun:test";
import { addressed } from "@tear/host/effect";
import type { Schedule, ScheduleLog } from "@tear/host/system";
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

test("a frame arriving during blockConcurrencyWhile waits at the gate, and the order it opens in replays", async () => {
  const first = await duringBlock();
  expect(first.log).toEqual(["live:block:enter", "live:block:exit", "live:message:hi", "live:enter"]);
  expect(first.frames).toEqual(["ws-accept", "echo:hi"]);
  const [decision] = first.decisions.decisions;
  expect(decision!.runnable.map((id) => first.decisions.labels![id])).toEqual(["live do:Echo/*: message", "gate do:Echo/*: POST /enter"]);

  const replay: Schedule = { replay: addressed(first.decisions) };
  expect(await duringBlock(replay)).toEqual(first);
});
