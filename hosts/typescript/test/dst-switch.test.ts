import { describe, expect, test } from "bun:test";
import { ReplaySwitch } from "../src/dst/switch.ts";
import { emptyLog, type Message, type SystemReply } from "../src/system/protocol.ts";

function makeSwitch(): ReplaySwitch {
  return new ReplaySwitch({
    epochNs: 0n,
    horizonNs: 1_000_000_000n,
    hosts: [{ name: "h", nodes: ["app"] }],
    services: ["api"],
    links: { app: ["api"], api: ["app"] },
  });
}

function replyWith(out: Message[]): SystemReply {
  return {
    id: 1,
    ok: true,
    result: null,
    idle: true,
    events: [],
    done: [],
    out,
    nodes: [],
    nextTimerNs: null,
    timers: {},
    decisions: { platform: emptyLog(), runtime: emptyLog() },
  };
}

test("a message sent on a cut connection reaches nobody, even while a hold keeps the reset from its sender", () => {
  const sw = new ReplaySwitch({
    epochNs: 0n,
    horizonNs: 1_000_000_000n,
    hosts: [
      { name: "c", nodes: ["c"] },
      { name: "s", nodes: ["s"] },
    ],
    services: [],
    links: { c: ["s"] },
  });
  /** Sends `m`, if any, and returns what arrives. */
  const run = (m?: Message) => {
    if (m !== undefined) sw.absorb(m.from, m.from, replyWith([m]));
    const got: string[] = [];
    for (let item = sw.ready()[0]; item !== undefined; item = sw.ready()[0]) {
      const { node, msg } = sw.take(item);
      got.push(`${node} ${msg?.kind}`);
    }
    return got;
  };
  run({ conn: "c/0", from: "c", to: "s", kind: "ws-open", url: "http://s.tear.test/", protocols: [] });
  run({ conn: "c/0", from: "s", to: "c", kind: "ws-accept", protocol: null });
  sw.hold("s", "c");
  sw.cut("c", "s");
  expect(run()).toEqual(["s reset"]);
  expect(run({ conn: "c/0", from: "c", to: "s", kind: "ws-message", body: { text: "hi" } })).toEqual([]);
  sw.release("s", "c");
  expect(run()).toEqual(["c reset"]);
});

describe("ReplaySwitch service headers", () => {
  test("openCalls normalizes request headers and decodes JSON bodies when Content-Type has mixed case", () => {
    const sw = makeSwitch();
    sw.absorb(
      "app",
      "h",
      replyWith([
        {
          conn: "c1",
          from: "app",
          to: "api",
          kind: "request",
          method: "POST",
          url: "http://api.tear.test/items",
          headers: { "Content-Type": "application/json", "x-trace": ["b", "c"], "X-Trace": "a" },
          body: { text: '{"ok":true}' },
        },
      ]),
    );

    const calls = sw.openCalls();
    expect(calls).toHaveLength(1);
    expect(calls[0]!.headers).toEqual({
      "content-type": "application/json",
      "x-trace": ["a", "b", "c"],
    });
    expect(calls[0]!.body).toEqual({ ok: true });
  });

  test("replyService normalizes headers without mutating caller objects or clobbering mixed-case Content-Type", () => {
    const sw = makeSwitch();
    sw.absorb(
      "app",
      "h",
      replyWith([
        {
          conn: "c1",
          from: "app",
          to: "api",
          kind: "request",
          method: "GET",
          url: "http://api.tear.test/a",
          headers: {},
          body: null,
        },
        {
          conn: "c2",
          from: "app",
          to: "api",
          kind: "request",
          method: "GET",
          url: "http://api.tear.test/b",
          headers: {},
          body: null,
        },
      ]),
    );

    const h1 = Object.freeze({ "Content-Type": "application/problem+json" });
    sw.replyService("api", "api#1", {
      kind: "respond",
      status: 400,
      headers: h1,
      json: { error: "bad" },
    });

    const h2 = Object.freeze({ "Content-Type": "application/vnd.api+json" });
    sw.replyService("api", "api#2", {
      status: 201,
      headers: h2,
      json: { created: true },
    });

    const delivered = sw.ready().map((item) => sw.take(item).msg);
    expect(delivered).toHaveLength(2);
    expect(delivered[0]).toMatchObject({
      kind: "response",
      status: 400,
      headers: { "content-type": "application/problem+json" },
      body: { text: '{"error":"bad"}' },
    });
    expect(delivered[1]).toMatchObject({
      kind: "response",
      status: 201,
      headers: { "content-type": "application/vnd.api+json" },
      body: { text: '{"created":true}' },
    });
  });

  test("a json reply has its length in bytes, unless its headers have one", () => {
    const get = (conn: string): Message => ({
      conn,
      from: "app",
      to: "api",
      kind: "request",
      method: "GET",
      url: "http://api.tear.test/a",
      headers: {},
      body: null,
    });
    const sw = makeSwitch();
    sw.absorb("app", "h", replyWith([get("c1"), get("c2"), get("c3")]));
    const json = { a: "\u00e9" };
    sw.replyService("api", "api#1", { kind: "respond", status: 200, json });
    sw.replyService("api", "api#2", { kind: "respond", status: 200, headers: { "Content-Length": "99" }, json });
    sw.replyService("api", "api#3", { status: 200, json });

    const type = "application/json";
    expect(sw.ready().map((item) => (sw.take(item).msg as { headers?: unknown }).headers)).toEqual([
      { "content-type": type, "content-length": "10" },
      { "content-type": type, "content-length": "99" },
      { "content-type": type, "content-length": "10" },
    ]);
  });

  test("replyService parses raw HTTP text when headers is explicitly null", () => {
    const sw = makeSwitch();
    sw.absorb(
      "app",
      "h",
      replyWith([
        {
          conn: "c1",
          from: "app",
          to: "api",
          kind: "request",
          method: "GET",
          url: "http://api.tear.test/raw",
          headers: {},
          body: null,
        },
      ]),
    );

    sw.replyService("api", "api#1", {
      kind: "respond",
      headers: null,
      text: "HTTP/1.1 201 Created\r\nContent-Type: text/plain\r\n\r\nhi",
    });

    const items = sw.ready();
    expect(items).toHaveLength(1);
    expect(sw.take(items[0]!).msg).toMatchObject({
      kind: "response",
      status: 201,
      headers: { "content-type": "text/plain" },
      body: { text: "hi" },
    });
  });

  test("replyService drops framing headers and non-object headers on plain responses, matching servicePart", () => {
    const get = (conn: string): Message => ({
      conn,
      from: "app",
      to: "api",
      kind: "request",
      method: "GET",
      url: "http://api.tear.test/a",
      headers: {},
      body: null,
    });
    const sw = makeSwitch();
    sw.absorb("app", "h", replyWith([get("c1"), get("c2"), get("c3"), get("c4"), get("c5"), get("c6")]));
    sw.replyService("api", "api#1", { status: 200, headers: { "Transfer-Encoding": "chunked", "Content-Length": "999", Connection: "keep-alive", "X-Tag": "a" }, json: { ok: true } });
    sw.replyService("api", "api#2", { status: 200, headers: { "TRANSFER-ENCODING": ["gzip", "chunked"], "X-Tag": "b" }, text: "ok" });
    sw.replyService("api", "api#3", { status: 200, headers: ["a"], text: "ok" });
    sw.replyService("api", "api#4", { status: 200, headers: "x", text: "ok" });
    sw.replyService("api", "api#5", { status: 200, headers: null, text: "ok" });
    // Low-level tagged respond keeps caller headers as given.
    sw.replyService("api", "api#6", { kind: "respond", status: 200, headers: { "Transfer-Encoding": "chunked", "Content-Length": "99" }, json: { ok: true } });

    expect(sw.ready().map((item) => (sw.take(item).msg as { headers?: unknown }).headers)).toEqual([
      { "x-tag": "a", "content-type": "application/json", "content-length": "11" },
      { "x-tag": "b" },
      {},
      {},
      {},
      { "transfer-encoding": "chunked", "content-length": "99", "content-type": "application/json" },
    ]);
  });
});

describe("ReplaySwitch evict", () => {
  test("keeps the connections the host names, with what is in flight on them, and resets the others", () => {
    const sw = new ReplaySwitch({
      epochNs: 0n,
      horizonNs: 1_000_000_000n,
      hosts: [
        { name: "c", nodes: ["c"] },
        { name: "s", nodes: ["s"] },
      ],
      services: [],
      links: { c: ["s"] },
    });
    const both = (from: string, m: object) => sw.absorb(from, from, replyWith(["c/0", "c/1"].map((conn) => ({ conn, from, to: from === "c" ? "s" : "c", ...m }) as Message)));
    const deliver = () => {
      const got: string[] = [];
      for (let item = sw.ready()[0]; item !== undefined; item = sw.ready()[0]) {
        const { msg } = sw.take(item) as { msg: Message };
        got.push(`${msg.to} ${msg.conn} ${msg.kind}`);
      }
      return got;
    };
    both("c", { kind: "ws-open", url: "http://s.tear.test/", protocols: [] });
    deliver();
    both("s", { kind: "ws-accept", protocol: null });
    deliver();
    both("c", { kind: "ws-message", body: { text: "up" } });
    both("s", { kind: "ws-message", body: { text: "down" } });
    sw.evict("s", ["c/0"]);
    expect(deliver()).toEqual(["s c/0 ws-message", "c c/0 ws-message", "c c/1 reset"]);
    both("s", { kind: "ws-message", body: { text: "later" } });
    expect(deliver()).toEqual(["c c/0 ws-message"]);
  });
});
