/**
 * Parity with the `js()` host for local fetches and request shape: `data:` and `blob:` URLs are
 * pure in-memory decodings, a Durable Object request carries `cf` like a Worker request does,
 * and an empty request body is recorded as no body.
 */
import { afterEach, describe, expect, test } from "bun:test";
import type { Message } from "@tear/host/system";
import { Wire } from "../src/index.ts";
import { Rig, fixtureHost } from "./helpers.ts";

let rig: Rig | null = null;
afterEach(async () => {
  await rig?.close();
  rig = null;
});

describe("parity: local fetch URLs, cf and empty bodies", () => {
  test("wire.fetch passes data: and blob: through as local fetches, with no recorded failure", async () => {
    const sent: Message[] = [];
    const wire = new Wire({ node: "worker", urls: { payments: "http://payments.tear.test" }, send: (m) => sent.push(m) });
    const data = await wire.fetch("data:text/plain,hello%20wire");
    expect(await data.text()).toBe("hello wire");
    const blobUrl = URL.createObjectURL(new Blob(["hello wire blob"]));
    try {
      const blob = await wire.fetch(blobUrl);
      expect(await blob.text()).toBe("hello wire blob");
    } finally {
      URL.revokeObjectURL(blobUrl);
    }
    expect(wire.failures).toEqual([]);
    expect(sent).toEqual([]);
  });

  test("a Worker fetching data: and getting it back passes the turn", async () => {
    rig = new Rig(fixtureHost());
    await rig.open();
    const conn = rig.send("/data-fetch", "GET");
    const replies = await rig.run();
    expect(replies.every((r) => r.ok)).toBe(true);
    expect(rig.response(conn)).toEqual({ status: 200, text: "hello data" });
  });

  test("a Worker fetching a blob: URL and getting it back passes the turn", async () => {
    rig = new Rig(fixtureHost());
    await rig.open();
    const conn = rig.send("/blob-fetch", "GET");
    const replies = await rig.run();
    expect(replies.every((r) => r.ok)).toBe(true);
    expect(rig.response(conn)).toEqual({ status: 200, text: "hello blob" });
  });

  test("a Durable Object request carries cf with the deterministic colo", async () => {
    rig = new Rig(fixtureHost());
    await rig.open();
    const conn = rig.send("/probe/p/cf", "GET");
    const replies = await rig.run();
    expect(replies.every((r) => r.ok)).toBe(true);
    expect(JSON.parse(rig.response(conn)!.text)).toEqual({ colo: "SJC", hasCf: true });
  });

  test("an empty body is recorded as null on the wire", async () => {
    const sent: Message[] = [];
    const wire = new Wire({ node: "worker", urls: { payments: "http://payments.tear.test" }, send: (m) => sent.push(m) });
    void wire.fetch("http://payments.tear.test/charge", { method: "POST", body: "" }).catch(() => {});
    expect(sent).toEqual([expect.objectContaining({ kind: "request", method: "POST", body: null })]);

    const sentStreamed: Message[] = [];
    const wire2 = new Wire({ node: "worker", urls: { payments: "http://payments.tear.test" }, send: (m) => sentStreamed.push(m) });
    void wire2.fetch(new Request("http://payments.tear.test/charge", { method: "POST", body: "" })).catch(() => {});
    await wire2.settleLocal();
    expect(sentStreamed).toEqual([expect.objectContaining({ kind: "request", method: "POST", body: null })]);
  });

  test("a Worker stub fetch with an empty body reaches the object as no body", async () => {
    rig = new Rig(fixtureHost());
    await rig.open();
    rig.send("/probe/p/cf", "POST", "");
    const first = await rig.next();
    expect(first.ok).toBe(true);
    const toObject = first.out.find((m) => m.to === "do:Probe/p");
    expect(toObject).toEqual(expect.objectContaining({ kind: "request", method: "POST", body: null }));
    await rig.run();
  });
});
