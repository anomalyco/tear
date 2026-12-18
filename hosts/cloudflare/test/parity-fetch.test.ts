/**
 * Workerd parity for fetches and request shape: a `data:` URL is read locally, a `blob:` URL
 * rejects with workerd's TypeError, `cf` follows only an inbound `Request` forwarded to a
 * Durable Object, and a present empty body stays present while a missing body is null.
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
  test("wire.fetch reads data: locally and rejects blob: with workerd's TypeError and no recorded failure", async () => {
    const sent: Message[] = [];
    const wire = new Wire({ node: "worker", urls: { payments: "http://payments.tear.test" }, send: (m) => sent.push(m) });
    const data = await wire.fetch("data:text/plain,hello%20wire");
    expect(await data.text()).toBe("hello wire");

    const blobUrl = URL.createObjectURL(new Blob(["hello wire blob"]));
    try {
      const rejected = wire.fetch(blobUrl);
      expect(wire.busy).toBe(true);
      const err = await rejected.catch((e: unknown) => e);
      expect(err).toBeInstanceOf(TypeError);
      expect((err as TypeError).message).toBe(`Fetch API cannot load: ${blobUrl}`);
    } finally {
      URL.revokeObjectURL(blobUrl);
    }
    await wire.settleLocal();
    expect(wire.busy).toBe(false);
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

  test("a Worker fetching a blob: URL catches the rejection and passes the turn", async () => {
    rig = new Rig(fixtureHost());
    await rig.open();
    const conn = rig.send("/blob-fetch", "GET");
    const replies = await rig.run();
    expect(replies.every((r) => r.ok)).toBe(true);
    const res = rig.response(conn);
    expect(res?.status).toBe(200);
    expect(res?.text).toMatch(/^caught:Fetch API cannot load: blob:/);
  });

  test("a Durable Object gets cf from a forwarded inbound Request", async () => {
    rig = new Rig(fixtureHost());
    await rig.open();
    const conn = rig.send("/forward-cf", "GET");
    const replies = await rig.run();
    expect(replies.every((r) => r.ok)).toBe(true);
    expect(rig.response(conn)).toEqual({ status: 200, text: '{"colo":"SJC","hasCf":true}' });
  });

  test("a Durable Object fetched with new Request gets cf null", async () => {
    rig = new Rig(fixtureHost());
    await rig.open();
    const conn = rig.send("/new-request-cf", "GET");
    const replies = await rig.run();
    expect(replies.every((r) => r.ok)).toBe(true);
    expect(rig.response(conn)).toEqual({ status: 200, text: '{"colo":null,"hasCf":false}' });
  });

  test("a Durable Object fetched by URL gets cf null", async () => {
    rig = new Rig(fixtureHost());
    await rig.open();
    for (const path of ["/fetch-url-cf", "/probe/p/cf"]) {
      const conn = rig.send(path, "GET");
      const replies = await rig.run();
      expect(replies.every((r) => r.ok)).toBe(true);
      expect(rig.response(conn)).toEqual({ status: 200, text: '{"colo":null,"hasCf":false}' });
    }
  });

  test("a forwarded inbound ws-open Request carries cf; a new Request does not", async () => {
    rig = new Rig(fixtureHost());
    await rig.open();
    const forwarded = rig.wsOpen("/ws/forward-cf");
    const first = await rig.run();
    expect(first.every((r) => r.ok)).toBe(true);
    expect(rig.response(forwarded)).toEqual({ status: 200, text: '{"colo":"SJC","hasCf":true}' });

    const fresh = rig.wsOpen("/ws/new-request-cf");
    const second = await rig.run();
    expect(second.every((r) => r.ok)).toBe(true);
    expect(rig.response(fresh)).toEqual({ status: 200, text: '{"colo":null,"hasCf":false}' });
  });

  test("an empty body is recorded as { text: '' } on the wire, and a missing body as null", async () => {
    const sent: Message[] = [];
    const wire = new Wire({ node: "worker", urls: { payments: "http://payments.tear.test" }, send: (m) => sent.push(m) });
    void wire.fetch("http://payments.tear.test/charge", { method: "POST", body: "" }).catch(() => {});
    expect(sent).toEqual([expect.objectContaining({ kind: "request", method: "POST", body: { text: "" } })]);

    const sentStreamed: Message[] = [];
    const wire2 = new Wire({ node: "worker", urls: { payments: "http://payments.tear.test" }, send: (m) => sentStreamed.push(m) });
    void wire2.fetch(new Request("http://payments.tear.test/charge", { method: "POST", body: "" })).catch(() => {});
    await wire2.settleLocal();
    expect(sentStreamed).toEqual([expect.objectContaining({ kind: "request", method: "POST", body: { text: "" } })]);

    const sentNoBody: Message[] = [];
    const wire3 = new Wire({ node: "worker", urls: { payments: "http://payments.tear.test" }, send: (m) => sentNoBody.push(m) });
    void wire3.fetch("http://payments.tear.test/charge", { method: "POST" }).catch(() => {});
    expect(sentNoBody).toEqual([expect.objectContaining({ kind: "request", method: "POST", body: null })]);

    const sentNoBodyRequest: Message[] = [];
    const wire4 = new Wire({ node: "worker", urls: { payments: "http://payments.tear.test" }, send: (m) => sentNoBodyRequest.push(m) });
    void wire4.fetch(new Request("http://payments.tear.test/charge", { method: "POST" })).catch(() => {});
    await wire4.settleLocal();
    expect(sentNoBodyRequest).toEqual([expect.objectContaining({ kind: "request", method: "POST", body: null })]);
  });

  test("a Worker stub fetch with an empty body reaches the object with body { text: '' }; no body is null", async () => {
    rig = new Rig(fixtureHost());
    await rig.open();
    const conn = rig.send("/probe/p/body", "POST", "");
    const first = await rig.next();
    expect(first.ok).toBe(true);
    const toObject = first.out.find((m) => m.to === "do:Probe/p");
    expect(toObject).toEqual(expect.objectContaining({ kind: "request", method: "POST", body: { text: "" } }));
    const replies = await rig.run();
    expect(replies.every((r) => r.ok)).toBe(true);
    expect(rig.response(conn)).toEqual({ status: 200, text: '{"bodyIsNull":false,"text":""}' });

    const absent = rig.send("/probe/p/body", "GET");
    await rig.run();
    expect(rig.response(absent)).toEqual({ status: 200, text: '{"bodyIsNull":true,"text":""}' });
  });
});
