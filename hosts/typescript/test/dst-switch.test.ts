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
});
