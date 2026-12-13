/**
 * Parity with the `js()` host for handlers that do not return a `Response`: the caller gets a
 * clean 500 with a clear message, the inbound connection is cleaned up, and an `act` that
 * reaches the same handler reports the same 500 result instead of a rejected pending act.
 */
import { afterEach, describe, expect, test } from "bun:test";
import type { Message, SystemReply } from "@tear/host/system";
import { Wire } from "../src/index.ts";
import { Rig, fixtureHost } from "./helpers.ts";

let rig: Rig | null = null;
afterEach(async () => {
  await rig?.close();
  rig = null;
});

const NO_RESPONSE = "the fetch handler didn't return a Response";

/** The result of an `act`: either the immediate done result, or the pending act's done entry. */
async function actResult(r: Rig, act: SystemReply): Promise<unknown> {
  if (!act.ok) return act;
  if ("result" in act) return act.result;
  const replies = await r.run();
  const done = replies.flatMap((reply) => reply.done).find((entry) => entry.id === act.id);
  return done === undefined ? { missingDoneFor: act.id } : done;
}

describe("parity: a handler that does not return a Response", () => {
  test("wire.respond answers a non-Response with a clean 500 and cleans the inbound", async () => {
    const sent: Message[] = [];
    const wire = new Wire({ node: "worker", urls: { payments: "http://payments.tear.test" }, send: (m) => sent.push(m) });
    wire.accept("client/1", "client");
    expect(() => wire.respond("client/1", undefined as unknown as Response)).not.toThrow();
    await wire.settleLocal();
    expect(sent).toEqual([
      expect.objectContaining({ conn: "client/1", from: "worker", to: "client", kind: "response", status: 500, body: { text: NO_RESPONSE } }),
    ]);
    expect(wire.openConnections().inbound).toEqual([]);

    wire.accept("client/2", "client");
    expect(() => wire.respond("client/2", "not a response" as unknown as Response)).not.toThrow();
    await wire.settleLocal();
    expect(sent.at(-1)).toEqual(expect.objectContaining({ conn: "client/2", kind: "response", status: 500, body: { text: NO_RESPONSE } }));
    expect(wire.openConnections().inbound).toEqual([]);
  });

  test("a Worker returning a string gives the client a 500 with the clear message", async () => {
    rig = new Rig(fixtureHost());
    await rig.open();
    const conn = rig.send("/bad-return", "GET");
    const replies = await rig.run();
    expect(replies.every((r) => r.ok)).toBe(true);
    expect(rig.response(conn)).toEqual({ status: 500, text: NO_RESPONSE });
  });

  test("a Durable Object returning a string gives the Worker a 500 and leaks no inbound", async () => {
    rig = new Rig(fixtureHost());
    await rig.open();
    const conn = rig.send("/probe/p/bad-return", "GET");
    const replies = await rig.run();
    expect(replies.every((r) => r.ok)).toBe(true);
    expect(rig.response(conn)).toEqual({ status: 500, text: NO_RESPONSE });
    expect(rig.platform.inspect("do:Probe/p")!.connections.inbound).toEqual([]);
  });

  test("act: a throwing Worker handler maps to a 500 result", async () => {
    rig = new Rig(fixtureHost());
    await rig.open();
    const act = await rig.act("worker", { path: "/throw", method: "GET" });
    expect(await actResult(rig, act)).toEqual({ status: 500, body: "worker boom" });
  });

  test("act: a Worker returning a string maps to a 500 result, not a TypeError", async () => {
    rig = new Rig(fixtureHost());
    await rig.open();
    const act = await rig.act("worker", { path: "/bad-return", method: "GET" });
    expect(await actResult(rig, act)).toEqual({ status: 500, body: NO_RESPONSE });
  });
});
