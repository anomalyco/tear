/**
 * A client's close of a hibernated WebSocket: `webSocketClose` runs while the socket is still the
 * object's, and only its own `ws.close` answers the client, as on workerd. Otherwise the client
 * waits, and the Worker's proxy links stay, until the object is evicted or aborted; also with the
 * close still queued or its answer still held. A cut while `webSocketClose` runs never runs it twice.
 */
import { afterEach, beforeEach, expect, test } from "bun:test";
import { log } from "./fixtures/log.ts";
import type { WireMessage } from "@tear/host/system";
import { Rig, fixtureHost } from "./helpers.ts";

const FIDELITY = new URL("./fixtures/fidelity/wrangler.toml", import.meta.url);

let rig: Rig;
beforeEach(async () => {
  log.length = 0;
  rig = new Rig(fixtureHost({ wrangler: FIDELITY }));
  await rig.open();
});
afterEach(async () => {
  await rig.close();
});

const wsLinks = () => (rig.platform as unknown as { trial: { wsLinks: Map<string, unknown> } }).trial.wsLinks;

const sockets = async (path: string) => {
  const c = rig.send(path, "GET");
  await rig.run();
  return JSON.parse(rig.response(c)!.text) as { all: number };
};

for (const [what, base, closes] of [
  ["webSocketClose answers with ws.close", "/fid/answer", true],
  ["webSocketClose doesn't close", "/fid/silent", false],
  ["the class has no webSocketClose", "/bare/b", null],
] as const) {
  test(`a client close is answered only by the app: ${what}`, async () => {
    const ws = rig.wsOpen(`${base}/ws`);
    await rig.run();
    expect(rig.frames(ws)).toEqual(["ws-accept"]);
    expect(wsLinks().size).toBe(2);
    rig.wsClose(ws, 1000, "client-bye");
    const replies = await rig.run();
    expect(replies.every((r) => r.ok)).toBe(true);
    expect(rig.frames(ws)).toEqual(closes === true ? ["ws-accept", "close:1000:client-bye"] : ["ws-accept"]);
    expect(wsLinks().size).toBe(closes === true ? 0 : 2);
    if (closes !== null) expect(log).toEqual([`close:${base.split("/")[2]}:1000:client-bye:true`]);
    expect((await sockets(`${base}/sockets`)).all).toBe(0);
    const node = base === "/bare/b" ? "do:Bare/b" : `do:Fid/${base.split("/")[2]}`;
    // The Worker passes the socket on, so the event names the client's connection, not the Worker's.
    const waits = `${ws} closed its WebSocket and webSocketClose didn't answer with ws.close(), so ${ws} waits until ${node} closes it, or is evicted or reset (1006)`;
    expect(replies.flatMap((r) => r.events).filter((e) => e.name.startsWith("webSocketClose"))).toEqual(
      closes === true ? [] : [expect.objectContaining({ node, name: "webSocketClose.unanswered", data: waits })],
    );
    await rig.evict(node);
    await rig.run();
    expect(rig.frames(ws).slice(1)).toEqual([closes === true ? "close:1000:client-bye" : "close:1006:Connection ended"]);
    expect(wsLinks().size).toBe(0);
    expect(rig.platform.inspect(node)!.sockets).toEqual([]);
  });
}

/** Opens a socket to `name`, holds its gate (blockConcurrencyWhile across a charge), and queues the client's close behind it. */
async function closeBehindGate(name: string, abort: boolean): Promise<string> {
  const ws = rig.wsOpen(`/fid/${name}/ws`);
  await rig.run();
  rig.send(`/fid/${name}/bcw${abort ? "?abort=1" : ""}`);
  await rig.run();
  expect(rig.payments).toHaveLength(1);
  rig.wsClose(ws, 1000, "client-bye");
  await rig.run();
  expect(rig.platform.inspect(`do:Fid/${name}`)!.queued).toEqual(["ws do:Fid/*: close"]);
  return ws;
}

test("a client close queued behind the gate ends with 1006 when the object is evicted", async () => {
  const ws = await closeBehindGate("q", false);
  expect((await rig.evict("do:Fid/q")).ok).toBe(true);
  await rig.run();
  expect(rig.frames(ws)).toEqual(["ws-accept", "close:1006:Connection ended"]);
  expect(wsLinks().size).toBe(0);
  expect(rig.platform.inspect("do:Fid/q")!.sockets).toEqual([]);
});

test("a client close queued behind the gate is answered with 1006 when the object aborts", async () => {
  const ws = await closeBehindGate("q", true);
  rig.pay(rig.payments[0]!);
  expect((await rig.run()).every((r) => r.ok)).toBe(true);
  expect(rig.frames(ws)).toEqual(["ws-accept", "close:1006:Connection ended"]);
  expect(wsLinks().size).toBe(0);
  expect(rig.platform.inspect("do:Fid/q")!.sockets).toEqual([]);
});

test("webSocketClose closing behind an unconfirmed write, then aborting: its close never leaves, and the client gets 1006", async () => {
  const ws = rig.wsOpen("/fid/crash/ws");
  await rig.run();
  rig.wsClose(ws, 1000, "client-bye");
  expect((await rig.run()).every((r) => r.ok)).toBe(true);
  expect(log).toEqual(["close:crash:1000:client-bye:true"]);
  expect(rig.frames(ws)).toEqual(["ws-accept", "close:1006:crash"]);
  expect(wsLinks().size).toBe(0);
  expect(rig.platform.inspect("do:Fid/crash")!.sockets).toEqual([]);
  expect(rig.platform.storageFile("do:Fid/crash").get("closed")).toBeUndefined();
});

test("a cut while an async webSocketClose runs doesn't run it again", async () => {
  const ws = rig.wsOpen("/fid/slow/ws");
  await rig.run();
  rig.wsClose(ws, 1000, "client-bye");
  await rig.run();
  expect(rig.payments).toEqual([expect.objectContaining({ from: "do:Fid/slow", url: "http://payments.tear.test/slow" })]);
  const r = rig as unknown as { seq: bigint };
  rig.queue.push({ conn: ws, from: "client", to: "worker", kind: "reset", reason: "cut", seq: ++r.seq } as WireMessage);
  expect((await rig.run()).every((x) => x.ok)).toBe(true);
  rig.pay(rig.payments[0]!);
  const replies = await rig.run();
  expect(replies.every((x) => x.ok)).toBe(true);
  expect(log).toEqual(["close:slow:1000:client-bye:true"]);
  expect(wsLinks().size).toBe(0);
  expect(rig.platform.inspect("do:Fid/slow")!.sockets).toEqual([]);
});
