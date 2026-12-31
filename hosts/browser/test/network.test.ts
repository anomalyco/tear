/**
 * The page's fetch, XMLHttpRequest, EventSource and WebSocket go through tear's switch (here, the
 * test plays the server), streams arrive chunk by chunk, and anything outside the system fails as
 * unhooked-traffic.
 */
import { afterAll, describe, expect, test } from "bun:test";
import type { Message } from "@tear/host/system";
import { browser, closeSharedBrowser } from "../src/index.ts";
import { harness } from "./helpers.ts";

afterAll(() => closeSharedBrowser());

const APP = `
window.log = [];
const S = "http://server.tear.test";
window.go = async (what) => {
  switch (what) {
    case "fetch": {
      const res = await fetch(S + "/hello?x=1", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ hi: 1 }) });
      log.push("fetch " + res.status + " " + res.ok + " " + res.headers.get("x-kind") + " " + (await res.json()).msg);
      break;
    }
    case "fetch-cut": {
      const usp = new URLSearchParams({ a: "b" });
      usp.toString = () => "\ud800";
      const orig = String.prototype.toWellFormed;
      String.prototype.toWellFormed = () => "\ud800";
      try {
        for (const body of ["hi 👋".slice(0, 4), { toString: () => "👋".slice(1) }, usp]) void fetch(S + "/hello", { method: "POST", body });
      } finally {
        String.prototype.toWellFormed = orig;
      }
      break;
    }
    case "stream": {
      const res = await fetch(S + "/stream");
      const reader = res.body.getReader();
      const dec = new TextDecoder();
      for (;;) {
        const { done, value } = await reader.read();
        if (done) { log.push("stream done"); break; }
        log.push("chunk " + dec.decode(value));
      }
      break;
    }
    case "xhr": {
      const x = new XMLHttpRequest();
      x.open("GET", S + "/xhr");
      x.onload = () => log.push("xhr " + x.status + " " + x.responseText + " " + x.getResponseHeader("content-type"));
      x.onerror = () => log.push("xhr error");
      x.send();
      break;
    }
    case "sse": {
      const es = new EventSource(S + "/events");
      window.es = es;
      es.onopen = () => log.push("sse open");
      es.onmessage = (e) => log.push("sse " + e.data + " id=" + e.lastEventId);
      es.addEventListener("ping", (e) => log.push("ping " + e.data));
      break;
    }
    case "ws": {
      const ws = new WebSocket("ws://server.tear.test/ws", ["chat"]);
      window.ws = ws;
      ws.onopen = () => { log.push("ws open " + ws.protocol); ws.send("hello"); };
      ws.onmessage = (e) => log.push("ws " + e.data);
      ws.onclose = (e) => log.push("ws close " + e.code + " " + e.reason);
      break;
    }
    case "own": {
      const res = await fetch("/data.json");
      log.push("own " + (await res.json()).v);
      break;
    }
    case "escape-fetch": {
      try { await fetch("https://example.com/"); } catch (e) { log.push("refused " + e.name); }
      break;
    }
    case "escape-img": {
      const img = document.createElement("img");
      img.src = "https://example.com/pixel.png";
      document.body.append(img);
      break;
    }
  }
};`;

const host = browser<void, string, string[]>({
  files: { "index.html": '<!doctype html><body><script src="/app.js"></script></body>', "app.js": APP, "data.json": '{"v":42}' },
  // Starts the work and returns: the replies come in later turns.
  act: (page, what) => page.evaluate((w) => void (globalThis as unknown as { go(w: string): Promise<void> }).go(w), what),
  observe: (page) => page.evaluate(() => (globalThis as unknown as { log: string[] }).log),
});

const last = (out: readonly Message[]) => out[out.length - 1]!;

describe("in-band networking", () => {
  test("fetch: a request through the switch, answered by the peer", async () => {
    const h = harness(host);
    await h.open();
    const r = await h.act("fetch");
    expect(r.ok).toBe(true);
    expect(r.out).toEqual([
      {
        conn: "web/0",
        from: "web",
        to: "server",
        kind: "request",
        method: "POST",
        url: "http://server.tear.test/hello?x=1",
        headers: { "content-type": "application/json" },
        body: { text: '{"hi":1}' },
      },
    ]);
    await h.deliver({ conn: "web/0", kind: "response", status: 201, headers: { "x-kind": "test", "content-type": "application/json" }, body: { text: '{"msg":"yo"}' } });
    expect(await h.observe<string[]>()).toEqual(["fetch 201 true test yo"]);
    await h.close();
  });

  test("fetch: a text body cut inside an emoji is sent with U+FFFD, as Chromium does", async () => {
    const h = harness(host);
    await h.open();
    const r = await h.act("fetch-cut");
    expect(r.ok).toBe(true);
    expect(h.sent.map((m) => (m as unknown as { body: unknown }).body)).toEqual([{ text: "hi \uFFFD" }, { text: "\uFFFD" }, { text: "a=b" }]);
    await h.close();
  });

  test("fetch with a ReadableStream body: each chunk arrives in its own turn", async () => {
    const h = harness(host);
    await h.open();
    await h.act("stream");
    await h.deliver({ conn: "web/0", kind: "response", status: 200, headers: {}, stream: true });
    expect(await h.observe<string[]>()).toEqual([]);
    await h.deliver({ conn: "web/0", kind: "chunk", body: { text: "a" } });
    expect(await h.observe<string[]>()).toEqual(["chunk a"]);
    await h.deliver({ conn: "web/0", kind: "chunk", body: { bytes: Buffer.from("b").toString("base64") } });
    expect(await h.observe<string[]>()).toEqual(["chunk a", "chunk b"]);
    await h.deliver({ conn: "web/0", kind: "end" });
    expect(await h.observe<string[]>()).toEqual(["chunk a", "chunk b", "stream done"]);
    await h.close();
  });

  test("XMLHttpRequest", async () => {
    const h = harness(host);
    await h.open();
    const r = await h.act("xhr");
    expect(last(r.out)).toMatchObject({ kind: "request", method: "GET", url: "http://server.tear.test/xhr", body: null });
    await h.deliver({ conn: "web/0", kind: "response", status: 200, headers: { "content-type": "text/plain" }, body: { text: "pong" } });
    expect(await h.observe<string[]>()).toEqual(["xhr 200 pong text/plain"]);
    await h.close();
  });

  test("EventSource: server-sent events delivered turn by turn, then a reconnect on tear's clock", async () => {
    const h = harness(host);
    await h.open();
    const r = await h.act("sse");
    expect(last(r.out)).toMatchObject({ kind: "request", method: "GET", url: "http://server.tear.test/events", headers: { accept: "text/event-stream" } });
    await h.deliver({ conn: "web/0", kind: "response", status: 200, headers: { "content-type": "text/event-stream" }, stream: true });
    expect(await h.observe<string[]>()).toEqual(["sse open"]);
    await h.deliver({ conn: "web/0", kind: "chunk", body: { text: "id: 1\ndata: one\n\nda" } });
    expect(await h.observe<string[]>()).toEqual(["sse open", "sse one id=1"]);
    await h.deliver({ conn: "web/0", kind: "chunk", body: { text: "ta: two\n\nevent: ping\ndata: p\n\n" } });
    expect(await h.observe<string[]>()).toEqual(["sse open", "sse one id=1", "sse two id=1", "ping p"]);
    // The stream ends: the page reconnects after the default 3 s, on tear's clock, with Last-Event-ID.
    const ended = await h.deliver({ conn: "web/0", kind: "end" });
    expect(ended.nextTimerNs).toBe(h.now + 3000n * 1_000_000n);
    const again = await h.timers(h.now + 3000n * 1_000_000n);
    expect(again.out).toEqual([
      expect.objectContaining({ conn: "web/1", kind: "request", url: "http://server.tear.test/events", headers: expect.objectContaining({ "last-event-id": "1" }) }),
    ]);
    await h.close();
  });

  test("WebSocket: ws-open, ws-accept, ws-message both ways, ws-close", async () => {
    const h = harness(host);
    await h.open();
    const r = await h.act("ws");
    expect(r.out).toEqual([{ conn: "web/0", from: "web", to: "server", kind: "ws-open", url: "ws://server.tear.test/ws", protocols: ["chat"] }]);
    const accepted = await h.deliver({ conn: "web/0", kind: "ws-accept", protocol: "chat" });
    expect(accepted.out).toEqual([{ conn: "web/0", from: "web", to: "server", kind: "ws-message", body: { text: "hello" } }]);
    await h.deliver({ conn: "web/0", kind: "ws-message", body: { text: "back" } });
    const closed = await h.deliver({ conn: "web/0", kind: "ws-close", code: 1000, reason: "bye" });
    expect(closed.out).toEqual([{ conn: "web/0", from: "web", to: "server", kind: "ws-close", code: 1000, reason: "bye" }]);
    expect(await h.observe<string[]>()).toEqual(["ws open chat", "ws back", "ws close 1000 bye"]);
    await h.close();
  });

  test("WebSocket: answers a ping while open and ignores one before open", async () => {
    const h = harness(host);
    await h.open();
    await h.act("ws");
    expect((await h.deliver({ conn: "web/0", kind: "ws-ping" })).out).toEqual([]);
    await h.deliver({ conn: "web/0", kind: "ws-accept", protocol: "chat" });
    const nonce = { text: "nonce" };
    expect((await h.deliver({ conn: "web/0", kind: "ws-ping", body: nonce })).out).toEqual([
      { conn: "web/0", from: "web", to: "server", kind: "ws-pong", body: nonce },
    ]);
    expect((await h.deliver({ conn: "web/0", kind: "ws-pong", body: nonce })).out).toEqual([]);
    await h.close();
  });

  test("an act that awaits a reply only tear can deliver fails clearly instead of hanging", async () => {
    const waiting = browser<void, string, string[]>({
      files: { "index.html": '<!doctype html><body><script src="/app.js"></script></body>', "app.js": APP },
      act: (page, what) => page.evaluate((w) => (globalThis as unknown as { go(w: string): Promise<void> }).go(w), what),
    });
    const h = harness(waiting);
    await h.open();
    const r = await h.act("fetch");
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.error.message).toContain("Don't await network results in act");
    await h.close();
  });

  test("the page's own files are served without the switch", async () => {
    const h = harness(host);
    await h.open();
    const r = await h.act("own");
    expect(r.ok).toBe(true);
    expect(r.out).toEqual([]);
    expect(await h.observe<string[]>()).toEqual(["own 42"]);
    await h.close();
  });

  test("a fetch outside the system fails as unhooked-traffic", async () => {
    const h = harness(host);
    await h.open();
    const r = await h.act("escape-fetch");
    expect(r.ok).toBe(false);
    if (!r.ok) {
      expect(r.error.kind).toBe("unhooked-traffic");
      expect(r.error.message).toContain("fetch to GET https://example.com/");
    }
    await h.close();
  });

  test("a native request outside the system (an <img>) is refused by the route block as unhooked-traffic", async () => {
    const h = harness(host);
    await h.open();
    const r = await h.act("escape-img");
    expect(r.ok).toBe(false);
    if (!r.ok) {
      expect(r.error.kind).toBe("unhooked-traffic");
      expect(r.error.message).toContain("https://example.com/pixel.png");
    }
    await h.close();
  });
});
